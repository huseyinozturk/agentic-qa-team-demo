// Sandboxed capture worker for the standalone visual check (v2/visual-check.ts).
//
// Runs inside the runner jail (workspace read-only, loopback network only,
// writes only to its own job folder), like v2/broker/aria-worker.ts. It opens
// one app route at the declared viewport, waits for the load event and web
// fonts, captures a viewport PNG with animations disabled, the caret hidden
// and the declared CSS masks applied, and prints raw telemetry for the host's
// pure sanity-check evaluator. The page is untrusted: only the app's own
// origin is allowed, before navigation (redirect probe), after it, and after
// the capture. The last stdout line is the JSON result.
//
// A screen that names an actor is captured by the signed-in session of
// v2/broker/capture-auth.ts, which adds masks over every element that shows a
// credential or a session value.
//
// With `page_signals` (a screen of `screens.json` version 2) the result also
// carries the page's console errors, uncaught exceptions and 5xx responses.
// The page writes those texts, so every credential and session value the
// browser holds is replaced in them here, for a guest too; the host removes
// what only looks like a secret and cuts them (v2/visual-page-text.ts).
import fs from 'node:fs';
import { chromium, type BrowserContext, type Locator, type Page } from 'playwright';
import {
  inPage,
  readBrowserStorage,
  runSignedInCapture,
  SessionValues,
  SignInError,
  takeBrowserProxy,
  waitAtMost,
} from './broker/capture-auth.ts';
import type { PageSignals } from './visual-check.ts';

type CaptureInput = {
  web_url: string;
  target_url: string;
  viewport: { width: number; height: number };
  mask_selectors: string[];
  screenshot_path: string;
  /** Also collect console errors and 5xx responses. */
  page_signals?: boolean;
};

const NAVIGATION_TIMEOUT_MS = 30_000;
const FONTS_TIMEOUT_MS = 10_000;
const SETTLE_MS = 500;
const MAX_SIGNED_IN_SHOTS = 3;
const TELEMETRY_LIMITS = { maxElements: 500, maxSrc: 2048 };
const HEADERS_TIMEOUT_MS = 5_000;
const REFRESH_TIMEOUT_MS = 10_000;
/** Different texts and paths kept per page; the host refuses more. */
const SIGNAL_LIMITS = { entries: 20, count: 10_000, text: 4_000, path: 2_048 };

const emit = (value: unknown): void => {
  console.log(JSON.stringify(value));
};

// Runs in the page. Plain JavaScript on purpose: Playwright serializes it.
function collectTelemetry(limits) {
  const doc = document.documentElement;
  const body = document.body;
  const box = (el) => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return {
      width: Math.max(0, rect.width),
      height: Math.max(0, rect.height),
      hidden: style.visibility === 'hidden' || style.visibility === 'collapse' || style.display === 'none' || Number(style.opacity) === 0,
    };
  };
  const images = Array.from(document.images)
    .slice(0, limits.maxElements)
    .map((img) => ({
      ...box(img),
      current_src: String(img.currentSrc || '').slice(0, limits.maxSrc),
      complete: img.complete === true,
      natural_width: Math.max(0, Math.floor(Number(img.naturalWidth) || 0)),
    }));
  const media = Array.from(
    document.querySelectorAll('img, video, canvas, svg, iframe, object, embed, input, select, textarea, button'),
  )
    .slice(0, limits.maxElements)
    .map((el) => {
      const tag = String(el.tagName).toLowerCase().slice(0, 32);
      const anyEl = el as any;
      let empty = false;
      if (tag === 'img') empty = !(anyEl.complete === true && Number(anyEl.naturalWidth) > 0);
      else if (tag === 'svg') empty = el.childElementCount === 0;
      else if (tag === 'input') empty = String(anyEl.type).toLowerCase() === 'hidden';
      else if (tag === 'canvas') empty = !(Number(anyEl.width) > 0 && Number(anyEl.height) > 0);
      else if (tag === 'iframe') empty = !String(el.getAttribute('src') || '').trim() && !String(el.getAttribute('srcdoc') || '').trim();
      else if (tag === 'video') empty = !String(el.getAttribute('src') || '').trim() && el.querySelector('source[src]') === null;
      else if (tag === 'object') empty = !String(el.getAttribute('data') || '').trim();
      else if (tag === 'embed') empty = !String(el.getAttribute('src') || '').trim();
      return { tag, ...box(el), empty };
    });
  return {
    images,
    media,
    scroll_width: doc ? Math.max(0, doc.scrollWidth) : 0,
    client_width: doc ? Math.max(0, doc.clientWidth) : 0,
    visible_text_length: body ? String(body.innerText || '').trim().length : 0,
    root_element_count: body ? body.childElementCount : 0,
  };
}

const waitForFonts = (page: Page): Promise<void> =>
  waitAtMost(inPage('waiting for the web fonts', page.evaluate(() => document.fonts.ready.then(() => true))), FONTS_TIMEOUT_MS);

/** The path of a URL. An error in a page listener would end the worker without a result. */
function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return '/(unparsable path)';
  }
}

/**
 * Collect the console errors, uncaught exceptions and 5xx responses of a page
 * from now on. A text that is too long is left out whole: cut in half, a secret
 * in it would no longer be recognized. A response gives its method, path and
 * status only, never its query, headers or body.
 */
function watchPageSignals(page: Page): () => PageSignals {
  const errors = { count: 0, messages: new Set<string>() };
  const failed = { count: 0, responses: new Map<string, PageSignals['server_errors']['responses'][number]>() };
  const addError = (text: string): void => {
    errors.count = Math.min(errors.count + 1, SIGNAL_LIMITS.count);
    if (errors.messages.size < SIGNAL_LIMITS.entries) {
      errors.messages.add(text.length > SIGNAL_LIMITS.text ? `(a message of more than ${SIGNAL_LIMITS.text} characters)` : text);
    }
  };
  page.on('console', (message) => {
    if (message.type() === 'error') addError(message.text());
  });
  // A page can throw any value, not only an Error. The stack is left out: it holds full addresses.
  page.on('pageerror', (error: unknown) => addError(`uncaught: ${error instanceof Error ? error.message : String(error)}`));
  page.on('response', (response) => {
    const status = response.status();
    if (status < 500) return;
    failed.count = Math.min(failed.count + 1, SIGNAL_LIMITS.count);
    if (failed.responses.size >= SIGNAL_LIMITS.entries) return;
    const pathname = pathOf(response.url());
    const path = pathname.length > SIGNAL_LIMITS.path ? `/(a path of more than ${SIGNAL_LIMITS.path} characters)` : pathname;
    const method = response.request().method();
    const entry = { method: /^[A-Z]{1,16}$/.test(method) ? method : 'OTHER', path, status };
    failed.responses.set(JSON.stringify(entry), entry);
  });
  return () => ({
    console_errors: { count: errors.count, messages: [...errors.messages] },
    server_errors: { count: failed.count, responses: [...failed.responses.values()] },
  });
}

/**
 * The page signals of a guest page, without the values of its session: an app
 * hands out cookies and tokens before anybody signs in, and a script can write
 * them to the console. `values` collects them; `values.refresh` adds what the
 * browser holds by now.
 */
async function watchGuestSignals(context: BrowserContext, page: Page, origin: string, values: SessionValues): Promise<() => Promise<PageSignals>> {
  const devtools = await context.newCDPSession(page);
  const headers = new Set<Promise<void>>();
  context.on('request', (request) => {
    values.addHeaders(request.headers());
    values.addUrl(request.url());
  });
  page.on('response', (response) => {
    const job = response
      .headerValues('set-cookie')
      .then((cookies) => cookies.forEach((cookie) => values.addSetCookie(cookie)))
      .catch(() => {}) // The page is gone; the cookie jar still has what it accepted.
      .finally(() => headers.delete(job));
    headers.add(job);
  });
  values.refresh = async () => {
    values.addUrl(page.url());
    await waitAtMost(Promise.all(headers), HEADERS_TIMEOUT_MS);
    await readBrowserStorage(context, devtools, origin, values);
  };
  const read = watchPageSignals(page);
  return async () => {
    const signals = read();
    await values.refresh();
    return values.scrubDeep(signals);
  };
}

/** Telemetry and the screenshot, with the declared masks and `extraMasks` applied. */
async function shoot(page: Page, input: CaptureInput, extraMasks: Locator[] = []) {
  // Masks are plain CSS (the host refuses ">>" chains); an invalid selector throws.
  const locators = input.mask_selectors.map((selector) => page.locator(`css=${selector}`));
  const masksApplied: Array<{ selector: string; matched: number }> = [];
  for (const [index, locator] of locators.entries()) {
    const selector = input.mask_selectors[index];
    try {
      masksApplied.push({ selector, matched: await locator.count() });
    } catch {
      throw new SignInError(`the mask selector ${JSON.stringify(selector)} cannot be applied; check that it is valid CSS`);
    }
  }
  const telemetry = await inPage('reading the page telemetry', page.evaluate(collectTelemetry, TELEMETRY_LIMITS));
  await page.screenshot({
    path: input.screenshot_path,
    type: 'png',
    fullPage: false,
    animations: 'disabled',
    caret: 'hide',
    scale: 'css',
    mask: [...locators, ...extraMasks],
    timeout: NAVIGATION_TIMEOUT_MS,
  });
  return { final_url: page.url(), telemetry, masks_applied: masksApplied };
}

async function captureSignedIn(input: CaptureInput): Promise<void> {
  let signals: (() => PageSignals) | null = null;
  await runSignedInCapture({
    targetUrl: input.target_url,
    contextOptions: { viewport: input.viewport, deviceScaleFactor: 1, reducedMotion: 'reduce' },
    beforeOpen: (page) => {
      if (input.page_signals) signals = watchPageSignals(page);
    },
    capture: async (session) => {
      await waitForFonts(session.page);
      for (let attempt = 0; attempt < MAX_SIGNED_IN_SHOTS; attempt += 1) {
        const known = session.knownValues();
        const frames = session.page.frames();
        let result: Awaited<ReturnType<typeof shoot>>;
        try {
          result = await shoot(session.page, input, await session.secretElements());
        } catch (error) {
          // A mask in a frame that the page removed meanwhile fails the screenshot; the next one has other frames.
          if (!(error instanceof SignInError) && frames.some((frame) => frame.isDetached())) continue;
          throw error;
        }
        await session.confirm();
        // A value issued during the screenshot may be on it without a mask.
        // The session replaces its values in the whole result, the page signals included.
        if (session.knownValues() === known) return { ...result, ...(signals ? { page_signals: signals() } : {}) };
      }
      throw new SignInError(
        `the app issued new session values or removed a frame during each of ${MAX_SIGNED_IN_SHOTS} screenshots, so none can be proven masked`,
      );
    },
    discard: () => fs.rmSync(input.screenshot_path, { force: true }),
  });
}

/**
 * Capture as a guest. Without a result there is no screenshot either, and the
 * reason goes out without the session values of the page: a browser error
 * quotes the address that failed, with its query.
 */
async function capture(input: CaptureInput): Promise<void> {
  const values = new SessionValues();
  let line: { ok: true; value: unknown } | { ok: false; error: string };
  try {
    line = { ok: true, value: await captureGuestPage(input, values) };
  } catch (error) {
    fs.rmSync(input.screenshot_path, { force: true });
    line = { ok: false, error: values.scrub(error instanceof Error ? error.message : String(error)) };
  }
  emit(line);
}

async function captureGuestPage(input: CaptureInput, values: SessionValues): Promise<unknown> {
  const origin = new URL(input.web_url).origin;
  const target = new URL(input.target_url);
  const offOrigin = (url: string): string | null => {
    const actual = new URL(url).origin;
    return actual === origin ? null : `origin mismatch: expected ${origin}, got ${actual}`;
  };
  const early = offOrigin(target.href);
  if (early) throw new Error(early);
  // Check a server redirect before Chromium follows it; the origin checks
  // after navigation also catch client-side redirects.
  let redirected: string | null = null;
  try {
    const probe = await fetch(target.href, { redirect: 'manual', signal: AbortSignal.timeout(5_000) });
    if (probe.status >= 300 && probe.status < 400) {
      const location = probe.headers.get('location');
      if (location) redirected = offOrigin(new URL(location, target.href).href);
    }
  } catch {
    // Chromium below reports the detailed error for an unreachable app.
  }
  if (redirected) throw new Error(redirected);
  const proxy = takeBrowserProxy();
  const browser = await chromium.launch({ headless: true, ...(proxy ? { proxy } : {}) });
  try {
    const context = await browser.newContext({
      viewport: input.viewport,
      deviceScaleFactor: 1,
      reducedMotion: 'reduce',
      serviceWorkers: 'block',
      acceptDownloads: false,
    });
    const page = await context.newPage();
    let offOriginNav: string | null = null;
    const checkOriginSafe = (url: string): string | null => {
      try {
        return offOrigin(url);
      } catch {
        return `origin mismatch: invalid URL ${url}`;
      }
    };
    // Abort off-origin main-frame navigations pre-flight (prevents cross-port
    // loopback requests on macOS Seatbelt and latches transient bounces).
    await context.route('**/*', async (route) => {
      const req = route.request();
      if (req.isNavigationRequest() && req.frame() === page.mainFrame()) {
        const violation = checkOriginSafe(req.url());
        if (violation) {
          offOriginNav ??= violation;
          await route.abort('blockedbyclient');
          return;
        }
      }
      await route.continue();
    });
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) {
        const violation = checkOriginSafe(frame.url());
        if (violation) offOriginNav ??= violation;
      }
    });
    const signals = input.page_signals ? await watchGuestSignals(context, page, origin, values) : null;
    // DOM + subresources loaded; no networkidle wait (it hangs on polling apps).
    try {
      await page.goto(target.href, { waitUntil: 'load', timeout: NAVIGATION_TIMEOUT_MS });
    } catch (error) {
      if (offOriginNav) throw new Error(offOriginNav);
      throw error;
    }
    if (offOriginNav) throw new Error(offOriginNav);
    const afterLoad = checkOriginSafe(page.url());
    if (afterLoad) throw new Error(afterLoad);
    await waitForFonts(page);
    await page.waitForTimeout(SETTLE_MS);
    if (offOriginNav) throw new Error(offOriginNav);
    const settled = checkOriginSafe(page.url());
    if (settled) throw new Error(settled);
    const value = await shoot(page, input);
    const pageSignals = signals ? { page_signals: await signals() } : {};
    if (offOriginNav) throw new Error(offOriginNav);
    const final = checkOriginSafe(page.url());
    if (final) throw new Error(final);
    return { ...value, final_url: page.url(), ...pageSignals };
  } catch (error) {
    // The reason can hold a value that only the browser knows so far.
    await waitAtMost(values.refresh().catch(() => {}), REFRESH_TIMEOUT_MS);
    throw error;
  } finally {
    await browser.close();
  }
}

try {
  const input = JSON.parse(process.env.VISUAL_CAPTURE_INPUT ?? '{}') as CaptureInput;
  await (process.env.CAPTURE_SESSION_INPUT === undefined ? capture(input) : captureSignedIn(input));
} catch (error) {
  emit({ ok: false, error: error instanceof Error ? error.message : String(error) });
}
