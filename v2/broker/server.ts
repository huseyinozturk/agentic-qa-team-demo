import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { runSpecList, runSpecLint, runSpecRun, validateToolInput, jobTargetsProject, jobToolDefinitions, isKnownTool, withWorkspaceBrokerMutex, type BrokerJob } from './tools.ts';
import { isConnectorTool, runConnectorTool } from './connectors.ts';
import { roleCanValidateOutput, runValidateOutput } from './validate-output.ts';
import { ROOT } from '../../control/lib.ts';

export type BrokerOptions = {
  port?: number;
  auditLog?: string;
  onAudit?: (entry: AuditEntry) => void;
  jobTmpRoot?: string;
  webUrl?: string;
  apiUrl?: string;
};
export type AuditEntry = { job: string; tool: string; args_sha256: string; result_sha256: string; ms: number; untrusted: boolean };
type TokenRecord = BrokerJob & { token: string };

function sha(value: unknown): string { return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
function loopbackOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  try {
    const u = new URL(origin);
    return (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1') && (u.protocol === 'http:' || u.protocol === 'https:');
  } catch { return false; }
}
function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}
function rpcError(id: unknown, code: number, message: string): unknown { return { jsonrpc: '2.0', id, error: { code, message } }; }

export class ExecutionBroker {
  readonly server: http.Server;
  private readonly tokens = new Map<string, TokenRecord>();
  private readonly opts: BrokerOptions;
  private bound: { port: number; host: string } | null = null;
  constructor(opts: BrokerOptions = {}) {
    this.opts = opts;
    this.server = http.createServer((req, res) => void this.handle(req, res));
  }
  registerJobToken(job: Omit<BrokerJob, 'jobId'> & { jobId: string }, token = crypto.randomBytes(24).toString('hex')): string {
    this.tokens.set(token, { ...job, token });
    return token;
  }
  revokeJobToken(token: string): boolean { return this.tokens.delete(token); }
  async listen(): Promise<{ port: number; host: string }> {
    if (this.bound) return this.bound;
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.opts.port ?? 0, '127.0.0.1', () => resolve());
    });
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('broker did not bind to a TCP port');
    this.bound = { port: address.port, host: '127.0.0.1' };
    return this.bound;
  }
  async close(): Promise<void> {
    this.bound = null;
    if (!this.server.listening) return;
    await new Promise<void>((resolve, reject) => this.server.close((e) => e ? reject(e) : resolve()));
  }
  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!loopbackOrigin(req.headers.origin)) { json(res, 403, { error: 'invalid origin' }); return; }
    const auth = req.headers.authorization;
    const token = auth?.match(/^Bearer\s+([^\s]+)$/)?.[1];
    const job = token ? this.tokens.get(token) : undefined;
    if (!job) { json(res, 401, { error: 'missing or invalid bearer token' }); return; }
    if (req.method !== 'POST') { json(res, 405, { error: 'Streamable HTTP MCP requires POST' }); return; }
    let rawBody: string;
    try {
      rawBody = await this.readBody(req);
    } catch (e) {
      if ((e as { code?: string }).code === 'PAYLOAD_TOO_LARGE') {
        json(res, 413, { error: 'request body too large' });
        return;
      }
      json(res, 400, rpcError(null, -32700, 'could not read request body'));
      return;
    }
    let body: any;
    try {
      body = JSON.parse(rawBody);
    } catch { json(res, 400, rpcError(null, -32700, 'invalid JSON')); return; }
    const isNotification =
      typeof body?.method === 'string' &&
      (body.method.startsWith('notifications/') || body.id === undefined);
    if (isNotification) { res.writeHead(202); res.end(); return; }
    const id = body?.id ?? null;
    if (body?.method === 'ping') {
      json(res, 200, { jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (body?.method === 'initialize') {
      json(res, 200, { jsonrpc: '2.0', id, result: { protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'qa-bench', version: '1.0.0' } } });
      return;
    }
    if (body?.method === 'tools/list') {
      const tools = jobToolDefinitions(job).filter((t) => job.allowedTools.includes(t.name) && toolAllowedForRole(job.role, t.name));
      json(res, 200, { jsonrpc: '2.0', id, result: { tools } });
      return;
    }
    if (body?.method !== 'tools/call') { json(res, 200, rpcError(id, -32601, 'method not found')); return; }
    const started = Date.now();
    const name = body?.params?.name;
    const args = body?.params?.arguments ?? {};
    if (typeof name !== 'string' || !isKnownTool(name)) {
      await this.audit({ job: job.jobId, tool: typeof name === 'string' ? name : '<unknown>', args_sha256: sha(args), result_sha256: sha('unknown tool'), ms: Date.now() - started, untrusted: false });
      json(res, 200, rpcError(id, -32602, 'unknown tool'));
      return;
    }
    let value: unknown;
    const untrusted = isConnectorTool(name) || name === 'spec_run' || name === 'aria_snapshot';
    if (!toolAllowedForRole(job.role, name) || !job.allowedTools.includes(name)) {
      await this.audit({ job: job.jobId, tool: name, args_sha256: sha(args), result_sha256: sha('forbidden'), ms: Date.now() - started, untrusted });
      json(res, 403, rpcError(id, -32003, 'tool is not permitted for this job role'));
      return;
    }
    const errors = validateToolInput(name, args, { project: name === 'aria_snapshot' && jobTargetsProject(job) });
    if (errors.length) {
      await this.audit({ job: job.jobId, tool: name, args_sha256: sha(args), result_sha256: sha(errors), ms: Date.now() - started, untrusted });
      json(res, 200, rpcError(id, -32602, errors.join('; ')));
      return;
    }
    try {
      if (isConnectorTool(name)) value = runConnectorTool(name, job, args);
      else if (name === 'spec_list') value = await runSpecList(job);
      else if (name === 'spec_lint') value = runSpecLint(job, args.files as string[]);
      else if (name === 'spec_run') value = await runSpecRun(job, args.flows as string[], (args.repeat as number | undefined) ?? 1);
      else if (name === 'validate_output') value = await runValidateOutput(job);
      else {
        const worker = path.join(ROOT, 'v2', 'broker', 'aria-worker.ts');
        const input = JSON.stringify({ as: args.as, route: args.route, new_order: args.new_order ?? false, actor: args.actor });
        const { runAriaWorker } = await import('./aria.ts');
        value = await withWorkspaceBrokerMutex(job.workspaceDir, () => runAriaWorker(job, worker, input, {
          jobTmpRoot: this.opts.jobTmpRoot,
          webUrl: this.opts.webUrl,
          apiUrl: this.opts.apiUrl,
        }));
        if ((value as { __toolError?: string }).__toolError) {
          await this.audit({ job: job.jobId, tool: name, args_sha256: sha(args), result_sha256: sha(value), ms: Date.now() - started, untrusted: true });
          json(res, 200, { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: (value as { __toolError: string }).__toolError }] } });
          return;
        }
      }
      if ((value as { __toolError?: string }).__toolError) {
        await this.audit({ job: job.jobId, tool: name, args_sha256: sha(args), result_sha256: sha(value), ms: Date.now() - started, untrusted });
        json(res, 200, { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: (value as { __toolError: string }).__toolError }] } });
        return;
      }
    } catch (e) {
      value = { error: (e as Error).message };
      await this.audit({ job: job.jobId, tool: name, args_sha256: sha(args), result_sha256: sha(value), ms: Date.now() - started, untrusted });
      json(res, 200, { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: JSON.stringify(value) }] } });
      return;
    }
    await this.audit({ job: job.jobId, tool: name, args_sha256: sha(args), result_sha256: sha(value), ms: Date.now() - started, untrusted });
    json(res, 200, { jsonrpc: '2.0', id, result: { structuredContent: value, content: [{ type: 'text', text: JSON.stringify(value) }] } });
  }
  private async audit(entry: AuditEntry): Promise<void> {
    if (this.opts.auditLog) {
      fs.mkdirSync(path.dirname(this.opts.auditLog), { recursive: true });
      fs.appendFileSync(this.opts.auditLog, JSON.stringify(entry) + '\n');
    }
    this.opts.onAudit?.(entry);
  }
  private readBody(req: http.IncomingMessage, maxBytes = 1_048_576): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let rejected = false;
      req.on('data', (c) => {
        if (rejected) return;
        const buf = Buffer.from(c);
        total += buf.length;
        if (total > maxBytes) {
          rejected = true;
          const err = Object.assign(new Error('request body too large'), { code: 'PAYLOAD_TOO_LARGE' });
          reject(err);
          req.resume();
          return;
        }
        chunks.push(buf);
      });
      req.on('end', () => { if (!rejected) resolve(Buffer.concat(chunks).toString('utf8')); });
      req.on('error', (err) => { if (!rejected) reject(err); });
    });
  }
}

function toolAllowedForRole(role: string, name: string): boolean {
  if (name === 'tracker_search' || name === 'tracker_get_issue' || name === 'chat_history') return role === 'orchestrator';
  if (name === 'source_get' || name === 'source_search') return role === 'analyst' || role === 'auditor';
  if (name === 'aria_snapshot') return role === 'automation-web';
  if (name === 'validate_output') return roleCanValidateOutput(role);
  if (name === 'spec_list' || name === 'spec_lint' || name === 'spec_run') {
    return role === 'automation-api' || role === 'automation-web';
  }
  return false;
}

export function createBrokerServer(opts: BrokerOptions = {}): ExecutionBroker { return new ExecutionBroker(opts); }
export function registerJobToken(broker: ExecutionBroker, job: Omit<BrokerJob, 'jobId'> & { jobId: string }, token?: string): string { return broker.registerJobToken(job, token); }
export function revokeJobToken(broker: ExecutionBroker, token: string): boolean { return broker.revokeJobToken(token); }
