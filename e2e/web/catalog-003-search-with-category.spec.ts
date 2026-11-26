// case: catalog-003
// tickets: [TM-102]
// name: A search keeps the category filter
// tags: [regression]
import { test, expect } from '@playwright/test';

test('searching within a category with no match shows the empty text', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('category-select').selectOption('outdoor');
  await expect(page.getByTestId('page-indicator-text')).toHaveText('Page 1 of 1');

  // no outdoor product (nor its category name) contains "lamp"
  await page.getByTestId('search-input').fill('lamp');
  await expect(page.getByTestId('product-card-p-1001')).not.toBeVisible(); // the search replaced the outdoor list
  await expect(page.getByTestId('product-card-p-1003')).not.toBeVisible();
  await expect(page.getByTestId('list-empty-text')).toHaveText('No products found');
});
