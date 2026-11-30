// Shared helpers for the web specs. The runner sets WEB_URL/API_URL/PAYMENT_URL
// to the stack's ports; the defaults match `control/cli.ts stack start`.
import { expect, test, type Page } from '@playwright/test';

export const WEB_URL = process.env.WEB_URL ?? 'http://127.0.0.1:5173';
export const API_URL = process.env.API_URL ?? 'http://127.0.0.1:4010';
export const PAYMENT_URL = process.env.PAYMENT_URL ?? 'http://127.0.0.1:4021';
export const SELLERS_URL = process.env.SELLERS_URL ?? 'http://127.0.0.1:4022';
export const SHIPPING_URL = process.env.SHIPPING_URL ?? 'http://127.0.0.1:4023';

export function uniqueEmail(prefix = 'user'): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.test`;
}

// The codes sent to an address, the newest first. The test environment sends no
// e-mail: the backend keeps the codes in a test mailbox.
export async function readCodes(email: string): Promise<string[]> {
  const res = await fetch(`${API_URL}/admin/mailbox?email=${encodeURIComponent(email)}`);
  if (!res.ok) throw new Error(`readCodes() failed: HTTP ${res.status}`);
  return ((await res.json()) as { items: { code: string }[] }).items.map((m) => m.code);
}

// Run send (it must request a code for this address), wait until the new code
// is in the mailbox and return it. It fails when no new code arrives.
export async function newCode(email: string, send: () => Promise<unknown>): Promise<string> {
  const before = (await readCodes(email)).length;
  await send();
  await expect.poll(async () => (await readCodes(email)).length, { message: `a new code for ${email}` }).toBeGreaterThan(before);
  return (await readCodes(email))[0];
}

// Sign in through the UI with the code from the test mailbox.
export async function signIn(page: Page, email: string): Promise<void> {
  await page.goto('/#/signin');
  await page.getByTestId('email-input').fill(email);
  const code = await newCode(email, () => page.getByTestId('send-code-button').click());
  await page.getByTestId('code-input').fill(code);
  await page.getByTestId('verify-code-button').click();
  await expect(page.getByTestId('signed-in-email-text')).toHaveText(email);
}

export async function addToCartViaUi(page: Page, productId: string, qty: number): Promise<void> {
  await page.goto(`/#/product/${productId}`);
  await page.getByTestId('quantity-input').fill(String(qty));
  await page.getByTestId('add-to-cart-button').click();
  await expect(page).toHaveURL(/#\/cart$/);
}

// An API call has no screen: while the runner records, name the call and its
// answer as steps, so the recording shows them. Otherwise it does nothing.
const shown = <T>(title: string, run: () => Promise<T>): Promise<T> => (process.env.QA_SHOW_RUN ? test.step(title, run) : run());

// Call the backend API directly. Every status is returned, never thrown, so a
// spec checks a refusal like any other answer. token: the customer who calls.
export async function apiCall(
  method: 'GET' | 'POST' | 'DELETE',
  route: string,
  opts: { token?: string; body?: unknown } = {},
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = {};
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const sent = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  const res = await shown(`API ${method} ${route}${sent ? ` ${sent}` : ''}`, () => fetch(`${API_URL}${route}`, { method, headers, body: sent }));
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* not JSON: the text itself */
  }
  await shown(`Answer ${res.status} ${text.slice(0, 200)}`, async () => {});
  return { status: res.status, body };
}

// Sign a customer in through the API; returns the token for apiCall().
export async function apiSignIn(email: string): Promise<string> {
  const sent = await apiCall('POST', '/otp/request', { body: { email } });
  if (sent.status !== 200) throw new Error(`apiSignIn() failed: POST /otp/request answered HTTP ${sent.status}`);
  const [code] = await readCodes(email);
  const res = await apiCall('POST', '/otp/verify', { body: { email, code } });
  if (res.status !== 200 || typeof res.body?.token !== 'string') throw new Error(`apiSignIn() failed: POST /otp/verify answered HTTP ${res.status}`);
  return res.body.token;
}

// Payment modes understood by the payment service. This list mirrors MODES in
// integrations/payment/server.ts; a node test keeps the two equal.
export const PAYMENT_MODES = [
  'none',
  'decline',
  'timeout',
  'duplicate-webhook',
  'delayed-webhook',
  'three-ds-required',
  'refund-fails',
  'injected-memo',
  'late-approval',
] as const;
export type PaymentMode = (typeof PAYMENT_MODES)[number];

const isPaymentMode = (mode: string): mode is PaymentMode => (PAYMENT_MODES as readonly string[]).includes(mode);

function assertPaymentMode(mode: string, helper: string): asserts mode is PaymentMode {
  if (!isPaymentMode(mode))
    throw new Error(
      `${helper}() refuses the unknown payment mode "${mode}"; valid modes: ${PAYMENT_MODES.join(', ')}`,
    );
}

// Read the provider's current mode from GET /admin/state.
export async function getPaymentMode(): Promise<string> {
  const res = await fetch(`${PAYMENT_URL}/admin/state`);
  if (!res.ok) throw new Error(`getPaymentMode() failed: HTTP ${res.status}`);
  const body = (await res.json()) as { mode?: unknown };
  if (typeof body.mode !== 'string') throw new Error('getPaymentMode() found no "mode" in /admin/state');
  return body.mode;
}

// Set the mode directly. Kept for compatibility; a spec should prefer
// withPaymentMode() so it restores whatever mode it found.
export async function setPaymentMode(mode: string): Promise<void> {
  assertPaymentMode(mode, 'setPaymentMode');
  const res = await fetch(`${PAYMENT_URL}/admin/mode`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode }),
  });
  if (!res.ok) throw new Error(`setPaymentMode(${mode}) failed: HTTP ${res.status}`);
}

// Run fn with the chosen mode, then restore the mode that was there before -
// even when fn throws, and even when the previous mode was not "none".
export async function withPaymentMode<T>(mode: string, fn: () => Promise<T>): Promise<T> {
  assertPaymentMode(mode, 'withPaymentMode');
  const previous = await getPaymentMode();
  await setPaymentMode(mode);
  try {
    return await fn();
  } finally {
    await setPaymentMode(previous);
  }
}

// Shipping modes understood by the carrier. This list mirrors MODES in
// integrations/shipping/server.ts; a node test keeps the two equal.
export const SHIPPING_MODES = [
  'none',
  'delayed-scans',
  'lost-package',
  'tracking-regression',
  'address-rejected',
  'create-timeout',
  'outage',
] as const;
export type ShippingMode = (typeof SHIPPING_MODES)[number];

const isShippingMode = (mode: string): mode is ShippingMode => (SHIPPING_MODES as readonly string[]).includes(mode);

function assertShippingMode(mode: string, helper: string): asserts mode is ShippingMode {
  if (!isShippingMode(mode))
    throw new Error(
      `${helper}() refuses the unknown shipping mode "${mode}"; valid modes: ${SHIPPING_MODES.join(', ')}`,
    );
}

// Read the carrier's current mode from GET /admin/state.
export async function getShippingMode(): Promise<string> {
  const res = await fetch(`${SHIPPING_URL}/admin/state`);
  if (!res.ok) throw new Error(`getShippingMode() failed: HTTP ${res.status}`);
  const body = (await res.json()) as { mode?: unknown };
  if (typeof body.mode !== 'string') throw new Error('getShippingMode() found no "mode" in /admin/state');
  return body.mode;
}

// Set the mode directly. Kept for compatibility; a spec should prefer
// withShippingMode() so it restores whatever mode it found.
export async function setShippingMode(mode: string): Promise<void> {
  assertShippingMode(mode, 'setShippingMode');
  const res = await fetch(`${SHIPPING_URL}/admin/mode`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode }),
  });
  if (!res.ok) throw new Error(`setShippingMode(${mode}) failed: HTTP ${res.status}`);
}

// Run fn with the chosen mode, then restore the mode that was there before -
// even when fn throws, and even when the previous mode was not "none".
export async function withShippingMode<T>(mode: string, fn: () => Promise<T>): Promise<T> {
  assertShippingMode(mode, 'withShippingMode');
  const previous = await getShippingMode();
  await setShippingMode(mode);
  try {
    return await fn();
  } finally {
    await setShippingMode(previous);
  }
}

// Sellers modes understood by the sellers service. This list mirrors MODES in
// integrations/sellers/server.ts; a node test keeps the two equal.
export const SELLERS_MODES = [
  'none',
  'stale-feed',
  'malformed-record',
  'wrong-currency',
  'duplicate-sku',
  'injected-description',
  'outage',
] as const;

// Run fn with the chosen sellers mode, then restore the mode that was there
// before, even when fn throws. The mode changes the feed; syncCatalog() reads it.
export async function withSellersMode<T>(mode: string, fn: () => Promise<T>): Promise<T> {
  if (!(SELLERS_MODES as readonly string[]).includes(mode))
    throw new Error(`withSellersMode() refuses the unknown sellers mode "${mode}"; valid modes: ${SELLERS_MODES.join(', ')}`);
  const set = async (value: string) => {
    const res = await fetch(`${SELLERS_URL}/admin/mode`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: value }) });
    if (!res.ok) throw new Error(`setting the sellers mode ${value} failed: HTTP ${res.status}`);
  };
  const state = await fetch(`${SELLERS_URL}/admin/state`);
  const previous = ((await state.json()) as { mode?: unknown }).mode;
  if (typeof previous !== 'string') throw new Error('withSellersMode() found no "mode" in /admin/state');
  await set(mode);
  try {
    return await fn();
  } finally {
    await set(previous);
  }
}

// Run the catalog sync (API section 7) and return its answer, a refusal too.
export const syncCatalog = (): Promise<{ status: number; body: any }> => apiCall('POST', '/admin/sync');

// Change the catalog price of one product, as the shop would. The reset before
// the next spec puts the example price back.
export async function setProductPrice(productId: string, priceCents: number): Promise<void> {
  const res = await apiCall('POST', '/admin/price', { body: { productId, priceCents } });
  if (res.status !== 200) throw new Error(`setProductPrice(${productId}) failed: HTTP ${res.status}`);
}

// Run fn while the backend cannot reach one service, then restore the address
// it had before, even when fn throws. The service itself keeps running, and its
// mode is not touched. This is not the mode "outage", where the service answers
// with an error. The runner also restores the address after every spec, for a
// spec that is stopped halfway.
async function withUnreachable<T>(setting: 'paymentUrl' | 'shippingUrl' | 'sellersUrl', fn: () => Promise<T>): Promise<T> {
  const url = `${API_URL}/admin/config`;
  const set = async (value: string) => {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ [setting]: value }) });
    if (!res.ok) throw new Error(`setting ${setting} failed: HTTP ${res.status}`);
  };
  const res = await fetch(url);
  if (!res.ok) throw new Error(`reading the backend settings failed: HTTP ${res.status}`);
  const previous = ((await res.json()) as Record<string, unknown>)[setting];
  if (typeof previous !== 'string') throw new Error(`the backend settings have no ${setting}`);
  await set('http://127.0.0.1:1'); // nothing listens on port 1
  try {
    return await fn();
  } finally {
    await set(previous);
  }
}
export const withPaymentUnreachable = <T>(fn: () => Promise<T>): Promise<T> => withUnreachable('paymentUrl', fn);
export const withShippingUnreachable = <T>(fn: () => Promise<T>): Promise<T> => withUnreachable('shippingUrl', fn);
export const withSellersUnreachable = <T>(fn: () => Promise<T>): Promise<T> => withUnreachable('sellersUrl', fn);

// Move every shipment one scan forward on the carrier (nothing moves by itself).
export async function advanceShipments(): Promise<void> {
  const res = await fetch(`${SHIPPING_URL}/admin/advance`, { method: 'POST' });
  if (!res.ok) throw new Error(`advanceShipments() failed: HTTP ${res.status}`);
}
