import test from 'node:test';
import assert from 'node:assert/strict';
import { classify } from '../src/classify.ts';

test('classification rules', () => {
  assert.equal(classify('Maestro driver did not start within 120s'), 'driver');
  assert.equal(classify('Element not found: Id matching regex: buy-confirm-button'), 'selector');
  assert.equal(classify('Assertion is false: otp-delivered-banner is visible', { backendOtpDelayMs: 30000 }), 'env');
  assert.equal(classify('Assertion is false: wallet-balance-text "USD 100.00" is visible (found "USD 200.00")'), 'app');
  assert.equal(classify('backend unreachable (ECONNREFUSED)'), 'env');
  assert.equal(classify('Unknown command: tapon'), 'test');
});

test('Playwright classification: driver, env, selector, app (in that priority)', () => {
  assert.equal(classify("Error: browserType.launch: Executable doesn't exist at /x/chromium"), 'driver');
  assert.equal(classify('playwright driver failed: spawn npx ENOENT'), 'driver');
  assert.equal(classify('Error: page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:5173/'), 'env');
  assert.equal(classify('Error: page.goto: net::ERR_NAME_NOT_RESOLVED at http://nope.example.test/'), 'env');
  assert.equal(classify("Error: locator.click: Test timeout of 20000ms exceeded.\nCall log:\n  - waiting for getByTestId('pay-button')"), 'selector');
  assert.equal(classify("Error: locator.fill: Test timeout of 20000ms exceeded.\nCall log:\n  - waiting for getByTestId('quantity-input')"), 'selector');
  assert.equal(classify('Error: strict mode violation: element(s) not found matching getByTestId(x)'), 'selector');
  assert.equal(classify("Error: expect(locator).toHaveText(expected) failed\n\nLocator: getByTestId('cart-tax-text')\nExpected: Tax USD 0.83\nReceived: Tax USD 0.82"), 'app');
  assert.equal(classify('backend unreachable (ECONNREFUSED) still matches the old env rule'), 'env');
});

test('Playwright rules come before the old ones when both could match', () => {
  // "Element not found" would also be an old selector rule; the Playwright wording wins either way
  assert.equal(classify('element(s) not found: no card matched'), 'selector');
  // a browser launch problem is a driver problem even if it mentions waiting
  assert.equal(classify('browserType.launch: Test timeout of 30000ms exceeded'), 'driver');
});
