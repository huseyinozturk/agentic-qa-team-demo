// The network calls of a browser context, jail side (real, Phase 4a of
// docs/adr/startup-onboarding-roadmap.md). Used by the route worker
// (profile-worker.ts) and by the preload of a spec run (spec-attach.ts).
//
// Everything stays in memory. A header value, a query value and a body are
// looked at for two things only, both in this process: to collect the session
// values that must be replaced, and to tell whether two calls are the same. What
// leaves the recorder is names, sizes, times and paths (`RawRequest`), and the
// caller replaces every known session value in it before it prints anything.
//
// Times come from the browser (`request.timing()`), not from the arrival of an
// event: a `requestfinished` event was measured up to 60 ms late.
import crypto from 'node:crypto';
import type { BrowserContext, Page, Request, Response } from 'playwright';
import { waitAtMost, type SessionValues } from '../broker/capture-auth.ts';
import { routeKey } from '../discovery/routes.ts';
import { MAX_REQUESTS, type RawOutcome, type RawRequest } from './types.ts';

/** Query names that only defeat a cache. Two calls that differ in nothing else are the same call. */
const CACHE_BUSTER_RE = /^(?:_|_t|cb|cache_?buster?|no_?cache)$/i;
/** Headers every browser sends; they say nothing about the application. */
const BROWSER_HEADERS_RE =
  /^(?::.*|sec-.*|accept|accept-encoding|accept-language|cache-control|connection|content-length|cookie|dnt|host|origin|pragma|priority|purpose|referer|upgrade-insecure-requests|user-agent)$/i;
const MAX_NAMES = 50;
/** A longer address or name is no use to a reader. It is withheld whole: half a secret would no longer be recognized. */
const MAX_PATH = 2_000;
const MAX_NAME = 200;
/** A start time further away from its event than this is no start time. */
const MAX_CLOCK_DISTANCE_MS = 60_000;

const MAX_BODY_CHARS = 1_000_000;

const listed = (names: Iterable<string>): string[] =>
  [...new Set([...names].map((name) => (name.length > MAX_NAME ? '' : name)))].sort().slice(0, MAX_NAMES);

type Entry = {
  request: Request;
  noticedAt: number;
  endedAt: number | null;
  /** The browser got another answer than the application gave, so its numbers say nothing. */
  replaced: boolean;
  raw: RawRequest;
};

export type RecorderOptions = {
  values: SessionValues;
  /** Base URL of the web surface: a page elsewhere has no route. */
  webUrl: string;
  /** The worker fetches on the page's behalf, so the browser knows the decoded size and not the bytes on the wire. */
  fulfilled?: boolean;
  /** Numbers of the calls seen so far, shared by the recorders of one run. */
  resources?: Map<string, number>;
  /** Also search what a sending request and its JSON answer hold for session values: a spec may sign in itself. */
  readBodies?: boolean;
};

export class NetworkRecorder {
  /** Requests beyond the limit. */
  omitted = 0;
  /** The route visit that new calls belong to. While it is null, nothing is recorded. */
  visit: number | null = 0;
  private readonly options: RecorderOptions;
  private readonly origin: string;
  private readonly basePath: string;
  private readonly entries = new Map<Request, Entry>();
  private readonly resources: Map<string, number>;
  private readonly reading = new Set<Promise<void>>();

  constructor(options: RecorderOptions) {
    this.options = options;
    this.resources = options.resources ?? new Map();
    const base = new URL(options.webUrl);
    this.origin = base.origin;
    this.basePath = base.pathname.replace(/\/+$/, '');
  }

  attach(context: BrowserContext): void {
    context.on('request', (request) => this.started(request));
    context.on('response', (response) => this.track(this.answered(response)));
    context.on('requestfinished', (request) => this.finished(request));
    context.on('requestfailed', (request) => this.failed(request));
  }

  /** A request that never reached the application, whatever the browser was told. */
  refused(request: Request): void {
    this.replace(this.entries.get(request), { outcome: 'blocked', status: null });
  }

  /** The real answer of the last document, which the browser was not given (a redirect, a download). */
  documentAnswered(status: number): void {
    this.replace([...this.entries.values()].findLast((entry) => entry.raw.navigation), { outcome: 'answered', status });
  }

  /** Forget the calls of a route visit. */
  forget(visit: number): void {
    for (const [request, entry] of this.entries) if (entry.raw.visit === visit) this.entries.delete(request);
  }

  /** Wait for the sizes and cookies that are still being read, but no longer than `ms`. */
  async settle(ms: number): Promise<void> {
    await waitAtMost(Promise.all(this.reading), ms);
  }

  /** What was recorded, in the order of the start times. Session values are still in it. */
  take(): RawRequest[] {
    return [...this.entries.values()]
      .map(({ raw, endedAt }) => ({ ...raw, ended_at: raw.outcome === 'pending' ? null : (endedAt ?? raw.started_at) }))
      .sort((a, b) => a.started_at - b.started_at);
  }

  private replace(entry: Entry | undefined, answer: Pick<RawRequest, 'outcome' | 'status'>): void {
    if (!entry) return;
    entry.replaced = true;
    entry.endedAt ??= Date.now();
    Object.assign(entry.raw, { ...answer, response_content_type: null, response_body_bytes: null, transfer_bytes: null });
  }

  private track(work: Promise<void>): void {
    // A page that is gone answers nothing; what was already read stays.
    const job = work.catch(() => {}).finally(() => this.reading.delete(job));
    this.reading.add(job);
  }

  private pageRoute(request: Request): string | null {
    let page: Page;
    let address: string;
    try {
      const frame = request.frame();
      page = frame.page();
      address = request.isNavigationRequest() && frame === page.mainFrame() ? request.url() : page.url();
    } catch {
      // The first request of a new page has no page yet, and one of a service worker never has.
      address = request.isNavigationRequest() ? request.url() : '';
    }
    try {
      const url = new URL(address);
      return url.origin === this.origin && url.href.length <= MAX_PATH ? routeKey(url, this.basePath) : null;
    } catch {
      return null;
    }
  }

  /** The number of a call: the same method, address, query and body always give the same one. */
  private resourceOf(request: Request, url: URL): number {
    const query = [...url.searchParams].filter(([name]) => !CACHE_BUSTER_RE.test(name)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const body = request.postDataBuffer();
    const digest = body === null ? '' : crypto.createHash('sha256').update(body).digest('hex');
    const key = JSON.stringify([request.method(), url.origin, url.pathname, query, digest]);
    const known = this.resources.get(key);
    if (known !== undefined) return known;
    this.resources.set(key, this.resources.size + 1);
    return this.resources.size;
  }

  private started(request: Request): void {
    const { values } = this.options;
    const headers = request.headers();
    values.addHeaders(headers);
    values.addUrl(request.url());
    if (this.options.readBodies) this.readSentBody(request);
    if (this.visit === null) return;
    let url: URL;
    try {
      url = new URL(request.url());
    } catch {
      return;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return; // data: and blob: never reach a network.
    if (this.entries.size >= MAX_REQUESTS) {
      this.omitted += 1;
      return;
    }
    const noticedAt = Date.now();
    this.entries.set(request, {
      request,
      noticedAt,
      endedAt: null,
      replaced: false,
      raw: {
        method: request.method(),
        origin: url.origin,
        path: url.pathname.length > MAX_PATH ? '/[withheld]' : url.pathname,
        query_params: listed(url.searchParams.keys()),
        resource: this.resourceOf(request, url),
        resource_type: request.resourceType(),
        navigation: request.isNavigationRequest(),
        page_route: this.pageRoute(request),
        visit: this.visit,
        outcome: 'pending',
        status: null,
        started_at: noticedAt,
        ended_at: null,
        request_content_type: headers['content-type']?.slice(0, MAX_PATH) ?? null,
        response_content_type: null,
        request_body_bytes: request.postDataBuffer()?.byteLength ?? 0,
        response_body_bytes: null,
        transfer_bytes: null,
        request_header_names: listed(Object.keys(headers).filter((name) => !BROWSER_HEADERS_RE.test(name))),
        redirected: request.redirectedFrom() !== null,
      },
    });
  }

  /** The named secrets in a JSON or form body, for example the password of a sign-in. */
  private readSentBody(request: Request): void {
    const text = request.postData();
    if (text === null || text.length > MAX_BODY_CHARS) return;
    const { values } = this.options;
    try {
      if (/^\s*[{[]/.test(text)) values.addNamed('', JSON.parse(text));
      // A form can send one name several times.
      else for (const [name, value] of new URLSearchParams(text)) values.addNamed(name, value);
    } catch {
      // No body with named values.
    }
  }

  private async answered(response: Response): Promise<void> {
    const { values, readBodies } = this.options;
    const request = response.request();
    const headers = response.headers();
    const entry = this.entries.get(request);
    if (entry && !entry.replaced) {
      entry.raw.status = response.status();
      entry.raw.response_content_type = headers['content-type']?.slice(0, MAX_PATH) ?? null;
    }
    // A cookie can be replaced before anybody reads the cookie jar.
    for (const header of await response.headerValues('set-cookie')) values.addSetCookie(header);
    // A token that a sign-in answers with, before the page stores it.
    if (!readBodies || ['GET', 'HEAD', 'OPTIONS'].includes(request.method()) || !/json/i.test(headers['content-type'] ?? '')) return;
    if (Number(headers['content-length']) > MAX_BODY_CHARS) return;
    const text = await response.text();
    if (text.length <= MAX_BODY_CHARS) values.addNamed('', JSON.parse(text));
  }

  /** Use the browser's own times where it has them. */
  private times(entry: Entry): void {
    const { startTime, responseEnd } = entry.request.timing();
    if (!(startTime > 0) || Math.abs(startTime - entry.noticedAt) > MAX_CLOCK_DISTANCE_MS) return;
    entry.raw.started_at = startTime;
    if (responseEnd >= 0) entry.endedAt = startTime + responseEnd;
  }

  private finished(request: Request): void {
    const entry = this.entries.get(request);
    if (!entry) return;
    entry.endedAt = Date.now();
    this.times(entry);
    if (entry.raw.outcome === 'pending') entry.raw.outcome = 'answered';
    this.track(this.sizes(entry));
  }

  private failed(request: Request): void {
    const entry = this.entries.get(request);
    if (!entry) return;
    entry.endedAt = Date.now();
    this.times(entry);
    if (entry.raw.outcome !== 'pending') return;
    const reason = request.failure()?.errorText ?? '';
    const outcome: RawOutcome = reason.startsWith('net::ERR_BLOCKED_BY_CLIENT') ? 'blocked' : reason === 'net::ERR_ABORTED' ? 'aborted' : 'failed';
    entry.raw.outcome = outcome;
  }

  private async sizes(entry: Entry): Promise<void> {
    const response = await entry.request.response();
    if (!response || entry.replaced) return;
    const { responseBodySize, responseHeadersSize } = await entry.request.sizes();
    if (entry.replaced) return;
    // An answer to `HEAD` declares the length of a body it does not send.
    const headers = entry.raw.method === 'HEAD' ? { 'content-length': '0' } : response.headers();
    const encoded = /^(?:gzip|br|deflate|zstd)/i.test(headers['content-encoding'] ?? '');
    const declared = /^\d{1,15}$/.test(headers['content-length'] ?? '') ? Number(headers['content-length']) : null;
    let size: { body: number | null; wire: number | null };
    if (this.options.fulfilled) {
      // The browser's own number is wrong for an answer the worker passed on: 0 for a short one. The answer itself is counted.
      const body = !encoded && declared !== null ? declared : (await response.body()).byteLength;
      size = { body, wire: encoded ? declared : body };
    } else {
      // Without a declared length the number includes the few bytes that frame each chunk.
      const measured = Math.max(0, responseBodySize);
      size = { body: encoded ? null : (declared ?? measured), wire: measured };
    }
    if (entry.replaced) return;
    entry.raw.response_body_bytes = size.body;
    entry.raw.transfer_bytes = size.wire === null ? null : size.wire + Math.max(0, responseHeadersSize);
  }
}
