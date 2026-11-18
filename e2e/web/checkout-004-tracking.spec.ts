// case: checkout-004
// tickets: [TM-108]
// name: The order page shows the tracking line
// tags: [regression]
import { test, expect } from '@playwright/test';
import { uniqueEmail, signIn, addToCartViaUi, advanceShipments } from './support.ts';

test('a paid order gets a tracking line that follows the carrier', async ({ page }) => {
  const email = uniqueEmail('checkout4');
  await signIn(page, email);
  await addToCartViaUi(page, 'p-1003', 1);
  await page.getByTestId('go-to-checkout-button').click();
  await page.getByTestId('pay-button').click();
  await expect(page).toHaveURL(/#\/order\//);
  await expect(page.getByTestId('order-status-text')).toHaveText('Status: paid');
  await expect(page.getByTestId('order-tracking-text')).toHaveText(/^Tracking: TRK-[A-Za-z0-9-]+ \(created\)$/);

  // the carrier moves the package only by hand
  await advanceShipments();
  await page.reload();
  await expect(page.getByTestId('order-tracking-text')).toHaveText(/ \(in transit\)$/);
});
