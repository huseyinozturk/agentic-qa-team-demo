// What a page shows on a phone and behind its menu buttons, for the Stage 5
// atlas (jail side). Loaded by v2/broker/aria-worker.ts for the atlas only: the
// `aria_snapshot` tool of an agent opens nothing and clicks nothing.
//
// The application may be a staging system that others share and nobody can reset.
// So both looks run under a network quarantine:
//
// - Only GET, HEAD and OPTIONS requests for parts of the page go out, and of those
//   none whose path speaks of a change (`/logout`, `/items/3/delete`), except the
//   scripts, styles and fonts that the page is built from. Navigations
//   of the page, popups, downloads and WebSockets are stopped. The list names what
//   may pass, so an unknown method is stopped too.
// - The quarantine only adds to the origin lock: what it lets pass goes on to the
//   lock with `fallback()`, never past it with `continue()`.
// - Whatever goes wrong here costs what this look would have shown and never the
//   page that was already captured.
//
// Not covered: a GET that changes data under an innocent address, and what a worker
// of the page does while the phone view loads, as it would on any visit.
import type { Browser, BrowserContext, BrowserContextOptions, CDPSession, JSHandle, Page, Request, Route } from 'playwright';
import type { LockedView } from './capture-auth.ts';
import {
  ancestors, foldedName, formControls, openedOverlay, overlayCandidates, overlayTriggers, readElements, testIdElements,
  type FormControlMeta, type NamedRole, type OpenedOverlay, type PageElement, type TestIdElement,
} from './page-structure.ts';

export const MOBILE_PASS_TIMEOUT_MS = 25_000;
export const MAX_OVERLAY_PROBES = 3;
export const OVERLAY_PROBE_TIMEOUT_MS = 4_000;
export const OVERLAY_TOTAL_TIMEOUT_MS = 15_000;

/** A word of an address that speaks of a change. A whole word: `/orders/approved` is a list, and `/orders/3/approve` is not. */
const MUTATION_PATH_RE = /(?:^|\/|[._-])(?:logout|signout|sign-out|delete|remove|approve|reject|archive|unsubscribe|export|download|mark-?read)(?:$|\/|[._-])/i;
/** What a bundler makes of the source of an application. Its files are called after a component, such as `DeleteDialog-8f2a.js`. */
const STATIC_BUNDLE_RE = /\.(?:m?js|css|map|woff2?|ttf|otf)$/i;
const BUNDLE_TYPES: ReadonlySet<string> = new Set(['font', 'script', 'stylesheet']);
const READING_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

class TimeUp extends Error {}

/** The result of `work`, or an error after `ms`. The timer does not keep the worker alive. */
async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeUp = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new TimeUp('time is up')), Math.max(0, ms)).unref(); });
  try {
    return await Promise.race([work, timeUp]);
  } finally {
    clearTimeout(timer);
    work.catch(() => {}); // It may still fail after its time was up.
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- the quarantine

const withoutHash = (url: string): string => url.split('#')[0];

function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

/** Whether a request loads the document of a whole page: this one or a popup. */
function navigatesPage(request: Request): boolean {
  if (!request.isNavigationRequest()) return false;
  try {
    return request.frame().parentFrame() === null;
  } catch {
    return true; // The first request of a new page has no frame yet.
  }
}

/** Whether an address speaks of a change. `/deleteUser` holds two words, as `/delete-user` does, and `/logOut` is one. */
const speaksOfChange = (path: string): boolean => [path, path.replace(/([a-z0-9])([A-Z])/g, '$1-$2')].some((spelled) => MUTATION_PATH_RE.test(spelled));

/**
 * Whether the quarantine stops a request. `navigates`: it loads the document of a page.
 * `resourceType`: what the browser wants it for. Only a file of the application itself is
 * let through whatever it is called; a picture can stand at any address, `/logout` included.
 */
export function isQuarantined({ method, url, navigates, resourceType = '' }: { method: string; url: string; navigates: boolean; resourceType?: string }): boolean {
  const verb = method.toUpperCase();
  if (navigates || !READING_METHODS.has(verb)) return true;
  const path = pathOf(url);
  return verb !== 'OPTIONS' && !(BUNDLE_TYPES.has(resourceType) && STATIC_BUNDLE_RE.test(path)) && speaksOfChange(path);
}

export type Quarantine = {
  /** How many requests, sockets, popups and downloads were stopped so far. */
  stopped(): number;
  /** Whether something the page is built from was stopped, so that it may show less than it would. */
  incomplete(): boolean;
};

/**
 * Put a context under quarantine. Install it after `lockToOrigin`: the route that
 * was added last is asked first. `entry` is the one document that may load, once.
 */
export async function quarantine(context: BrowserContext, page: Page, opts: { entry?: string; ownOrigins: readonly string[] }): Promise<Quarantine> {
  let stopped = 0;
  let incomplete = false;
  let entry = opts.entry === undefined ? null : withoutHash(opts.entry);
  const isOwn = (url: string): boolean => {
    try {
      return opts.ownOrigins.includes(new URL(url).origin);
    } catch {
      return false;
    }
  };
  await context.route('**/*', async (route: Route) => {
    const request = route.request();
    const navigates = navigatesPage(request);
    if (navigates && entry !== null && request.method() === 'GET' && withoutHash(request.url()) === entry) {
      entry = null;
      await route.fallback();
      return;
    }
    if (!isQuarantined({ method: request.method(), url: request.url(), navigates, resourceType: request.resourceType() })) {
      await route.fallback();
      return;
    }
    stopped += 1;
    // A beacon, a picture or a report changes nothing on the page; its data and its scripts do.
    incomplete ||= navigates || (isOwn(request.url()) && ['document', 'script', 'stylesheet', 'fetch', 'xhr'].includes(request.resourceType()));
    // `aborted` leaves the current document in place, where other reasons show an error page.
    await route.abort('aborted');
  });
  await context.routeWebSocket('**', async (socket) => {
    stopped += 1;
    await socket.close();
  });
  context.on('page', (popup) => {
    stopped += 1;
    popup.close().catch(() => {});
  });
  page.on('dialog', (dialog) => { dialog.dismiss().catch(() => {}); });
  // The context refuses to save it; the request itself passes no route.
  page.on('download', (download) => {
    stopped += 1;
    download.cancel().catch(() => {});
  });
  return { stopped: () => stopped, incomplete: () => incomplete };
}

/**
 * Runs in the page or in one of its workers. No route sees a socket that is
 * already open or one that a worker opens, so sending and starting are switched
 * off where they are called.
 */
function silence(refused: string[]): { stopped: number } {
  const state = { stopped: 0 };
  const scope = globalThis as unknown as Record<string, unknown>;
  if (typeof WebSocket === 'function') WebSocket.prototype.send = () => { state.stopped += 1; };
  for (const name of refused) {
    if (typeof scope[name] !== 'function') continue;
    scope[name] = class {
      constructor() {
        state.stopped += 1;
        throw new Error(`${name} is not available`);
      }
    };
  }
  if (typeof document !== 'undefined') {
    // A link with `download` sends its request past every route.
    const isDownload = (target: unknown): boolean => target instanceof HTMLAnchorElement && target.hasAttribute('download');
    addEventListener('click', (event) => {
      if (!event.composedPath().some(isDownload)) return;
      state.stopped += 1;
      event.preventDefault();
    }, true);
    const click = HTMLElement.prototype.click;
    HTMLElement.prototype.click = function (this: HTMLElement) {
      if (isDownload(this)) state.stopped += 1;
      else click.call(this);
    };
  }
  return state;
}

const STARTED_CODE = ['Worker', 'SharedWorker', 'WebTransport', 'RTCPeerConnection'];

/** Switch off what already runs in the page. Null when something runs that cannot be reached. */
async function silenceRunningCode(browser: Browser, page: Page, devtools: CDPSession): Promise<(() => Promise<number>) | null> {
  const { targetInfo: { browserContextId } } = await devtools.send('Target.getTargetInfo');
  const session = await browser.newBrowserCDPSession();
  const { targetInfos } = await session.send('Target.getTargets');
  await session.detach();
  // No request of a shared worker passes a route, and nothing can be run in it from here.
  if (targetInfos.some((target) => target.type === 'shared_worker' && target.browserContextId === browserContextId)) return null;
  const states: Array<JSHandle<{ stopped: number }>> = [];
  for (const frame of page.frames()) states.push(await frame.evaluateHandle(silence, STARTED_CODE));
  for (const worker of page.workers()) states.push(await worker.evaluateHandle(silence, [...STARTED_CODE, 'WebSocket']));
  return async () => {
    let sum = 0;
    // A frame or a worker that ended meanwhile stops nothing more.
    for (const state of states) sum += await state.evaluate(({ stopped }) => stopped).catch(() => 0);
    return sum;
  };
}

// ---------------------------------------------------------------- the page on a phone

/** What makes the browser a phone; the version is the one that runs, so that no application sees an old browser. */
export function mobileOptions(browser: Browser): BrowserContextOptions {
  const major = browser.version().split('.')[0];
  return {
    viewport: { width: 375, height: 667 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
    userAgent: `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Mobile Safari/537.36`,
  };
}

const NETWORK_IDLE_MS = 10_000;
const SETTLE_MS = 500;

/** The route a page ended on, without what may differ between two visits. */
function routeOf(raw: string): string {
  const url = new URL(raw);
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}${/^#!?\//.test(url.hash) ? url.hash.split('?')[0].replace(/\/+$/, '') : ''}`;
}

export type MobileLook = {
  /** Opens a second context of the same browser with the session of the first one, locked to the origin of the app. */
  open: () => Promise<LockedView>;
  targetUrl: string;
  /** Where the desktop page ended. Another place is another page and says nothing about this one. */
  finalUrl: string;
  ownOrigins: readonly string[];
  timeoutMs?: number;
};

/** The aria tree of the page on a phone; null when it could not be seen as the same page, whatever the reason. */
export async function mobileSnapshot(look: MobileLook): Promise<string | null> {
  let view: LockedView | null = null;
  const pass = async (): Promise<string | null> => {
    view = await look.open();
    const { context, page } = view;
    const guard = await quarantine(context, page, { entry: look.targetUrl, ownOrigins: look.ownOrigins });
    const answer = await page.goto(look.targetUrl, { waitUntil: 'load', timeout: 0 });
    if (answer !== null && answer.status() >= 400) return null;
    await page.waitForLoadState('networkidle', { timeout: NETWORK_IDLE_MS }).catch(() => {});
    await page.waitForTimeout(SETTLE_MS);
    const snapshot = await page.locator('body').ariaSnapshot();
    await view.confirm();
    return guard.incomplete() || routeOf(page.url()) !== routeOf(look.finalUrl) ? null : snapshot;
  };
  try {
    return await within(pass(), Math.min(look.timeoutMs ?? MOBILE_PASS_TIMEOUT_MS, MOBILE_PASS_TIMEOUT_MS));
  } catch {
    return null;
  } finally {
    // Assigned in `pass`, which the compiler does not follow.
    const opened = view as LockedView | null;
    if (opened) await within(opened.context.close(), 2_000).catch(() => {});
  }
}

// ---------------------------------------------------------------- what opens behind a control

export type OverlayRecord = {
  trigger: NamedRole;
  /** Null when a click was stopped from writing and nothing opened. */
  container: OpenedOverlay['container'] | null;
  controls: NamedRole[];
  truncated?: true;
  /** The click tried to change something. What the page showed then may be its error, so its controls are left out. */
  writes_blocked?: true;
};

const POLL_MS = 100;
const QUIET_MS = 400;
/** How long an overlay may load; after that it is taken as it is. */
const OPEN_MS = 2_400;
const CLOSE_MS = 900;

/** The middle of an element when a click there reaches it; null when it has no place or something covers it. */
async function clickPoint(devtools: CDPSession, element: PageElement, elements: readonly PageElement[]): Promise<{ x: number; y: number } | null> {
  const backendNodeId = element.id;
  const byId = new Map(elements.map((entry) => [entry.id, entry]));
  try {
    await devtools.send('DOM.scrollIntoViewIfNeeded', { backendNodeId });
    const { quads } = await devtools.send('DOM.getContentQuads', { backendNodeId });
    const quad = quads.find(([x1, y1, , , x3, y3]) => Math.abs(x3 - x1) > 1 && Math.abs(y3 - y1) > 1);
    if (!quad) return null;
    const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
    const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
    // The hit test counts from the top of the document, the mouse from the top of the window.
    const { cssVisualViewport: { pageX, pageY } } = await devtools.send('Page.getLayoutMetrics');
    const hit = await devtools.send('DOM.getNodeForLocation', { x: Math.round(x + pageX), y: Math.round(y + pageY), ignorePointerEventsNone: false });
    const at = byId.get(hit.backendNodeId);
    if (at !== undefined) return at === element || [...ancestors(at)].includes(element) ? { x, y } : null;
    // A text node, or the inside of a field.
    const { node } = await devtools.send('DOM.describeNode', { backendNodeId, depth: -1, pierce: true });
    type Described = { backendNodeId: number; children?: Described[]; shadowRoots?: Described[] };
    const holds = (part: Described): boolean => part.backendNodeId === hit.backendNodeId || [...(part.children ?? []), ...(part.shadowRoots ?? [])].some(holds);
    return holds(node as Described) ? { x, y } : null;
  } catch {
    return null; // It has gone meanwhile.
  }
}

/** Requests that are under way since the count began. */
function watchRequests(page: Page): { pending(): number; stop(): void } {
  const running = new Set<Request>();
  const start = (request: Request): void => { if (['fetch', 'xhr', 'script', 'document'].includes(request.resourceType())) running.add(request); };
  const end = (request: Request): void => { running.delete(request); };
  page.on('request', start).on('requestfinished', end).on('requestfailed', end);
  return {
    pending: () => running.size,
    stop: () => { page.off('request', start).off('requestfinished', end).off('requestfailed', end); },
  };
}

/** The page once nothing a user could open or operate has changed for a moment, or at the end of `ms`. */
async function settledElements(devtools: CDPSession, pending: () => number, ms: number): Promise<PageElement[]> {
  const deadline = Date.now() + ms;
  let last = '';
  let since = Date.now();
  for (;;) {
    const elements = await readElements(devtools);
    const now = JSON.stringify(elements.filter(({ shown, role }) => shown && role !== '').map(({ id, role, name }) => [id, role, role === 'timer' ? '' : name]));
    if (now !== last) [last, since] = [now, Date.now()];
    if ((Date.now() - since >= QUIET_MS && pending() === 0) || Date.now() >= deadline) return elements;
    await sleep(POLL_MS);
  }
}

export type OverlayLook = {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  ownOrigins: readonly string[];
  /** Whether the page is still the one that was captured: signed in, and on the origin of the app. */
  unchanged: () => Promise<boolean>;
  timeoutMs?: number;
};

const addressOf = (page: Page): string => page.url().replace(/#$/, '');

/** What a plain button has to open, or nothing of its click is noted: it announced nothing, so anything else could be the page itself that changed. */
const PLAIN_OVERLAY_ROLES: ReadonlySet<string> = new Set(['dialog', 'alertdialog']);

/**
 * Open what the page announces to be behind its controls, then what its plain buttons
 * open in the places that are left, and note the structure of it: roles and names, no
 * text. Call it only after the page is captured and confirmed. `discarded` when the
 * page is no longer the one it was, or when it could not be put under quarantine.
 *
 * A plain button may turn out to be a link of a single-page application. That ends the
 * look and costs only what this click has shown, because the records before it are of
 * the page that was captured.
 */
export async function probeOverlays(look: OverlayLook): Promise<OverlayRecord[] | 'discarded'> {
  const { browser, context, page } = look;
  const deadline = Date.now() + Math.min(look.timeoutMs ?? OVERLAY_TOTAL_TIMEOUT_MS, OVERLAY_TOTAL_TIMEOUT_MS);
  // The last check of the page has its own part of the time.
  const left = (): number => deadline - Date.now() - 1_000;
  const address = addressOf(page);
  const records: OverlayRecord[] = [];
  try {
    const devtools = await within(context.newCDPSession(page), left());
    // First what already runs: the quarantine replaces the socket class of the page, and open sockets still belong to the old one.
    const running = await within(silenceRunningCode(browser, page, devtools), left());
    if (running === null) return 'discarded';
    const guard = await within(quarantine(context, page, { ownOrigins: look.ownOrigins }), left());
    const stopped = async (): Promise<number> => guard.stopped() + (await running());

    const probe = async (wanted: { role: string; name: string; nth: number; is_plain: boolean }): Promise<{ record: OverlayRecord | null; goOn: boolean }> => {
      const before = await readElements(devtools);
      const trigger = overlayCandidates(before).filter(({ role, name }) => role === wanted.role && foldedName(name) === wanted.name)[wanted.nth];
      // After another click the same name can be a button of the other kind, for which other rules hold.
      const point = trigger === undefined || overlayTriggers(before).includes(trigger) === wanted.is_plain ? null : await clickPoint(devtools, trigger, before);
      if (trigger === undefined || point === null) return { record: null, goOn: true };
      const stoppedBefore = await stopped();
      const requests = watchRequests(page);
      try {
        await page.mouse.click(point.x, point.y);
        const after = await settledElements(devtools, requests.pending, OPEN_MS);
        const opened = openedOverlay(before, after, trigger);
        await page.keyboard.press('Escape');
        // An overlay may ask the server before it closes, and an exit animation takes a moment.
        const isOpen = async (): Promise<boolean> => {
          const now = new Map((await readElements(devtools)).filter(({ shown }) => shown).map((element) => [element.id, element]));
          return opened === null ? now.get(trigger.id)?.attributes.get('aria-expanded') === 'true' : opened.parts.some(({ id }) => now.has(id));
        };
        const closeBy = Date.now() + CLOSE_MS;
        let open = await isOpen();
        while (open && Date.now() < closeBy) {
          await sleep(POLL_MS);
          open = await isOpen();
        }
        const named = { role: trigger.role, name: trigger.name };
        const blocked = (await stopped()) > stoppedBefore;
        const record = blocked ? { trigger: named, container: opened?.overlay.container ?? null, controls: [], writes_blocked: true as const }
          : opened === null ? null : { trigger: named, ...opened.overlay };
        if (wanted.is_plain && !PLAIN_OVERLAY_ROLES.has(opened?.overlay.container.role ?? '')) return { record: null, goOn: !open };
        return { record, goOn: !open };
      } finally {
        requests.stop();
      }
    };

    const found = await within(readElements(devtools), left());
    const announced = new Set(overlayTriggers(found));
    const nth = new Map<string, number>();
    const wanted = overlayCandidates(found).slice(0, MAX_OVERLAY_PROBES).map((element) => {
      const { role, name } = element;
      const key = `${role}\0${foldedName(name)}`;
      nth.set(key, (nth.get(key) ?? -1) + 1);
      return { role, name: foldedName(name), nth: nth.get(key)!, is_plain: !announced.has(element) };
    });
    let isMovedByPlain = false;
    for (const trigger of wanted) {
      // An address that changed before a plain button is clicked is the work of an earlier click.
      if (left() < OVERLAY_PROBE_TIMEOUT_MS / 2 || addressOf(page) !== address) break;
      const outcome = await within(probe(trigger), Math.min(OVERLAY_PROBE_TIMEOUT_MS, left())).catch((error: unknown) => {
        // A click that outlasts its time left the page in a state nobody knows.
        if (error instanceof TimeUp) return { record: null, goOn: false };
        throw error;
      });
      isMovedByPlain = trigger.is_plain && addressOf(page) !== address;
      if (isMovedByPlain) break;
      if (outcome.record) records.push(outcome.record);
      if (!outcome.goOn || addressOf(page) !== address) break;
    }
    if ((addressOf(page) !== address && !isMovedByPlain) || !(await within(look.unchanged(), deadline - Date.now()))) return 'discarded';
    // Two triggers of one name, such as the menu of every row, open the same thing.
    return [...new Map(records.map((record) => [JSON.stringify(record), record])).values()];
  } catch {
    return 'discarded';
  }
}

// ---------------------------------------------------------------- all of it, for the worker

/** What the atlas gets beside the page itself. */
export type CloserLook = {
  testid_elements: TestIdElement[];
  controls_meta: FormControlMeta[];
  mobile_snapshot: string | null;
  overlays: OverlayRecord[] | 'discarded';
};

const STRUCTURE_TIMEOUT_MS = 10_000;
/** The host ends the worker after 120 s. What was not seen by then is left out, so that the page itself is not lost. */
const LOOK_DEADLINE_MS = 100_000;
/** The host keeps far fewer; this only bounds the answer about a page that repeats itself. */
const MAX_ENTRIES = 5_000;

/** The structure of the page as it stands now, and nothing yet of the two looks that load or click. */
export async function firstLook(context: BrowserContext, page: Page): Promise<CloserLook> {
  const look: CloserLook = { testid_elements: [], controls_meta: [], mobile_snapshot: null, overlays: 'discarded' };
  try {
    const elements = await within(context.newCDPSession(page).then(readElements), STRUCTURE_TIMEOUT_MS);
    return { ...look, testid_elements: testIdElements(elements), controls_meta: formControls(elements) };
  } catch {
    return look;
  }
}

/**
 * The page on a phone, then what opens behind its controls. In this order, because a
 * click can change what the browser stores and with it what the phone would show.
 */
export async function closerLook(first: CloserLook, opts: Omit<MobileLook, 'timeoutMs' | 'finalUrl'> & Omit<OverlayLook, 'timeoutMs'>): Promise<CloserLook> {
  const timeLeft = (): number => LOOK_DEADLINE_MS - performance.now();
  const mobile_snapshot = timeLeft() < 1_000 ? null : await mobileSnapshot({ ...opts, finalUrl: opts.page.url(), timeoutMs: timeLeft() });
  return { ...first, mobile_snapshot, overlays: timeLeft() < 1_000 ? 'discarded' : await probeOverlays({ ...opts, timeoutMs: timeLeft() }) };
}

/** Cut to size, after the scrubbing: half a credential would no longer be recognized. */
export const boundLook = (look: CloserLook, maxSnapshotChars: number): CloserLook => ({
  ...look,
  testid_elements: look.testid_elements.slice(0, MAX_ENTRIES),
  controls_meta: look.controls_meta.slice(0, MAX_ENTRIES),
  mobile_snapshot: look.mobile_snapshot?.slice(0, maxSnapshotChars) ?? null,
});
