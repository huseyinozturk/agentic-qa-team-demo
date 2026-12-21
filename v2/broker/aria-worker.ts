import { chromium } from 'playwright';
import { newCustomer, newOrder, routeUrl } from '../../runner/src/pagetext.ts';

const webUrl = (process.env.WEB_URL ?? `http://127.0.0.1:${process.env.WEB_PORT ?? '5173'}`).replace(/\/+$/, '');

const input = JSON.parse(process.env.ARIA_INPUT ?? '{}') as {
  as: 'guest' | 'customer';
  route?: string;
  new_order?: boolean;
  collect_text?: boolean;
};
const origin = new URL(webUrl).origin;
let route = input.route ?? '/';
// A remote https target is reachable only through the per-run loopback egress
// proxy passed in HTTPS_PROXY; Playwright takes structured credentials so
// Chromium authenticates CONNECT instead of receiving the raw URL.
const proxyUrl = process.env.HTTPS_PROXY ?? '';
const proxy = proxyUrl
  ? (() => {
      const parsed = new URL(proxyUrl);
      return {
        server: `${parsed.protocol}//${parsed.host}`,
        ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
        ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
        bypass: '127.0.0.1,localhost,::1',
      };
    })()
  : null;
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
  const projectRoutes = process.env.ARIA_ROUTE_STYLE === 'path';
  const requested = (() => {
    if (!projectRoutes) return routeUrl(route);
    const raw = route.trim();
    const pathRoute = raw.startsWith('/') && !raw.startsWith('//');
    const hashRoute = raw.startsWith('#/');
    if ((!pathRoute && !hashRoute) || /[\s\\]/.test(raw)) return null;
    try {
      const url = new URL(raw, webUrl);
      return url.origin === origin ? url.toString() : null;
    } catch {
      return null;
    }
  })();
  if (!requested) {
    console.log(JSON.stringify({ ok: false, error: `not an app route: ${route}` }));
  } else {
    // Check server redirects before handing the URL to Chromium. This avoids
    // waiting on an off-origin page's network-idle state and complements the
    // post-navigation origin checks below (which also catch client redirects).
    let blockedEarly = false;
    try {
      const probe = await fetch(requested, { redirect: 'manual', signal: AbortSignal.timeout(5_000) });
      if (probe.status >= 300 && probe.status < 400) {
        const location = probe.headers.get('location');
        if (location && new URL(location, requested).origin !== origin) {
          console.log(JSON.stringify({ ok: false, error: `origin mismatch: expected ${origin}, got ${new URL(location, requested).origin}` }));
          blockedEarly = true;
        }
      }
    } catch {
      // Chromium below produces the detailed navigation error for an unavailable
      // local stack; the probe is only an early redirect guard.
    }
    if (!blockedEarly) {
      await page.goto(requested, { waitUntil: 'domcontentloaded', timeout: 20_000 });
      const initialUrl = page.url();
      if (new URL(initialUrl).origin !== origin) {
        console.log(JSON.stringify({ ok: false, error: `origin mismatch: expected ${origin}, got ${new URL(initialUrl).origin}` }));
      } else {
        await page.waitForLoadState('networkidle', { timeout: 20_000 });
        await page.waitForTimeout(500);
        const settledUrl = page.url();
        if (new URL(settledUrl).origin !== origin) {
          console.log(JSON.stringify({ ok: false, error: `origin mismatch: expected ${origin}, got ${new URL(settledUrl).origin}` }));
        } else {
          const snapshot = (await page.locator('body').ariaSnapshot()).slice(0, 60_000);
          const testids = await page.$$eval('[data-testid]', (els) => [...new Set(els.map((e) => e.getAttribute('data-testid') ?? ''))].sort());
          // Re-check origin after taking the snapshot in case a script navigated during capture.
          const finalUrl = page.url();
          if (new URL(finalUrl).origin !== origin) {
            console.log(JSON.stringify({ ok: false, error: `origin mismatch: expected ${origin}, got ${new URL(finalUrl).origin}` }));
          } else {
            console.log(JSON.stringify({ ok: true, value: { route, final_url: finalUrl, snapshot, testids, ...(input.collect_text ? { text: await page.locator('body').innerText() } : {}), untrusted: true } }));
          }
        }
      }
    }
  }
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: (e as Error).message }));
} finally {
  await browser.close();
}
