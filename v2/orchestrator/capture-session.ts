// Signed-in captures, host side (real): run one jailed browser worker that signs
// in as one profile actor (`auth` section of the target profile) and returns
// what it captured.
//
// One entry point for every feature that needs a signed-in page: the broker's
// `aria_snapshot`, the visual check, the discovery crawl, and later performance runs.
// The jail side, which drives the browser, is v2/broker/capture-auth.ts.
//
// What this module guarantees:
// - Only the requested actor's credentials are read from the host environment
//   for the sign-in, and only the jailed worker receives them. An actor that is
//   unknown, cannot sign in or lacks a variable is an error before any process
//   starts.
// - The worker's HOME and temporary folder is a private 0700 folder outside the
//   workspace and its control folder. It is removed whatever happens.
// - The result is a capture of a page proven to be signed in, or an error;
//   there is no guest page to fall back to.
// - Results and errors are scrubbed twice: by the worker, and here with the
//   actor credentials, the proxy token and the session values the worker
//   reports. Once a session may exist, unparsable worker output is withheld
//   and never quoted.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from '../../control/lib.ts';
import { redact } from '../../scripts/redact.ts';
import { runSandboxedCommand, selectSandboxBackend } from '../adapters/sandbox-backend.ts';
import { buildRunnerEnv, runnerJailSpec } from '../broker/tools.ts';
import type { CaptureSessionInput, SignedInCaptureLine } from '../broker/capture-auth.ts';
import { signInActors, type TargetProfile } from '../profile.ts';
import { actorEnvKey, CAPTURE_SESSION_STARTED, scrubSecrets, scrubSecretsDeep } from './actor-env.ts';
import type { ActiveTargetProxy } from './target-egress.ts';

const SESSION_DIR_PREFIX = 'qa-capture-session-';
const DEFAULT_CAPTURE_TIMEOUT_MS = 120_000;
const MAX_ERROR_CHARS = 1_500;

/** Repository files a worker that imports capture-auth.ts needs to read in the jail, beside itself. */
export const CAPTURE_WORKER_FILES: readonly string[] = [
  path.join(ROOT, 'v2', 'broker', 'capture-auth.ts'),
  path.join(ROOT, 'v2', 'orchestrator', 'actor-env.ts'),
  path.join(ROOT, 'package.json'),
];

/** A signed-in capture that was refused or failed; the message is safe to show. */
export class CaptureSessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CaptureSessionError';
  }
}

export type CaptureActor = {
  name: string;
  /** The jailed worker's `QA_ACTOR_*` variables, for this actor only. */
  env: Record<string, string>;
  /** This actor's credentials, to scrub from the result; no other actor's variable is read. */
  secrets: string[];
};

function actorList(profile: TargetProfile): string {
  return signInActors(profile).join(', ') || 'none';
}

/**
 * The actor a signed-in capture runs as: the named one, else the profile's
 * `auth.default_actor`. Never a guess: without either it is an error.
 */
export function captureActorName(profile: TargetProfile, requested?: string): string {
  if (!profile.auth) {
    throw new CaptureSessionError(
      `project "${profile.project}" has no auth section in its target profile, so only guest pages can be captured; add auth to capture signed-in pages`,
    );
  }
  if (requested !== undefined) return requested;
  if (profile.auth.default_actor !== undefined) return profile.auth.default_actor;
  throw new CaptureSessionError(
    `a signed-in capture of project "${profile.project}" needs an actor; name one of: ${actorList(profile)} (or set auth.default_actor)`,
  );
}

/** Resolve one actor's credentials from the host environment, or throw before anything runs. */
export function resolveCaptureActor(profile: TargetProfile, name: string, env: NodeJS.ProcessEnv = process.env): CaptureActor {
  captureActorName(profile, name);
  if (!Object.hasOwn(profile.actors, name)) {
    throw new CaptureSessionError(`unknown actor ${JSON.stringify(String(name).slice(0, 40))}; actors that can sign in: ${actorList(profile)}`);
  }
  const { user_env: userEnv, secret_env: secretEnv } = profile.actors[name];
  if (userEnv === undefined || secretEnv === undefined) {
    throw new CaptureSessionError(`actor "${name}" has no user_env and secret_env, so it cannot sign in; actors that can: ${actorList(profile)}`);
  }
  const read = (variable: string): string => {
    const value = env[variable];
    if (value === undefined || value.trim() === '') {
      throw new CaptureSessionError(`actor "${name}" cannot sign in: environment variable ${variable} is not set`);
    }
    if (/[\r\n\0]/.test(value)) {
      throw new CaptureSessionError(`actor "${name}" cannot sign in: environment variable ${variable} contains a line break`);
    }
    return value;
  };
  const actorEnv = { [actorEnvKey(name, 'USER')]: read(userEnv), [actorEnvKey(name, 'SECRET')]: read(secretEnv) };
  return { name, env: actorEnv, secrets: Object.values(actorEnv) };
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function realPath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target); // Not created yet, for example the control folder of a new workspace.
  }
}

/** A new private 0700 folder for one jailed browser, never inside a `forbidden` folder. The caller removes it. */
export function createSessionDir(tmpRoot: string, forbidden: string[]): string {
  const root = realPath(tmpRoot);
  for (const dir of forbidden) {
    if (isInside(realPath(dir), root)) {
      throw new CaptureSessionError('refusing a jailed browser: its private folder would be inside the workspace or its control folder');
    }
  }
  const dir = fs.mkdtempSync(path.join(root, SESSION_DIR_PREFIX)); // mkdtemp creates it with mode 0700
  fs.chmodSync(dir, 0o700);
  return dir;
}

function parseWorkerLine(stdout: string): SignedInCaptureLine | null {
  let line: unknown;
  try {
    line = JSON.parse(stdout.trim().split('\n').at(-1) ?? '');
  } catch {
    return null;
  }
  if (!line || typeof line !== 'object') return null;
  const { ok, session_values: values } = line as Record<string, unknown>;
  // Without the session values the result cannot be scrubbed, so it is not one.
  if (typeof ok !== 'boolean' || !Array.isArray(values) || !values.every((value) => typeof value === 'string')) return null;
  return line as SignedInCaptureLine;
}

export type SignedInCaptureOptions = {
  profile: TargetProfile;
  actor: CaptureActor;
  /** Absolute path of a worker that calls `runSignedInCapture` (v2/broker/capture-auth.ts). */
  worker: string;
  /** Further repository files the worker imports. */
  extraRead?: string[];
  /** The worker's own input variables; never a credential. */
  workerEnv: Record<string, string>;
  workspaceDir: string;
  /** Defaults to `<workspace>.control`. */
  controlDir?: string;
  /** Base URLs that `assertTargetEgress` accepted. */
  webUrl: string;
  apiUrl?: string;
  /** The run's egress proxy for a remote target; the caller closes it. */
  proxy?: ActiveTargetProxy | null;
  /** Folders the worker may write its artifact to, for example a screenshot. */
  extraWrite?: string[];
  timeoutMs?: number;
  /** Parent of the private session folder; defaults to the system's temporary folder. */
  tmpRoot?: string;
};

/** Run one signed-in capture in the runner jail and return its scrubbed value; throws `CaptureSessionError`. */
export async function runSignedInWorker(opts: SignedInCaptureOptions): Promise<unknown> {
  const { profile, actor } = opts;
  if (!profile.auth) captureActorName(profile, actor.name); // throws
  const timeoutMs = opts.timeoutMs ?? DEFAULT_CAPTURE_TIMEOUT_MS;
  const controlDir = opts.controlDir ?? `${path.resolve(opts.workspaceDir)}.control`;
  const secrets = [...actor.secrets, ...(opts.proxy ? [opts.proxy.authToken] : [])];
  // Always scrub before cutting: a value cut in half would no longer be recognized.
  const clean = (text: string, sessionValues: string[] = []): string => redact(scrubSecrets(text, [...secrets, ...sessionValues])).text;
  const failure = (reason: string): CaptureSessionError =>
    new CaptureSessionError(`signed-in capture as "${actor.name}" failed: ${reason.slice(0, MAX_ERROR_CHARS)}`);
  let backend: ReturnType<typeof selectSandboxBackend>;
  try {
    backend = selectSandboxBackend();
  } catch (error) {
    throw failure(clean(error instanceof Error ? error.message : String(error)));
  }
  const sessionDir = createSessionDir(opts.tmpRoot ?? os.tmpdir(), [opts.workspaceDir, controlDir]);
  try {
    const input: CaptureSessionInput = {
      actor: actor.name,
      auth: profile.auth,
      web_url: opts.webUrl,
      ...(opts.apiUrl === undefined ? {} : { api_url: opts.apiUrl }),
    };
    const env = buildRunnerEnv(opts.workspaceDir, sessionDir, {
      ...opts.workerEnv,
      WEB_URL: opts.webUrl,
      API_URL: opts.apiUrl ?? null,
      CAPTURE_SESSION_INPUT: JSON.stringify(input),
      ...actor.env,
      ...(opts.proxy?.env ?? {}),
    });
    const jail = runnerJailSpec(opts.workspaceDir, sessionDir, env, {
      controlDir,
      extraRead: [opts.worker, ...CAPTURE_WORKER_FILES, ...(opts.extraRead ?? [])],
      ...(opts.extraWrite ? { extraWrite: opts.extraWrite } : {}),
      profile,
    });
    const res = await runSandboxedCommand(backend, jail, process.execPath, [opts.worker], env, { timeoutMs });
    if (res.timedOut) throw failure(`it timed out after ${timeoutMs} ms`);
    const line = parseWorkerLine(res.stdout);
    if (!line) {
      throw failure(
        res.stdout.includes(CAPTURE_SESSION_STARTED)
          ? `the worker ended without a result (exit ${res.status ?? 'unknown'}); its output is withheld because it may hold session data`
          : `the worker did not start: ${clean((res.stderr || res.stdout || 'no output').trim()).slice(-1_000)}`,
      );
    }
    if ('value' in line && line.ok) return scrubSecretsDeep(line.value, [...secrets, ...line.session_values]);
    throw failure('error' in line ? clean(String(line.error), line.session_values) : 'the worker gave no result');
  } finally {
    fs.rmSync(sessionDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
