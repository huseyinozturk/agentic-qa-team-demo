import { chromium, type Page } from 'playwright';
import { newCustomer, newOrder, routeUrl } from '../../runner/src/pagetext.ts';
import { inPage, runSignedInCapture, surfaceUrl, takeBrowserProxy } from './capture-auth.ts';

const webUrl = (process.env.WEB_URL ?? `http://127.0.0.1:${process.env.WEB_PORT ?? '5173'}`).replace(/\/+$/, '');

const input = JSON.parse(process.env.ARIA_INPUT ?? '{}') as {
  as?: 'guest' | 'customer';
  route?: string;
  new_order?: boolean;
  collect_text?: boolean;
  /** Project targets: sign in as this profile actor (v2/orchestrator/capture-session.ts). */
  actor?: string;
};
const origin = new URL(webUrl).origin;
let route = input.route ?? '/';

const MAX_SNAPSHOT_CHARS = 60_000;

const testIds = (page: Page): Promise<string[]> =>
  inPage('reading the test ids', page.$$eval('[data-testid]', (els) => [...new Set(els.map((e) => e.getAttribute('data-testid') ?? ''))].sort()));

/** A project route is a path or a hash route (`/#/orders`) below WEB_URL and its base path; null when it leaves the app. */
function projectRouteUrl(): string | null {
  const raw = route.trim();
  const pathRoute = raw.startsWith('/') && !raw.startsWith('//');
  const hashRoute = raw.startsWith('#/');
  if ((!pathRoute && !hashRoute) || /[\s\\]/.test(raw) || raw.split(/[/?#]/).includes('..')) return null;
  try {
    const url = new URL(surfaceUrl(webUrl, hashRoute ? `/${raw}` : raw));
    return url.origin === origin ? url.toString() : null;
  } catch {
    return null;
  }
}

async function guestOrBenchSnapshot(): Promise<void> {
  // A remote https target is reachable only through the per-run loopback egress
  // proxy passed in HTTPS_PROXY.
  const proxy = takeBrowserProxy();
  const browser = await chromium.launch({
    headless: true,
    ...(proxy ? { proxy } : {}),
  });
  try {
    const page = await browser.newPage();
    const c = input.as === 'customer' ? await newCustomer() : null;
    if (c) await page.addInitScript((value: { email: string; token: string }) => {
      localStorage.setItem('tm-token', value.token);
      localStorage.setItem('tm-email', value.email);
    }, c);
    if (input.new_order && c) {
      route = `/order/${await newOrder(c)}`;
    }
    // Project mode resolves guest routes as real paths against WEB_URL instead
    // of TokenMart's `/#/` hash-route rewriter.
    const requested = process.env.ARIA_ROUTE_STYLE === 'path' ? projectRouteUrl() : routeUrl(route);
    if (!requested) {
      console.log(JSON.stringify({ ok: false, error: `not an app route: ${route}` }));
      return;
    }
    // Check server redirects before handing the URL to Chromium. This avoids
    // waiting on an off-origin page's network-idle state and complements the
    // post-navigation origin checks below (which also catch client redirects).
    try {
      const probe = await fetch(requested, { redirect: 'manual', signal: AbortSignal.timeout(5_000) });
      if (probe.status >= 300 && probe.status < 400) {
        const location = probe.headers.get('location');
        if (location && new URL(location, requested).origin !== origin) {
          console.log(JSON.stringify({ ok: false, error: `origin mismatch: expected ${origin}, got ${new URL(location, requested).origin}` }));
          return;
        }
      }
    } catch {
      // Chromium below produces the detailed navigation error for an unavailable
      // local stack; the probe is only an early redirect guard.
    }
    await page.goto(requested, { waitUntil: 'domcontentloaded', timeout: 20_000 });
    const initialUrl = page.url();
    if (new URL(initialUrl).origin !== origin) {
      console.log(JSON.stringify({ ok: false, error: `origin mismatch: expected ${origin}, got ${new URL(initialUrl).origin}` }));
      return;
    }
    await page.waitForLoadState('networkidle', { timeout: 20_000 });
    await page.waitForTimeout(500);
    const settledUrl = page.url();
    if (new URL(settledUrl).origin !== origin) {
      console.log(JSON.stringify({ ok: false, error: `origin mismatch: expected ${origin}, got ${new URL(settledUrl).origin}` }));
      return;
    }
    const snapshot = (await page.locator('body').ariaSnapshot()).slice(0, MAX_SNAPSHOT_CHARS);
    const testids = await testIds(page);
    // Re-check origin after taking the snapshot in case a script navigated during capture.
    const finalUrl = page.url();
    if (new URL(finalUrl).origin !== origin) {
      console.log(JSON.stringify({ ok: false, error: `origin mismatch: expected ${origin}, got ${new URL(finalUrl).origin}` }));
      return;
    }
    console.log(JSON.stringify({ ok: true, value: { route, final_url: finalUrl, snapshot, testids, ...(input.collect_text ? { text: await page.locator('body').innerText() } : {}), untrusted: true } }));
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: (e as Error).message }));
  } finally {
    await browser.close();
  }
}

if (input.actor === undefined && process.env.CAPTURE_SESSION_INPUT === undefined) {
  await guestOrBenchSnapshot();
} else {
  const requested = projectRouteUrl();
  if (!requested) {
    console.log(JSON.stringify({ ok: false, error: `not an app route: ${route}`, session_values: [] }));
  } else {
    await runSignedInCapture({
      targetUrl: requested,
      capture: async ({ page }) => ({
        route,
        final_url: page.url(),
        snapshot: await page.locator('body').ariaSnapshot(),
        testids: await testIds(page),
        untrusted: true,
      }),
      bound: (value) => ({ ...value, snapshot: value.snapshot.slice(0, MAX_SNAPSHOT_CHARS) }),
    });
  }
}
