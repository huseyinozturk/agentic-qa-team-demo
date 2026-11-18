// case: checkout-002
// tickets: [TM-106]
// name: A declined payment stays on the checkout
// tags: [regression]
import { test, expect } from '@playwright/test';
import { uniqueEmail, signIn, addToCartViaUi, setPaymentMode } from './support.ts';

test('a declined payment stays on the checkout', async ({ page }) => {
  try {
    await setPaymentMode('decline');
    const email = uniqueEmail('checkout2');
    await signIn(page, email);
    await addToCartViaUi(page, 'p-1003', 1);
    await page.getByTestId('go-to-checkout-button').click();
    await page.getByTestId('pay-button').click();
    await expect(page.getByTestId('checkout-error-text')).toHaveText('Payment declined');
    await expect(page).toHaveURL(/#\/checkout$/);
  } finally {
    await setPaymentMode('none');
  }
});
