// case: cart-004
// tickets: [TM-104, TM-105]
// name: The campaign error clears on a new attempt
// tags: [regression]
import { test, expect } from '@playwright/test';
import { uniqueEmail, signIn, addToCartViaUi } from './support.ts';

test('a failed code then a valid code leaves no error behind', async ({ page }) => {
  const email = uniqueEmail('cart4');
  await signIn(page, email);
  await addToCartViaUi(page, 'p-1003', 1);

  // OLD20 expired long ago: an error is shown
  await page.getByTestId('campaign-input').fill('OLD20');
  await page.getByTestId('apply-campaign-button').click();
  await expect(page.getByTestId('campaign-error-text')).toHaveText('This campaign has expired');

  // SAVE10 applies; the old error must be gone
  await page.getByTestId('campaign-input').fill('SAVE10');
  await page.getByTestId('apply-campaign-button').click();
  await expect(page.getByTestId('cart-discount-text')).toHaveText('Discount USD 1.00');
  await expect(page.getByTestId('campaign-error-text')).not.toBeVisible();
});
