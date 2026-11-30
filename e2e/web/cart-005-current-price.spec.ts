// case: cart-005
// tickets: [TM-104]
// name: The cart and the checkout use the current price when they open
// tags: [regression]
import { test, expect } from '@playwright/test';
import { uniqueEmail, signIn, addToCartViaUi, setProductPrice } from './support.ts';

// Garden Trowel (p-1004): no other spec uses its price, and it is put back.
test.afterEach(() => setProductPrice('p-1004', 1250));

test('the cart shows the new price without a reload', async ({ page }) => {
  await signIn(page, uniqueEmail('cart'));
  await addToCartViaUi(page, 'p-1004', 2);
  await expect(page.getByTestId('cart-subtotal-text')).toHaveText('Subtotal USD 25.00');
  await page.getByTestId('nav-home-link').click();
  await expect(page.getByTestId('search-input')).toBeVisible();
  await setProductPrice('p-1004', 2000);
  await page.getByTestId('nav-cart-link').click();
  await expect(page.getByTestId('cart-subtotal-text')).toHaveText('Subtotal USD 40.00');
});

test('the checkout shows the total at the new price', async ({ page }) => {
  await signIn(page, uniqueEmail('cart'));
  await addToCartViaUi(page, 'p-1004', 2);
  await expect(page.getByTestId('cart-total-text')).toHaveText('Total USD 27.06');
  await setProductPrice('p-1004', 2000);
  await page.getByTestId('go-to-checkout-button').click();
  await expect(page.getByTestId('checkout-total-text')).toHaveText('Total USD 43.30'); // 40.00 + 3.30 tax
});

test('an old cart answer that comes late does not bring a removed line back', async ({ page }) => {
  await signIn(page, uniqueEmail('cart'));
  await addToCartViaUi(page, 'p-1004', 1);
  await expect(page.getByTestId('cart-line-p-1004')).toBeVisible();
  await page.getByTestId('nav-home-link').click();
  await expect(page.getByTestId('search-input')).toBeVisible();

  // hold back the answer that the cart asks for when it opens
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  let caught = () => {};
  const asked = new Promise<void>((r) => (caught = r));
  await page.route('**/cart', async (route) => {
    const old = await route.fetch(); // taken before the line is removed
    caught();
    await held;
    await route.fulfill({ response: old });
  });
  await page.getByTestId('nav-cart-link').click();
  await asked;
  await page.getByTestId('cart-line-remove-p-1004').click();
  await expect(page.getByTestId('cart-empty-text')).toBeVisible();
  const late = page.waitForResponse((r) => r.url().endsWith('/cart') && r.request().method() === 'GET');
  release();
  await (await late).finished();
  // two frames: the page has handled the late answer by then
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await expect(page.getByTestId('cart-empty-text')).toBeVisible(); // the badge has its own spec (cart-001)
});
