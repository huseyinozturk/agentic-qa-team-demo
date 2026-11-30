// case: checkout-005
// tickets: [TM-106]
// name: A payment that is approved late is not charged again
// tags: [regression]
import { test, expect } from '@playwright/test';
import { API_URL, uniqueEmail, signIn, addToCartViaUi, withPaymentMode } from './support.ts';

const stock = async (): Promise<number> => ((await (await fetch(`${API_URL}/products/p-1006`)).json()) as { stock: number }).stock;

// The provider approves after 8 seconds and sends its webhook 2 seconds later.
test('no new payment while the result is unknown, then the first order is paid', async ({ page }) => {
  await signIn(page, uniqueEmail('late'));
  await addToCartViaUi(page, 'p-1006', 2);
  const before = await stock();
  await page.getByTestId('go-to-checkout-button').click();
  const answers: { status: number; order?: string }[] = [];
  page.on('response', async (r) => {
    if (!r.url().endsWith('/checkout') || r.request().method() !== 'POST') return;
    answers.push({ status: r.status(), order: ((await r.json().catch(() => ({}))) as { order?: { id: string } }).order?.id });
  });
  await withPaymentMode('late-approval', async () => {
    await page.getByTestId('pay-button').click();
    await expect(page.getByTestId('checkout-error-text')).toHaveText('Payment timed out, please try again');
  });

  await page.getByTestId('pay-button').click();
  await expect(page.getByTestId('checkout-error-text')).toHaveText('We are still checking your earlier payment. Please try again later.');
  await expect(page).toHaveURL(/#\/checkout$/);
  expect(await stock()).toBe(before);

  // keep trying: between the approval and its webhook, paying finds the result
  await expect(async () => {
    if (/#\/checkout$/.test(page.url())) await page.getByTestId('pay-button').click({ timeout: 500 });
    await expect(page).toHaveURL(/#\/order\//, { timeout: 250 });
  }).toPass({ timeout: 9000 });
  await expect(page.getByTestId('order-status-text')).toHaveText('Status: paid');
  await expect(page.getByTestId('cart-badge')).toHaveText('0');
  expect(await stock()).toBe(before - 2);

  // only the first call made an order: the last answer names the same one
  const orders = answers.filter((a) => a.order);
  expect(orders).toHaveLength(2);
  expect(orders[1].order).toBe(orders[0].order);
  expect(new Set(answers.filter((a) => !a.order).map((a) => a.status))).toEqual(new Set([409]));
});
