// case: cart-003
// tickets: [TM-104]
// name: An invalid quantity is refused before the API
// tags: [regression]
import { test, expect } from '@playwright/test';
import { uniqueEmail, signIn } from './support.ts';

test('quantity 0 is refused with a message, no navigation, no badge change', async ({ page }) => {
  const email = uniqueEmail('cart3');
  await signIn(page, email);
  await page.goto('/#/product/p-1003');
  await expect(page.getByTestId('product-name-text')).toHaveText('Desk Lamp');

  await page.getByTestId('quantity-input').fill('0');
  await page.getByTestId('add-to-cart-button').click();
  await expect(page.getByTestId('add-to-cart-error-text')).toHaveText('Quantity must be at least 1');
  await expect(page).toHaveURL(/#\/product\/p-1003$/);
  await expect(page.getByTestId('cart-badge')).toHaveText('0');
});
