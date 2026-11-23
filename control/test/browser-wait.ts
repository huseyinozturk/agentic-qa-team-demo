// Small helpers for the control UI browser tests: wait for the page's explicit
// re-render after an action (the old nodes are gone and a fresh one is visible)
// and for the request that action makes, instead of a predicate that a stale
// element can already satisfy.
import type { Page } from '@playwright/test';

/** Run `act` and wait until the element matched by `selector` before it has been
 * detached and a fresh one is visible: exactly the panel's re-render. */
export async function actAndWaitForRerender(page: Page, selector: string, act: () => Promise<unknown>): Promise<void> {
  const old = await page.locator(selector).first().elementHandle();
  await act();
  if (old) await page.waitForFunction((el) => !(el as Element).isConnected, old, { timeout: 60_000 });
  await page.locator(selector).first().waitFor({ state: 'visible', timeout: 60_000 });
}

/** Wait for the response of the request an action makes (method + path suffix). */
export function responseFor(page: Page, method: string, pathSuffix: string, status = 200) {
  return page.waitForResponse(
    (r) => r.request().method() === method && new URL(r.url()).pathname.endsWith(pathSuffix) && r.status() === status,
    { timeout: 60_000 },
  );
}
