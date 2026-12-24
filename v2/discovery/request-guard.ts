// The network of a discovery crawl, jail side (real, Phase 3 of
// docs/adr/startup-onboarding-roadmap.md).
//
// The crawler's browser has no network of its own: Chromium starts with
// `NO_BROWSER_NETWORK`, which resolves no host name and no address. Every
// request a page makes is paused, and this guard decides whether the worker
// fetches it on the page's behalf. So what Chromium does not show to the guard
// (a beacon sent while a page unloads, a prerendered page, a shared worker, a
// WebSocket, a browser report) goes nowhere instead of reaching the app.
//
// While crawling, the guard lets through:
// - the one document the crawler itself asked for. A page that navigates on its
//   own (a script, a form, a refresh header) stays where it is, and the address
//   becomes a link the crawler may follow by its own rules;
// - scripts, style sheets and data the page reads with `GET` or `HEAD` from the
//   app, its API and the hosts the profile allows.
// Everything else is refused: every other method, every frame and popup, every
// other origin, and every address on the deny-list (v2/discovery/routes.ts).
// A redirect is never followed by the browser. Its target is judged like any
// other address.
//
// The sign-in of an actor (`signIn`) follows the same rules, with one addition:
// the sign-in form may send its `POST` while the browser is still on the
// sign-in route.
import type { APIResponse, BrowserContext, Page, Request, Route } from 'playwright';
import type { SignInRequest } from '../broker/capture-auth.ts';
import { deniedAddress, fullyDecoded, routeKey } from './routes.ts';

/** Chromium switch: no name and no address resolves, so only requests the worker answers can succeed. */
export const NO_BROWSER_NETWORK = '--host-resolver-rules=MAP * ~NOTFOUND';

export type GuardPolicy = {
  /** Origin of the app: the only one a document may come from. */
  origin: string;
  /** Path of the app's base URL without a trailing slash, or an empty string. */
  basePath: string;
  /** Other origins the page may read scripts and data from. */
  resourceOrigins: readonly string[];
  /** Resource types the page may read while it is open; by default what a page needs to render (`READ_TYPES`). */
  readTypes?: readonly string[];
  /** Sees every answer the guard fetched, to collect the session values in it. */
  onAnswer?: (response: APIResponse) => void;
  /** Sees every request the guard refused or did not pass on as it was answered. */
  onRefused?: (request: Request) => void;
};

/** What became of the document the crawler asked for. */
export type DocumentAnswer =
  | { kind: 'page'; status: number }
  | { kind: 'redirect'; status: number; to: URL | null }
  | { kind: 'not_html'; status: number }
  | { kind: 'failed' };

export type BlockedRequests = {
  /** Requests with a method other than `GET` and `HEAD`. */
  writes: number;
  /** Navigations a page started on its own, frames and popups. */
  navigations: number;
  /** Requests for an address on the deny-list. */
  denied: number;
  /** Requests to an origin that is not allowed. */
  off_origin: number;
};

const READ_METHODS = ['GET', 'HEAD'];
/** What a page needs to render. Images, fonts, media, event streams and prefetches add nothing to an inventory. */
export const READ_TYPES: readonly string[] = ['script', 'stylesheet', 'xhr', 'fetch'];
/** The app's own code may carry a denied word in its file name (`Checkout-a1b2.js`), and only there. */
const CODE_FILE_RE = /^[^;/\\\p{C}]*\.(?:[cm]?js|css|tsx?|jsx|vue|svelte)$/iu;
/** Headers some frameworks read as the real method of a request. */
const METHOD_OVERRIDE_RE = /^x-(?:http-)?method(?:-override)?$/i;
const REDIRECTS = [301, 302, 303, 307, 308];
const MAX_REDIRECTS = 5;
const MAX_PROOF_DOCUMENTS = 10;
const MAX_PAGE_ADDRESSES = 50;
const FETCH_TIMEOUT_MS = 10_000;
const SIGN_IN_FETCH_TIMEOUT_MS = 20_000;

function withoutHash(address: string): string {
  return address.split('#')[0]!;
}

function parseUrl(address: string, base?: string): URL | null {
  try {
    const url = new URL(address, base);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/** The target of a redirect answer; undefined when the answer is none, null when it names no web address. */
function redirectTarget(response: APIResponse, requested: string): URL | null | undefined {
  if (!REDIRECTS.includes(response.status())) return undefined;
  const { location } = response.headers();
  return location === undefined ? null : parseUrl(location, requested);
}

/**
 * Answer a redirect with a page that opens its target, so that the next hop is
 * a request of its own. `route.fetch` has already put every cookie of the
 * redirect into the cookie jar; joined into one header they would be broken.
 */
async function hop(route: Route, target: URL): Promise<void> {
  await route.fulfill({
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
    body: `<!doctype html><script>location.replace(${JSON.stringify(target.href).replaceAll('<', '\\u003c')})</script>`,
  });
}

/** Whether a request would change something: its method is not among `methods`, or a header names another one. */
function changesSomething(request: Request, methods: readonly string[]): boolean {
  return !methods.includes(request.method()) || Object.keys(request.headers()).some((name) => METHOD_OVERRIDE_RE.test(name));
}

/**
 * A code file by the folder it is in: a server may read `/logout;v=1.js` and
 * `/logout/app.js` as the sign-out, so only the name of the file is left out.
 */
function withoutCodeName(url: URL): URL {
  const cut = url.pathname.lastIndexOf('/') + 1;
  const [folder, name] = [url.pathname.slice(0, cut), url.pathname.slice(cut)].map(fullyDecoded);
  if (folder === null || name === null || folder.includes(';') || !CODE_FILE_RE.test(name)) return url;
  const judged = new URL(url);
  judged.pathname = url.pathname.slice(0, cut);
  return judged;
}

/** The query of an address the owner named in the profile; its path and hash route are the owner's choice. */
function withoutOwnPath(url: URL, own: readonly string[], basePath: string): URL {
  const path = (address: URL): string => `${address.origin}${address.pathname.replace(/\/+$/, '')}`;
  const named = own.map((address) => new URL(address)).find((address) => path(address) === path(url));
  if (named === undefined) return url;
  const judged = new URL(url);
  judged.pathname = basePath || '/';
  if (judged.hash === named.hash) judged.hash = '';
  return judged;
}

export class RequestGuard {
  readonly blocked: BlockedRequests = { writes: 0, navigations: 0, denied: 0, off_origin: 0 };
  private readonly policy: GuardPolicy;
  private page: Page | null = null;
  /** `proof`: a signed-in session opens its entry page and may be redirected on the way. */
  private phase: 'proof' | 'crawl' = 'crawl';
  private proofDocuments = 0;
  private expected: string | null = null;
  private answer: DocumentAnswer | null = null;
  private deadline = Number.POSITIVE_INFINITY;
  private addresses: string[] = [];
  private stopped = false;

  constructor(policy: GuardPolicy) {
    this.policy = policy;
  }

  /** Take over every request of the context. Registered last, so it runs before any other route handler. */
  async install(context: BrowserContext, page: Page): Promise<void> {
    this.page = page;
    await context.route('**/*', (route) => this.handle(route));
    context.on('page', (popup) => {
      popup.close().catch(() => {}); // It was refused its document already.
    });
    // The sign-in may have left some behind.
    await Promise.all(context.pages().map((other) => (other === page ? undefined : other.close().catch(() => {}))));
  }

  /** Let the session open its entry page: same rules, but redirects and the app's own navigations are followed. */
  beginProof(): void {
    this.phase = 'proof';
    this.proofDocuments = 0;
    this.deadline = Number.POSITIVE_INFINITY;
  }

  /** From now on only `expect`ed documents open, and after `deadline` nothing does. */
  beginCrawl(deadline: number): void {
    this.phase = 'crawl';
    this.deadline = deadline;
    this.expected = null;
  }

  /** Announce the one document the crawler opens next. */
  expect(address: string): void {
    this.expected = withoutHash(address);
    this.answer = null;
    this.addresses = [];
    this.stopped = false;
  }

  /** What the announced document answered; null when it was never requested. */
  documentAnswer(): DocumentAnswer | null {
    return this.answer;
  }

  /** Where the current page tried to go on its own. */
  pageAddresses(): readonly string[] {
    return this.addresses;
  }

  /**
   * Whether the current page tried to leave. Chromium stops reading a page that
   * starts a navigation while it loads, so its load event may never come.
   */
  triedToLeave(): boolean {
    return this.stopped;
  }

  /**
   * Requests of the page that signs in, from the sign-in screen until the proof
   * begins. The rules are those of the crawl, except that the page may open any
   * page of the app's origin that is not on the deny-list, and that the sign-in
   * form may send its `POST` (`formMaySend`). A redirect never repeats that data.
   */
  async signIn(route: Route, { page, addresses, formMaySend }: SignInRequest): Promise<void> {
    const request = route.request();
    const document = this.isMainDocument(request, page);
    try {
      const url = parseUrl(request.url());
      if (url === null) return await this.refuse(route, document);
      if (changesSomething(request, formMaySend ? [...READ_METHODS, 'POST'] : READ_METHODS)) {
        this.blocked.writes += 1;
        return await this.refuse(route, document);
      }
      if (request.isNavigationRequest() && !document) {
        this.blocked.navigations += 1;
        return await this.refuse(route, false);
      }
      const type = request.resourceType();
      if (!document && !READ_TYPES.includes(type)) return await this.refuse(route, false);
      if (document ? url.origin !== this.policy.origin : !this.allowedOrigin(url)) {
        this.blocked.off_origin += 1;
        return await this.refuse(route, document);
      }
      if (this.denied(url, type, addresses)) {
        this.blocked.denied += 1;
        return await this.refuse(route, document);
      }
      const response = await route.fetch({ maxRedirects: 0, timeout: SIGN_IN_FETCH_TIMEOUT_MS });
      this.policy.onAnswer?.(response);
      const target = redirectTarget(response, url.href);
      if (target === undefined) return await route.fulfill({ response });
      const repeatsData = !READ_METHODS.includes(request.method()) && response.status() >= 307;
      if (target === null || repeatsData) return await this.refuse(route, document);
      if (!document) return await this.follow(route, target, addresses);
      await this.openNext(route, target);
    } catch {
      await route.abort('failed').catch(() => {}); // The page is gone, or the app did not answer.
    }
  }

  private allowedOrigin(url: URL): boolean {
    return url.origin === this.policy.origin || this.policy.resourceOrigins.includes(url.origin);
  }

  /** Whether an address is on the deny-list; `own` are the addresses the profile itself names for the sign-in. */
  private denied(url: URL, type: string, own: readonly string[] = []): boolean {
    const judged = type === 'script' || type === 'stylesheet' ? withoutCodeName(url) : url;
    return deniedAddress(withoutOwnPath(judged, own, this.policy.basePath), this.policy.basePath) !== null;
  }

  /** Let the page open the target of a redirect, but never one on another origin. */
  private async openNext(route: Route, target: URL): Promise<void> {
    if (target.origin === this.policy.origin) return hop(route, target);
    this.blocked.off_origin += 1;
    await this.refuse(route, true);
  }

  private timeout(): number {
    return Math.max(1, Math.min(FETCH_TIMEOUT_MS, this.deadline - Date.now()));
  }

  /** Read a redirected resource hop by hop; each hop passes the same rules. */
  private async follow(route: Route, first: URL, own: readonly string[] = []): Promise<void> {
    let target: URL | null = first;
    for (let hops = 0; target !== null && hops < MAX_REDIRECTS; hops += 1) {
      if (!this.allowedOrigin(target)) {
        this.blocked.off_origin += 1;
        break;
      }
      if (this.denied(target, 'redirect', own)) {
        this.blocked.denied += 1;
        break;
      }
      const client = route.request().frame().page().context().request;
      const response = await client.get(target.href, { maxRedirects: 0, timeout: this.timeout() });
      this.policy.onAnswer?.(response);
      const next = redirectTarget(response, target.href);
      if (next === undefined) return route.fulfill({ response });
      target = next;
    }
    await route.abort('blockedbyclient');
  }

  /** Refuse a request. A top-level document gets "no content", which leaves the current page in place. */
  private async refuse(route: Route, document: boolean): Promise<void> {
    this.policy.onRefused?.(route.request());
    if (!document) return route.abort('blockedbyclient');
    this.stopped = true;
    await route.fulfill({ status: 204 });
  }

  private isMainDocument(request: Request, page: Page): boolean {
    if (!request.isNavigationRequest()) return false;
    try {
      return request.frame() === page.mainFrame();
    } catch {
      return false; // The first request of a new page has no frame yet.
    }
  }

  private async handle(route: Route): Promise<void> {
    const request = route.request();
    const document = this.isMainDocument(request, this.page!);
    try {
      const url = parseUrl(request.url());
      if (url === null || Date.now() >= this.deadline) return await this.refuse(route, document);
      if (changesSomething(request, READ_METHODS)) {
        this.blocked.writes += 1;
        return await this.refuse(route, document);
      }
      if (document) return await this.openDocument(route, url);
      if (request.isNavigationRequest()) {
        this.blocked.navigations += 1;
        return await this.refuse(route, false);
      }
      await this.readResource(route, url);
    } catch {
      await route.abort('failed').catch(() => {}); // The page is gone, or the app did not answer in time.
    }
  }

  private async openDocument(route: Route, url: URL): Promise<void> {
    const proof = this.phase === 'proof';
    const wanted = proof ? this.proofDocuments < MAX_PROOF_DOCUMENTS : withoutHash(url.href) === this.expected;
    if (!wanted) {
      this.blocked.navigations += 1;
      if (this.addresses.length < MAX_PAGE_ADDRESSES) this.addresses.push(url.href);
      return this.refuse(route, true);
    }
    this.expected = null;
    this.proofDocuments += 1;
    this.answer = { kind: 'failed' };
    if (url.origin !== this.policy.origin || this.denied(url, 'document')) {
      this.blocked[url.origin === this.policy.origin ? 'denied' : 'off_origin'] += 1;
      return this.refuse(route, true);
    }
    // Another application can live on the same origin, beside the base path.
    if (routeKey(url, this.policy.basePath) === null) {
      this.blocked.navigations += 1;
      return this.refuse(route, true);
    }
    const response = await route.fetch({ maxRedirects: 0, timeout: this.timeout() });
    this.policy.onAnswer?.(response);
    const status = response.status();
    const target = redirectTarget(response, url.href);
    if (target !== undefined) {
      this.answer = { kind: 'redirect', status, to: target };
      return proof && target !== null ? this.openNext(route, target) : this.refuse(route, true);
    }
    const type = response.headers()['content-type'] ?? 'text/html';
    if (status === 204 || status === 205 || !/^\s*(?:text\/html|application\/xhtml\+xml)\b/i.test(type)) {
      this.answer = { kind: 'not_html', status };
      return this.refuse(route, true);
    }
    this.answer = { kind: 'page', status };
    await route.fulfill({ response });
  }

  private async readResource(route: Route, url: URL): Promise<void> {
    const type = route.request().resourceType();
    if (!(this.policy.readTypes ?? READ_TYPES).includes(type)) return this.refuse(route, false);
    if (!this.allowedOrigin(url)) {
      this.blocked.off_origin += 1;
      return this.refuse(route, false);
    }
    if (this.denied(url, type)) {
      this.blocked.denied += 1;
      return this.refuse(route, false);
    }
    const response = await route.fetch({ maxRedirects: 0, timeout: this.timeout() });
    this.policy.onAnswer?.(response);
    const target = redirectTarget(response, url.href);
    if (target === undefined) return route.fulfill({ response });
    if (target === null) return this.refuse(route, false);
    await this.follow(route, target);
  }
}
