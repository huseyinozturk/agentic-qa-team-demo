// case: checkout-001
// tickets: [TM-106]
// name: Pay for one Desk Lamp
// tags: [regression]
import { test, expect } from '@playwright/test';
import { uniqueEmail, signIn, addToCartViaUi } from './support.ts';

test('pay for one Desk Lamp', async ({ page }) => {
  const email = uniqueEmail('checkout1');
  await signIn(page, email);
  await addToCartViaUi(page, 'p-1003', 1);

  await page.getByTestId('go-to-checkout-button').click();
  await expect(page.getByTestId('checkout-total-text')).toHaveText('Total USD 10.83');
  await expect(page.getByTestId('pay-button')).toBeVisible();

  await page.getByTestId('pay-button').click();
  await expect(page).toHaveURL(/#\/order\//);
  await expect(page.getByTestId('order-status-text')).toHaveText('Status: paid');
  await expect(page.getByTestId('order-line-p-1003')).toHaveText('p-1003 x 1: USD 10.00');
  await expect(page.getByTestId('order-total-text')).toHaveText('Total USD 10.83');
  // paidCents is filled by the payment webhook; the Order page polls for it
  await expect(page.getByTestId('order-paid-text')).toHaveText('Paid USD 10.83');
});
