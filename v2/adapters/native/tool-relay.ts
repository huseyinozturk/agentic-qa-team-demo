// Orchestrator side of the sandboxed native tool worker ("brain outside,
// hands inside"). Starts the worker inside the selected kernel jail, exchanges
// bounded line-delimited JSON frames over stdio, and exposes typed tool
// definitions for the native provider drivers.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChildProcess } from 'node:child_process';
import { ROOT } from '../../../control/lib.ts';
import { PROTECTED_WEB_HARNESS_FILES, assertNoWorkspaceSymlinkEscape } from '../sandbox.ts';
import {
  sandboxSettled,
  stopSandboxChild,
  trackSandboxChild,
  type SandboxBackend,
  type JailSpec,
} from '../sandbox-backend.ts';
import { cleanSubscriptionEnv, type JobRequest } from '../types.ts';
import { resolveShardReadScope, resolveShardWriteScope } from '../../roles.ts';
import { jobToolDefinitions, TOOL_DEFINITIONS } from '../../broker/tools.ts';
import type { NativeToolDefinition } from './driver.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const NATIVE_TOOL_WORKER_SCRIPT = path.join(HERE, '..', 'native-tool-worker.ts');

export type ToolWorkerConfig = {
  role: string;
  jobId: string;
  workspaceDir: string;
  readSubpaths: string[];
  readLiterals: string[];
  writeSubpaths: string[];
  writeLiterals: string[];
  allowWrite: boolean;
  allowEdit: boolean;
  protectedFiles: string[];
  mcpTools: string[];
  brokerUrl?: string;
  brokerToken?: string;
  maxReadBytes?: number;
  maxFrameBytes?: number;
  maxMcpBytes?: number;
};

export function workerAllowsWrite(role: JobRequest['role']): boolean {
  if (role.id === 'repair-proposer') return false;
  return role.tools.includes('Write') || role.tools.includes('Edit');
}

export function workerAllowsEdit(role: JobRequest['role']): boolean {
  if (role.id === 'repair-proposer') return false;
  return role.tools.includes('Edit');
}

function ensureWorkspaceDir(workspaceDir: string, dir: string): void {
  if (fs.existsSync(dir)) return;
  const root = fs.realpathSync(workspaceDir);
  let existing = path.dirname(dir);
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) existing = path.dirname(existing);
  const real = fs.realpathSync(existing);
  if (real !== root && !real.startsWith(`${root}${path.sep}`)) return;
  fs.mkdirSync(dir, { recursive: true });
}

export function buildToolWorkerConfig(
  req: JobRequest,
  scope: { readSubpaths: string[]; readLiterals: string[]; writeSubpaths: string[]; writeLiterals: string[] },
  broker?: { url: string; token: string } | null,
): ToolWorkerConfig {
  const allowWrite = workerAllowsWrite(req.role);
  const allowEdit = workerAllowsEdit(req.role);
  return {
    role: req.role.id,
    jobId: req.jobId,
    workspaceDir: req.workspaceDir,
    readSubpaths: scope.readSubpaths,
    readLiterals: scope.readLiterals,
    writeSubpaths: allowWrite ? scope.writeSubpaths : [],
    writeLiterals: allowWrite ? scope.writeLiterals : [],
    allowWrite,
    allowEdit,
    protectedFiles: [...PROTECTED_WEB_HARNESS_FILES, ...(fs.existsSync(path.join(req.workspaceDir, 'e2e', 'web', 'playwright.config.mjs')) ? ['e2e/web/playwright.config.mjs'] : [])],
    mcpTools: req.role.mcp_tools,
    ...(broker ? { brokerUrl: broker.url, brokerToken: broker.token } : {}),
  };
}

/** With a job, its broker tools are described for that job's target profile, as the broker's own tools/list does. */
export function buildNativeToolDefinitions(
  role: JobRequest['role'],
  job?: Pick<JobRequest, 'workspaceDir' | 'controlDir'>,
): NativeToolDefinition[] {
  const tools: NativeToolDefinition[] = [
    {
      name: 'read_file',
      description:
        "Read one workspace file declared in this role's reads scope. The path is workspace-relative and symlink escapes are refused.",
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['path'],
        properties: {
          path: { type: 'string', description: 'Workspace-relative file path, e.g. inputs/docs/prd.md' },
        },
      },
    },
  ];
  if (workerAllowsWrite(role)) {
    tools.push({
      name: 'write_file',
      description: "Write one file inside this role's declared writes scope. Paths outside the scope and protected harness files are refused.",
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'content'],
        properties: {
          path: { type: 'string', description: 'Workspace-relative write path inside the writes scope' },
          content: { type: 'string', description: 'Full UTF-8 file content' },
        },
      },
    });
  }
  if (workerAllowsEdit(role)) {
    tools.push({
      name: 'edit_file',
      description: "Replace a string in one file inside this role's declared writes scope.",
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'old_string', 'new_string'],
        properties: {
          path: { type: 'string', description: 'Workspace-relative write path inside the writes scope' },
          old_string: { type: 'string', description: 'Exact existing text to replace' },
          new_string: { type: 'string', description: 'Replacement text' },
          replace_all: { type: 'boolean', description: 'Replace every occurrence when true' },
        },
      },
    });
  }
  const brokerTools = job ? jobToolDefinitions(job) : TOOL_DEFINITIONS;
  for (const name of role.mcp_tools) {
    const definition = brokerTools.find((entry) => entry.name === name);
    tools.push({
      name,
      description: definition?.description ?? `Call the qa-bench broker MCP tool ${name}.`,
      inputSchema: (definition?.inputSchema as Record<string, unknown> | undefined) ?? { type: 'object' },
    });
  }
  return tools;
}

export type ToolWorkerScope = {
  readSubpaths: string[];
  readLiterals: string[];
  writeSubpaths: string[];
  writeLiterals: string[];
};

export function resolveToolWorkerScope(
  req: JobRequest,
): ToolWorkerScope {
  const readScope = resolveShardReadScope(req.workspaceDir, req.role, {
    area: req.area,
    scope: req.area === 'triage' ? 'triage' : 'area',
    date: req.date,
  });
  const writeScope = resolveShardWriteScope(req.workspaceDir, req.role, { area: req.area, date: req.date });
  return {
    readSubpaths: readScope.readSubpaths,
    readLiterals: readScope.readLiterals,
    writeSubpaths: writeScope.writeSubpaths,
    writeLiterals: writeScope.writeLiterals,
  };
}

export type SandboxedToolWorker = {
  readonly pid: number | undefined;
  call(method: 'read_file' | 'write_file' | 'edit_file' | 'mcp_call', params: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  close(): Promise<void>;
};

export type ToolWorkerStartOptions = {
  req: JobRequest;
  backend: SandboxBackend;
  jobTmpDir: string;
  broker?: { url: string; token: string; port: number } | null;
  startupTimeoutMs?: number;
};

function boundedStderr(chunk: string, current: string): string {
  const next = current + chunk;
  return next.length > 64 * 1024 ? next.slice(next.length - 64 * 1024) : next;
}

export async function startSandboxedToolWorker(opts: ToolWorkerStartOptions): Promise<SandboxedToolWorker> {
  const { req, backend, jobTmpDir } = opts;
  const scope = resolveToolWorkerScope(req);
  const allowWrite = workerAllowsWrite(req.role);
  for (const dir of [
    ...(allowWrite ? scope.writeSubpaths : []),
    ...(allowWrite ? scope.writeLiterals.map((file) => path.dirname(file)) : []),
    path.dirname(path.join(req.workspaceDir, req.outputPath)),
  ]) {
    ensureWorkspaceDir(req.workspaceDir, dir);
  }
  const workerHomeDir = path.join(jobTmpDir, 'worker-home');
  fs.mkdirSync(workerHomeDir, { recursive: true });
  const workerScript = fs.realpathSync(NATIVE_TOOL_WORKER_SCRIPT);
  const extraReads = [workerScript, path.join(ROOT, 'package.json')].filter((file) => fs.existsSync(file));
  assertNoWorkspaceSymlinkEscape(req.workspaceDir, [...scope.readSubpaths, ...scope.readLiterals, ...scope.writeSubpaths, ...scope.writeLiterals]);

  const config = buildToolWorkerConfig(
    req,
    scope,
    opts.broker ? { url: opts.broker.url, token: opts.broker.token } : null,
  );
  const jail: JailSpec = {
    kind: 'agent',
    workspaceDir: req.workspaceDir,
    controlDir: req.controlDir,
    jobTmpDir,
    opencodeHomeDir: workerHomeDir,
    allowNodeModulesAndPlaywright: false,
    repoRoot: ROOT,
    readSubpaths: scope.readSubpaths,
    readLiterals: scope.readLiterals,
    extraReadSubpaths: extraReads,
    writeSubpaths: allowWrite ? scope.writeSubpaths : [],
    writeLiterals: allowWrite ? scope.writeLiterals : [],
    networkMode: opts.broker ? 'loopback' : 'none',
    allowedLoopbackPorts: opts.broker ? [opts.broker.port] : [],
    exactLoopbackPorts: true,
    egressProxy: null,
    cwd: req.workspaceDir,
  };
  const env = cleanSubscriptionEnv(process.env, {
    QA_ROLE: req.role.id,
    QA_V2_JOB: req.jobId,
    QA_TOOL_WORKER_CONFIG: JSON.stringify(config),
    TMPDIR: jobTmpDir,
    TEMP: jobTmpDir,
    TMP: jobTmpDir,
    HOME: jobTmpDir,
  });

  const child: ChildProcess = backend.spawn(jail, process.execPath, [workerScript], env, ['pipe', 'pipe', 'pipe']);
  trackSandboxChild(child);
  // A worker that exits while a frame is being written makes stdin emit EPIPE.
  // Without a listener that 'error' event is unhandled and would crash the
  // orchestrator; the pending calls are rejected instead.
  const streamError = (label: string) => (error: Error): void => {
    rejectAll(new Error(`tool worker ${label} failed: ${error.message}`));
  };
  let closed = false;
  let closing: Promise<void> | null = null;
  let stderr = '';
  let stdoutBuffer = '';
  let nextId = 1;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  const MAX_LINE_BYTES = 12 * 1024 * 1024;

  const rejectAll = (error: Error): void => {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };
  child.stdin?.on('error', streamError('stdin'));
  child.stdout?.on('error', streamError('stdout'));
  child.stderr?.on('error', streamError('stderr'));

  const closeWorker = async (): Promise<void> => {
    if (closing) return closing;
    closing = (async () => {
      if (closed) return;
      closed = true;
      rejectAll(new Error('tool worker closed'));
      try {
        child.stdin?.end();
      } catch {
        // already ended
      }
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve();
          return;
        }
        let done = false;
        const finish = (): void => {
          if (done) return;
          done = true;
          clearTimeout(grace);
          resolve();
        };
        child.once('close', finish);
        const grace = setTimeout(finish, 500);
        grace.unref();
      });
      stopSandboxChild(child, 'SIGTERM');
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      if (child.exitCode === null && child.signalCode === null) stopSandboxChild(child, 'SIGKILL');
      await sandboxSettled(child);
    })();
    return closing;
  };

  try {
    await new Promise<void>((resolve, reject) => {
      let ready = false;
      let settled = false;
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      const startupTimeout = opts.startupTimeoutMs ?? 30_000;
      const timer = setTimeout(() => finish(new Error('tool worker did not become ready in time')), startupTimeout);
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        stderr = boundedStderr(chunk, stderr);
      });
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        stdoutBuffer += chunk;
        if (Buffer.byteLength(stdoutBuffer, 'utf8') > MAX_LINE_BYTES) {
          rejectAll(new Error('tool worker output exceeded the maximum frame size'));
          void closeWorker();
          finish(new Error('tool worker output exceeded the maximum frame size'));
          ready = true;
          return;
        }
        while (true) {
          const newline = stdoutBuffer.indexOf('\n');
          if (newline < 0) break;
          const line = stdoutBuffer.slice(0, newline).trim();
          stdoutBuffer = stdoutBuffer.slice(newline + 1);
          if (!line) continue;
          let message: Record<string, unknown>;
          try {
            message = JSON.parse(line) as Record<string, unknown>;
          } catch {
            if (!ready) {
              finish(new Error(`tool worker wrote an invalid frame: ${line.slice(0, 120)}`));
            }
            continue;
          }
          if (!ready) {
            if (message.type === 'ready' && message.envSafe === true) {
              ready = true;
              finish();
            } else if (message.type === 'ready') {
              finish(new Error('tool worker environment is not safe'));
            }
            continue;
          }
          const id = typeof message.id === 'number' ? message.id : Number(message.id);
          const entry = Number.isInteger(id) ? pending.get(id) : undefined;
          if (!entry) continue;
          pending.delete(id);
          clearTimeout(entry.timer);
          if (message.ok === true) entry.resolve(message.result);
          else entry.reject(new Error(typeof message.error === 'string' ? message.error : 'tool worker call failed'));
        }
      });
      child.once('error', (error) => finish(error));
      child.once('close', (code, signal) => {
        const detail = stderr.trim().split('\n').slice(-3).join(' | ');
        const error = new Error(`tool worker exited (code ${code ?? 'null'}, signal ${signal ?? 'null'})${detail ? `: ${detail}` : ''}`);
        rejectAll(error);
        if (!ready) finish(error);
      });
    });
  } catch (error) {
    await closeWorker();
    throw error;
  }

  return {
    pid: child.pid,
    call(method, params, timeoutMs = 120_000) {
      if (closed) return Promise.reject(new Error('tool worker is closed'));
      const id = nextId++;
      const line = `${JSON.stringify({ id, method, params })}\n`;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`tool worker call ${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref();
        pending.set(id, { resolve, reject, timer });
        try {
          child.stdin?.write(line, (error) => {
            if (error) {
              const entry = pending.get(id);
              if (entry) {
                pending.delete(id);
                clearTimeout(entry.timer);
                entry.reject(error);
              }
            }
          });
        } catch (error) {
          pending.delete(id);
          clearTimeout(timer);
          reject(error as Error);
        }
      });
    },
    close: closeWorker,
  };
}
