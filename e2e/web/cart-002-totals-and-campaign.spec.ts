// case: cart-002
// tickets: [TM-104, TM-105]
// name: Cart totals, campaign code and expired code
// tags: [regression]
import { test, expect } from '@playwright/test';
import { uniqueEmail, signIn, addToCartViaUi } from './support.ts';

test('cart totals, campaign code and expired code', async ({ page }) => {
  const email = uniqueEmail('cart2');
  await signIn(page, email);
  await addToCartViaUi(page, 'p-1003', 1);

  // one Desk Lamp: subtotal 1000, tax 82.5 -> 83 half up, total 1083
  await expect(page.getByTestId('cart-subtotal-text')).toHaveText('Subtotal USD 10.00');
  await expect(page.getByTestId('cart-tax-text')).toHaveText('Tax USD 0.83');
  await expect(page.getByTestId('cart-total-text')).toHaveText('Total USD 10.83');

  // SAVE10: 10 percent off the subtotal, tax on the remainder
  await page.getByTestId('campaign-input').fill('SAVE10');
  await page.getByTestId('apply-campaign-button').click();
  await expect(page.getByTestId('cart-discount-text')).toHaveText('Discount USD 1.00');
  await expect(page.getByTestId('cart-tax-text')).toHaveText('Tax USD 0.74');
  await expect(page.getByTestId('cart-total-text')).toHaveText('Total USD 9.74');

  // OLD20 expired long ago
  await page.getByTestId('campaign-input').fill('OLD20');
  await page.getByTestId('apply-campaign-button').click();
  await expect(page.getByTestId('campaign-error-text')).toHaveText('This campaign has expired');
});
