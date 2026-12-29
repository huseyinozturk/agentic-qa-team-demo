import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { ROOT } from '../../control/lib.ts';
import { runSandboxedCommand, selectSandboxBackend } from '../adapters/sandbox-backend.ts';
import { buildRunnerEnv, runnerJailSpec, type BrokerJob } from './tools.ts';
import { isActorName, loadBuiltinTokenMartProfile, loadEffectiveProfile, type TargetProfile } from '../profile.ts';
import { resolveActorEnv, scrubSecrets, scrubSecretsDeep } from '../orchestrator/actor-env.ts';
import {
  captureActorName,
  CAPTURE_WORKER_FILES,
  CaptureSessionError,
  resolveCaptureActor,
  runSignedInWorker,
  type CaptureActor,
} from '../orchestrator/capture-session.ts';
import { assertTargetEgress, startTargetProxy } from '../orchestrator/target-egress.ts';

export type AriaWorkerOptions = {
  jobTmpRoot?: string;
  webUrl?: string;
  apiUrl?: string;
  /**
   * Also look at the structure of the page, at the page on a phone and at what opens
   * behind its controls (`look` in the answer). For the Stage 5 atlas. It is no
   * argument of the `aria_snapshot` tool, because it loads the page again and clicks.
   */
  closerLook?: boolean;
};

/** What the worker loads for the closer look, and may read only then. */
const CLOSER_LOOK_FILES: readonly string[] = [
  path.join(ROOT, 'v2', 'broker', 'page-probes.ts'),
  path.join(ROOT, 'v2', 'broker', 'page-structure.ts'),
];

const MAX_SNAPSHOT_CHARS = 60_000;
const PROJECT_REQUEST_KEYS = new Set(['as', 'route', 'new_order', 'collect_text', 'actor']);

/**
 * Who a project snapshot signs in as; null for a guest snapshot. A request that
 * asks for a signed-in page in any way either names or resolves to an actor
 * that can sign in, or throws: it never becomes a guest snapshot.
 */
function projectSnapshotActor(profile: TargetProfile, request: Record<string, unknown>): CaptureActor | null {
  const refuse = (reason: string): never => {
    throw new CaptureSessionError(`aria_snapshot for project "${profile.project}" ${reason}`);
  };
  const unknown = Object.keys(request).filter((key) => !PROJECT_REQUEST_KEYS.has(key));
  if (unknown.length > 0) refuse(`does not know the argument ${JSON.stringify(unknown[0].slice(0, 40))}`);
  const { as, actor } = request;
  // The worker's own signed-in modes are the bench app's (an OTP mailbox, its
  // session storage keys and a bench order). A project signs in through the
  // auth section of its target profile.
  if (request.new_order === true) refuse('has no new_order mode; it belongs to the bench app');
  if (as !== undefined && as !== 'guest' && as !== 'customer') refuse('takes as: "guest", or an actor for a signed-in page');
  if (as === 'guest' && actor === undefined) return null;
  if (as === 'guest') refuse('takes either as: "guest" or an actor, not both');
  if (as === undefined && actor === undefined) refuse('needs as: "guest", or an actor for a signed-in page');
  if (actor !== undefined && !isActorName(actor)) refuse('needs an actor name from the target profile');
  if (request.collect_text === true) refuse('collects page text only as a guest');
  return resolveCaptureActor(profile, captureActorName(profile, actor as string | undefined));
}

export async function runAriaWorker(
  job: BrokerJob,
  worker: string,
  input: string,
  opts: AriaWorkerOptions = {},
): Promise<unknown> {
  const root = fs.mkdtempSync(path.join(opts.jobTmpRoot ?? os.tmpdir(), 'qa-broker-aria-'));
  const closerLookEnv: Record<string, string> = opts.closerLook ? { ARIA_ATLAS: '1' } : {};
  const closerLookFiles = opts.closerLook ? CLOSER_LOOK_FILES : [];
  let targetProxy: Awaited<ReturnType<typeof startTargetProxy>> = null;
  try {
    let backend;
    try {
      backend = selectSandboxBackend();
    } catch (error) {
      return { __toolError: error instanceof Error ? error.message : String(error) };
    }
    let profile: TargetProfile;
    try {
      const resolvedControlDir = job.controlDir ?? `${path.resolve(job.workspaceDir)}.control`;
      profile = job.profile ?? loadEffectiveProfile(resolvedControlDir) ?? loadBuiltinTokenMartProfile();
    } catch (error) {
      // Fail closed: a corrupt or linked effective profile must never fall
      // back to the bench app's sign-in against a project target.
      return { __toolError: `aria_snapshot could not load the target profile: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (profile.project !== 'tokenmart' && profile.surfaces.web.enabled === false) {
      return { __toolError: `aria_snapshot is unavailable: web surface is disabled in target profile "${profile.project}"` };
    }
    let request: Record<string, unknown>;
    try {
      request = JSON.parse(input) as typeof request;
      if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('not an object');
    } catch {
      return { __toolError: 'aria_snapshot input is not valid JSON' };
    }
    let signInAs: CaptureActor | null = null;
    if (profile.project !== 'tokenmart') {
      try {
        signInAs = projectSnapshotActor(profile, request);
      } catch (error) {
        return { __toolError: error instanceof Error ? error.message : String(error) };
      }
    } else if (request.actor !== undefined) {
      return { __toolError: 'aria_snapshot takes an actor only for a project target; the bench app signs in with as: "customer"' };
    }
    const webUrl = profile.surfaces.web.enabled
      ? (opts.webUrl ?? job.webUrl ?? process.env.WEB_URL ?? profile.surfaces.web.base_url)
      : undefined;
    const apiUrl = profile.surfaces.api.enabled
      ? (opts.apiUrl ?? job.apiUrl ?? process.env.API_URL ?? profile.surfaces.api.base_url)
      : undefined;
    let plan: ReturnType<typeof assertTargetEgress>;
    try {
      plan = assertTargetEgress(profile, {
        allowRemoteTarget: job.allowRemoteTarget,
        ...(apiUrl !== undefined ? { apiUrl } : {}),
        ...(webUrl !== undefined ? { webUrl } : {}),
      });
    } catch (error) {
      return { __toolError: error instanceof Error ? error.message : String(error) };
    }
    try {
      targetProxy = plan.remote
        ? await startTargetProxy(profile, {
            allowRemoteTarget: job.allowRemoteTarget,
            ...(apiUrl !== undefined ? { apiUrl } : {}),
            ...(webUrl !== undefined ? { webUrl } : {}),
            job: `aria-${job.jobId}`,
            ...(job.controlDir ? { auditLog: path.join(job.controlDir, 'egress.jsonl') } : {}),
          })
        : null;
    } catch (error) {
      return { __toolError: error instanceof Error ? error.message : String(error) };
    }
    if (signInAs) {
      try {
        const value = (await runSignedInWorker({
          profile,
          actor: signInAs,
          worker,
          workerEnv: { ARIA_INPUT: input, ARIA_ROUTE_STYLE: 'path', ...closerLookEnv },
          extraRead: [...closerLookFiles],
          workspaceDir: job.workspaceDir,
          ...(job.controlDir ? { controlDir: job.controlDir } : {}),
          webUrl: webUrl!,
          ...(apiUrl !== undefined ? { apiUrl } : {}),
          proxy: targetProxy,
          ...(opts.jobTmpRoot ? { tmpRoot: opts.jobTmpRoot } : {}),
        })) as { snapshot: string };
        // The worker cut it after its own scrubbing. Any cut must come after one: half a credential would escape it.
        return { ...value, snapshot: String(value.snapshot).slice(0, MAX_SNAPSHOT_CHARS), actor: signInAs.name };
      } catch (error) {
        return { __toolError: error instanceof Error ? error.message : String(error) };
      }
    }
    const actor = resolveActorEnv(profile);
    const secrets = [...actor.secrets, ...(targetProxy?.authToken ? [targetProxy.authToken] : [])];
    const workerEnv = buildRunnerEnv(job.workspaceDir, root, {
      ...(webUrl !== undefined ? { WEB_URL: webUrl } : {}),
      ...(apiUrl !== undefined ? { API_URL: apiUrl } : {}),
      ARIA_INPUT: input,
      ARIA_ROUTE_STYLE: profile.project === 'tokenmart' ? 'hash' : 'path',
      ...closerLookEnv,
      // A project's guest snapshot signs nobody in, so its worker gets no credentials.
      ...(profile.project === 'tokenmart' ? actor.env : {}),
      ...(targetProxy?.env ?? {}),
    });
    if (webUrl === undefined) delete workerEnv.WEB_URL;
    if (apiUrl === undefined) delete workerEnv.API_URL;
    // The worker imports the runner's page helpers and Playwright from the
    // repository, so it gets the same jail as a spec run plus its own files.
    const jail = runnerJailSpec(job.workspaceDir, root, workerEnv, {
      controlDir: job.controlDir,
      extraRead: [worker, ...CAPTURE_WORKER_FILES, ...closerLookFiles].filter((file) => fs.existsSync(file)),
      profile,
    });
    const res = await runSandboxedCommand(backend, jail, process.execPath, [worker], workerEnv, { timeoutMs: 120_000 });
    const stdout = scrubSecrets(res.stdout, secrets);
    const stderr = scrubSecrets(res.stderr, secrets);
    let parsed: any;
    try {
      parsed = JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}');
    } catch {
      return { __toolError: (stderr || stdout || 'aria worker failed').slice(-1500) };
    }
    return parsed.ok ? scrubSecretsDeep(parsed.value, secrets) : { __toolError: scrubSecrets(parsed.error ?? 'aria snapshot failed', secrets) };
  } finally {
    await targetProxy?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

export type ProjectPageTextEntry =
  | { finalUrl: string; text: string; testIds: string[] }
  | { error: string };

/**
 * Project-safe guest page text for Stage 4 testability: each route is opened
 * in the runner jail by the aria worker as a guest (path routes for project
 * profiles, never TokenMart's `/#/` rewrite or runner page-text CLI), with the
 * same target egress check, authenticated proxy and secret scrubbing.
 */
export async function collectProjectPageTexts(
  profile: TargetProfile,
  opts: {
    workspaceDir: string;
    controlDir?: string;
    allowRemoteTarget?: boolean;
    routes: string[];
    webUrl?: string;
    apiUrl?: string;
  },
): Promise<Record<string, ProjectPageTextEntry>> {
  const out: Record<string, ProjectPageTextEntry> = {};
  if (opts.routes.length === 0) return out;
  const worker = path.join(ROOT, 'v2', 'broker', 'aria-worker.ts');
  for (const route of opts.routes) {
    try {
      const result = await runAriaWorker(
        {
          jobId: 'stage4-page-text',
          role: 'testability-judge',
          allowedTools: ['aria_snapshot'],
          workspaceDir: opts.workspaceDir,
          ...(opts.controlDir ? { controlDir: opts.controlDir } : {}),
          ...(opts.webUrl !== undefined ? { webUrl: opts.webUrl } : {}),
          ...(opts.apiUrl !== undefined ? { apiUrl: opts.apiUrl } : {}),
          ...(opts.allowRemoteTarget === undefined ? {} : { allowRemoteTarget: opts.allowRemoteTarget }),
          profile,
        },
        worker,
        JSON.stringify({ as: 'guest', route, collect_text: true }),
      );
      if (result && typeof result === 'object' && '__toolError' in result) {
        out[route] = { error: String((result as { __toolError?: unknown }).__toolError ?? 'aria worker failed').slice(0, 300) };
        continue;
      }
      const value = (result ?? {}) as { final_url?: unknown; text?: unknown; testids?: unknown };
      out[route] = {
        finalUrl: typeof value.final_url === 'string' ? value.final_url : route,
        text: typeof value.text === 'string' ? value.text : '',
        testIds: Array.isArray(value.testids) ? value.testids.filter((id): id is string => typeof id === 'string') : [],
      };
    } catch (error) {
      out[route] = { error: (error instanceof Error ? error.message : String(error)).slice(0, 300) };
    }
  }
  return out;
}
