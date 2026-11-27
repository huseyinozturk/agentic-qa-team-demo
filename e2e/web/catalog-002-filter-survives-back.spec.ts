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

test('the page survives back-to-products', async ({ page }) => {
  // a fake clock makes the 300 ms search debounce deterministic: advancing over
  // it is not a sleep, it is the app's own timer running in the test
  await page.clock.install();
  await page.goto('/');
  await expect(page.getByTestId('page-indicator-text')).toHaveText('Page 1 of 4');

  // 32 products, 10 per page: reach page 3 before opening a product there
  await page.getByTestId('page-next-button').click();
  await expect(page.getByTestId('page-indicator-text')).toHaveText('Page 2 of 4');
  await page.getByTestId('page-next-button').click();
  await expect(page.getByTestId('page-indicator-text')).toHaveText('Page 3 of 4');

  await page.getByTestId('product-card-p-1021').click();
  await expect(page.getByTestId('product-name-text')).toHaveText('Map Atlas');
  await page.getByTestId('back-to-list-link').click();

  await expect(page.getByTestId('page-indicator-text')).toHaveText('Page 3 of 4');
  // the debounce fires on every mount; with no search change it must not reset
  // the page, so the indicator is still page 3 after its 300 ms have passed
  await page.clock.runFor(400);
  await expect(page.getByTestId('page-indicator-text')).toHaveText('Page 3 of 4');
  await expect(page.getByTestId('product-card-p-1021')).toBeVisible();
});

test('a search typed just before opening a product survives back-to-products', async ({ page }) => {
  // the fake clock holds the 300 ms debounce: the product is opened before the
  // typed search reached the list, as a quick user would do (PRD §2.4)
  await page.clock.install();
  await page.goto('/');
  await expect(page.getByTestId('page-indicator-text')).toHaveText('Page 1 of 4');
  await page.getByTestId('search-input').fill('lamp');

  await page.getByTestId('product-card-p-1001').click();
  await expect(page.getByTestId('product-name-text')).toHaveText('Trail Backpack');
  await page.getByTestId('back-to-list-link').click();

  await expect(page.getByTestId('search-input')).toHaveValue('lamp');
  await page.clock.runFor(400);
  await expect(page.getByTestId('product-card-p-1003')).toBeVisible();
  await expect(page.getByTestId('product-card-p-1001')).not.toBeVisible();
});
