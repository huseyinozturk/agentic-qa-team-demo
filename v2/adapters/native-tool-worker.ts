// Sandboxed native tool worker ("hands inside").
//
// This process runs inside the existing kernel jail (Seatbelt on macOS,
// bwrap-container on Linux) with the role's exact reads/writes scope, a clean
// environment (zero QA_KEY_* and zero *_API_KEY variables), and no network
// access beyond the job's loopback qa-bench MCP broker. It speaks line-
// delimited JSON over stdio with the orchestrator and enforces every scope
// check again on its side (defense in depth with the kernel jail).
//
// This file intentionally imports only Node built-ins so it can run from a
// single extra read-only mount without exposing the repository.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

type WorkerConfig = {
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

type WorkerRequest = {
  id?: unknown;
  method?: unknown;
  params?: unknown;
};

const DEFAULT_MAX_READ_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_FRAME_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_MCP_BYTES = 4 * 1024 * 1024;
const SECRET_ENV_RE = /^(?:QA_KEY_|QA_ACTOR_|QA_TEST_CRED_)|_API_KEY$/i;

function failStart(message: string): never {
  process.stderr.write(`native-tool-worker: ${message}\n`);
  process.exit(1);
}

const secretEnvKeys = Object.keys(process.env).filter((key) => SECRET_ENV_RE.test(key));
if (secretEnvKeys.length > 0) {
  failStart(`refusing to start with API key environment variables present (${secretEnvKeys.length})`);
}

let config: WorkerConfig;
try {
  const raw = process.env.QA_TOOL_WORKER_CONFIG;
  if (!raw) failStart('QA_TOOL_WORKER_CONFIG is missing');
  const parsed = JSON.parse(raw) as Partial<WorkerConfig>;
  if (!parsed || typeof parsed.workspaceDir !== 'string' || typeof parsed.role !== 'string') {
    failStart('QA_TOOL_WORKER_CONFIG is invalid');
  }
  config = {
    role: parsed.role!,
    jobId: String(parsed.jobId ?? ''),
    workspaceDir: parsed.workspaceDir!,
    readSubpaths: Array.isArray(parsed.readSubpaths) ? parsed.readSubpaths.filter((v): v is string => typeof v === 'string') : [],
    readLiterals: Array.isArray(parsed.readLiterals) ? parsed.readLiterals.filter((v): v is string => typeof v === 'string') : [],
    writeSubpaths: Array.isArray(parsed.writeSubpaths) ? parsed.writeSubpaths.filter((v): v is string => typeof v === 'string') : [],
    writeLiterals: Array.isArray(parsed.writeLiterals) ? parsed.writeLiterals.filter((v): v is string => typeof v === 'string') : [],
    allowWrite: parsed.allowWrite === true,
    allowEdit: parsed.allowEdit === true,
    protectedFiles: Array.isArray(parsed.protectedFiles) ? parsed.protectedFiles.filter((v): v is string => typeof v === 'string') : [],
    mcpTools: Array.isArray(parsed.mcpTools) ? parsed.mcpTools.filter((v): v is string => typeof v === 'string') : [],
    brokerUrl: typeof parsed.brokerUrl === 'string' ? parsed.brokerUrl : undefined,
    brokerToken: typeof parsed.brokerToken === 'string' ? parsed.brokerToken : undefined,
    maxReadBytes: typeof parsed.maxReadBytes === 'number' && parsed.maxReadBytes > 0 ? parsed.maxReadBytes : DEFAULT_MAX_READ_BYTES,
    maxFrameBytes: typeof parsed.maxFrameBytes === 'number' && parsed.maxFrameBytes > 0 ? parsed.maxFrameBytes : DEFAULT_MAX_FRAME_BYTES,
    maxMcpBytes: typeof parsed.maxMcpBytes === 'number' && parsed.maxMcpBytes > 0 ? parsed.maxMcpBytes : DEFAULT_MAX_MCP_BYTES,
  };
} catch (error) {
  failStart(`invalid worker configuration: ${(error as Error).message}`);
}

let workspaceReal: string;
try {
  workspaceReal = fs.realpathSync(config.workspaceDir);
} catch (error) {
  failStart(`workspace directory is unavailable: ${(error as Error).message}`);
}

function canonicalScope(value: string): string {
  const resolved = path.resolve(value);
  try {
    return fs.realpathSync(resolved);
  } catch {
    // A write literal that does not exist yet: resolve its existing parent.
    const parent = path.dirname(resolved);
    try {
      return path.join(fs.realpathSync(parent), path.basename(resolved));
    } catch {
      return resolved;
    }
  }
}

const readSubpaths = config.readSubpaths.map(canonicalScope);
const readLiterals = config.readLiterals.map(canonicalScope);
const writeSubpaths = config.writeSubpaths.map(canonicalScope);
const writeLiterals = config.writeLiterals.map(canonicalScope);
const protectedFiles = new Set(config.protectedFiles.map((rel) => rel.replaceAll('\\', '/').replace(/^\.\/+/, '')));
const mcpTools = new Set(config.mcpTools);

function isInside(root: string, target: string): boolean {
  return target === root || target.startsWith(`${root}${path.sep}`);
}

function normalizeRelative(input: unknown): string {
  if (typeof input !== 'string' || input.length === 0 || input.trim() !== input || input.includes('\0')) {
    throw new Error('path must be a non-empty workspace-relative string');
  }
  const slashPath = input.replaceAll('\\', '/');
  if (slashPath.startsWith('/') || /^[A-Za-z]:/.test(slashPath)) throw new Error('absolute paths are refused');
  const segments = slashPath.split('/');
  if (segments.some((segment) => segment === '..')) throw new Error('path traversal ("..") is refused');
  const normalized = path.posix.normalize(slashPath).replace(/^\.\/+/, '');
  if (normalized === '' || normalized === '.' || normalized.startsWith('../') || normalized === '..') {
    throw new Error('path must name a file inside the workspace');
  }
  return normalized;
}

function walkNoSymlinks(relative: string, mode: 'read' | 'write'): { lexical: string; exists: boolean } {
  const segments = relative.split('/');
  let current = workspaceReal;
  let exists = true;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        exists = false;
        // Remaining segments cannot exist either; check none is a symlink later.
        break;
      }
      if (code === 'EPERM' || code === 'EACCES') {
        throw new Error(
          `${mode} refused: ${relative} is outside the role's declared ${mode === 'read' ? 'reads' : 'writes'} scope or blocked by the sandbox`,
        );
      }
      throw error;
    }
    if (stat.isSymbolicLink()) throw new Error(`refusing symlink in path segment: ${segment}`);
  }
  if (!isInside(workspaceReal, current)) throw new Error('path escapes the workspace');
  if (exists) {
    const real = fs.realpathSync(current);
    if (!isInside(workspaceReal, real)) throw new Error('path escapes the workspace through a link');
    return { lexical: real, exists: true };
  }
  return { lexical: current, exists: false };
}

function allowedRead(realPath: string): boolean {
  if (readLiterals.includes(realPath)) return true;
  return readSubpaths.some((root) => isInside(root, realPath));
}

function allowedWrite(realPath: string): boolean {
  if (writeLiterals.includes(realPath)) return true;
  return writeSubpaths.some((root) => isInside(root, realPath));
}

function readFileTool(params: Record<string, unknown>): Record<string, unknown> {
  const relative = normalizeRelative(params.path);
  const walked = walkNoSymlinks(relative, 'read');
  const candidate = walked.exists ? walked.lexical : path.resolve(workspaceReal, ...relative.split('/'));
  if (!allowedRead(candidate)) throw new Error(`read refused: ${relative} is outside the role's declared reads scope`);
  if (!walked.exists) throw new Error(`file does not exist: ${relative}`);
  const real = walked.lexical;
  const stat = fs.lstatSync(real);
  if (!stat.isFile()) throw new Error(`read refused: ${relative} is not a regular file`);
  if (stat.size > (config.maxReadBytes ?? DEFAULT_MAX_READ_BYTES)) {
    throw new Error(`read refused: ${relative} exceeds ${config.maxReadBytes ?? DEFAULT_MAX_READ_BYTES} bytes`);
  }
  const content = fs.readFileSync(real, 'utf8');
  return { path: relative, content };
}

function prepareWriteTarget(relative: string): string {
  if (!config.allowWrite) throw new Error(`write refused: role ${config.role} has no Write/Edit tool`);
  if (protectedFiles.has(relative)) throw new Error(`write refused: ${relative} is a protected harness file`);
  const walked = walkNoSymlinks(relative, 'write');
  let target = walked.lexical;
  if (!walked.exists) {
    // Resolve the parent through realpath after ensuring it exists; only a
    // declared write folder can create missing directories inside itself.
    const parentRel = path.posix.dirname(relative);
    const parentAbs = path.resolve(workspaceReal, parentRel === '.' ? '' : parentRel);
    let parentReal: string;
    try {
      parentReal = fs.realpathSync(parentAbs);
    } catch {
      const insideWritableSubpath = writeSubpaths.some((root) => isInside(root, parentAbs) && parentAbs !== root);
      if (!insideWritableSubpath) throw new Error(`write refused: parent directory does not exist for ${relative}`);
      fs.mkdirSync(parentAbs, { recursive: true });
      parentReal = fs.realpathSync(parentAbs);
    }
    if (!isInside(workspaceReal, parentReal)) throw new Error('write path escapes the workspace');
    target = path.join(parentReal, path.basename(relative));
  }
  if (!allowedWrite(target)) throw new Error(`write refused: ${relative} is outside the role's declared writes scope`);
  if (fs.existsSync(target)) {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) throw new Error(`write refused: ${relative} is a symlink`);
    if (stat.isDirectory()) throw new Error(`write refused: ${relative} is a directory`);
  }
  return target;
}

function writeFileTool(params: Record<string, unknown>): Record<string, unknown> {
  const relative = normalizeRelative(params.path);
  if (typeof params.content !== 'string') throw new Error('content must be a string');
  const target = prepareWriteTarget(relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const fd = fs.openSync(
    target,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW,
    0o644,
  );
  try {
    fs.writeFileSync(fd, params.content, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  return { path: relative, bytes: Buffer.byteLength(params.content, 'utf8') };
}

function editFileTool(params: Record<string, unknown>): Record<string, unknown> {
  if (!config.allowEdit) throw new Error(`edit refused: role ${config.role} has no Edit tool`);
  const relative = normalizeRelative(params.path);
  if (typeof params.old_string !== 'string' || params.old_string.length === 0) {
    throw new Error('old_string must be a non-empty string');
  }
  if (typeof params.new_string !== 'string') throw new Error('new_string must be a string');
  const target = prepareWriteTarget(relative);
  if (!fs.existsSync(target)) throw new Error(`edit refused: file does not exist: ${relative}`);
  const before = fs.readFileSync(target, 'utf8');
  if (!before.includes(params.old_string)) throw new Error(`edit refused: old_string not found in ${relative}`);
  const newString = params.new_string;
  // A replacer function keeps the text literal: a string replacement would
  // expand $&, $', $` and $$ patterns inside new_string.
  const after = params.replace_all === true
    ? before.split(params.old_string).join(newString)
    : before.replace(params.old_string, () => newString);
  const fd = fs.openSync(
    target,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW,
    0o644,
  );
  try {
    fs.writeFileSync(fd, after, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  return { path: relative, replacements: params.replace_all === true ? before.split(params.old_string).length - 1 : 1 };
}

function mcpCallTool(params: Record<string, unknown>): Promise<unknown> {
  const tool = params.tool;
  if (typeof tool !== 'string' || !mcpTools.has(tool)) {
    return Promise.reject(new Error(`mcp_call refused: tool ${String(tool)} is not in the role's mcp_tools`));
  }
  const args = params.arguments ?? {};
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return Promise.reject(new Error('mcp_call arguments must be an object'));
  }
  const brokerUrl = config.brokerUrl;
  const token = config.brokerToken;
  if (!brokerUrl || !token) return Promise.reject(new Error('mcp_call refused: no job broker is configured'));
  let url: URL;
  try {
    url = new URL(brokerUrl);
  } catch {
    return Promise.reject(new Error('mcp_call refused: invalid broker URL'));
  }
  if (url.protocol !== 'http:' || (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost' && url.hostname !== '::1')) {
    return Promise.reject(new Error('mcp_call refused: broker URL must be loopback http'));
  }
  const payload = JSON.stringify({
    jsonrpc: '2.0',
    id: `${config.jobId}:${tool}:${Date.now()}`,
    method: 'tools/call',
    params: { name: tool, arguments: args },
  });
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error: Error | null, value?: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const req = http.request(
      {
        host: url.hostname === 'localhost' ? '127.0.0.1' : url.hostname.replace(/^\[|\]$/g, ''),
        port: Number(url.port || 80),
        path: url.pathname || '/',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          'content-length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > (config.maxMcpBytes ?? DEFAULT_MAX_MCP_BYTES)) {
            req.destroy();
            finish(new Error('mcp_call refused: broker response is too large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
            finish(new Error(`mcp_call failed: broker returned HTTP ${res.statusCode ?? 0}`));
            return;
          }
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(text) as Record<string, unknown>;
          } catch {
            finish(new Error('mcp_call failed: broker returned invalid JSON'));
            return;
          }
          if (parsed.error && typeof parsed.error === 'object') {
            const message = (parsed.error as Record<string, unknown>).message;
            finish(new Error(`mcp_call failed: ${typeof message === 'string' ? message : JSON.stringify(parsed.error)}`));
            return;
          }
          const result = parsed.result as Record<string, unknown> | undefined;
          if (!result || typeof result !== 'object') {
            finish(new Error('mcp_call failed: broker response has no result'));
            return;
          }
          if (result.isError === true) {
            const content = Array.isArray(result.content) ? result.content : [];
            const first = content[0] as Record<string, unknown> | undefined;
            const message = first && typeof first.text === 'string' ? first.text : JSON.stringify(result);
            finish(new Error(`mcp_call failed: ${message}`));
            return;
          }
          if (result.structuredContent !== undefined) {
            finish(null, result.structuredContent);
            return;
          }
          const content = Array.isArray(result.content) ? result.content : [];
          const first = content[0] as Record<string, unknown> | undefined;
          if (first && typeof first.text === 'string') {
            try {
              finish(null, JSON.parse(first.text));
            } catch {
              finish(null, first.text);
            }
            return;
          }
          finish(null, result);
        });
        res.on('error', (error) => finish(error));
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      finish(new Error('mcp_call timed out'));
    }, 300_000);
    req.on('error', (error) => finish(error));
    req.end(payload);
  });
}

async function dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
  switch (method) {
    case 'read_file':
      return readFileTool(params);
    case 'write_file':
      return writeFileTool(params);
    case 'edit_file':
      return editFileTool(params);
    case 'mcp_call':
      return mcpCallTool(params);
    default:
      throw new Error(`unknown worker method: ${method}`);
  }
}

function send(message: Record<string, unknown>): void {
  try {
    process.stdout.write(`${JSON.stringify(message)}\n`);
  } catch {
    // stdout closed: the orchestrator is gone.
  }
}

let queue = Promise.resolve();
let buffer = '';

function handleLine(line: string): void {
  const trimmed = line.trim();
  if (!trimmed) return;
  if (Buffer.byteLength(trimmed, 'utf8') > (config.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES)) {
    failStart('request frame exceeds the max frame size');
  }
  queue = queue.then(async () => {
    let request: WorkerRequest;
    try {
      request = JSON.parse(trimmed) as WorkerRequest;
    } catch {
      send({ id: null, ok: false, error: 'invalid JSON frame' });
      return;
    }
    const id = request && typeof request === 'object' ? (request.id ?? null) : null;
    const method = typeof request?.method === 'string' ? request.method : '';
    const rawParams = request?.params;
    const params = rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)
      ? (rawParams as Record<string, unknown>)
      : {};
    if (!method) {
      send({ id, ok: false, error: 'missing method' });
      return;
    }
    try {
      const result = await dispatch(method, params);
      send({ id, ok: true, result });
    } catch (error) {
      send({ id, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  if (Buffer.byteLength(buffer, 'utf8') > (config.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES) * 2) {
    failStart('stdin buffer exceeds the max frame size');
  }
  while (true) {
    const newline = buffer.indexOf('\n');
    if (newline < 0) break;
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    handleLine(line);
  }
});
process.stdin.on('end', () => {
  if (buffer.trim()) handleLine(buffer);
  void queue.finally(() => process.exit(0));
});
process.stdout.on('error', () => process.exit(0));

send({ type: 'ready', envSafe: true, role: config.role });
