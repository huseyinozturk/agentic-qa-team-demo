// The TokenMart visual bench server (bench-only).
//
// A tiny, immutable HTTP server on 127.0.0.1 that serves one scenario fixed
// at start: every page is rendered once, checked for answer leakage, and
// served byte-for-byte for the server's whole life, so a capture can never
// see a scenario switch mid-run.
//
// Routes (GET and HEAD only):
//   /                      catalog (desktop and narrow screens)
//   /product/desk-lamp     product detail
//   /cart                  cart
//   /assets/products/desk-lamp.png   always HTTP 404 (the planted broken photo)
//   /__bench/state         read-only JSON { scenario, flags, dataMode, port }
// Everything else is HTTP 404.
//
// `/__bench/state` is host-side bench control: the runner reads it before
// and after a capture to prove the scenario did not change. It names the
// scenario, so it is never declared in `screens.json` and an agent must
// never be pointed at this server; the capture worker only opens the
// declared routes and the comparer only sees PNGs.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { findVisualBenchLeaks, getVisualBenchScenario, type VisualBenchScenario } from './registry.ts';
import { renderVisualBenchPage, VISUAL_BENCH_ROUTES, type VisualBenchDataMode, type VisualBenchFlagId } from './render.ts';

export const VISUAL_BENCH_HOST = '127.0.0.1';
/** The loopback origin without a port (a literal, so the privacy check sees an allowlisted host). */
const VISUAL_BENCH_BASE_URL = 'http://127.0.0.1';
export const DEFAULT_VISUAL_BENCH_PORT = 5174;
export const VISUAL_BENCH_STATE_PATH = '/__bench/state';

export type VisualBenchState = Readonly<{
  scenario: string;
  flags: readonly VisualBenchFlagId[];
  dataMode: VisualBenchDataMode;
  port: number;
}>;

export type VisualBenchServer = {
  /** `http://127.0.0.1:<port>` */
  url: string;
  port: number;
  state: VisualBenchState;
  close(): Promise<void>;
};

export type StartVisualBenchServerOptions = {
  scenario: string | VisualBenchScenario;
  /** Defaults to 5174; 0 picks a free ephemeral port. */
  port?: number;
};

// Pages may only use their own inline styles and same-origin images; no
// script, frame, font, form target or connection runs even if one slipped in.
const PAGE_HEADERS = Object.freeze({
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'referrer-policy': 'no-referrer',
});

function serverFail(message: string): never {
  throw new Error(`visual bench server refused: ${message}`);
}

function validatePort(port: unknown): number {
  if (port === undefined) return DEFAULT_VISUAL_BENCH_PORT;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65_535) serverFail(`port must be an integer in 0..65535 (got ${JSON.stringify(port)})`);
  return port;
}

function send(res: http.ServerResponse, method: string, status: number, headers: Record<string, string>, body: string): void {
  const bytes = Buffer.from(body, 'utf8');
  res.writeHead(status, { ...headers, 'content-length': String(bytes.length) });
  res.end(method === 'HEAD' ? undefined : bytes);
}

/**
 * Start the bench server for one scenario. Binds 127.0.0.1 only and fails
 * fast when the port is taken (no fallback to another port).
 */
export async function startVisualBenchServer(opts: StartVisualBenchServerOptions): Promise<VisualBenchServer> {
  if (!opts || typeof opts !== 'object') serverFail('options must be an object { scenario, port }');
  const scenario = typeof opts.scenario === 'string' ? getVisualBenchScenario(opts.scenario) : getVisualBenchScenario(opts.scenario?.id);
  const requestedPort = validatePort(opts.port);
  const renderOptions = { flags: [...scenario.flags], dataMode: scenario.dataMode };
  const pages = new Map<string, string>();
  for (const [route, page] of Object.entries(VISUAL_BENCH_ROUTES)) {
    const html = renderVisualBenchPage(page, renderOptions);
    const leaks = findVisualBenchLeaks(html);
    if (leaks.length > 0) serverFail(`the ${route} page leaks ${leaks.join(', ')}`);
    pages.set(route, html);
  }

  let state: VisualBenchState | null = null;
  let stateJson = '';
  const server = http.createServer((req, res) => {
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      send(res, method, 405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET, HEAD' }, 'Method not allowed\n');
      return;
    }
    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', VISUAL_BENCH_BASE_URL).pathname;
    } catch {
      send(res, method, 400, { 'content-type': 'text/plain; charset=utf-8' }, 'Bad request\n');
      return;
    }
    const html = pages.get(pathname);
    if (html !== undefined) {
      send(res, method, 200, PAGE_HEADERS, html);
      return;
    }
    if (pathname === VISUAL_BENCH_STATE_PATH && state) {
      send(res, method, 200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, stateJson);
      return;
    }
    // The planted product photo path and every unknown path: HTTP 404.
    send(res, method, 404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }, 'Not found\n');
  });
  server.keepAliveTimeout = 1_000;

  await new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException): void => {
      server.close();
      reject(
        error.code === 'EADDRINUSE'
          ? new Error(`visual bench server refused: port ${requestedPort} on ${VISUAL_BENCH_HOST} is already in use`)
          : error,
      );
    };
    server.once('error', onError);
    server.listen({ port: requestedPort, host: VISUAL_BENCH_HOST, exclusive: true }, () => {
      server.off('error', onError);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  state = Object.freeze({ scenario: scenario.id, flags: Object.freeze([...scenario.flags]), dataMode: scenario.dataMode, port });
  stateJson = JSON.stringify(state) + '\n';

  let closed: Promise<void> | null = null;
  return {
    url: `${VISUAL_BENCH_BASE_URL}:${port}`,
    port,
    state,
    close(): Promise<void> {
      closed ??= new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      return closed;
    },
  };
}

/** Read `/__bench/state` from a running bench server. */
export async function fetchVisualBenchState(url: string): Promise<VisualBenchState> {
  const res = await fetch(`${url}${VISUAL_BENCH_STATE_PATH}`, { signal: AbortSignal.timeout(5_000), redirect: 'error' });
  if (res.status !== 200) serverFail(`${VISUAL_BENCH_STATE_PATH} answered HTTP ${res.status}`);
  return (await res.json()) as VisualBenchState;
}
