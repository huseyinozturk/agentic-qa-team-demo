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
  /** Exact (host, port) pairs; when present they replace the host x port cross-product. */
  allowedTargets?: Array<{ host: string; port: number }>;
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

const METADATA_HOSTNAMES = new Set(['metadata', 'metadata.google.internal', 'metadata.goog']);

/**
 * Why a provider host may never be a model endpoint, or null when it may.
 * Refuses cloud metadata names and addresses, unspecified, link-local,
 * multicast and reserved addresses, and IPv6 forms that embed an IPv4 address
 * (`::ffff:169.254.169.254` is normalized by the URL parser to
 * `::ffff:a9fe:a9fe`). Loopback (`127.0.0.1`, `::1`, `localhost`) and
 * routable or RFC 1918 addresses pass; plain-http and self-hosted rules are
 * checked separately.
 */
export function nonRoutableProviderHostReason(hostname: string): string | null {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (METADATA_HOSTNAMES.has(host)) return 'is a cloud metadata hostname';
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (a === 0) return 'is an unspecified (0.0.0.0/8) address';
    if (a === 169 && b === 254) return 'is a link-local or cloud metadata (169.254.0.0/16) address';
    if (a >= 224) return 'is a multicast, reserved or broadcast address';
    return null;
  }
  if (net.isIPv6(host)) {
    if (host === '::1') return null;
    if (host.startsWith('::')) return 'is the unspecified IPv6 address or an IPv4-mapped/compatible address';
    if (/^64:ff9b:/.test(host)) return 'is a NAT64 address that embeds an IPv4 address';
    if (/^fe[89ab][0-9a-f]:/.test(host)) return 'is an IPv6 link-local (fe80::/10) address';
    if (/^ff[0-9a-f]{2}:/.test(host)) return 'is an IPv6 multicast address';
    if (host === 'fd00:ec2::254') return 'is a cloud metadata address';
  }
  return null;
}

/**
 * The exact hostname allowlist for one provider base_url: strictly the URL's
 * own hostname, never a wildcard or suffix match.
 */
export function providerAllowedHosts(baseUrl: string): string[] {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error(`invalid provider base_url: ${baseUrl}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('provider base_url must use https, or http only for loopback hosts');
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new Error('provider base_url must not include credentials, query or fragment');
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host.includes('*') || host.endsWith('.') || host.includes('..')) {
    throw new Error('provider base_url has an invalid hostname');
  }
  const nonRoutable = nonRoutableProviderHostReason(host);
  if (nonRoutable) throw new Error(`provider base_url host ${host} ${nonRoutable}`);
  if (url.protocol === 'http:' && host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
    throw new Error('http provider base_url is allowed only for loopback hosts');
  }
  return [host];
}

export function providerBaseUrlPort(baseUrl: string): number {
  const url = new URL(baseUrl);
  if (url.port) {
    const port = Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('provider base_url has an invalid port');
    return port;
  }
  return url.protocol === 'https:' ? 443 : 80;
}

/** Append one audit record to an egress.jsonl file, creating its folder when needed. */
export function appendEgressAudit(auditLog: string | undefined, entry: EgressAuditEntry): void {
  if (!auditLog) return;
  fs.mkdirSync(path.dirname(auditLog), { recursive: true });
  fs.appendFileSync(auditLog, `${JSON.stringify(entry)}\n`);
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
    const allowedTargets = this.opts.allowedTargets;
    let reason: string | undefined;
    if (!target) {
      reason = 'malformed CONNECT target';
    } else if (allowedTargets !== undefined) {
      const host = target.host.toLowerCase();
      const pairAllowed = allowedTargets.some((entry) => entry.port === target!.port && entry.host.toLowerCase() === host);
      if (!pairAllowed) {
        const hostKnown = allowedTargets.some((entry) => entry.host.toLowerCase() === host);
        const portKnown = allowedTargets.some((entry) => entry.port === target!.port);
        reason = hostKnown && !portKnown ? 'port is not allowed' : 'host is not allowed';
      }
    } else {
      const allowedPort = (this.opts.allowedPorts ?? [443]).includes(target.port);
      const allowedHost = hostAllowed(target.host, this.opts.allowedHosts);
      reason = !allowedPort ? 'port is not allowed' : !allowedHost ? 'host is not allowed' : undefined;
    }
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
    const decoded = Buffer.from(match[1], 'base64').toString('utf8');
    const separator = decoded.indexOf(':');
    if (separator <= 0) return false;
    const username = decoded.slice(0, separator);
    // `job` is the internal native/OpenCode client username; `proxy` is the
    // runner proxy URL and Playwright structured proxy username.
    if (username !== 'job' && username !== 'proxy') return false;
    const expected = Buffer.from(this.opts.authToken!, 'utf8');
    const supplied = Buffer.from(decoded.slice(separator + 1), 'utf8');
    return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
  }

  private audit(entry: EgressAuditEntry): void {
    appendEgressAudit(this.opts.auditLog, entry);
    this.opts.onEvent?.(entry);
  }
}

export function createEgressProxy(opts: EgressProxyOptions): EgressProxy {
  return new EgressProxy(opts);
}
