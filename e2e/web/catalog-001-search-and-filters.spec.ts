// case: catalog-001
// tickets: [TM-102]
// name: Search, category filter and pagination
// tags: [regression]
import { test, expect } from '@playwright/test';

test('search, category filter and pagination', async ({ page }) => {
  // search: the debounce (300 ms) is covered by the expect wait, never by a sleep
  await page.goto('/');
  await page.getByTestId('search-input').fill('lamp');
  await expect(page.getByTestId('product-card-p-1003')).toBeVisible();

  // clear the search and wait for the unfiltered first page to come back
  await page.getByTestId('search-input').fill('');
  await expect(page.getByTestId('page-indicator-text')).toHaveText('Page 1 of 4');

  // one category: outdoor has 7 products, so one page
  await page.getByTestId('category-select').selectOption('outdoor');
  await expect(page.getByTestId('page-indicator-text')).toHaveText('Page 1 of 1');
  await expect(page.getByTestId('product-card-p-1001')).toBeVisible();
  await expect(page.getByTestId('product-card-p-1003')).not.toBeVisible();

  // clear the category, then page 2
  await page.getByTestId('category-select').selectOption('');
  await expect(page.getByTestId('page-indicator-text')).toHaveText('Page 1 of 4');
  await page.getByTestId('page-next-button').click();
  await expect(page.getByTestId('page-indicator-text')).toContainText('Page 2 of');
});
