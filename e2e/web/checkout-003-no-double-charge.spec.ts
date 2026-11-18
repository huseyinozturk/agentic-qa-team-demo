// case: checkout-003
// tickets: [TM-106]
// name: A double click on Pay charges once
// tags: [regression]
import { test, expect } from '@playwright/test';
import { API_URL, uniqueEmail, signIn, addToCartViaUi } from './support.ts';

const stock = async (): Promise<number> => ((await (await fetch(`${API_URL}/products/p-1003`)).json()) as { stock: number }).stock;

test('a double click on Pay creates one order and lowers the stock once', async ({ page }) => {
  const email = uniqueEmail('checkout3');
  await signIn(page, email);
  await addToCartViaUi(page, 'p-1003', 1);
  await page.getByTestId('go-to-checkout-button').click();
  await expect(page.getByTestId('checkout-total-text')).toHaveText('Total USD 10.83');

  const before = await stock();

  // network shaping: hold every checkout request for a moment, so a double click
  // always sends two (a delay inside a route handler, not a test wait)
  await page.route('**/checkout', async (route) => {
    await new Promise((r) => setTimeout(r, 300));
    await route.continue();
  });
  await page.getByTestId('pay-button').dblclick();

  await expect(page).toHaveURL(/#\/order\//);
  await expect.poll(async () => stock(), { timeout: 10000 }).toBe(before - 1);
});
