import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { runSandboxedCommand, selectSandboxBackend } from '../adapters/sandbox-backend.ts';
import { buildRunnerEnv, runnerJailSpec, type BrokerJob } from './tools.ts';

export type AriaWorkerOptions = {
  jobTmpRoot?: string;
  webUrl?: string;
  apiUrl?: string;
};

export async function runAriaWorker(
  job: BrokerJob,
  worker: string,
  input: string,
  opts: AriaWorkerOptions = {},
): Promise<unknown> {
  const root = fs.mkdtempSync(path.join(opts.jobTmpRoot ?? os.tmpdir(), 'qa-broker-aria-'));
  try {
    let backend;
    try {
      backend = selectSandboxBackend();
    } catch (error) {
      return { __toolError: error instanceof Error ? error.message : String(error) };
    }
    const workerEnv = buildRunnerEnv(job.workspaceDir, root, {
      WEB_URL: opts.webUrl ?? job.webUrl,
      API_URL: opts.apiUrl ?? job.apiUrl,
      ARIA_INPUT: input,
    });
    // The worker imports the runner's page helpers and Playwright from the
    // repository, so it gets the same jail as a spec run plus its own file.
    const jail = runnerJailSpec(job.workspaceDir, root, workerEnv, {
      controlDir: job.controlDir,
      extraRead: [worker],
    });
    const res = await runSandboxedCommand(backend, jail, process.execPath, [worker], workerEnv, { timeoutMs: 120_000 });
    let parsed: any;
    try {
      parsed = JSON.parse(res.stdout.trim().split('\n').at(-1) ?? '{}');
    } catch {
      return { __toolError: (res.stderr || res.stdout || 'aria worker failed').slice(-1500) };
    }
    return parsed.ok ? parsed.value : { __toolError: parsed.error ?? 'aria snapshot failed' };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
