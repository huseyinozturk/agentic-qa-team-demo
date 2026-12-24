// One replay of a load script: 1 virtual user, 1 iteration (real, Phase 4b of
// docs/adr/startup-onboarding-roadmap.md).
//
// The loopback spike of that document found what k6 does with its input, and
// this module takes nothing on trust:
// - `K6_*` variables win over the options in a script, so none reaches k6. The
//   caps are flags, which win over everything.
// - A script sees the environment of the host unless k6 is told not to show it.
//   It gets the variables of the journey with `-e` and no other.
// - `--out json` writes full addresses, so there is no `--out`. Nothing is
//   written at all: the facts come back on the pipe behind a random prefix.
// - Exit code 0 only means "it ran". The caller compares the facts.
//
// k6 runs in the runner jail like a spec: loopback only, a remote target only
// through the egress proxy, an empty private folder in place of the workspace,
// and no way to write outside its temporary folder. This was verified with k6
// v2.0.0 on macOS (Seatbelt). `[unverified]`: k6 in the Linux jails.
//
// Known limit: `-e NAME=value` puts the credentials of the test account in the
// arguments of the k6 process, where other processes of this computer can read
// them while it runs.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runSandboxedCommand, selectSandboxBackend } from '../adapters/sandbox-backend.ts';
import { buildRunnerEnv, runnerJailSpec } from '../broker/tools.ts';
import { routeTemplate } from '../discovery/routes.ts';
import { safeRoute } from '../discovery/safe-route.ts';
import { isInsideFolder } from '../discovery/schema-intake.ts';
import { scrubSecrets, scrubSecretsDeep } from '../orchestrator/actor-env.ts';
import { createSessionDir } from '../orchestrator/capture-session.ts';
import { prototypeKeyPath } from '../owner-answers.ts';
import type { TargetProfile } from '../profile.ts';
import { cleanPageText, safePageText } from '../visual-page-text.ts';
import type { Replay } from './fidelity.ts';
import { REPLAY_STARTED } from './k6-script.ts';
import { count, list, object, oneOf, optional, text, word } from './redact-trace.ts';
import { LINE_PREFIX_ENV, MAX_REQUESTS, PerfSynthError, type ReplayFact, type StatusClass } from './types.ts';

/** A replay sends each call once; a journey that needs longer hangs. */
const REPLAY_TIMEOUT_MS = 180_000;
const VERSION_TIMEOUT_MS = 20_000;
const MAX_ERROR_CHARS = 800;
/** Folders where k6 is usually installed. A `PATH` of an IDE or a service often misses them. */
const K6_FOLDERS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/snap/bin'];
/** k6 ran to its end: every threshold held, or one was crossed. */
const JUDGED_EXIT_CODES = [0, 99];
const STATUS_CLASSES: readonly StatusClass[] = ['1xx', '2xx', '3xx', '4xx', '5xx', 'failed'];

function fail(message: string): never {
  throw new PerfSynthError(message);
}

/** An agent can write in the workspace, and this program gets the credentials of the test account. */
function assertNotPlanted(k6: string, folders: readonly string[]): void {
  if (isInsideFolder(k6, folders)) fail('k6 lies inside the workspace or its control folder, where an agent could have written it; set QA_K6_BIN to an installed one');
}

/** The real path of the k6 program: `QA_K6_BIN`, else the first one on the `PATH` or in a usual folder. One in `excluded` is refused, not skipped. */
export function findK6(env: NodeJS.ProcessEnv = process.env, excluded: readonly string[] = []): string {
  const named = env.QA_K6_BIN?.trim();
  if (named && !path.isAbsolute(named)) fail('QA_K6_BIN must be the absolute path of the k6 program');
  const candidates = named ? [named] : [...(env.PATH ?? '').split(path.delimiter).filter((dir) => path.isAbsolute(dir)), ...K6_FOLDERS].map((dir) => path.join(dir, 'k6'));
  for (const candidate of candidates) {
    let file: string;
    try {
      file = fs.realpathSync(candidate);
      fs.accessSync(file, fs.constants.X_OK);
      if (!fs.statSync(file).isFile()) continue;
    } catch {
      // Not here; the next one.
      continue;
    }
    assertNotPlanted(file, excluded);
    return file;
  }
  return fail(named ? 'QA_K6_BIN names no program' : 'k6 is not installed, so the script cannot be checked; install k6, set QA_K6_BIN, or leave out --verify');
}

export type ReplayJob = {
  k6: string;
  script: string;
  batchPerHost: number;
  /** The variables of the journey; the only ones the script can see. */
  scriptEnv: Record<string, string>;
  /** Credentials, replaced in everything that comes back. */
  secrets: readonly string[];
  profile: TargetProfile;
  workspaceDir: string;
  controlDir: string;
  webUrl: string;
  apiUrl?: string;
  /** Environment of the egress proxy of a remote target. */
  proxyEnv: Record<string, string>;
  tmpRoot?: string;
};

export type ReplayResult = { replay: Replay; exitCode: number; k6Version: string };

type Output = { stdout: string; stderr: string };

/** The one line behind the prefix, parsed; `skip` names a line that is only a marker. */
function reported(output: string, prefix: string, skip?: string): unknown {
  const lines = output.split('\n').filter((line) => line.startsWith(prefix)).map((line) => line.slice(prefix.length)).filter((line) => line !== skip);
  if (lines.length !== 1) return undefined;
  try {
    return JSON.parse(lines[0]!) as unknown;
  } catch {
    return undefined;
  }
}

/** Check what the script printed. It is generated code, but the answers of the application steer it. */
function readReplay({ stdout, stderr }: Output, prefix: string, secrets: readonly string[]): Replay | null {
  const [journey, totals] = [reported(stderr, prefix, REPLAY_STARTED), reported(stdout, prefix)];
  if (journey === undefined || totals === undefined) return null;
  // Before anything copies them: a copy would turn such a key into a prototype, and no later check would see it.
  if (prototypeKeyPath(journey) || prototypeKeyPath(totals)) fail('the result of k6 contains a prototype key');
  const { facts, problem } = object<Pick<Replay, 'facts' | 'problem'>>(scrubSecretsDeep(journey, secrets), ['facts', 'problem'], 'the journey');
  const numbers = object<Pick<Replay, 'iterations' | 'http_reqs'>>(totals, ['iterations', 'http_reqs'], 'the summary');
  return {
    facts: list(facts, MAX_REQUESTS + 1, 'facts').map((entry, index): ReplayFact => {
      const where = `facts[${index}]`;
      const fact = object<ReplayFact>(entry, ['wave', 'method', 'surface', 'path_template', 'status_class'], where);
      return {
        wave: count(fact.wave, where),
        method: word(fact.method, /^[A-Z]{1,20}$/, where),
        surface: oneOf(fact.surface, ['web', 'api', 'other'], where),
        // In the spelling of the trace: the script names a recorded `42` as it is.
        path_template: safeRoute(routeTemplate(text(fact.path_template, 10_000, where))),
        status_class: oneOf(fact.status_class, STATUS_CLASSES, where),
      };
    }),
    problem: optional(problem, (given) => safePageText(text(given, 1_000, 'problem'))),
    iterations: count(numbers.iterations, 'iterations'),
    http_reqs: count(numbers.http_reqs, 'http_reqs'),
  };
}

/** Run the script once and return what it sent. Throws when k6 gave no usable answer, which says nothing about the script. */
export async function replayOnce(job: ReplayJob): Promise<ReplayResult> {
  assertNotPlanted(job.k6, [job.workspaceDir, job.controlDir]);
  const backend = selectSandboxBackend();
  const dir = createSessionDir(job.tmpRoot ?? os.tmpdir(), [job.workspaceDir, job.controlDir]);
  try {
    // The jail shows the script and an empty home, never the workspace or its control folder.
    const [home, work] = [path.join(dir, 'home'), path.join(dir, 'work')];
    for (const folder of [home, work]) fs.mkdirSync(folder, { mode: 0o700 });
    const script = path.join(work, 'journey.k6.js');
    fs.writeFileSync(script, job.script, { mode: 0o600, flag: 'wx' });

    // `null` removes the address that the host may have set: the jail would open its port.
    const env = buildRunnerEnv(work, home, { ...job.proxyEnv, WEB_URL: job.webUrl, API_URL: job.apiUrl ?? null });
    for (const name of Object.keys(env)) if (/^K6_/i.test(name)) delete env[name];
    const jail = runnerJailSpec(work, home, env, { controlDir: job.controlDir, extraRead: [job.k6], readOnlyWorkspace: true, profile: job.profile });
    const clean = (output: string): string => cleanPageText(scrubSecrets(output, [...job.secrets, ...Object.values(job.scriptEnv)])).slice(0, MAX_ERROR_CHARS);

    const asked = await runSandboxedCommand(backend, jail, job.k6, ['version'], env, { timeoutMs: VERSION_TIMEOUT_MS });
    const version = /^k6(?:\.exe)? (v\d+\.\d+\.\d+[\w.+-]{0,40})/m.exec(asked.stdout)?.[1];
    if (asked.status !== 0 || version === undefined) fail(`k6 did not start in the jail (exit ${asked.status ?? 'unknown'}): ${clean(asked.stderr || asked.stdout) || 'no output'}`);

    const prefix = `qa-perf-${crypto.randomBytes(16).toString('hex')} `;
    const result = await runSandboxedCommand(backend, jail, job.k6, [
      'run',
      '--vus', '1', '--iterations', '1',
      '--batch-per-host', String(job.batchPerHost), '--batch', String(job.batchPerHost),
      '--include-system-env-vars=false', '--no-usage-report',
      // No server of its own, and no output beside the lines of the script.
      '--address', '', '--quiet', '--no-color', '--log-format', 'raw',
      ...Object.entries({ ...job.scriptEnv, [LINE_PREFIX_ENV]: prefix }).flatMap(([name, value]) => ['-e', `${name}=${value}`]),
      script,
    ], env, { timeoutMs: REPLAY_TIMEOUT_MS });
    if (result.timedOut) fail(`the replay did not end within ${REPLAY_TIMEOUT_MS / 1_000} seconds`);

    const replay = readReplay(result, prefix, job.secrets);
    if (replay === null || result.status === null || !JUDGED_EXIT_CODES.includes(result.status)) {
      fail(result.stderr.includes(`${prefix}${REPLAY_STARTED}`)
        ? `k6 ended without a result (exit ${result.status ?? 'unknown'}); its output is withheld because it may hold data of the session`
        : `k6 did not start the script (exit ${result.status ?? 'unknown'}): ${clean(result.stderr || result.stdout) || 'no output'}`);
    }
    return { replay, exitCode: result.status, k6Version: version };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
