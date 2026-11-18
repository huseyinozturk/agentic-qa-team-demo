// case: catalog-002
// tickets: [TM-102]
// name: Filters survive navigating to a product and back
// tags: [regression]
import { test, expect } from '@playwright/test';

test('the category survives back-to-products', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('category-select').selectOption('outdoor');
  await expect(page.getByTestId('page-indicator-text')).toHaveText('Page 1 of 1'); // outdoor has 7 products, one page

  await page.getByTestId('product-card-p-1001').click();
  await expect(page.getByTestId('product-name-text')).toHaveText('Trail Backpack');
  await page.getByTestId('back-to-list-link').click();

  await expect(page.getByTestId('category-select')).toHaveValue('outdoor');
  await expect(page.getByTestId('product-card-p-1003')).not.toBeVisible();
});
