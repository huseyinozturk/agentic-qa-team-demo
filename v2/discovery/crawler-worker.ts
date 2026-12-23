// Jailed worker of the discovery crawl (real, Phase 3 of
// docs/adr/startup-onboarding-roadmap.md). The host side is
// v2/discovery/crawler.ts.
//
// It opens the app's routes one by one and lists what a visitor could see:
// titles, headings, controls, forms and links. It only navigates. It never
// clicks, types or submits, and its request guard (request-guard.ts) refuses
// everything a page tries on its own: other methods than GET and HEAD, other
// origins, frames, popups and every address on the deny-list (routes.ts).
//
// The page is not trusted:
// - It is read in an isolated script world. The page's own scripts cannot
//   change what the reader calls, and the reader calls DOM methods through
//   their prototypes, so an element named like one of them changes nothing.
// - The reader never reads what is in a field. A text that is too long is left
//   out whole, because half a secret would no longer be recognized.
// - Every credential and session value the browser holds is replaced in the
//   whole result before it is printed, for a guest too. The host then cleans
//   every text again (v2/visual-page-text.ts).
//
// With `CAPTURE_SESSION_INPUT` the crawl runs in the signed-in session of
// v2/broker/capture-auth.ts. The entry page is opened again at the end: when
// the session is gone by then, there is no result at all.
import { chromium, type BrowserContext, type CDPSession, type Page } from 'playwright';
import {
  readBrowserStorage,
  runSignedInCapture,
  SessionValues,
  SignInError,
  succeededWithin,
  takeBrowserProxy,
  waitAtMost,
} from '../broker/capture-auth.ts';
import { NO_BROWSER_NETWORK, RequestGuard } from './request-guard.ts';
import { deniedAddress, deniedWord, isFilePath, navigationAddress, routeKey, type CrawlLimits } from './routes.ts';

/** What the host passes in `DISCOVERY_CRAWL_INPUT`. */
export type CrawlInput = {
  web_url: string;
  /** Routes to start from, below the base path. */
  seeds: string[];
  /** The route a signed-in session opens to prove itself. */
  entry: string;
  resource_origins: string[];
  limits: CrawlLimits;
};

export type RawControl = { role: string; label: string; has_testid: boolean };
export type RawForm = { action_path: string | null; method: string; declared: boolean; field_labels: string[] };

/** One opened route. `redirects_to` is a route, or null when the target is outside the app or denied. */
export type RawRoute = {
  route: string;
  depth: number;
  outcome: 'page' | 'redirect' | 'not_html' | 'failed';
  status: number | null;
  redirects_to: string | null;
  title: string;
  headings: string[];
  controls: RawControl[];
  forms: RawForm[];
  links: string[];
  skipped_denied_links: string[];
  /** Facts left out because they were too long or too many. */
  omitted: number;
};

export type RawCrawl = {
  routes: RawRoute[];
  /** Start routes on the deny-list; they were not opened. */
  denied_seeds: string[];
  /** Which limits kept the crawl from being complete. */
  limits_reached: Array<'routes' | 'depth' | 'time' | 'unresponsive_page'>;
  blocked_requests: { writes: number; navigations: number; denied: number; off_origin: number };
};

type PageLink = { href: string; label: string };
type PageFacts = Pick<RawRoute, 'title' | 'headings' | 'controls' | 'omitted'> & {
  base: string;
  forms: Array<{ action: string | null; method: string | null; field_labels: string[] }>;
  links: PageLink[];
};

const VIEWPORT = { width: 1280, height: 800 };
const NAVIGATION_TIMEOUT_MS = 15_000;
const LEAVE_TIMEOUT_MS = 5_000;
const IDLE_TIMEOUT_MS = 3_000;
const SETTLE_MS = 150;
/** How long a page that tried to leave may still finish loading. */
const STOPPED_GRACE_MS = 1_000;
const POLL_MS = 50;
const READ_TIMEOUT_MS = 5_000;
const REFRESH_TIMEOUT_MS = 10_000;
const MAX_QUEUE = 2_000;
/** All page texts of one crawl together; later routes keep only their address and status. */
const MAX_TEXT_CHARS = 4_000_000;
const READ_LIMITS = { text: 300, headings: 20, controls: 60, forms: 10, fields: 25, links: 500, href: 2_048, linkLabel: 2_000 };
const MAX_LISTED_LINKS = 100;

// Runs in the page's isolated world. Plain JavaScript on purpose: its source is
// sent to the browser.
function readPage(limits) {
  let omitted = 0;
  const one = (el, selector) => Element.prototype.querySelector.call(el, selector);
  const all = (root, selector) =>
    Array.from((root instanceof Document ? Document : root instanceof ShadowRoot ? ShadowRoot : Element).prototype.querySelectorAll.call(root, selector)) as any[];
  const attr = (el, name) => Element.prototype.getAttribute.call(el, name);
  const has = (el, name) => Element.prototype.hasAttribute.call(el, name);
  const shadowOf = Object.getOwnPropertyDescriptor(Element.prototype, 'shadowRoot').get;
  const tagOf = Object.getOwnPropertyDescriptor(Element.prototype, 'localName').get;
  const textOf = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent').get;
  const innerTextOf = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'innerText').get;
  const collapse = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();

  // The document and every open shadow root in it.
  const roots: any[] = [document];
  for (let index = 0; index < roots.length && roots.length < 200; index += 1) {
    for (const el of all(roots[index], '*')) {
      const shadow = shadowOf.call(el);
      if (shadow) roots.push(shadow);
    }
  }
  const find = (selector) => roots.flatMap((root) => all(root, selector));
  const visible = (el) => Element.prototype.checkVisibility.call(el, { checkVisibilityCSS: true });

  // The text around fields, never the text in them: options and typed text are data.
  const FIELDS = 'select, textarea, datalist, [contenteditable]';
  const plain = (el) => {
    if (!one(el, FIELDS)) return collapse(el instanceof HTMLElement ? innerTextOf.call(el) : textOf.call(el));
    const walker = Document.prototype.createTreeWalker.call(document, el, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (node) =>
      node instanceof Element && Element.prototype.matches.call(node, `${FIELDS}, script, style, template`) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT);
    let text = '';
    while (walker.nextNode()) if (walker.currentNode instanceof Text) text += walker.currentNode.data;
    return collapse(text);
  };
  const kept = (text) => {
    if (text.length <= limits.text) return text;
    omitted += 1;
    return '';
  };
  const byIds = (el) => {
    const root = Node.prototype.getRootNode.call(el);
    return collapse(
      String(attr(el, 'aria-labelledby') ?? '').split(/\s+/).filter(Boolean).slice(0, 5)
        .map((id) => all(root instanceof ShadowRoot ? root : document, `[id="${CSS.escape(id)}"]`)[0])
        .map((target) => (target ? plain(target) : '')).join(' '),
    );
  };
  const BUTTON_TYPES = { submit: 'Submit', reset: 'Reset', button: '', image: 'Submit' };
  const labelOf = (el) => {
    const named = byIds(el) || collapse(attr(el, 'aria-label'));
    if (named) return kept(named);
    const tag = tagOf.call(el);
    const type = String(attr(el, 'type') ?? '').toLowerCase();
    if (tag === 'input' && Object.hasOwn(BUTTON_TYPES, type)) {
      return kept(collapse(attr(el, type === 'image' ? 'alt' : 'value')) || BUTTON_TYPES[type]);
    }
    if (tag === 'input' || tag === 'select' || tag === 'textarea') {
      const labels = Array.from(el.labels ?? []).map(plain).filter(Boolean).join(' ');
      return kept(collapse(labels || attr(el, 'placeholder') || attr(el, 'title') || attr(el, 'name')));
    }
    if (has(el, 'contenteditable')) return kept(collapse(attr(el, 'title')));
    return kept(plain(el) || collapse(attr(el, 'title')));
  };
  const INPUT_ROLES = {
    submit: 'button', reset: 'button', button: 'button', image: 'button', checkbox: 'checkbox', radio: 'radio',
    range: 'slider', number: 'spinbutton', search: 'searchbox',
  };
  const roleOf = (el) => {
    const given = String(attr(el, 'role') ?? '').trim().split(/\s+/)[0].toLowerCase();
    if (/^[a-z]{2,32}$/.test(given)) return given;
    const tag = tagOf.call(el);
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'select') return 'combobox';
    const type = String(attr(el, 'type') ?? '').toLowerCase();
    return tag === 'input' && Object.hasOwn(INPUT_ROLES, type) ? INPUT_ROLES[type] : 'textbox';
  };
  const TEST_IDS = ['data-testid', 'data-test-id', 'data-test', 'data-cy', 'data-qa'];
  const bounded = (items, max) => {
    omitted += Math.max(0, items.length - max);
    return items.slice(0, max);
  };

  const headings = bounded(find('h1, h2, h3, h4, h5, h6, [role="heading"]').filter(visible), limits.headings).map((el) => kept(plain(el))).filter(Boolean);
  const controls = bounded(
    find(
      'button, input:not([type="hidden" i]), select, textarea, summary, [contenteditable=""], [contenteditable="true"], ' +
        ['button', 'tab', 'menuitem', 'checkbox', 'switch', 'radio', 'combobox', 'textbox', 'searchbox', 'slider', 'spinbutton'].map((role) => `[role="${role}"]`).join(', '),
    ).filter(visible),
    limits.controls,
  ).map((el) => ({ role: roleOf(el), label: labelOf(el), has_testid: TEST_IDS.some((name) => has(el, name)) }));
  const forms = bounded(find('form'), limits.forms).map((form) => ({
    action: has(form, 'action') ? String(attr(form, 'action')).slice(0, limits.href) : null,
    method: has(form, 'method') ? String(attr(form, 'method')).slice(0, 16) : null,
    field_labels: bounded(
      all(form, 'input, select, textarea').filter((el) => !/^(?:hidden|submit|reset|button|image)$/i.test(attr(el, 'type') ?? '')),
      limits.fields,
    ).map(labelOf).filter(Boolean),
  }));
  // Everything a person may take for the name of a link; a picture in it can be its only name.
  const namesOf = (el) => [byIds(el), attr(el, 'aria-label'), attr(el, 'title'), attr(el, 'alt')];
  const namesInside = (el) => [
    ...all(el, '[aria-labelledby], [aria-label], [title], [alt]').flatMap(namesOf),
    ...all(el, 'svg title, svg desc').map((node) => textOf.call(node)),
  ];
  const links = bounded(find('a[href], area[href]').filter((el) => !has(el, 'download')), limits.links)
    .map((el) => ({
      href: String(attr(el, 'href')),
      label: [namesOf(el).join(' '), namesInside(el).join(' '), plain(el)].map((text) => collapse(text).slice(0, limits.linkLabel)).join(' '),
    }))
    .filter((link) => {
      if (link.href.length <= limits.href) return true;
      omitted += 1;
      return false;
    });
  const title = all(document, 'title')[0];
  return { title: title ? kept(collapse(textOf.call(title))) : '', headings, controls, forms, links, base: String(document.baseURI), omitted };
}

/** Read the current page in a script world of its own; null when it does not answer in time. */
async function readFacts(devtools: CDPSession, timeout: number): Promise<PageFacts | null> {
  const read = async (): Promise<PageFacts | null> => {
    const { frameTree } = await devtools.send('Page.getFrameTree');
    const world = await devtools.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'qa-discovery' });
    const { result, exceptionDetails } = await devtools.send('Runtime.evaluate', {
      contextId: world.executionContextId,
      expression: `(${String(readPage)})(${JSON.stringify(READ_LIMITS)})`,
      returnByValue: true,
      timeout,
    });
    return exceptionDetails ? null : (result.value as PageFacts);
  };
  let facts: PageFacts | null = null;
  await waitAtMost(read().then((value) => { facts = value; }, () => {}), timeout + 500);
  return facts;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type CrawlTarget = { route: string; address: string; depth: number };

class Crawl {
  private readonly page: Page;
  private readonly devtools: CDPSession;
  private readonly guard: RequestGuard;
  private readonly values: SessionValues;
  private readonly input: CrawlInput;
  private readonly origin: string;
  private readonly basePath: string;
  private readonly seen = new Set<string>();
  private readonly queue: CrawlTarget[] = [];
  /** Routes that an address or a link text named as dangerous anywhere in this crawl. No other link to them is followed. */
  private readonly deniedRoutes = new Set<string>();
  private readonly reached = new Set<RawCrawl['limits_reached'][number]>();
  private readonly routes: RawRoute[] = [];
  private textBudget = MAX_TEXT_CHARS;
  private deadline = 0;

  constructor(page: Page, devtools: CDPSession, guard: RequestGuard, values: SessionValues, input: CrawlInput) {
    this.page = page;
    this.devtools = devtools;
    this.guard = guard;
    this.values = values;
    this.input = input;
    const base = new URL(input.web_url);
    this.origin = base.origin;
    this.basePath = base.pathname.replace(/\/+$/, '');
  }

  private left(most: number): number {
    return Math.max(1, Math.min(most, this.deadline - Date.now()));
  }

  /** Queue a route once; a route below the deepest level only marks the crawl as incomplete. */
  private enqueue(target: CrawlTarget, first = false): void {
    if (this.seen.has(target.route) || this.deniedRoutes.has(target.route)) return;
    if (target.depth > this.input.limits.maxDepth) {
      this.reached.add('depth');
      return;
    }
    if (this.queue.length >= MAX_QUEUE) {
      this.reached.add('routes');
      return;
    }
    this.seen.add(target.route);
    if (first) this.queue.unshift(target);
    else this.queue.push(target);
  }

  /** A web address as a route of the app; null when it is none. */
  private routeOf(url: URL): string | null {
    return url.origin === this.origin ? routeKey(url, this.basePath) : null;
  }

  /**
   * A web address judged as a route of the app. A route that is denied once
   * stays denied: it leaves the queue, and a second link without a text or a
   * page that goes there on its own does not open it.
   */
  private judge(url: URL, label = ''): { route: string | null; denied: boolean } {
    const route = this.routeOf(url);
    if (route === null) return { route, denied: false };
    if ((deniedAddress(url, this.basePath) ?? deniedWord(label)) !== null) {
      this.deniedRoutes.add(route);
      const waiting = this.queue.findIndex((target) => target.route === route); // `seen` keeps a route from waiting twice.
      if (waiting >= 0) this.queue.splice(waiting, 1);
    }
    return { route, denied: this.deniedRoutes.has(route) };
  }

  async run(): Promise<RawCrawl> {
    this.deadline = Date.now() + this.input.limits.maxDurationMs;
    this.guard.beginCrawl(this.deadline);
    const seeds = new Set<string>();
    for (const seed of this.input.seeds) {
      const url = new URL(`${this.origin}${this.basePath}${seed}`);
      const { route, denied } = this.judge(url);
      if (route === null) continue;
      seeds.add(route);
      if (!denied) this.enqueue({ route, address: navigationAddress(url), depth: 0 });
    }
    while (this.queue.length > 0) {
      if (this.routes.length >= this.input.limits.maxRoutes) {
        this.reached.add('routes');
        break;
      }
      const target = this.queue.shift()!;
      const result = Date.now() < this.deadline ? await this.open(target) : 'time';
      if (typeof result === 'string') {
        this.reached.add(result);
        break;
      }
      this.routes.push(result);
    }
    const opened = new Set(this.routes.map((observed) => observed.route));
    return {
      routes: this.routes,
      denied_seeds: [...seeds].filter((route) => this.deniedRoutes.has(route) && !opened.has(route)),
      limits_reached: [...this.reached].sort(),
      blocked_requests: { ...this.guard.blocked },
    };
  }

  /** Open one route and list what it shows; a reason when the crawl has to stop there. */
  private async open(target: CrawlTarget): Promise<RawRoute | 'time' | 'unresponsive_page'> {
    const { page, guard } = this;
    const observed: RawRoute = {
      route: target.route, depth: target.depth, outcome: 'failed', status: null, redirects_to: null,
      title: '', headings: [], controls: [], forms: [], links: [], skipped_denied_links: [], omitted: 0,
    };
    // Every route is loaded from a blank page: a hash route would otherwise reuse the document before it.
    try {
      await page.goto('about:blank', { timeout: LEAVE_TIMEOUT_MS });
    } catch {
      return 'unresponsive_page';
    }
    guard.expect(target.address);
    await page.goto(target.address, { waitUntil: 'commit', timeout: this.left(NAVIGATION_TIMEOUT_MS) }).catch(() => {});
    const answer = guard.documentAnswer();
    if (answer === null || answer.kind === 'failed') return Date.now() >= this.deadline ? 'time' : observed;
    observed.outcome = answer.kind;
    observed.status = answer.status;
    if (answer.kind === 'redirect') {
      if (answer.to !== null) this.redirect(observed, answer.to);
      return observed;
    }
    if (answer.kind === 'not_html') return observed;
    await this.loaded();
    await page.waitForLoadState('networkidle', { timeout: this.left(IDLE_TIMEOUT_MS) }).catch(() => {});
    await sleep(this.left(SETTLE_MS));
    if (Date.now() >= this.deadline) return 'time';
    // A client-side router may have shown another route by now: that one is opened by its own address.
    const shown = new URL(page.url());
    if (this.routeOf(shown) !== target.route) {
      observed.outcome = 'redirect';
      this.redirect(observed, shown);
      return observed;
    }
    const facts = await readFacts(this.devtools, this.left(READ_TIMEOUT_MS));
    // Without the session values of this page nothing of it could be cleaned, so nothing of it is kept.
    const cleanable = await succeededWithin(this.values.refresh(), REFRESH_TIMEOUT_MS);
    if (facts === null || !cleanable) return Date.now() >= this.deadline ? 'time' : { ...observed, outcome: 'failed' };
    this.record(observed, facts);
    return observed;
  }

  /**
   * Wait until the page has loaded. One that never finishes is still read, and
   * one that tried to leave meanwhile was stopped there, so it is not waited for.
   */
  private async loaded(): Promise<void> {
    let done = false;
    const load = this.page.waitForLoadState('load', { timeout: this.left(NAVIGATION_TIMEOUT_MS) }).catch(() => {}).then(() => { done = true; });
    while (!done && !this.guard.triedToLeave()) await Promise.race([load, sleep(POLL_MS)]);
    await waitAtMost(load, this.left(STOPPED_GRACE_MS));
  }

  private redirect(observed: RawRoute, to: URL): void {
    const { route, denied } = this.judge(to);
    if (route === null) return;
    if (denied) {
      observed.skipped_denied_links.push(route);
      return;
    }
    observed.redirects_to = route;
    this.enqueue({ route, address: navigationAddress(to), depth: observed.depth }, true);
  }

  private record(observed: RawRoute, facts: PageFacts): void {
    const links = new Map<string, URL>();
    const skipped = new Set<string>();
    const addLink = (href: string, label: string): void => {
      let url: URL;
      try {
        url = new URL(href, facts.base);
      } catch {
        return;
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
      const { route, denied } = this.judge(url, label);
      if (route === null) return;
      if (denied) {
        skipped.add(route);
        links.delete(route); // An earlier link to it may have had a harmless text.
      } else if (!isFilePath(url.pathname) && !links.has(route)) {
        links.set(route, url);
      }
    };
    for (const link of facts.links) addLink(link.href, link.label);
    for (const address of this.guard.pageAddresses()) addLink(address, '');
    for (const [route, url] of links) this.enqueue({ route, address: navigationAddress(url), depth: observed.depth + 1 });

    const listed = (routes: Iterable<string>): string[] => {
      const items = [...routes].sort();
      observed.omitted += Math.max(0, items.length - MAX_LISTED_LINKS);
      return items.slice(0, MAX_LISTED_LINKS);
    };
    observed.omitted = facts.omitted;
    const found = {
      title: facts.title,
      headings: facts.headings,
      controls: facts.controls,
      forms: facts.forms.map((form) => this.form(form, observed.route, facts.base)),
      links: listed(links.keys()),
      skipped_denied_links: listed(skipped),
    };
    const size = JSON.stringify(found).length;
    if (size > this.textBudget) {
      observed.omitted += 1;
      return;
    }
    this.textBudget -= size;
    Object.assign(observed, found);
  }

  private form(form: PageFacts['forms'][number], route: string, base: string): RawForm {
    let actionPath: string | null = route;
    if (form.action !== null && form.action.trim() !== '') {
      try {
        actionPath = this.routeOf(new URL(form.action, base));
      } catch {
        actionPath = null;
      }
    }
    const method = (form.method ?? '').trim().toUpperCase();
    return {
      action_path: actionPath,
      method: method === 'POST' || method === 'DIALOG' ? method : 'GET',
      declared: form.action !== null || form.method !== null,
      field_labels: form.field_labels,
    };
  }
}

/** Collect the session values of a page nobody signed in to: an app hands out cookies and tokens to a guest too. */
function collectValues(context: BrowserContext, values: SessionValues): void {
  context.on('request', (request) => {
    values.addHeaders(request.headers());
    values.addUrl(request.url());
  });
}

function requestGuard(input: CrawlInput, values: () => SessionValues | null): RequestGuard {
  const base = new URL(input.web_url);
  return new RequestGuard({
    origin: base.origin,
    basePath: base.pathname.replace(/\/+$/, ''),
    resourceOrigins: input.resource_origins,
    onAnswer: (response) => {
      for (const { name, value } of response.headersArray()) if (name.toLowerCase() === 'set-cookie') values()?.addSetCookie(value);
    },
  });
}

async function crawlAsGuest(input: CrawlInput): Promise<void> {
  const values = new SessionValues();
  let line: { ok: true; value: RawCrawl } | { ok: false; error: string };
  const proxy = takeBrowserProxy();
  if (proxy?.password) values.add(proxy.password);
  const browser = await chromium.launch({ headless: true, args: [NO_BROWSER_NETWORK], ...(proxy ? { proxy } : {}) });
  try {
    const context = await browser.newContext({ viewport: VIEWPORT, reducedMotion: 'reduce', serviceWorkers: 'block', acceptDownloads: false });
    const page = await context.newPage();
    const devtools = await context.newCDPSession(page);
    const origin = new URL(input.web_url).origin;
    collectValues(context, values);
    values.refresh = async () => {
      values.addUrl(page.url());
      await readBrowserStorage(context, devtools, origin, values);
    };
    const guard = requestGuard(input, () => values);
    await guard.install(context, page);
    line = { ok: true, value: values.scrubDeep(await new Crawl(page, devtools, guard, values, input).run()) };
  } catch (error) {
    // Only an error in this repository's own words is quoted; a browser error can hold text the page chose.
    line = { ok: false, error: values.scrub(error instanceof SignInError ? error.message : 'the browser reported an error') };
  } finally {
    await browser.close().catch(() => {});
  }
  console.log(JSON.stringify(line));
}

async function crawlSignedIn(input: CrawlInput): Promise<void> {
  const base = new URL(input.web_url);
  const entry = `${base.origin}${base.pathname.replace(/\/+$/, '')}${input.entry}`;
  let values: SessionValues | null = null;
  const guard = requestGuard(input, () => values);
  await runSignedInCapture<RawCrawl>({
    targetUrl: entry,
    contextOptions: { viewport: VIEWPORT, reducedMotion: 'reduce' },
    launchArgs: [NO_BROWSER_NETWORK],
    send: (route, signIn) => {
      values = signIn.values; // The guard collects the cookies of a redirect, which the browser never sees.
      return guard.signIn(route, signIn);
    },
    beforeOpen: async (page) => {
      guard.beginProof();
      await guard.install(page.context(), page);
    },
    capture: async (session) => {
      const devtools = await session.context.newCDPSession(session.page);
      const crawl = await new Crawl(session.page, devtools, guard, values!, input).run();
      // The proof covers every route in between: a page that ended the session would have shown a guest's app.
      guard.beginProof();
      await session.open(entry);
      return crawl;
    },
  });
}

try {
  const input = JSON.parse(process.env.DISCOVERY_CRAWL_INPUT ?? '') as CrawlInput;
  await (process.env.CAPTURE_SESSION_INPUT === undefined ? crawlAsGuest(input) : crawlSignedIn(input));
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: `the crawl did not start: ${error instanceof Error ? error.message.split('\n')[0] : 'unknown error'}` }));
}
