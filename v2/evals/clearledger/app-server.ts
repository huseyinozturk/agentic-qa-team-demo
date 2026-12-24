// One isolated ClearLedger server (bench-only): its own port, data folder and
// session secret, so no result depends on an earlier run. A server that does not
// start is an `infra_error`, never a finding about the application.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { InfraError } from '../../orchestrator/infra-error.ts';

const HEALTH_PATH = '/api/health';
const MAX_LOG_CHARS = 1024 * 1024;

export type AppServer = {
  url: string;
  pid: number;
  dataDir: string;
  /** Everything the server printed so far. */
  logs: () => string;
  /** How the server ended, or null while it runs. */
  ended: () => string | null;
  /** SIGTERM, then SIGKILL after the grace time; then the data folder goes away. */
  stop: () => Promise<void>;
};

export type AppServerOptions = {
  /** The application to run: an isolated copy of `demo-app/`. */
  appDir: string;
  /** Parent of the data folder; default: the system's temporary folder. */
  dataRoot?: string;
  startTimeoutMs?: number;
  graceMs?: number;
};

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// A signal or process.exit() skips every `finally`: what still runs is stopped then.
const live = new Map<ChildProcess, string>();
function stopLive(): void {
  for (const [child, dataDir] of live) {
    child.kill('SIGKILL');
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

export async function startAppServer(opts: AppServerOptions): Promise<AppServer> {
  const deadline = Date.now() + (opts.startTimeoutMs ?? 15_000);
  const dataDir = fs.mkdtempSync(path.join(opts.dataRoot ?? os.tmpdir(), 'cl-data-'));
  const child = spawn(process.execPath, [path.join(opts.appDir, 'server.ts')], {
    cwd: opts.appDir,
    // Nothing of the host's environment: no credential and no DATA_DIR of a local ClearLedger.
    env: { PORT: '0', HOST: '127.0.0.1', DATA_DIR: dataDir, SESSION_SECRET: crypto.randomBytes(32).toString('hex') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (live.size === 0) process.prependListener('exit', stopLive);
  live.set(child, dataDir);

  let logs = '';
  let ended: string | null = null;
  const closed = new Promise<void>((resolve) => {
    child.once('error', (error) => {
      ended ??= `could not run: ${error.message}`;
      if (child.pid === undefined) resolve();
    });
    child.once('exit', (code, signal) => {
      ended ??= signal ? `ended by ${signal}` : `exited with ${code}`;
      resolve();
    });
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      logs = (logs + chunk).slice(-MAX_LOG_CHARS);
    });
  }

  let stopping: Promise<void> | null = null;
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      try {
        if (ended === null) {
          child.kill('SIGTERM');
          const timer = setTimeout(() => child.kill('SIGKILL'), opts.graceMs ?? 3_000);
          await closed;
          clearTimeout(timer);
        }
      } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
        if (live.delete(child) && live.size === 0) process.off('exit', stopLive);
      }
    })();
    return stopping;
  };

  const failStart = async (why: string): Promise<never> => {
    await stop();
    const tail = logs.trim().slice(-400);
    throw new InfraError({ code: 'server_start', message: `ClearLedger did not start: ${why}${tail ? `: ${tail}` : ''}` });
  };

  let url: string | null = null;
  let lastProblem = 'it did not print its address in time';
  while (Date.now() < deadline) {
    if (ended !== null) return failStart(ended);
    url ??= /ClearLedger listening on (http:\/\/127\.0\.0\.1:[1-9]\d*)/.exec(logs)?.[1] ?? null;
    if (url !== null) {
      try {
        const response = await fetch(`${url}${HEALTH_PATH}`, { signal: AbortSignal.timeout(2_000) });
        await response.body?.cancel();
        if (response.status === 200) {
          return { url, pid: child.pid!, dataDir, logs: () => logs, ended: () => ended, stop };
        }
        lastProblem = `${HEALTH_PATH} answered HTTP ${response.status}`;
      } catch (error) {
        lastProblem = `${HEALTH_PATH} failed: ${errorText(error)}`;
      }
    }
    await pause(20);
  }
  return failStart(lastProblem);
}
