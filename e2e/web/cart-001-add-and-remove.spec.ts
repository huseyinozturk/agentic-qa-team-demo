// case: cart-001
// tickets: [TM-104]
// name: Add to cart, badge count and remove
// tags: [regression]
import { test, expect } from '@playwright/test';
import { uniqueEmail, signIn, addToCartViaUi } from './support.ts';

test('add two lamps, then remove the line', async ({ page }) => {
  const email = uniqueEmail('cart1');
  await signIn(page, email);
  await addToCartViaUi(page, 'p-1003', 2);
  await expect(page.getByTestId('cart-badge')).toHaveText('2');

  await page.getByTestId('cart-line-remove-p-1003').click();
  await expect(page.getByTestId('cart-empty-text')).toHaveText('Your cart is empty');
  await expect(page.getByTestId('cart-badge')).toHaveText('0');
});
