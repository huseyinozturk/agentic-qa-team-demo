// Signed-in captures, jail side: sign a browser in as one test account, prove
// it, and hand the page to a capture. Used by v2/broker/aria-worker.ts,
// v2/visual-capture-worker.ts and v2/discovery/crawler-worker.ts; the host side is
// v2/orchestrator/capture-session.ts, which describes the whole contract.
//
// This module runs only inside the runner jail, so it imports nothing but
// Playwright and the pure scrubbing helpers. The session lives in the browser
// context's memory: no storage state, cookie or token is written to a file.
//
// - A capture runs only after the sign-in is proven on the page it captures:
//   the profile's signed-in marker is visible, the page is no error answer and
//   not the sign-in route, and the same marker was not visible to a guest.
//   Anything else is an error, never a guest page.
// - Every credential and every session value seen on the way (cookies, storage
//   tokens, authorization headers, tokens in the sign-in answer) is replaced in
//   the result and in errors before the worker prints them.
// - The page is not trusted. Its storage is read through the browser and never
//   through the page's own scripts, and what the page throws is never quoted.
import {
  chromium,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type CDPSession,
  type Frame,
  type Locator,
  type Page,
  type Request,
  type Response,
  type Route,
} from 'playwright';
import { actorEnvKey, CAPTURE_SESSION_STARTED, scrubSecrets, secretForms } from '../orchestrator/actor-env.ts';
import type { TargetProfileAuth, TargetProfileAuthLocator } from '../profile.ts';

/** What the host passes in `CAPTURE_SESSION_INPUT`; the credentials travel beside it as `QA_ACTOR_*`. */
export type CaptureSessionInput = {
  actor: string;
  auth: TargetProfileAuth;
  web_url: string;
  api_url?: string;
};

/** The worker's last stdout line; the host drops `session_values` after scrubbing with them. */
export type SignedInCaptureLine =
  | { ok: true; value: unknown; session_values: string[] }
  | { ok: false; error: string; session_values: string[] };

const NAVIGATION_TIMEOUT_MS = 20_000;
const ELEMENT_TIMEOUT_MS = 10_000;
const SIGN_IN_TIMEOUT_MS = 15_000;
/** How long a page may still leave the sign-in route or an error answer on its own (a client-side redirect). */
const RECOVERY_GRACE_MS = 5_000;
const IDLE_TIMEOUT_MS = 10_000;
const ANSWER_TIMEOUT_MS = 5_000;
const FIELD_TIMEOUT_MS = 1_000;
const SETTLE_MS = 500;
const POLL_MS = 150;
const MAX_ANSWER_CHARS = 1_000_000;
const MAX_ERROR_CHARS = 500;

/**
 * An error in this module's own words. The message of any other error may hold
 * text or an address that the page chose, so it is never quoted.
 */
export class SignInError extends Error {}

// ---------------------------------------------------------------- session values

const SECRET_NAME_RE = /token|jwt|session|(?:^|[^a-z])sid(?![a-z])|(?:^|[^a-z])auth(?!or(?!i[sz]))|bearer|secret|credential|csrf|xsrf|api[_-]?key|passw/i;
const JWT_RE = /^[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*$/;
const UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const WORDS_RE = /^[A-Za-z]+(?:[ _-][A-Za-z]+)*$/;
/** Shorter values (`true`, `1`, `en`) cannot be told apart from page text and are not secrets. */
const MIN_NAMED_SECRET = 6;
const MIN_COOKIE_SECRET = 8;
const MIN_PART_SECRET = 16;

function looksOpaque(value: string): boolean {
  if (UUID_RE.test(value)) return false;
  return JWT_RE.test(value) || (/^[A-Za-z0-9_=~+.-]{20,}$/.test(value) && /[A-Za-z]/.test(value) && /\d/.test(value));
}

/** The credentials and session values of one capture, and the scrubbing with them. */
export class SessionValues {
  private readonly values = new Set<string>();
  /** Collects what the browser holds by now; set as soon as there is a page to ask. */
  refresh: () => Promise<void> = async () => {};

  get size(): number {
    return this.values.size;
  }

  /** Longest first, so a value that contains another one is replaced whole. */
  list(): string[] {
    return [...this.values].sort((a, b) => b.length - a.length);
  }

  /**
   * Every text a page may show for these values: as they are, URL-encoded, or
   * escaped for JSON or HTML. In lower case, for a search that ignores case.
   */
  shownForms(): string[] {
    return [...new Set(this.list().flatMap((value) => secretForms(value)).map((form) => form.toLowerCase()))];
  }

  /** Record a value that is secret for certain, with the forms and parts a page may show of it. */
  add(value: string): void {
    if (typeof value !== 'string' || value.trim() === '') return;
    const forms = new Set([value]);
    try {
      forms.add(decodeURIComponent(value));
    } catch {
      // Not URL-encoded; the raw form still applies.
    }
    for (const form of [...forms]) {
      // A signed cookie (`s:<id>.<signature>`) or a JWT is shown in parts too.
      for (const part of form.split(/[^A-Za-z0-9_+/=-]+/)) if (part.length >= MIN_PART_SECRET) forms.add(part);
      // A page snapshot collapses white space.
      forms.add(form.replace(/\s+/g, ' ').trim());
    }
    // The aria snapshot doubles a single quote inside a quoted key.
    for (const form of [...forms]) if (form.includes("'")) forms.add(form.replaceAll("'", "''"));
    for (const form of forms) this.values.add(form);
  }

  /** Record a named value when its name or its shape says it is a secret; JSON is searched field by field. */
  addNamed(name: string, value: unknown, depth = 0): void {
    if (depth > 6 || value === null || value === undefined) return;
    if (typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) this.addNamed(Array.isArray(value) ? name : key, item, depth + 1);
      return;
    }
    if (typeof value !== 'string') return;
    if (/^\s*[{["]/.test(value)) {
      try {
        this.addNamed(name, JSON.parse(value), depth + 1);
        return;
      } catch {
        // Plain text that only starts like JSON.
      }
    }
    // `Bearer <token>`, as a header value or kept that way in storage.
    const bare = value.replace(/^(?:Bearer|Basic|Token)\s+(?=\S+$)/i, '');
    if ((SECRET_NAME_RE.test(name) && bare.length >= MIN_NAMED_SECRET) || looksOpaque(bare)) this.add(bare);
  }

  addCookie(cookie: { name: string; value: string; httpOnly: boolean }): void {
    if (cookie.httpOnly && cookie.value.length >= MIN_NAMED_SECRET) this.add(cookie.value);
    // A cookie a script can read may also be a preference (`theme=dark-mode`).
    else if (cookie.value.length >= MIN_COOKIE_SECRET && !WORDS_RE.test(cookie.value)) this.add(cookie.value);
    else this.addNamed(cookie.name, cookie.value);
  }

  /** One `Set-Cookie` header. The browser may refuse its cookie, or replace it before the cookie jar is read. */
  addSetCookie(header: string): void {
    const [pair, ...attributes] = header.split(';');
    const separator = pair.indexOf('=');
    if (separator < 0) return;
    this.addCookie({
      name: pair.slice(0, separator).trim(),
      value: pair.slice(separator + 1).trim().replace(/^"(.*)"$/, '$1'),
      httpOnly: attributes.some((attribute) => attribute.trim().toLowerCase() === 'httponly'),
    });
  }

  addHeaders(headers: Record<string, string>): void {
    for (const [name, value] of Object.entries(headers)) if (SECRET_NAME_RE.test(name)) this.addNamed(name, value);
  }

  addUrl(raw: string): void {
    try {
      const url = new URL(raw);
      for (const query of [url.search, url.hash.slice(url.hash.indexOf('?') + 1)]) {
        for (const [name, value] of new URLSearchParams(query)) this.addNamed(name, value);
      }
    } catch {
      // Not a URL.
    }
  }

  scrub(text: string): string {
    return scrubSecrets(text, this.list());
  }

  /** Scrub every string value of JSON-like data; keys are the worker's own. */
  scrubDeep<T>(value: T): T {
    if (typeof value === 'string') return this.scrub(value) as T;
    if (Array.isArray(value)) return value.map((item) => this.scrubDeep(item)) as T;
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.scrubDeep(item)])) as T;
    }
    return value;
  }
}

// ---------------------------------------------------------------- page helpers

/**
 * Playwright's proxy settings for the per-run egress proxy in `HTTPS_PROXY`;
 * null for a loopback target. The proxy variables carry the proxy's token, so
 * they are removed here: the browser is a child process and would inherit
 * them. Node's own `fetch` keeps the proxy, which it reads at process start.
 */
export function takeBrowserProxy(
  env: NodeJS.ProcessEnv = process.env,
): { server: string; username?: string; password?: string; bypass: string } | null {
  const proxyUrl = env.HTTPS_PROXY ?? '';
  for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']) delete env[name];
  if (!proxyUrl) return null;
  // Playwright takes structured credentials so Chromium authenticates CONNECT
  // instead of receiving the raw URL.
  const parsed = new URL(proxyUrl);
  return {
    server: `${parsed.protocol}//${parsed.host}`,
    ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
    ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
    bypass: '127.0.0.1,localhost,::1',
  };
}

/** Why a URL is not on the app's origin; null when it is. */
export function offOriginProblem(url: string, origin: string): string | null {
  let actual: string;
  try {
    actual = new URL(url).origin;
  } catch {
    return 'origin mismatch: invalid URL';
  }
  return actual === origin ? null : `origin mismatch: expected ${origin}, got ${actual}`;
}

/** What a request navigates: the captured page, another top-level page (a popup), a frame inside a page, or nothing. */
function navigationKind(request: Request, page: Page): 'page' | 'popup' | 'frame' | null {
  if (!request.isNavigationRequest()) return null;
  try {
    const frame = request.frame();
    if (frame === page.mainFrame()) return 'page';
    return frame.parentFrame() === null ? 'popup' : 'frame';
  } catch {
    return 'popup'; // Playwright has no frame yet for the first request of a new page.
  }
}

/** What `send` may know about the sign-in when it decides about one request. */
export type SignInRequest = {
  /** The page that signs in; every other page is a popup. */
  page: Page;
  values: SessionValues;
  /** The addresses the profile names for the sign-in: its screen, and the request of an API mode. */
  addresses: readonly string[];
  /**
   * Whether the page may send data: only in mode `form`, once the form is being
   * filled in, and until the page leaves the sign-in route for the first time.
   */
  formMaySend: boolean;
};

export type SendRequest = (route: Route, signIn: SignInRequest) => Promise<void>;

type OriginLock = {
  /** The captured page's first attempt to leave the app's origin, or null. */
  violation(): string | null;
  /** Whether a request to another origin was aborted while the sign-in was under way. */
  blockedSignInRequest(): boolean;
};

/**
 * Keep every page and frame on the app's origin: a form or link that points
 * elsewhere is aborted before its request leaves, so it cannot carry the
 * credentials away. During the sign-in the same goes for a script's request
 * that sends data (`POST`, `PUT`, `PATCH`, `DELETE`) to an origin that is
 * neither the app's nor its API's. Playwright does not intercept a server
 * redirect; that one is caught on arrival, and the jail's network rules decide
 * what it can reach.
 */
export async function lockToOrigin(
  context: BrowserContext,
  page: Page,
  origin: string,
  signIn: { underWay: () => boolean; origins: readonly string[] },
  send: (route: Route) => Promise<void>,
): Promise<OriginLock> {
  let violation: string | null = null;
  let blocked = false;
  await context.route('**/*', async (route) => {
    const request = route.request();
    const kind = navigationKind(request, page);
    const sendsData = !kind && signIn.underWay() && !['GET', 'HEAD', 'OPTIONS'].includes(request.method());
    const allowed = kind ? [origin] : sendsData ? signIn.origins : null;
    if (allowed?.every((item) => offOriginProblem(request.url(), item) !== null)) {
      if (kind === 'page') violation ??= offOriginProblem(request.url(), origin);
      else blocked ||= signIn.underWay();
      await route.abort('blockedbyclient');
      return;
    }
    await send(route);
  });
  page.on('framenavigated', (frame) => {
    // Neither the blank page nor Chromium's error page after an abort is a document of another site.
    if (frame === page.mainFrame() && !/^(?:about:blank$|chrome-error:)/.test(frame.url())) violation ??= offOriginProblem(frame.url(), origin);
  });
  return { violation: () => violation, blockedSignInRequest: () => blocked };
}

/** A further page of the same browser, on the app's origin like the first one. */
export type LockedView = {
  context: BrowserContext;
  page: Page;
  /** Throw unless the page is where it should be; for a signed-in view also unless it holds the session. */
  confirm(): Promise<void>;
};

/** Open a second context, locked to the app's origin before its first request. The caller closes it. */
export async function openLockedView(browser: Browser, options: BrowserContextOptions, origin: string): Promise<LockedView> {
  const context = await browser.newContext({ ...options, serviceWorkers: 'block', acceptDownloads: false });
  const page = await context.newPage();
  const lock = await lockToOrigin(context, page, origin, { underWay: () => false, origins: [] }, (route) => route.continue());
  return {
    context,
    page,
    confirm: async () => {
      const problem = lock.violation() ?? offOriginProblem(page.url(), origin);
      if (problem) throw new SignInError(problem);
    },
  };
}

/** The address of a route: below the base path of the app, which `new URL(route, base)` would drop. */
export function surfaceUrl(base: string, route: string): string {
  return `${base.replace(/\/+$/, '')}${route}`;
}

/** Path plus hash route, without query, trailing slash or letter case: what tells the sign-in screen apart. */
function routeKey(raw: string): string {
  const url = new URL(raw);
  const trim = (value: string): string => value.replace(/\/+$/, '').toLowerCase();
  const hash = /^#!?\//.test(url.hash) ? trim(url.hash.replace(/^#!?/, '').split('?')[0]) : '';
  return `${trim(url.pathname)}#${hash}`;
}

/** `includeHidden`: also a role that something keeps from assistive technology, for example an open dialog over it. */
function locate(page: Page, target: TargetProfileAuthLocator, includeHidden = false): Locator {
  if ('label' in target) return page.getByLabel(target.label, { exact: true });
  if ('placeholder' in target) return page.getByPlaceholder(target.placeholder, { exact: true });
  if ('role' in target) {
    const role = target.role as Parameters<Page['getByRole']>[0];
    return page.getByRole(role, { ...(target.name === undefined ? {} : { name: target.name, exact: true }), ...(includeHidden ? { includeHidden } : {}) });
  }
  if ('text' in target) return page.getByText(target.text, { exact: true });
  if ('testid' in target) return page.getByTestId(target.testid);
  // The profile accepts no quote or backslash in a field name.
  return page.locator(`[name="${target.field}"]`);
}

/** The single visible element a profile locator names. */
async function visibleElement(page: Page, target: TargetProfileAuthLocator, where: string): Promise<Locator> {
  const visible = locate(page, target).filter({ visible: true });
  try {
    await visible.first().waitFor({ state: 'visible', timeout: ELEMENT_TIMEOUT_MS });
  } catch {
    throw new SignInError(`the sign-in screen shows no element for auth.${where}`);
  }
  const count = await visible.count();
  if (count !== 1) throw new SignInError(`auth.${where} matches ${count} visible elements on the sign-in screen; name exactly one`);
  return visible;
}

/** The first line of an error that no page can have written. */
function firstLine(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split('\n')[0];
}

/** Why a browser call failed, without its message: that one can hold text or an address the page chose. */
function browserReason(error: unknown): string {
  if (!(error instanceof Error)) return 'the browser reported an error';
  const network = /^page\.goto: (net::ERR_[A-Z0-9_]{1,60})\b/.exec(error.message);
  if (network) return network[1];
  return error.name === 'TimeoutError' ? 'it timed out' : 'the browser reported an error';
}

/** Wait for `work`, which runs a script in the page's own world; what the page throws there is not quoted. */
export async function inPage<T>(what: string, work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch {
    throw new SignInError(`${what} failed in the page`);
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait for `work`, but no longer than `ms`; the timer does not keep the worker process alive. */
export async function waitAtMost(work: Promise<unknown>, ms: number): Promise<void> {
  await Promise.race([work, new Promise((resolve) => setTimeout(resolve, ms).unref())]);
}

/** Whether `work` succeeded within `ms`. An error counts as no, also one that comes later. */
export async function succeededWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let done = false;
  await waitAtMost(work.then(() => { done = true; }).catch(() => {}), ms);
  return done;
}

// ---------------------------------------------------------------- the session

export type SignedInSession = {
  context: BrowserContext;
  page: Page;
  /** Open a URL of the app and return once it is proven to be a signed-in page. */
  open(url: string): Promise<void>;
  /** Throw unless the current page is still signed in; also records session values issued since. */
  confirm(): Promise<void>;
  /** Every credential and session value seen so far. */
  values: SessionValues;
  /** Elements that show a credential or session value, to be masked in a screenshot. */
  secretElements(): Promise<Locator[]>;
  /** How many values are known; a growth tells that a value was issued in between. */
  knownValues(): number;
  /** Whether the page still shows the marker, on the app's origin and not on the sign-in route. A dialog may lie over the marker. */
  stillSignedIn(): Promise<boolean>;
  /**
   * A second context with the cookies and the local storage of this session, and no
   * second sign-in. Its `confirm` asks for the marker in the document, visible or
   * not, because a small screen may fold it away.
   */
  secondView(options: BrowserContextOptions): Promise<LockedView>;
};

type Credentials = { user: string; secret: string };

async function signIn(
  browser: Browser,
  input: CaptureSessionInput,
  credentials: Credentials,
  values: SessionValues,
  contextOptions: BrowserContextOptions,
  send: SendRequest,
): Promise<SignedInSession> {
  const { auth } = input;
  const origin = new URL(input.web_url).origin;
  const loginUrl = surfaceUrl(input.web_url, auth.login_path);
  const loginKey = routeKey(loginUrl);
  let requestedKey = loginKey;
  let documentStatus = 200;
  let signingIn = false;
  /** The submitted form led to the sign-in route again. */
  let returned = false;
  /** The page has shown another route since the sign-in began. It stays true: a page can also rewrite its address back. */
  let left = false;
  /** The last refusal of a request the sign-in form sent. A page that comes with one proves no sign-in. */
  let refusal: string | null = null;
  /** The POST requests that the page sent during the sign-in and that have no answer yet. One of them is the sign-in itself. */
  const pendingPosts = new Set<Request>();
  const reading = new Set<Promise<unknown>>();

  const context = await browser.newContext({ ...contextOptions, serviceWorkers: 'block', acceptDownloads: false });
  const page = await context.newPage();
  const devtools = await context.newCDPSession(page);
  const isLoginRoute = (): boolean => {
    try {
      return routeKey(page.url()) === loginKey;
    } catch {
      return false;
    }
  };
  const requestBase = auth.request?.surface === 'api' ? input.api_url : input.web_url;
  const addresses = [loginUrl, ...(auth.request && requestBase !== undefined ? [surfaceUrl(requestBase, auth.request.path)] : [])];
  const lock = await lockToOrigin(context, page, origin, {
    underWay: () => signingIn,
    origins: [origin, ...(input.api_url === undefined ? [] : [new URL(input.api_url).origin])],
  }, (route) => send(route, { page, values, addresses, formMaySend: auth.mode === 'form' && signingIn && !left && isLoginRoute() }));

  context.on('request', (request) => {
    values.addHeaders(request.headers());
    values.addUrl(request.url());
    if (signingIn && request.method() === 'POST') pendingPosts.add(request);
  });
  context.on('requestfailed', (request) => { pendingPosts.delete(request); });
  const readAnswer = async (response: Response): Promise<void> => {
    try {
      const headers = response.headers();
      if (!/json/i.test(headers['content-type'] ?? '') || Number(headers['content-length']) > MAX_ANSWER_CHARS) return;
      const text = await response.text();
      if (text.length <= MAX_ANSWER_CHARS) values.addNamed('', JSON.parse(text));
    } catch {
      // No readable JSON body, so no token in it.
    }
  };
  const readCookies = async (response: Response): Promise<void> => {
    try {
      for (const header of await response.headerValues('set-cookie')) values.addSetCookie(header);
    } catch {
      // The page is gone; the cookie jar still has what it accepted.
    }
  };
  context.on('response', (response) => {
    const request = response.request();
    // Also an answer that comes after the sign-in was taken for done.
    const isOfSignIn = pendingPosts.delete(request);
    if (navigationKind(request, page) === 'page') documentStatus = response.status();
    const posted = request.method() === 'POST';
    if (posted && (signingIn || isOfSignIn) && response.status() >= 400) refusal = `HTTP ${response.status()} for POST ${new URL(request.url()).pathname}`;
    if (!signingIn) return;
    const job = Promise.all([readCookies(response), ...(posted ? [readAnswer(response)] : [])]).finally(() => reading.delete(job));
    reading.add(job);
  });

  page.on('framenavigated', (frame) => {
    if (!signingIn || frame !== page.mainFrame()) return;
    if (isLoginRoute()) returned = true;
    else left = true;
  });
  const markerVisible = async (): Promise<boolean> => {
    try {
      return (await locate(page, auth.signed_in_marker).filter({ visible: true }).count()) > 0;
    } catch {
      return false; // The page is navigating; the caller asks again.
    }
  };
  const assertOrigin = (): void => {
    const problem = lock.violation() ?? offOriginProblem(page.url(), origin);
    if (problem) throw new SignInError(problem);
  };
  const goto = async (url: string): Promise<void> => {
    try {
      await page.goto(url, { waitUntil: 'load', timeout: NAVIGATION_TIMEOUT_MS });
    } catch (error) {
      throw new SignInError(lock.violation() ?? `could not open ${new URL(url).pathname}: ${browserReason(error)}`);
    }
    assertOrigin();
  };
  const settle = async (): Promise<void> => {
    // A polling app never goes idle; the marker is the proof, not the silence.
    await page.waitForLoadState('networkidle', { timeout: IDLE_TIMEOUT_MS }).catch(() => {});
    await page.waitForTimeout(SETTLE_MS);
  };
  const collect = async (): Promise<void> => {
    values.addUrl(page.url());
    await waitAtMost(Promise.all(reading), ANSWER_TIMEOUT_MS);
    await readBrowserStorage(context, devtools, origin, values);
  };
  values.refresh = collect;
  // The sign-in route may itself be the requested page, or the address of
  // an app that signs in without leaving it: then the marker decides.
  const isSentBack = (): boolean => isLoginRoute() && requestedKey !== loginKey;
  // An error answer can come in the app's own shell, marker included.
  const isRefused = (): boolean => documentStatus >= 400 || refusal !== null;
  const isRuledOut = (): boolean => isSentBack() || isRefused();
  // Asked again after the look at the page: an answer can come in the meantime.
  const showsSignedIn = async (): Promise<boolean> => !isRuledOut() && (await markerVisible()) && !isRuledOut();
  /**
   * An app may draw its signed-in shell before it knows the answer to the sign-in. So the
   * marker counts only when it still stands there after every request of the form was
   * answered. A request that stays open, as of a page that polls, costs the time until the
   * deadline and nothing else.
   */
  const isStillSignedInOnceAnswered = async (deadline: number): Promise<boolean> => {
    do {
      // The page may be ahead of the events that say what it sent and what came back.
      await waitAtMost(page.evaluate(() => {}).catch(() => {}), ANSWER_TIMEOUT_MS);
      await sleep(POLL_MS);
    } while (pendingPosts.size > 0 && refusal === null && Date.now() < deadline);
    assertOrigin();
    return showsSignedIn();
  };
  /** Wait until the signed-in marker shows on a page that is no error answer and not the sign-in route. */
  const waitForSignedIn = async (what: string): Promise<void> => {
    let deadline = Date.now() + SIGN_IN_TIMEOUT_MS;
    let shortened = false;
    for (;;) {
      assertOrigin();
      if ((await showsSignedIn()) && (!signingIn || (await isStillSignedInOnceAnswered(deadline)))) return;
      const [sentBack, refused] = [isSentBack(), isRefused()];
      if ((sentBack || returned || refused) && !shortened) {
        deadline = Math.min(deadline, Date.now() + RECOVERY_GRACE_MS);
        shortened = true;
      }
      if (Date.now() >= deadline) {
        const status = documentStatus >= 400 ? ` (HTTP ${documentStatus})` : '';
        if (sentBack || returned) throw new SignInError(`${what}: the app shows the sign-in route ${auth.login_path} again${status}`);
        if (refused) throw new SignInError(`${what}: the answer is an error${status}, so auth.signed_in_marker would prove nothing`);
        throw new SignInError(`${what}: the signed-in marker auth.signed_in_marker is not visible`);
      }
      await sleep(POLL_MS);
    }
  };

  // 1. The sign-in screen as a guest. A marker that a guest can see proves nothing.
  await goto(loginUrl);
  if (documentStatus >= 400) throw new SignInError(`the sign-in route ${auth.login_path} answered HTTP ${documentStatus}`);
  await settle();
  assertOrigin();
  if (!isLoginRoute()) throw new SignInError(`auth.login_path ${auth.login_path} is not the sign-in screen: a guest is sent to another route`);
  if (await markerVisible()) {
    throw new SignInError('auth.signed_in_marker is visible before the sign-in, so it cannot prove one; name an element that only signed-in users see');
  }

  // 2. Sign in.
  console.log(CAPTURE_SESSION_STARTED);
  signingIn = true;
  if (auth.form) {
    const { form } = auth;
    try {
      await (await visibleElement(page, form.user, 'form.user')).fill(credentials.user, { timeout: ELEMENT_TIMEOUT_MS });
      await (await visibleElement(page, form.secret, 'form.secret')).fill(credentials.secret, { timeout: ELEMENT_TIMEOUT_MS });
      await (await visibleElement(page, form.submit, 'form.submit')).click({ timeout: ELEMENT_TIMEOUT_MS });
    } catch (error) {
      assertOrigin();
      if (error instanceof SignInError) throw error;
      throw new SignInError(`could not fill in the sign-in form: ${browserReason(error)}`);
    }
    try {
      await waitForSignedIn('the sign-in form was submitted');
    } catch (error) {
      if (!(error instanceof SignInError)) throw error;
      const answered = refusal ? `; the app answered ${refusal}` : '';
      const blocked = lock.blockedSignInRequest() ? '; a request to another origin was blocked' : '';
      throw new SignInError(`${error.message}${answered}${blocked}`);
    }
  } else {
    await signInByRequest(context, page, input, credentials, values);
  }
  await collect();
  signingIn = false;
  // The current document was loaded as a guest. Leave it, so that the next URL
  // is loaded with the session even when it differs only in its hash route.
  if (!auth.form) await page.goto('about:blank');

  const confirm = async (): Promise<void> => {
    assertOrigin();
    if (isSentBack()) throw new SignInError(`the app shows the sign-in route ${auth.login_path} again`);
    if (documentStatus >= 400) throw new SignInError(`the page answered HTTP ${documentStatus}, so auth.signed_in_marker proves nothing`);
    if (refusal !== null) throw new SignInError(`the app answered ${refusal} to the sign-in, so auth.signed_in_marker proves nothing`);
    if (!(await markerVisible())) throw new SignInError('the page is no longer signed in: auth.signed_in_marker is not visible');
    await collect();
  };
  return {
    context,
    page,
    open: async (url) => {
      const problem = offOriginProblem(url, origin);
      if (problem) throw new SignInError(problem);
      requestedKey = routeKey(url);
      documentStatus = 200;
      returned = false;
      refusal = null;
      await goto(url);
      await waitForSignedIn('the requested page did not open signed in');
      await settle();
      await confirm();
    },
    confirm,
    values,
    knownValues: () => values.size,
    stillSignedIn: async () => {
      if (lock.violation() !== null || offOriginProblem(page.url(), origin) !== null || isRuledOut()) return false;
      return (await locate(page, auth.signed_in_marker, true).filter({ visible: true }).count()) > 0;
    },
    secondView: async (options) => {
      const view = await openLockedView(browser, { ...contextOptions, ...options, storageState: await context.storageState() }, origin);
      const viewDevtools = await view.context.newCDPSession(view.page);
      view.context.on('request', (request) => {
        values.addHeaders(request.headers());
        values.addUrl(request.url());
      });
      return {
        ...view,
        confirm: async () => {
          await view.confirm();
          if (routeKey(view.page.url()) === loginKey && requestedKey !== loginKey) throw new SignInError('the second view shows the sign-in route');
          if ((await locate(view.page, auth.signed_in_marker, true).count()) === 0) throw new SignInError('the second view does not hold the session');
          // What the app stored here may be new, and the page may show it.
          await readBrowserStorage(view.context, viewDevtools, origin, values);
        },
      };
    },
    secretElements: async () => {
      const found: Array<{ frame: Frame; elements: Locator[] }> = [];
      const forms = values.shownForms();
      for (const frame of page.frames()) {
        // Also those that match nothing yet: the page may render one just before the screenshot.
        const elements = forms.flatMap((form) => [frame.getByText(form), frame.getByPlaceholder(form)]);
        const fields = frame.locator('input:not([type="hidden"]), textarea');
        try {
          for (let index = 0, count = await fields.count(); index < count; index += 1) {
            const field = fields.nth(index);
            const shown = (await field.inputValue({ timeout: FIELD_TIMEOUT_MS })).toLowerCase();
            if (forms.some((form) => shown.includes(form))) elements.push(field);
          }
        } catch {
          // The page removed a field meanwhile. The others moved up, so one of them may be unread: mask them all.
          elements.push(fields);
        }
        found.push({ frame, elements });
      }
      // A frame that is gone shows nothing, and a mask in it would fail the screenshot.
      return found.flatMap(({ frame, elements }) => (frame.isDetached() ? [] : elements));
    },
  };
}

/**
 * Record what the browser holds for the app: cookies, local and session
 * storage. Both reads go through the browser. In the page's own world the
 * application could replace what they call, to leave a token out or to throw it.
 */
export async function readBrowserStorage(context: BrowserContext, devtools: CDPSession, origin: string, values: SessionValues): Promise<void> {
  const read = async (): Promise<void> => {
    const { cookies, origins } = await context.storageState();
    for (const cookie of cookies) values.addCookie(cookie);
    for (const { localStorage: items } of origins) for (const { name, value } of items) values.addNamed(name, value);
    const session = await devtools.send('DOMStorage.getDOMStorageItems', { storageId: { securityOrigin: origin, isLocalStorage: false } });
    for (const [name, value] of session.entries) values.addNamed(name, value);
  };
  try {
    // A navigation can take the page away from the first attempt; a second failure ends the capture.
    await read().catch(() => sleep(SETTLE_MS).then(read));
  } catch {
    throw new SignInError('the cookies and the storage of the page could not be read');
  }
}

/** `api-cookie` and `api-json`: post the credentials and keep what the answer gives. */
async function signInByRequest(
  context: BrowserContext,
  page: Page,
  input: CaptureSessionInput,
  credentials: Credentials,
  values: SessionValues,
): Promise<void> {
  const { request, token, mode } = input.auth;
  const base = request?.surface === 'api' ? input.api_url : input.web_url;
  if (!request || !base) throw new SignInError(`auth mode ${mode} has no request or no base URL for its surface`);
  const what = `POST ${request.path}`;
  let status: number;
  let cookies: string[];
  let text: string;
  let tooLarge: boolean;
  try {
    // The context's own client shares its cookie jar. It must not follow a
    // redirect: that would repeat the credentials to whatever host it names.
    const response = await context.request.post(surfaceUrl(base, request.path), {
      data: { [request.user_field]: credentials.user, [request.secret_field]: credentials.secret },
      headers: { accept: 'application/json', origin: new URL(input.web_url).origin },
      maxRedirects: 0,
      timeout: SIGN_IN_TIMEOUT_MS,
    });
    status = response.status();
    cookies = response.headersArray().filter((header) => header.name.toLowerCase() === 'set-cookie').map((header) => header.value);
    tooLarge = Number(response.headers()['content-length']) > MAX_ANSWER_CHARS;
    text = tooLarge ? '' : await response.text();
    tooLarge ||= text.length > MAX_ANSWER_CHARS;
  } catch (error) {
    throw new SignInError(`${what} failed: ${firstLine(error)}`);
  }
  let answer: unknown = null;
  try {
    if (!tooLarge) answer = JSON.parse(text);
  } catch {
    // Only `api-json` needs a JSON body.
  }
  values.addNamed('', answer);
  for (const cookie of cookies) values.addSetCookie(cookie);
  // The body is never quoted: an error answer can repeat a credential or a session.
  if (status < 200 || status > 299) throw new SignInError(`${what} was refused with HTTP ${status}`);
  if (!token) {
    if (cookies.length === 0) throw new SignInError(`${what} answered HTTP ${status} but set no cookie`);
    return;
  }
  if (tooLarge) throw new SignInError(`${what} answered HTTP ${status} with a body over ${MAX_ANSWER_CHARS} characters, which is not searched for a token`);
  const issued = token.response_field
    .split('.')
    .reduce<unknown>(
      (value, key) => (value && typeof value === 'object' && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined),
      answer,
    );
  if (typeof issued !== 'string' || issued.length < MIN_NAMED_SECRET) {
    throw new SignInError(`${what} answered HTTP ${status} without a token in ${token.response_field}`);
  }
  values.add(issued);
  if (token.store === 'cookie') {
    if (!/^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]+$/.test(issued)) throw new SignInError(`the token of ${what} cannot be stored as a cookie`);
    await context.addCookies([{ name: token.key, value: issued, url: new URL(input.web_url).origin }]);
    return;
  }
  // The page is still the app's sign-in screen, so this is the app's own storage.
  await inPage('storing the token', page.evaluate(
    ({ area, key, value }) => (area === 'local-storage' ? localStorage : sessionStorage).setItem(key, value),
    { area: token.store, key: token.key, value: issued },
  ));
}

// ---------------------------------------------------------------- the worker's entry point

/**
 * Sign in, open `targetUrl`, run `capture` on the proven signed-in page and
 * print one result line. The page is checked again after the capture, so a
 * session that ends in between gives an error and no result.
 */
export async function runSignedInCapture<T>(opts: {
  targetUrl: string;
  contextOptions?: BrowserContextOptions;
  /** Extra Chromium switches. */
  launchArgs?: string[];
  /** How a request that the origin lock allows is sent; by default the browser sends it. */
  send?: SendRequest;
  /** Called once after the sign-in, before `targetUrl` opens: a listener added here does not hear the sign-in screen. */
  beforeOpen?: (page: Page, values: SessionValues) => void | Promise<void>;
  capture: (session: SignedInSession) => Promise<T>;
  /**
   * Adds to a value that is already captured and confirmed. Whatever goes wrong in
   * it, that value stands as it was.
   */
  extend?: (session: SignedInSession, value: T) => Promise<T>;
  /** Cuts the scrubbed value to size before it is printed; a value cut earlier could hold half a secret. */
  bound?: (scrubbed: T) => T;
  /** Removes what `capture` wrote to a file; called when there is no result. */
  discard?: () => void;
}): Promise<void> {
  const values = new SessionValues();
  let line: SignedInCaptureLine;
  let browser: Browser | null = null;
  try {
    const input = JSON.parse(process.env.CAPTURE_SESSION_INPUT ?? '') as CaptureSessionInput;
    const take = (kind: 'USER' | 'SECRET'): string => {
      const key = actorEnvKey(input.actor, kind);
      const value = process.env[key];
      // The browser is a child process and has no use for the credentials.
      delete process.env[key];
      if (!value) throw new SignInError(`the worker received no ${kind.toLowerCase()} for actor "${input.actor}"`);
      values.add(value);
      return value;
    };
    const credentials = { user: take('USER'), secret: take('SECRET') };
    const proxy = takeBrowserProxy();
    if (proxy?.password) values.add(proxy.password);
    try {
      browser = await chromium.launch({ headless: true, args: opts.launchArgs ?? [], ...(proxy ? { proxy } : {}) });
    } catch (error) {
      throw new SignInError(`the browser did not start: ${firstLine(error)}`);
    }
    const send: SendRequest = opts.send ?? ((route) => route.continue());
    const session = await signIn(browser, input, credentials, values, opts.contextOptions ?? {}, send);
    await opts.beforeOpen?.(session.page, values);
    await session.open(opts.targetUrl);
    let value = await opts.capture(session);
    await session.confirm();
    if (opts.extend) {
      try {
        const extended = await opts.extend(session, value);
        // A value that was issued meanwhile must be known before anything is scrubbed.
        if (await succeededWithin(values.refresh(), 2 * ANSWER_TIMEOUT_MS)) value = extended;
      } catch {
        // The confirmed value stands.
      }
    }
    const scrubbed = values.scrubDeep(value);
    line = { ok: true, value: opts.bound ? opts.bound(scrubbed) : scrubbed, session_values: values.list() };
  } catch (error) {
    opts.discard?.();
    // The reason can name an address the page chose, with a value in it that was not collected yet.
    await waitAtMost(values.refresh().catch(() => {}), 2 * ANSWER_TIMEOUT_MS);
    const reason = error instanceof SignInError ? error.message : `the capture failed: ${browserReason(error)}`;
    line = { ok: false, error: values.scrub(reason).slice(0, MAX_ERROR_CHARS), session_values: values.list() };
  } finally {
    await browser?.close().catch(() => {});
  }
  console.log(JSON.stringify(line));
}
