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
import fs from 'node:fs';
import { chromium, type Locator, type Page } from 'playwright';
import { inPage, runSignedInCapture, SignInError, takeBrowserProxy, waitAtMost } from './broker/capture-auth.ts';

type CaptureInput = {
  web_url: string;
  target_url: string;
  viewport: { width: number; height: number };
  mask_selectors: string[];
  screenshot_path: string;
};

const NAVIGATION_TIMEOUT_MS = 30_000;
const FONTS_TIMEOUT_MS = 10_000;
const SETTLE_MS = 500;
const MAX_SIGNED_IN_SHOTS = 3;
const TELEMETRY_LIMITS = { maxElements: 500, maxSrc: 2048 };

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
  await runSignedInCapture({
    targetUrl: input.target_url,
    contextOptions: { viewport: input.viewport, deviceScaleFactor: 1, reducedMotion: 'reduce' },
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
        if (session.knownValues() === known) return result;
      }
      throw new SignInError(
        `the app issued new session values or removed a frame during each of ${MAX_SIGNED_IN_SHOTS} screenshots, so none can be proven masked`,
      );
    },
    discard: () => fs.rmSync(input.screenshot_path, { force: true }),
  });
}

async function capture(input: CaptureInput): Promise<void> {
  const origin = new URL(input.web_url).origin;
  const target = new URL(input.target_url);
  const offOrigin = (url: string): string | null => {
    const actual = new URL(url).origin;
    return actual === origin ? null : `origin mismatch: expected ${origin}, got ${actual}`;
  };
  const early = offOrigin(target.href);
  if (early) return emit({ ok: false, error: early });
  // Check a server redirect before Chromium follows it; the origin checks
  // after navigation also catch client-side redirects.
  try {
    const probe = await fetch(target.href, { redirect: 'manual', signal: AbortSignal.timeout(5_000) });
    if (probe.status >= 300 && probe.status < 400) {
      const location = probe.headers.get('location');
      if (location) {
        const redirected = offOrigin(new URL(location, target.href).href);
        if (redirected) return emit({ ok: false, error: redirected });
      }
    }
  } catch {
    // Chromium below reports the detailed error for an unreachable app.
  }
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
    // DOM + subresources loaded; no networkidle wait (it hangs on polling apps).
    try {
      await page.goto(target.href, { waitUntil: 'load', timeout: NAVIGATION_TIMEOUT_MS });
    } catch (error) {
      if (offOriginNav) return emit({ ok: false, error: offOriginNav });
      throw error;
    }
    if (offOriginNav) return emit({ ok: false, error: offOriginNav });
    const afterLoad = checkOriginSafe(page.url());
    if (afterLoad) return emit({ ok: false, error: afterLoad });
    await waitForFonts(page);
    await page.waitForTimeout(SETTLE_MS);
    if (offOriginNav) return emit({ ok: false, error: offOriginNav });
    const settled = checkOriginSafe(page.url());
    if (settled) return emit({ ok: false, error: settled });
    const value = await shoot(page, input);
    if (offOriginNav) return emit({ ok: false, error: offOriginNav });
    const final = checkOriginSafe(page.url());
    if (final) return emit({ ok: false, error: final });
    emit({ ok: true, value: { ...value, final_url: page.url() } });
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
