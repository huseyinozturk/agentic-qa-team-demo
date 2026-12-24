// Jailed worker of a route profile (real, Phase 4a of
// docs/adr/startup-onboarding-roadmap.md). The host side is v2/perf/profile.ts.
//
// It opens the given routes one after the other, watches each for a moment, and
// lists the network calls the page made. It only navigates: no click, no typing,
// no form. The browser has no network of its own; the request guard of the
// discovery crawl (v2/discovery/request-guard.ts) fetches what a page reads with
// `GET` or `HEAD` from the application, its API and the hosts the profile allows,
// and refuses the rest. A refused call is still listed, as `blocked`.
//
// Nothing is written to a file. Every credential and session value the browser
// holds is replaced in the result before it is printed, for a guest too. A route
// whose session values cannot be read is listed without its calls.
//
// With `CAPTURE_SESSION_INPUT` the routes are opened in the signed-in session of
// v2/broker/capture-auth.ts. The first route is opened again at the end: when the
// session is gone by then, there is no result at all.
import { chromium, type Page } from 'playwright';
import {
  readBrowserStorage,
  runSignedInCapture,
  SessionValues,
  SignInError,
  succeededWithin,
  takeBrowserProxy,
  waitAtMost,
} from '../broker/capture-auth.ts';
import { NO_BROWSER_NETWORK, READ_TYPES, RequestGuard } from '../discovery/request-guard.ts';
import { deniedAddress, navigationAddress, routeKey } from '../discovery/routes.ts';
import { NetworkRecorder } from './recorder.ts';
import type { RawRouteRun, RawVisit } from './types.ts';

/** What the host passes in `PERF_ROUTES_INPUT`. */
export type RouteRunInput = {
  web_url: string;
  /** Addresses below the base path, in the order to open them. The first one also proves a signed-in session. */
  routes: string[];
  resource_origins: string[];
  max_duration_ms: number;
  /** How long a loaded page is watched for further calls. */
  observe_ms: number;
};

const VIEWPORT = { width: 1280, height: 800 };
const NAVIGATION_TIMEOUT_MS = 15_000;
const LEAVE_TIMEOUT_MS = 5_000;
const IDLE_TIMEOUT_MS = 3_000;
/** How long a page that tried to leave may still finish loading. */
const STOPPED_GRACE_MS = 1_000;
const POLL_MS = 50;
const REFRESH_TIMEOUT_MS = 10_000;
const SIZES_TIMEOUT_MS = 2_000;
const MAX_REDIRECTS = 5;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

class RouteRun {
  private readonly page: Page;
  private readonly guard: RequestGuard;
  private readonly recorder: NetworkRecorder;
  private readonly values: SessionValues;
  private readonly input: RouteRunInput;
  private readonly origin: string;
  private readonly basePath: string;
  private deadline = 0;

  constructor(page: Page, guard: RequestGuard, recorder: NetworkRecorder, values: SessionValues, input: RouteRunInput) {
    this.page = page;
    this.guard = guard;
    this.recorder = recorder;
    this.values = values;
    this.input = input;
    const base = new URL(input.web_url);
    this.origin = base.origin;
    this.basePath = base.pathname.replace(/\/+$/, '');
  }

  private left(ms: number): number {
    return Math.max(1, Math.min(ms, this.deadline - Date.now()));
  }

  async run(): Promise<RawRouteRun> {
    const startedAt = Date.now();
    this.deadline = startedAt + this.input.max_duration_ms;
    this.guard.beginCrawl(this.deadline);
    const visits: RawVisit[] = [];
    let cutShort = false;
    for (const [index, route] of this.input.routes.entries()) {
      if (Date.now() >= this.deadline) {
        cutShort = true;
        break;
      }
      visits.push(await this.visit(index + 1, new URL(`${this.origin}${this.basePath}${route}`)));
      cutShort ||= Date.now() >= this.deadline;
    }
    this.recorder.visit = null;
    const endedAt = Date.now();
    await this.recorder.settle(SIZES_TIMEOUT_MS);
    return { started_at: startedAt, ended_at: endedAt, visits, requests: this.recorder.take(), omitted: this.recorder.omitted, time_limit_reached: cutShort };
  }

  private async visit(number: number, address: URL): Promise<RawVisit> {
    const { page, recorder } = this;
    // What the page before it still sends while it goes away belongs to no visit.
    recorder.visit = null;
    const visit: RawVisit = {
      visit: number, outcome: 'failed', status: null, shown_route: null, tried_to_leave: false, started_at: Date.now(), ended_at: 0,
    };
    // Every route is loaded from a blank page: a hash route would otherwise reuse the document before it.
    const left = await page.goto('about:blank', { timeout: this.left(LEAVE_TIMEOUT_MS) }).then(() => true, () => false);
    visit.started_at = Date.now();
    if (left) {
      recorder.visit = number;
      await this.open(visit, address);
      if (visit.outcome === 'page') await this.watch(visit);
      // Without the session values of this page its calls could not be cleaned, so none of them is kept.
      const known = visit.outcome === 'page' ? this.values.refresh() : this.readSharedStorage();
      if (!(await succeededWithin(known, REFRESH_TIMEOUT_MS))) {
        recorder.forget(number);
        Object.assign(visit, { outcome: 'failed', shown_route: null } satisfies Partial<RawVisit>);
      }
    }
    visit.ended_at = Date.now();
    return visit;
  }

  /**
   * The session values when the route showed no page (a redirect out of the
   * application, a download): the browser is still on the blank page, which has
   * no session storage to read, and no code of the application ran.
   */
  private async readSharedStorage(): Promise<void> {
    const { cookies, origins } = await this.page.context().storageState();
    for (const cookie of cookies) this.values.addCookie(cookie);
    for (const { localStorage: items } of origins) for (const { name, value } of items) this.values.addNamed(name, value);
  }

  /** Open one route and follow its redirects inside the application, each hop as a document of its own. */
  private async open(visit: RawVisit, address: URL): Promise<void> {
    let target = address;
    for (let hops = 0; hops <= MAX_REDIRECTS; hops += 1) {
      this.guard.expect(navigationAddress(target));
      await this.page.goto(navigationAddress(target), { waitUntil: 'commit', timeout: this.left(NAVIGATION_TIMEOUT_MS) }).catch(() => {});
      const answer = this.guard.documentAnswer();
      if (answer === null || answer.kind === 'failed') return;
      visit.status = answer.status;
      if (answer.kind === 'page') {
        visit.outcome = 'page';
        return;
      }
      this.recorder.documentAnswered(answer.status);
      if (answer.kind === 'not_html') {
        visit.outcome = 'not_html';
        return;
      }
      visit.outcome = 'left_app';
      if (answer.to === null || this.routeOf(answer.to) === null || deniedAddress(answer.to, this.basePath) !== null) return;
      target = answer.to;
    }
  }

  /** Wait for the page to load, then watch it: a page that polls shows it only after some time. */
  private async watch(visit: RawVisit): Promise<void> {
    const { page, guard } = this;
    let done = false;
    const load = page.waitForLoadState('load', { timeout: this.left(NAVIGATION_TIMEOUT_MS) }).catch(() => {}).then(() => { done = true; });
    while (!done && !guard.triedToLeave()) await Promise.race([load, sleep(POLL_MS)]);
    await waitAtMost(load, this.left(STOPPED_GRACE_MS));
    await sleep(this.left(this.input.observe_ms));
    await page.waitForLoadState('networkidle', { timeout: this.left(IDLE_TIMEOUT_MS) }).catch(() => {});
    visit.tried_to_leave = guard.triedToLeave();
    visit.shown_route = this.routeOf(new URL(page.url()));
  }

  private routeOf(url: URL): string | null {
    return url.origin === this.origin ? routeKey(url, this.basePath) : null;
  }
}

/** The guard of the discovery crawl; images and fonts are let through too, because they are part of the weight of a page. */
function requestGuard(input: RouteRunInput, values: () => SessionValues | null, recorder: () => NetworkRecorder | null): RequestGuard {
  const base = new URL(input.web_url);
  return new RequestGuard({
    origin: base.origin,
    basePath: base.pathname.replace(/\/+$/, ''),
    resourceOrigins: input.resource_origins,
    readTypes: [...READ_TYPES, 'image', 'font'],
    onAnswer: (response) => {
      for (const { name, value } of response.headersArray()) if (name.toLowerCase() === 'set-cookie') values()?.addSetCookie(value);
    },
    onRefused: (request) => recorder()?.refused(request),
  });
}

async function runAsGuest(input: RouteRunInput): Promise<void> {
  const values = new SessionValues();
  let line: { ok: true; value: RawRouteRun } | { ok: false; error: string };
  const proxy = takeBrowserProxy();
  if (proxy?.password) values.add(proxy.password);
  const browser = await chromium.launch({ headless: true, args: [NO_BROWSER_NETWORK], ...(proxy ? { proxy } : {}) });
  try {
    const context = await browser.newContext({ viewport: VIEWPORT, serviceWorkers: 'block', acceptDownloads: false });
    const page = await context.newPage();
    const devtools = await context.newCDPSession(page);
    const origin = new URL(input.web_url).origin;
    values.refresh = async () => {
      values.addUrl(page.url());
      await readBrowserStorage(context, devtools, origin, values);
    };
    const recorder = new NetworkRecorder({ values, webUrl: input.web_url, fulfilled: true });
    recorder.visit = null;
    recorder.attach(context);
    const guard = requestGuard(input, () => values, () => recorder);
    await guard.install(context, page);
    line = { ok: true, value: values.scrubDeep(await new RouteRun(page, guard, recorder, values, input).run()) };
  } catch (error) {
    // Only an error in this repository's own words is quoted; a browser error can hold text the page chose.
    line = { ok: false, error: values.scrub(error instanceof SignInError ? error.message : 'the browser reported an error') };
  } finally {
    await browser.close().catch(() => {});
  }
  console.log(JSON.stringify(line));
}

async function runSignedIn(input: RouteRunInput): Promise<void> {
  const base = new URL(input.web_url);
  const entry = `${base.origin}${base.pathname.replace(/\/+$/, '')}${input.routes[0]}`;
  let values: SessionValues | null = null;
  let recorder: NetworkRecorder | null = null;
  const guard = requestGuard(input, () => values, () => recorder);
  await runSignedInCapture<RawRouteRun>({
    targetUrl: entry,
    contextOptions: { viewport: VIEWPORT },
    launchArgs: [NO_BROWSER_NETWORK],
    send: (route, signIn) => {
      values = signIn.values; // The guard collects the cookies of a redirect, which the browser never sees.
      return guard.signIn(route, signIn);
    },
    beforeOpen: async (page, sessionValues) => {
      values = sessionValues; // Also when no request of the sign-in went through `send`.
      // Attached after the sign-in: its requests are never recorded.
      recorder = new NetworkRecorder({ values: sessionValues, webUrl: input.web_url, fulfilled: true });
      recorder.visit = null;
      recorder.attach(page.context());
      guard.beginProof();
      await guard.install(page.context(), page);
    },
    capture: async (session) => {
      const run = await new RouteRun(session.page, guard, recorder!, session.values, input).run();
      // The proof covers every route in between: a page that ended the session would have shown a guest's app.
      guard.beginProof();
      await session.open(entry);
      return run;
    },
  });
}

try {
  const input = JSON.parse(process.env.PERF_ROUTES_INPUT ?? '') as RouteRunInput;
  await (process.env.CAPTURE_SESSION_INPUT === undefined ? runAsGuest(input) : runSignedIn(input));
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: `the profile did not start: ${error instanceof Error ? error.message.split('\n')[0] : 'unknown error'}` }));
}
