// Shared helpers for the web specs. The runner sets WEB_URL/API_URL/PAYMENT_URL
// to the stack's ports; the defaults match `control/cli.ts stack start`.
import { expect, type Page } from '@playwright/test';

export const WEB_URL = process.env.WEB_URL ?? 'http://127.0.0.1:5173';
export const API_URL = process.env.API_URL ?? 'http://127.0.0.1:4010';
export const PAYMENT_URL = process.env.PAYMENT_URL ?? 'http://127.0.0.1:4021';
export const SELLERS_URL = process.env.SELLERS_URL ?? 'http://127.0.0.1:4022';
export const SHIPPING_URL = process.env.SHIPPING_URL ?? 'http://127.0.0.1:4023';

export function uniqueEmail(prefix = 'user'): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.test`;
}

// Sign in through the UI: the fixed code of this mock is 123456.
export async function signIn(page: Page, email: string): Promise<void> {
  await page.goto('/#/signin');
  await page.getByTestId('email-input').fill(email);
  await page.getByTestId('send-code-button').click();
  await page.getByTestId('code-input').fill('123456');
  await page.getByTestId('verify-code-button').click();
  await expect(page.getByTestId('signed-in-email-text')).toHaveText(email);
}

export async function addToCartViaUi(page: Page, productId: string, qty: number): Promise<void> {
  await page.goto(`/#/product/${productId}`);
  await page.getByTestId('quantity-input').fill(String(qty));
  await page.getByTestId('add-to-cart-button').click();
  await expect(page).toHaveURL(/#\/cart$/);
}

export async function setPaymentMode(mode: string): Promise<void> {
  const res = await fetch(`${PAYMENT_URL}/admin/mode`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode }),
  });
  if (!res.ok) throw new Error(`setPaymentMode(${mode}) failed: HTTP ${res.status}`);
}

// Move every shipment one scan forward on the carrier (nothing moves by itself).
export async function advanceShipments(): Promise<void> {
  const res = await fetch(`${SHIPPING_URL}/admin/advance`, { method: 'POST' });
  if (!res.ok) throw new Error(`advanceShipments() failed: HTTP ${res.status}`);
}
