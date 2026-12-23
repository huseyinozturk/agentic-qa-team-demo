// Identity of a web bundle: which JavaScript a web app serves and which API
// origin that JavaScript is built against. Shared by the service stack
// (control/) and the v2 pre-flight gate, so "the build on disk", "the build a
// server is serving" and "the build a run was checked against" are compared
// with one canonical SHA-256.
//
// The bundle is index.html plus every script it references (`<script src>` and
// `<link rel="modulepreload">`). Chunks that are only reached through an import
// inside a script are not listed by the HTML and are not fetched; a bundler
// that names chunks by content hash (Vite) still changes the entry script, so
// the hash changes with them.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export type BundleAsset = { path: string; sha256: string };

export type BundleResult = {
  ok: boolean;
  /** The served URL, or the file URL of the dist folder for a disk read. */
  webUrl: string;
  bundleHash: string | null;
  assets: BundleAsset[];
  /** Loopback origins (and any watched origin) embedded in the bundle's scripts. */
  origins: string[];
  error?: string;
};

export type BundleOptions = {
  /** Non-loopback origins to report too when the scripts mention them (e.g. a remote API). */
  watchOrigins?: string[];
  timeoutMs?: number;
};

export type BundleApiMode = 'embedded-origin' | 'same-origin';

export type BundleApiCheck = {
  status: 'ok' | 'mismatch' | 'unknown';
  expected: string;
  found: string[];
};

const JS_CONTENT_TYPE = /^\s*(?:text|application)\/(?:x-)?(?:java|ecma)script\s*(?:;|$)/i;
const HTML_CONTENT_TYPE = /^\s*(?:text\/html|application\/xhtml\+xml)\s*(?:;|$)/i;
// A port is required: libraries use a bare `http://localhost` as a dummy base
// for URL parsing, which is not an API address.
const LOOPBACK_ORIGIN = /\bhttps?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}(?![\w.-])/gi;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
// Stands for the served page's origin when the bundle is read from disk.
const DIST_PAGE_URL = 'http://dist.example.test/';
const MAX_REDIRECTS = 5;

const sha256 = (bytes: Uint8Array | string): string => crypto.createHash('sha256').update(bytes).digest('hex');
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function normalizeOrigin(url: string): string {
  return new URL(url).origin.toLowerCase();
}

export function isLoopbackOrigin(origin: string): boolean {
  try {
    return LOOPBACK_HOSTS.has(new URL(origin).hostname.toLowerCase());
  } catch {
    return false;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collectOrigins(text: string, watchOrigins: string[], into: Set<string>): void {
  const source = text.replaceAll('\\/', '/'); // JSON-escaped URLs
  for (const match of source.matchAll(LOOPBACK_ORIGIN)) {
    try {
      into.add(normalizeOrigin(match[0]));
    } catch {
      /* not a URL (e.g. port out of range) */
    }
  }
  for (const watched of watchOrigins) {
    if (new RegExp(`${escapeRegExp(watched)}(?![\\w.:-])`, 'i').test(source)) into.add(watched.toLowerCase());
  }
}

function parseAttributes(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const match of raw.matchAll(/([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
    const name = match[1].toLowerCase();
    if (!out.has(name)) out.set(name, (match[2] ?? match[3] ?? match[4] ?? '').replaceAll('&amp;', '&'));
  }
  return out;
}

type BundlePlan = {
  /** Scripts on the page's own origin, which are read and hashed. */
  local: URL[];
  /** Scripts on other origins, which are recorded but never fetched. */
  external: URL[];
  inline: string[];
};

function planBundle(html: string, pageUrl: string): BundlePlan {
  const page = new URL(pageUrl);
  const source = html.replace(/<!--[\s\S]*?-->/g, '');
  const refs: string[] = [];
  const inline: string[] = [];
  for (const match of source.matchAll(/<script\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)<\/script\s*>/gi)) {
    const src = parseAttributes(match[1]).get('src');
    if (src !== undefined) refs.push(src);
    else if (match[2].trim() !== '') inline.push(match[2]);
  }
  for (const match of source.matchAll(/<link\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi)) {
    const attributes = parseAttributes(match[1]);
    const rel = (attributes.get('rel') ?? '').toLowerCase().split(/\s+/);
    const href = attributes.get('href');
    if (href && rel.includes('modulepreload')) refs.push(href);
  }
  const local = new Map<string, URL>();
  const external = new Map<string, URL>();
  for (const ref of refs) {
    const url = new URL(ref.trim(), page); // an unparsable reference throws: the bundle is refused
    if (url.protocol === 'data:') {
      inline.push(decodeURIComponent(url.pathname));
      continue;
    }
    url.hash = '';
    (url.origin === page.origin ? local : external).set(url.href, url);
  }
  return { local: [...local.values()], external: [...external.values()], inline };
}

function assembleBundle(
  webUrl: string,
  index: Uint8Array,
  plan: BundlePlan,
  scripts: Array<{ path: string; bytes: Buffer }>,
  opts: BundleOptions,
): BundleResult {
  const origins = new Set<string>();
  const watch = opts.watchOrigins ?? [];
  for (const text of plan.inline) collectOrigins(text, watch, origins);
  for (const script of scripts) collectOrigins(script.bytes.toString('utf8'), watch, origins);
  for (const url of plan.external) {
    if (isLoopbackOrigin(url.origin)) origins.add(url.origin.toLowerCase());
  }
  const assets: BundleAsset[] = [
    { path: 'index.html', sha256: sha256(index) },
    ...scripts.map((script) => ({ path: script.path, sha256: sha256(script.bytes) })),
    ...plan.external.map((url) => ({ path: url.href, sha256: 'external' })),
  ].sort((a, b) => byCodeUnit(a.path, b.path));
  return {
    ok: true,
    webUrl,
    bundleHash: sha256(JSON.stringify(assets.map((asset) => [asset.path, asset.sha256]))),
    assets,
    origins: [...origins].sort(byCodeUnit),
  };
}

const failedBundle = (webUrl: string, error: string): BundleResult => ({
  ok: false,
  webUrl,
  bundleHash: null,
  assets: [],
  origins: [],
  error,
});

const TRANSIENT_SOCKET_CODES = new Set(['ECONNRESET', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED']);

function isTransientSocketError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const seen = new Set<unknown>();
  let cur: unknown = error;
  while (cur && typeof cur === 'object' && !seen.has(cur)) {
    seen.add(cur);
    const code = (cur as { code?: unknown }).code;
    if (typeof code === 'string' && TRANSIENT_SOCKET_CODES.has(code)) return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return /ECONNRESET|socket hang up|other side closed/i.test(describeError(error));
}

async function fetchHop(url: string, opts: { timeoutMs?: number; headers?: Record<string, string> }): Promise<Response> {
  // Closing after each GET keeps idle preview servers (such as Vite's 5 s
  // keep-alive timeout) from handing back a half-closed pooled socket; one
  // retry still covers a server reset mid-flight on an idempotent GET.
  const headers = new Headers(opts.headers);
  headers.set('connection', 'close');
  const timeoutMs = opts.timeoutMs ?? 10_000;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers });
    } catch (error) {
      if (attempt === 0 && isTransientSocketError(error)) continue;
      throw error;
    }
  }
  throw new Error('unreachable');
}

/** GET that follows redirects only within the requested origin. */
export async function fetchSameOrigin(
  url: string,
  opts: { timeoutMs?: number; headers?: Record<string, string> } = {},
): Promise<Response> {
  const origin = new URL(url).origin;
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await fetchHop(current, opts);
    const location = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || location === null) return response;
    await response.body?.cancel();
    const next = new URL(location, current);
    if (next.origin !== origin) throw new Error(`redirect to another origin (${next.origin}) refused`);
    current = next.href;
  }
  throw new Error('too many redirects');
}

const describeError = (error: unknown): string => {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as { cause?: unknown }).cause;
  return cause instanceof Error ? `${error.message}: ${cause.message}` : error.message;
};

/**
 * Read the bundle a web server is serving. Every script must come back with a
 * JavaScript content type: a single-page preview server answers a missing
 * asset with HTTP 200 and the HTML shell, which must not count as a script.
 */
export async function fetchServedBundle(webUrl: string, opts: BundleOptions = {}): Promise<BundleResult> {
  try {
    const pageUrl = `${webUrl.replace(/\/+$/, '')}/`;
    const page = await fetchSameOrigin(pageUrl, { timeoutMs: opts.timeoutMs, headers: { accept: 'text/html' } });
    if (!page.ok) return failedBundle(webUrl, `GET ${pageUrl} returned HTTP ${page.status}`);
    const pageType = page.headers.get('content-type') ?? '';
    if (!HTML_CONTENT_TYPE.test(pageType)) {
      return failedBundle(webUrl, `GET ${pageUrl} returned content-type "${pageType}", not HTML`);
    }
    const index = Buffer.from(await page.arrayBuffer());
    const plan = planBundle(index.toString('utf8'), pageUrl);
    const scripts: Array<{ path: string; bytes: Buffer }> = [];
    for (const url of plan.local) {
      const response = await fetchSameOrigin(url.href, { timeoutMs: opts.timeoutMs });
      if (!response.ok) return failedBundle(webUrl, `script ${url.pathname} returned HTTP ${response.status}`);
      const type = response.headers.get('content-type') ?? '';
      if (!JS_CONTENT_TYPE.test(type)) {
        return failedBundle(
          webUrl,
          `script ${url.pathname} is missing or invalid: HTTP ${response.status} with content-type "${type}", not JavaScript`,
        );
      }
      scripts.push({ path: `${url.pathname}${url.search}`, bytes: Buffer.from(await response.arrayBuffer()) });
    }
    return assembleBundle(webUrl, index, plan, scripts, opts);
  } catch (error) {
    return failedBundle(webUrl, `cannot read the bundle at ${webUrl}: ${describeError(error)}`);
  }
}

/** Read a built dist folder; its hash equals the served hash of the same build. */
export function readDistBundle(distDir: string, opts: BundleOptions = {}): BundleResult {
  const root = path.resolve(distDir);
  const webUrl = pathToFileURL(root).href;
  try {
    const index = fs.readFileSync(path.join(root, 'index.html'));
    const plan = planBundle(index.toString('utf8'), DIST_PAGE_URL);
    const scripts = plan.local.map((url) => {
      const file = path.resolve(root, `.${decodeURIComponent(url.pathname)}`);
      if (!file.startsWith(`${root}${path.sep}`)) throw new Error(`script ${url.pathname} escapes the dist folder`);
      return { path: `${url.pathname}${url.search}`, bytes: fs.readFileSync(file) };
    });
    return assembleBundle(webUrl, index, plan, scripts, opts);
  } catch (error) {
    return failedBundle(webUrl, `cannot read the dist bundle in ${root}: ${describeError(error)}`);
  }
}

/**
 * Does the bundle talk to the expected API?
 * `embedded-origin` (web and API origins differ): the expected origin must be
 * embedded and no other loopback origin may be. `same-origin`: relative URLs
 * are normal, so only a foreign loopback origin is wrong.
 */
export function checkBundleApi(origins: string[], expectedApiUrl: string, mode: BundleApiMode): BundleApiCheck {
  const expected = normalizeOrigin(expectedApiUrl);
  const found = [...new Set(origins.map((origin) => origin.toLowerCase()))].sort(byCodeUnit);
  const foreign = found.filter((origin) => origin !== expected && isLoopbackOrigin(origin));
  if (foreign.length > 0) return { status: 'mismatch', expected, found };
  if (mode === 'embedded-origin' && !found.includes(expected)) {
    return { status: found.length > 0 ? 'mismatch' : 'unknown', expected, found };
  }
  return { status: 'ok', expected, found };
}
