import path from 'node:path';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { buildRunnerSandboxProfile, isSandboxExecAvailable } from '../adapters/sandbox.ts';
import { buildRunnerEnv, type BrokerJob } from './tools.ts';

export type AriaWorkerOptions = {
  jobTmpRoot?: string;
  webUrl?: string;
  apiUrl?: string;
};

function runAsyncProcess(
  command: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<{ status: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: opts.cwd, env: opts.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, opts.timeoutMs);
    child.once('error', (err) => {
      clearTimeout(timer);
      resolve({ status: null, stdout, stderr: `${stderr}\n${err.message}`.trim(), timedOut });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr, timedOut });
    });
  });
}

export async function runAriaWorker(
  job: BrokerJob,
  worker: string,
  input: string,
  opts: AriaWorkerOptions = {},
): Promise<unknown> {
  if (!isSandboxExecAvailable()) {
    return { __toolError: 'runner jail requires macOS sandbox-exec (Linux backend is planned for Day 9)' };
  }
  const root = fs.mkdtempSync(path.join(opts.jobTmpRoot ?? os.tmpdir(), 'qa-broker-aria-'));
  try {
    const profile = path.join(root, 'runner.sb');
    fs.writeFileSync(
      profile,
      buildRunnerSandboxProfile({
        workspaceDir: job.workspaceDir,
        jobTmpDir: root,
        controlDir: job.controlDir,
        extraReadSubpaths: [worker],
      }),
    );
    const command = ['/usr/bin/sandbox-exec', '-f', profile, process.execPath, worker];
    const webUrl = opts.webUrl ?? job.webUrl;
    const apiUrl = opts.apiUrl ?? job.apiUrl;
    const res = await runAsyncProcess(command[0], command.slice(1), {
      cwd: job.workspaceDir,
      env: buildRunnerEnv(job.workspaceDir, root, {
        WEB_URL: webUrl,
        API_URL: apiUrl,
        ARIA_INPUT: input,
      }),
      timeoutMs: 120_000,
    });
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
