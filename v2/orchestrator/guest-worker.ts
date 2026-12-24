// Guest captures, host side (real): run one jailed browser worker that signs
// nobody in, and return what it printed. Used by the discovery crawl and by the
// route profile; the counterpart for an actor is `runSignedInWorker` in
// v2/orchestrator/capture-session.ts.
//
// The worker runs in the runner jail with a private 0700 folder as its HOME and
// temporary folder, and can write nowhere else. The folder is removed whatever
// happens. The value the worker returns is not trusted: the caller checks and
// cleans it.
import fs from 'node:fs';
import os from 'node:os';
import { runSandboxedCommand, selectSandboxBackend } from '../adapters/sandbox-backend.ts';
import { buildRunnerEnv, runnerJailSpec } from '../broker/tools.ts';
import type { TargetProfile } from '../profile.ts';
import { cleanPageText } from '../visual-page-text.ts';
import { scrubSecrets } from './actor-env.ts';
import { CAPTURE_WORKER_FILES, createSessionDir } from './capture-session.ts';
import type { ActiveTargetProxy } from './target-egress.ts';

const MAX_ERROR_CHARS = 800;

export type GuestWorkerOptions = {
  /** What runs, for error messages: `the crawl failed`. */
  what: string;
  profile: TargetProfile;
  /** Absolute path of the worker. Its last output line is `{ok: true, value}` or `{ok: false, error}`. */
  worker: string;
  /** Further repository files the worker imports. */
  extraRead?: string[];
  workerEnv: Record<string, string>;
  workspaceDir: string;
  controlDir: string;
  /** Base URLs that `assertTargetEgress` accepted. */
  webUrl: string;
  apiUrl?: string;
  /** The run's egress proxy for a remote target; the caller closes it. */
  proxy: ActiveTargetProxy | null;
  timeoutMs: number;
  /** Parent of the private folder; defaults to the system's temporary folder. */
  tmpRoot?: string;
};

/** Run one guest worker in the runner jail and return its raw value; the message of an error is safe to show. */
export async function runGuestWorker(opts: GuestWorkerOptions): Promise<unknown> {
  const { what, proxy, workspaceDir, controlDir, timeoutMs } = opts;
  let backend: ReturnType<typeof selectSandboxBackend>;
  try {
    backend = selectSandboxBackend();
  } catch (error) {
    throw new Error(`the ${what} needs the runner jail: ${error instanceof Error ? error.message : String(error)}`);
  }
  const jobDir = createSessionDir(opts.tmpRoot ?? os.tmpdir(), [workspaceDir, controlDir]);
  try {
    const env = buildRunnerEnv(workspaceDir, jobDir, {
      ...opts.workerEnv,
      WEB_URL: opts.webUrl,
      API_URL: opts.apiUrl ?? null,
      ...(proxy?.env ?? {}),
    });
    const jail = runnerJailSpec(workspaceDir, jobDir, env, {
      controlDir,
      extraRead: [opts.worker, ...CAPTURE_WORKER_FILES, ...(opts.extraRead ?? [])],
      readOnlyWorkspace: true,
      profile: opts.profile,
    });
    const res = await runSandboxedCommand(backend, jail, process.execPath, [opts.worker], env, { timeoutMs });
    if (res.timedOut) throw new Error(`the ${what} did not end within ${timeoutMs} ms`);
    // The proxy token goes first: half a token would no longer be recognized.
    const [stdout, stderr] = [res.stdout, res.stderr].map((output) => scrubSecrets(output, proxy ? [proxy.authToken] : []));
    let line: unknown;
    try {
      line = JSON.parse(stdout.trim().split('\n').at(-1) ?? '');
    } catch {
      // Unreadable output of the worker may hold page text that nobody cleaned, so only the error stream is quoted.
      throw new Error(`the ${what} worker failed: ${cleanPageText(stderr || 'no output').slice(-MAX_ERROR_CHARS)}`);
    }
    if (!line || typeof line !== 'object' || (line as { ok?: unknown }).ok !== true) {
      const reason = line && typeof line === 'object' ? String((line as { error?: unknown }).error ?? 'unknown error') : 'malformed worker output';
      throw new Error(`the ${what} failed: ${cleanPageText(reason).slice(0, MAX_ERROR_CHARS)}`);
    }
    return (line as { value?: unknown }).value;
  } finally {
    fs.rmSync(jobDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
