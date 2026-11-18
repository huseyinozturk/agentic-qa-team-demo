// case: catalog-004
// tickets: [TM-103]
// name: The product page shows who sells it
// tags: [regression]
import { test, expect } from '@playwright/test';

test('a seller product names its seller; a shop product says TokenMart', async ({ page }) => {
  // p-2001 comes from the sellers feed (Pocket Compass, sold by Acme Outdoor)
  await page.goto('/#/product/p-2001');
  await expect(page.getByTestId('product-name-text')).toHaveText('Pocket Compass');
  await expect(page.getByTestId('product-seller-text')).toHaveText('Sold by Acme Outdoor');
  await expect(page.getByTestId('product-price-text')).toHaveText('USD 12.50');

  // a product of the shop itself
  await page.goto('/#/product/p-1001');
  await expect(page.getByTestId('product-seller-text')).toHaveText('Sold by TokenMart');
});
