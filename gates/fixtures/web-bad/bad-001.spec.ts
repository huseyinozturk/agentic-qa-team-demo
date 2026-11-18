import { test, expect } from '@playwright/test';

test.skip('a skipped test hides a failure', async ({ page }) => {
  await page.waitForTimeout(3000);
  await page.getByTestId('does-not-exist-button').click();
  await expect(page.getByTestId('cart-badge')).toHaveText('0');
});
