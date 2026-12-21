// Zero-dependency HTTP/1.1 JSON client that sends provider requests through the
// job's EgressProxy. HTTPS targets always go through CONNECT + TLS so the proxy
// host allowlist is enforced identically on every Node 22/24 build; http://
// loopback targets (local Ollama/vLLM or loopback test stubs) are allowed only
// for 127.0.0.1, localhost or ::1 and are audited directly in egress.jsonl.
// Redirects are refused, response size is capped, and timeouts destroy sockets.
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import { appendEgressAudit } from '../../broker/egress-proxy.ts';

export const DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
export const DEFAULT_HTTP_TIMEOUT_MS = 120_000;
const MAX_PROXY_HEADER_BYTES = 16 * 1024;

export type ProxyEndpoint = {
  host: string;
  port: number;
  authToken?: string;
};

export type PostJsonViaProxyOptions = {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body: string;
  proxy: ProxyEndpoint;
  job: string;
  allowedHosts: string[];
  allowedPorts?: number[];
  auditLog?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  /**
   * Extra PEM trust anchors for the TLS tunnel. Verification stays on
   * (`rejectUnauthorized: true`); this only lets a loopback test server with
   * its own certificate prove the CONNECT + TLS path. Drivers never set it.
   */
  ca?: string;
};

export type ProxyHttpResponse = {
  status: number;
  headers: Record<string, string>;
  body: string;
};

export class EgressDeniedError extends Error {
  readonly host: string;
  readonly port: number;
  constructor(host: string, port: number, reason: string) {
    super(`egress denied for ${host}:${port}: ${reason}`);
    this.name = 'EgressDeniedError';
    this.host = host;
    this.port = port;
  }
}

export class HttpRedirectError extends Error {
  readonly status: number;
  readonly location: string | undefined;
  constructor(status: number, location: string | undefined) {
    super(`HTTP redirect (${status}) refused${location ? ` (Location: ${location})` : ''}`);
    this.name = 'HttpRedirectError';
    this.status = status;
    this.location = location;
  }
}

function normalizedHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, '');
}

function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

function hostAllowed(host: string, allowedHosts: string[]): boolean {
  const normalized = host.toLowerCase();
  return allowedHosts.some((entry) => {
    const allowed = normalizedHost(entry);
    return allowed.length > 0 && !allowed.includes('*') && allowed === normalized;
  });
}

const HTTP_TOKEN_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
/**
 * Framing, routing and hop-by-hop headers the client sets itself (host,
 * content-length, connection) or never sends. A caller-supplied copy, in any
 * letter case, would let a profile header smuggle a second request or retarget
 * the virtual host, so it is refused instead of merged.
 */
const CLIENT_OWNED_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
  'expect',
  'keep-alive',
  'proxy-authorization',
  'proxy-authenticate',
  'proxy-connection',
]);

/**
 * Validate and merge request headers case-insensitively (a later entry wins),
 * refuse CR/LF/NUL and client-owned headers, and add the JSON defaults and the
 * exact Content-Length.
 */
export function normalizeRequestHeaders(headers: Record<string, string>, body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [rawName, value] of Object.entries(headers)) {
    if (!HTTP_TOKEN_RE.test(rawName)) throw new Error(`invalid HTTP header name: ${rawName}`);
    if (typeof value !== 'string' || /[\r\n\0]/.test(value)) throw new Error(`invalid HTTP header value for ${rawName}`);
    const name = rawName.toLowerCase();
    if (CLIENT_OWNED_HEADERS.has(name)) throw new Error(`HTTP header ${name} is set by the client and cannot be supplied`);
    out[name] = value;
  }
  if (out['content-type'] === undefined) out['content-type'] = 'application/json';
  if (out.accept === undefined) out.accept = 'application/json';
  out['content-length'] = String(Buffer.byteLength(body));
  return out;
}

function parseHeadersBlock(block: string): { status: number; statusText: string; headers: Record<string, string> } {
  const lines = block.split('\r\n');
  const statusLine = lines.shift() ?? '';
  const match = /^HTTP\/1\.[01]\s+(\d{3})(?:\s+(.*))?$/.exec(statusLine);
  if (!match) throw new Error(`invalid HTTP status line: ${statusLine.slice(0, 80)}`);
  const headers: Record<string, string> = {};
  for (const line of lines) {
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (headers[name] === undefined) headers[name] = value;
  }
  return { status: Number(match[1]), statusText: match[2] ?? '', headers };
}

function findHeaderEnd(buffer: Buffer): number {
  const index = buffer.indexOf('\r\n\r\n');
  return index < 0 ? -1 : index + 4;
}

const EMPTY = Buffer.alloc(0);

/** Decode an HTTP/1.1 chunked body; returns done=false while more bytes are needed. */
function decodeChunked(
  input: Buffer,
  maxBytes: number,
): { done: true; body: Buffer } | { done: false; body: Buffer } | { error: string } {
  const parts: Buffer[] = [];
  let offset = 0;
  let total = 0;
  while (true) {
    const lineEnd = input.indexOf('\r\n', offset);
    if (lineEnd < 0) return input.length - offset > 1024 ? { error: 'invalid chunk size line' } : { done: false, body: EMPTY };
    const sizeLine = input.subarray(offset, lineEnd).toString('ascii').split(';')[0].trim();
    if (!/^[0-9a-fA-F]+$/.test(sizeLine)) return { error: 'invalid chunk size line' };
    const size = Number.parseInt(sizeLine, 16);
    offset = lineEnd + 2;
    if (size === 0) {
      // A terminating chunk ends with CRLF (optionally followed by trailers).
      if (input.length < offset + 2) return { done: false, body: EMPTY };
      return { done: true, body: Buffer.concat(parts) };
    }
    if (total + size > maxBytes) return { error: `response exceeds ${maxBytes} bytes` };
    if (input.length < offset + size + 2) return { done: false, body: EMPTY };
    const chunk = input.subarray(offset, offset + size);
    parts.push(chunk);
    total += size;
    offset += size;
    if (input[offset] !== 0x0d || input[offset + 1] !== 0x0a) return { error: 'malformed chunk terminator' };
    offset += 2;
  }
}

function finalizeResponse(
  headerBuffer: Buffer,
  headerEnd: number,
  bodyBuffer: Buffer,
  maxBytes: number,
): ProxyHttpResponse {
  const { status, headers } = parseHeadersBlock(headerBuffer.subarray(0, headerEnd - 4).toString('latin1'));
  if (status >= 300 && status < 400) {
    throw new HttpRedirectError(status, headers.location);
  }
  if (bodyBuffer.length > maxBytes) throw new Error(`response exceeds ${maxBytes} bytes`);
  return { status, headers, body: bodyBuffer.toString('utf8') };
}

function buildRawRequest(
  method: string,
  url: URL,
  headers: Record<string, string>,
  body: string,
): Buffer {
  const merged: Record<string, string> = {
    host: url.host,
    connection: 'close',
    ...normalizeRequestHeaders(headers, body),
  };
  const path = `${url.pathname || '/'}${url.search}`;
  const lines = [`${method} ${path} HTTP/1.1`];
  for (const [name, value] of Object.entries(merged)) lines.push(`${name}: ${value}`);
  return Buffer.concat([Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'latin1'), Buffer.from(body, 'utf8')]);
}

function directLoopbackRequest(
  opts: PostJsonViaProxyOptions,
  url: URL,
  host: string,
  port: number,
  timeoutMs: number,
  maxBytes: number,
): Promise<ProxyHttpResponse> {
  const method = opts.method ?? 'POST';
  const headers = normalizeRequestHeaders(opts.headers ?? {}, opts.body);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error: Error | null, response?: ProxyHttpResponse): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(response!);
    };
    const req = http.request(
      {
        host: host === 'localhost' ? '127.0.0.1' : host,
        port,
        path: `${url.pathname || '/'}${url.search}`,
        method,
        headers: { ...headers, connection: 'close' },
        // No pooled keep-alive socket outlives the request.
        agent: false,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          const location = typeof res.headers.location === 'string' ? res.headers.location : undefined;
          res.resume();
          req.destroy();
          finish(new HttpRedirectError(status, location));
          return;
        }
        const declared = Number(res.headers['content-length'] ?? '');
        if (Number.isFinite(declared) && declared > maxBytes) {
          res.resume();
          req.destroy();
          finish(new Error(`response exceeds ${maxBytes} bytes`));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            req.destroy();
            finish(new Error(`response exceeds ${maxBytes} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const responseHeaders: Record<string, string> = {};
          for (const [name, value] of Object.entries(res.headers)) {
            if (typeof value === 'string') responseHeaders[name.toLowerCase()] = value;
            else if (Array.isArray(value)) responseHeaders[name.toLowerCase()] = value.join(', ');
          }
          finish(null, { status, headers: responseHeaders, body: Buffer.concat(chunks).toString('utf8') });
        });
        res.on('error', (error) => finish(error));
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      finish(new Error(`HTTP request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    req.on('error', (error) => finish(error));
    req.end(opts.body);
  });
}

/**
 * Send a JSON HTTP request to `opts.url`. HTTPS traffic tunnels through the
 * job EgressProxy with a CONNECT request (and optional Proxy-Authorization);
 * http:// loopback traffic is verified against `allowedHosts` and audited
 * directly. Redirects, oversized responses and timeouts fail closed.
 */
export async function postJsonViaProxy(opts: PostJsonViaProxyOptions): Promise<ProxyHttpResponse> {
  const url = new URL(opts.url);
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new Error('request URL must not contain credentials, query or fragment');
  }
  const host = normalizedHost(url.hostname);
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  const method = opts.method ?? 'POST';
  if (!HTTP_TOKEN_RE.test(method)) throw new Error('invalid HTTP method');
  const timeoutMs = opts.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const maxBytes = opts.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('only http and https provider URLs are supported');
  }
  if (!hostAllowed(host, opts.allowedHosts)) {
    appendEgressAudit(opts.auditLog, {
      ts: new Date().toISOString(),
      job: opts.job,
      host,
      port,
      allowed: false,
      reason: 'host is not allowed',
    });
    throw new EgressDeniedError(host, port, 'host is not allowed');
  }
  if (opts.allowedPorts !== undefined && !opts.allowedPorts.includes(port)) {
    appendEgressAudit(opts.auditLog, {
      ts: new Date().toISOString(),
      job: opts.job,
      host,
      port,
      allowed: false,
      reason: 'port is not allowed',
    });
    throw new EgressDeniedError(host, port, 'port is not allowed');
  }
  if (url.protocol === 'http:') {
    if (!isLoopbackHost(host)) {
      appendEgressAudit(opts.auditLog, {
        ts: new Date().toISOString(),
        job: opts.job,
        host,
        port,
        allowed: false,
        reason: 'plain http is allowed only for loopback hosts',
      });
      throw new EgressDeniedError(host, port, 'plain http is allowed only for loopback hosts');
    }
    appendEgressAudit(opts.auditLog, {
      ts: new Date().toISOString(),
      job: opts.job,
      host,
      port,
      allowed: true,
      reason: 'loopback http',
    });
    return directLoopbackRequest(opts, url, host, port, timeoutMs, maxBytes);
  }
  if (opts.allowedPorts === undefined && port !== 443) {
    appendEgressAudit(opts.auditLog, {
      ts: new Date().toISOString(),
      job: opts.job,
      host,
      port,
      allowed: false,
      reason: 'port is not allowed',
    });
    throw new EgressDeniedError(host, port, 'port is not allowed');
  }
  // Build (and so validate) the request before any socket opens: a header
  // error thrown later, inside a socket event handler, would be uncaught.
  const requestBytes = buildRawRequest(method, url, opts.headers ?? {}, opts.body);

  return new Promise<ProxyHttpResponse>((resolve, reject) => {
    let settled = false;
    const sockets: Array<net.Socket | tls.TLSSocket> = [];
    const destroyAll = (): void => {
      for (const socket of sockets) socket.destroy();
    };
    const finish = (error: Error | null, response?: ProxyHttpResponse): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // The request sent `Connection: close`; a peer that keeps the tunnel open
      // must not hold the socket (or the event loop) after the response.
      destroyAll();
      if (error) reject(error);
      else resolve(response!);
    };
    const timer = setTimeout(() => {
      finish(new Error(`HTTP request timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const proxySocket = net.connect({ host: opts.proxy.host, port: opts.proxy.port });
    sockets.push(proxySocket);
    let connectBuffer = Buffer.alloc(0);
    let tunnelReady = false;

    const failConnect = (error: Error): void => {
      // The proxy may also have written an audit denial itself; a local
      // pre-check already logged disallowed hosts.
      finish(error);
    };

    proxySocket.once('connect', () => {
      const authority = host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
      const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`];
      if (opts.proxy.authToken !== undefined) {
        const token = Buffer.from(`job:${opts.proxy.authToken}`, 'utf8').toString('base64');
        lines.push(`Proxy-Authorization: Basic ${token}`);
      }
      proxySocket.write(`${lines.join('\r\n')}\r\n\r\n`);
    });
    proxySocket.on('data', (chunk: Buffer) => {
      if (tunnelReady) return;
      connectBuffer = Buffer.concat([connectBuffer, chunk]);
      if (connectBuffer.length > MAX_PROXY_HEADER_BYTES) {
        failConnect(new Error('egress proxy response headers are too large'));
        return;
      }
      const headerEnd = findHeaderEnd(connectBuffer);
      if (headerEnd < 0) return;
      const statusBlock = connectBuffer.subarray(0, headerEnd - 4).toString('latin1');
      const firstLine = statusBlock.split('\r\n')[0] ?? '';
      if (!/^HTTP\/1\.[01]\s+200\b/.test(firstLine)) {
        const code = /^HTTP\/1\.[01]\s+(\d{3})/.exec(firstLine)?.[1] ?? 'unknown';
        failConnect(new EgressDeniedError(host, port, `egress proxy refused CONNECT (${code})`));
        return;
      }
      tunnelReady = true;
      // A TLS server never speaks before the ClientHello, so any byte after
      // the CONNECT reply is a protocol violation, not response data.
      if (connectBuffer.length > headerEnd) {
        failConnect(new Error('egress proxy sent unexpected bytes after the CONNECT response'));
        return;
      }
      proxySocket.removeAllListeners('data');
      // Keep the socket alive if the peer has not yet spoken; TLS handshake
      // reads from the underlying socket.
      let tlsSocket: tls.TLSSocket;
      try {
        tlsSocket = tls.connect({
          socket: proxySocket,
          // `host` is what the certificate is checked against. Without it an
          // IPv6 literal target would be checked against the proxy's address.
          host,
          servername: net.isIP(host) !== 0 ? undefined : host,
          rejectUnauthorized: true,
          ...(opts.ca === undefined ? {} : { ca: opts.ca }),
        });
      } catch (error) {
        failConnect(error as Error);
        return;
      }
      sockets.push(tlsSocket);
      let responseBuffer: Buffer = EMPTY;
      // Raw bytes (headers + body + chunk framing) are capped as they arrive,
      // before they are buffered further: twice the body cap leaves room for
      // honest chunk framing and still bounds memory.
      const maxRawBytes = MAX_PROXY_HEADER_BYTES + 2 * maxBytes + 1024;
      const sendRequest = (): void => {
        tlsSocket.write(requestBytes);
      };
      let completed = false;
      const maybeComplete = (ended: boolean): void => {
        if (completed) return;
        const headerEndAt = findHeaderEnd(responseBuffer);
        if (headerEndAt < 0) {
          if (responseBuffer.length > MAX_PROXY_HEADER_BYTES) {
            completed = true;
            finish(new Error('provider response headers are too large'));
          } else if (ended) {
            completed = true;
            finish(new Error('provider closed the connection before sending a response'));
          }
          return;
        }
        const headerText = responseBuffer.subarray(0, headerEndAt - 4).toString('latin1');
        const parsedHeaders = parseHeadersBlock(headerText);
        if (parsedHeaders.status >= 300 && parsedHeaders.status < 400) {
          completed = true;
          finish(new HttpRedirectError(parsedHeaders.status, parsedHeaders.headers.location));
          return;
        }
        const bodyBytes = responseBuffer.subarray(headerEndAt);
        if (parsedHeaders.headers['transfer-encoding']?.toLowerCase().includes('chunked')) {
          const decoded = decodeChunked(bodyBytes, maxBytes);
          if ('error' in decoded) {
            completed = true;
            finish(new Error(decoded.error));
            return;
          }
          if (decoded.done || ended) {
            completed = true;
            if (!decoded.done) {
              finish(new Error('provider closed the connection before the chunked response ended'));
              return;
            }
            finish(null, finalizeResponse(responseBuffer, headerEndAt, decoded.body, maxBytes));
          }
          return;
        }
        const contentLengthHeader = parsedHeaders.headers['content-length'];
        if (contentLengthHeader !== undefined) {
          const length = Number(contentLengthHeader);
          if (!Number.isInteger(length) || length < 0) {
            completed = true;
            finish(new Error('provider sent an invalid Content-Length'));
            return;
          }
          if (length > maxBytes) {
            completed = true;
            finish(new Error(`response exceeds ${maxBytes} bytes`));
            return;
          }
          if (bodyBytes.length >= length) {
            completed = true;
            finish(null, finalizeResponse(responseBuffer, headerEndAt, bodyBytes.subarray(0, length), maxBytes));
          } else if (ended) {
            completed = true;
            finish(new Error('provider closed the connection before the response body ended'));
          }
          return;
        }
        if (bodyBytes.length > maxBytes) {
          completed = true;
          finish(new Error(`response exceeds ${maxBytes} bytes`));
          return;
        }
        if (ended) {
          completed = true;
          finish(null, finalizeResponse(responseBuffer, headerEndAt, bodyBytes, maxBytes));
        }
      };
      // A malformed status line or header block makes the parser throw; in a
      // socket event handler that would crash the orchestrator, so it fails
      // this request instead.
      const safeComplete = (ended: boolean): void => {
        try {
          maybeComplete(ended);
        } catch (error) {
          completed = true;
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      };
      tlsSocket.once('secureConnect', sendRequest);
      tlsSocket.on('data', (chunk: Buffer) => {
        if (completed) return;
        if (responseBuffer.length + chunk.length > maxRawBytes) {
          completed = true;
          finish(new Error(`response exceeds ${maxBytes} bytes`));
          return;
        }
        responseBuffer = Buffer.concat([responseBuffer, chunk]);
        safeComplete(false);
      });
      tlsSocket.on('end', () => safeComplete(true));
      tlsSocket.on('close', () => safeComplete(true));
      tlsSocket.on('error', (error) => finish(error));
    });
    proxySocket.on('error', (error) => failConnect(error));
    proxySocket.on('close', () => {
      if (!tunnelReady && !settled) failConnect(new Error('egress proxy closed the connection before CONNECT completed'));
    });
  });
}

/** Deterministic proxy token generator used by native adapter jobs. */
export function createEgressProxyAuthToken(): string {
  return crypto.randomBytes(18).toString('hex');
}
