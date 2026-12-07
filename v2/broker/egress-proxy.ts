import fs from 'node:fs';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

export type EgressAuditEntry = {
  ts: string;
  job: string;
  host: string;
  port: number;
  allowed: boolean;
  reason?: string;
};

export type EgressProxyOptions = {
  job: string;
  allowedHosts: string[];
  allowedPorts?: number[];
  auditLog?: string;
  onEvent?: (entry: EgressAuditEntry) => void;
  port?: number;
  authToken?: string;
};

type ParsedTarget = { host: string; port: number };

function parseTarget(value: string | undefined): ParsedTarget | null {
  if (!value) return null;
  const ipv6 = value.match(/^\[([^\]]+)\]:(\d+)$/);
  const regular = value.match(/^([^:]+):(\d+)$/);
  const host = ipv6?.[1] ?? regular?.[1];
  const portText = ipv6?.[2] ?? regular?.[2];
  if (!host || !portText || !/^\d+$/.test(portText)) return null;
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || /[\s/%]/.test(host) || host.endsWith('.')) return null;
  return { host: host.toLowerCase(), port };
}

function hostAllowed(host: string, allowedHosts: string[]): boolean {
  const normalized = host.toLowerCase();
  return allowedHosts.some((entry) => {
    const allowed = entry.toLowerCase();
    return allowed.startsWith('*.')
      ? normalized.endsWith(`.${allowed.slice(2)}`) && normalized !== allowed.slice(2)
      : normalized === allowed;
  });
}

function defaultHosts(model: string): string[] {
  const prefix = model.trim().split('/')[0].toLowerCase();
  if (prefix === 'anthropic') return ['models.opencode.ai', 'api.anthropic.com'];
  if (prefix === 'opencode-go' || prefix === 'opencode') {
    return ['models.opencode.ai', 'opencode.ai', 'api.opencode.ai'];
  }
  return ['models.opencode.ai'];
}

export function defaultAllowedHostsForModel(model: string): string[] {
  return defaultHosts(model);
}

export class EgressProxy {
  readonly server: http.Server;
  private readonly opts: EgressProxyOptions;
  private readonly sockets = new Set<net.Socket>();

  constructor(opts: EgressProxyOptions) {
    this.opts = opts;
    this.server = http.createServer((req, res) => {
      let hostHeader = req.headers.host;
      let target: ParsedTarget | null = null;
      if (!hostHeader && typeof req.url === 'string') {
        try {
          const parsed = new URL(req.url, 'http://localhost');
          hostHeader = parsed.host;
          target = parseTarget(`${parsed.hostname}:${parsed.port || 80}`);
        } catch {
          hostHeader = undefined;
        }
      }
      target ??= parseTarget(hostHeader);
      if (!target && typeof req.url === 'string') {
        try {
          const parsed = new URL(req.url, 'http://localhost');
          target = parseTarget(`${parsed.hostname}:${parsed.port || 80}`);
        } catch {
          // Keep the malformed target marker in the audit record.
        }
      }
      this.audit({
        ts: new Date().toISOString(),
        job: this.opts.job,
        host: target?.host ?? '<malformed>',
        port: target?.port ?? 0,
        allowed: false,
        reason: 'plain HTTP proxy forbidden',
      });
      res.writeHead(403);
      res.end('Forbidden\n');
    });
    this.server.on('connect', (request, client, head) => this.handleConnect(request, client as net.Socket, head));
    this.server.on('connection', (socket) => {
      this.sockets.add(socket as net.Socket);
      socket.once('close', () => this.sockets.delete(socket));
    });
  }

  async listen(): Promise<{ host: string; port: number }> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.opts.port ?? 0, '127.0.0.1', () => resolve());
    });
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('egress proxy did not bind to a TCP port');
    return { host: '127.0.0.1', port: address.port };
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    if (!this.server.listening) return;
    await new Promise<void>((resolve, reject) => this.server.close((error) => (error ? reject(error) : resolve())));
  }

  private handleConnect(request: http.IncomingMessage, client: net.Socket, head: Buffer): void {
    // First, before any early return: a client that resets the socket after a
    // refusal would otherwise raise an unhandled 'error' and crash the host.
    client.on('error', () => {});
    const target = parseTarget(request.url);
    if (this.opts.authToken !== undefined && !this.validProxyAuthorization(request.headers['proxy-authorization'])) {
      this.audit({
        ts: new Date().toISOString(),
        job: this.opts.job,
        host: target?.host ?? '<malformed>',
        port: target?.port ?? 0,
        allowed: false,
        reason: 'proxy authentication required',
      });
      client.write('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="job"\r\n\r\n');
      client.end();
      return;
    }
    const allowedPort = target ? (this.opts.allowedPorts ?? [443]).includes(target.port) : false;
    const allowedHost = target ? hostAllowed(target.host, this.opts.allowedHosts) : false;
    const reason = !target
      ? 'malformed CONNECT target'
      : !allowedPort
        ? 'port is not allowed'
        : !allowedHost
          ? 'host is not allowed'
          : undefined;
    const entry: EgressAuditEntry = {
      ts: new Date().toISOString(),
      job: this.opts.job,
      host: target?.host ?? '<malformed>',
      port: target?.port ?? 0,
      allowed: reason === undefined,
      ...(reason ? { reason } : {}),
    };
    this.audit(entry);
    if (reason || !target) {
      client.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      client.end();
      return;
    }

    const upstream = net.connect(target.port, target.host);
    this.sockets.add(upstream);
    upstream.once('close', () => this.sockets.delete(upstream));
    let connected = false;
    upstream.on('error', () => {
      if (!connected && !client.destroyed) {
        client.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        client.end();
      } else {
        client.destroy();
      }
    });
    client.on('error', () => upstream.destroy());
    upstream.once('connect', () => {
      connected = true;
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      client.pipe(upstream);
      upstream.pipe(client);
    });
  }

  private validProxyAuthorization(value: string | string[] | undefined): boolean {
    // The scheme name is case-insensitive (RFC 9110 section 11.1).
    const match = typeof value === 'string' ? /^basic\s+(\S+)\s*$/i.exec(value) : null;
    if (!match) return false;
    const expected = Buffer.from(`job:${this.opts.authToken!}`, 'utf8');
    let supplied: Buffer;
    try { supplied = Buffer.from(match[1], 'base64'); } catch { return false; }
    return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
  }

  private audit(entry: EgressAuditEntry): void {
    if (this.opts.auditLog) {
      fs.mkdirSync(path.dirname(this.opts.auditLog), { recursive: true });
      fs.appendFileSync(this.opts.auditLog, JSON.stringify(entry) + '\n');
    }
    this.opts.onEvent?.(entry);
  }
}

export function createEgressProxy(opts: EgressProxyOptions): EgressProxy {
  return new EgressProxy(opts);
}
