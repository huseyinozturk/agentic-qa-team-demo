// The facts the API specification and the designs state, checked against the
// clean backend with all three services, so that baseline-clean stays clean.
// Each check names its section: when one fails, the app or the document is wrong.
// The other rules (payments, sync refusals, tracking) have their own tests.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-spec-'));
const children: ChildProcess[] = [];
let be = '';
let payment = '';
let shipping = '';

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
  });
async function start(script: string, port: number, env: Record<string, string> = {}): Promise<string> {
  const base = `http://127.0.0.1:${port}`;
  children.push(spawn('node', [script], { cwd: ROOT, env: { ...process.env, PORT: String(port), MOCK_STATE_DIR: path.join(dir, 'state'), ...env } }));
  for (let i = 0; i < 100; i++) {
    if (await fetch(`${base}/health`).then((r) => r.ok, () => false)) return base;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`${script} did not start`);
}
async function call(method: string, route: string, body?: unknown, token?: string): Promise<{ status: number; body: any }> {
  const res = await fetch((route.startsWith('http') ? '' : be) + route, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}
const refused = (r: { status: number; body: any }) => `${r.status} ${r.body.error}`;
const newestCode = async (email: string): Promise<string> => (await call('GET', `/admin/mailbox?email=${email}`)).body.items[0].code;
let users = 0;
async function customer(): Promise<string> {
  const email = `spec-${++users}@example.test`;
  await call('POST', '/otp/request', { email });
  return (await call('POST', '/otp/verify', { email, code: await newestCode(email) })).body.token;
}

before(async () => {
  const bePort = await freePort();
  payment = await start('integrations/payment/server.ts', await freePort(), { PAYMENT_WEBHOOK_URL: `http://127.0.0.1:${bePort}/webhooks/payment`, PAYMENT_LATE_MS: '4500' });
  const sellers = await start('integrations/sellers/server.ts', await freePort());
  shipping = await start('integrations/shipping/server.ts', await freePort());
  be = await start('be/server.ts', bePort, { BE_DB: path.join(dir, 'be.sqlite'), PAYMENT_URL: payment, SELLERS_URL: sellers, SHIPPING_URL: shipping });
});
after(async () => {
  for (const c of children) await new Promise<void>((resolve) => { c.once('exit', () => resolve()); c.kill(); });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('API §1: the token, a wrong code, and calls without a token', async () => {
  await call('POST', '/otp/request', { email: 'wrong@example.test' });
  assert.equal(refused(await call('POST', '/otp/verify', { email: 'wrong@example.test', code: '000000' })), '401 invalid_code', '§1.3');
  const wrongCode = await newestCode('wrong@example.test');
  await call('POST', '/otp/request', { email: 'other@example.test' });
  assert.equal(refused(await call('POST', '/otp/verify', { email: 'other@example.test', code: wrongCode })), '401 invalid_code', '§1.3: sent to another e-mail');
  assert.equal((await call('POST', '/otp/verify', { email: 'wrong@example.test', code: wrongCode })).status, 200);
  assert.equal(refused(await call('POST', '/otp/verify', { email: 'wrong@example.test', code: wrongCode })), '401 invalid_code', '§1.3: already used');
  for (const [m, r] of [['GET', '/cart'], ['POST', '/cart/items'], ['DELETE', '/cart/items/p-1003'], ['POST', '/cart/campaign'], ['POST', '/checkout'], ['GET', '/orders/o-1']])
    assert.equal(refused(await call(m, r, m === 'POST' ? {} : undefined)), '401 unauthorized', `§1.1 ${m} ${r}`);
  assert.ok(await customer(), '§1.1 { token }');
});

test('API §7.1, §2 and DESIGN catalog D6: the synced catalog', async () => {
  const first = (await call('POST', '/admin/sync')).body;
  assert.deepEqual([first.imported, first.updated, first.skipped], [6, 0, 0], '§7.1');
  const again = (await call('POST', '/admin/sync')).body;
  assert.deepEqual([again.imported, again.updated, again.skipped], [0, 6, 0], '§7.1 a later sync updates');

  const cats = (await call('GET', '/categories')).body.items;
  assert.deepEqual(cats.find((c: any) => c.id === 'garden'), { id: 'garden', name: 'Garden' }, '§2.1');
  const totals: Record<string, number> = {};
  for (const c of cats) totals[c.name] = (await call('GET', `/products?category=${c.id}`)).body.total;
  assert.deepEqual(totals, { Books: 7, Electronics: 6, Garden: 8, Kitchen: 7, Outdoor: 10 }, 'D6');
  assert.equal((await call('GET', '/products?category=Garden')).body.total, 0, '§2.1 an id, not a name');

  const all = (await call('GET', '/products?pageSize=101')).body;
  assert.deepEqual([all.pageSize, all.total], [100, 38], '§2.2 a larger pageSize is lowered');
  assert.deepEqual(all.items.filter((p: any) => p.stock === 0).map((p: any) => p.id), ['p-1016', 'p-1020'], 'D6 out of stock');
  assert.equal((await call('GET', '/products')).body.pageSize, 10, '§2.2 the default');
  const priced = (await call('GET', '/products?minPriceCents=1250&maxPriceCents=1250')).body.items.map((p: any) => p.id);
  assert.deepEqual(priced, ['p-1004', 'p-2001'], '§2.1 both ends included');

  const compass = (await call('GET', '/products/p-2001')).body;
  assert.deepEqual(Object.keys(compass).sort(), ['category', 'description', 'id', 'name', 'priceCents', 'seller', 'stock'], '§2.3');
  assert.deepEqual([compass.name, compass.category, compass.seller, compass.description], ['Pocket Compass', 'outdoor', 'Acme Outdoor', 'Liquid-filled compass with a lanyard.'], '§2.3, §7.1, §7.4');
  const lamp = (await call('GET', '/products/p-1003')).body;
  assert.deepEqual([lamp.seller, lamp.priceCents, lamp.stock], [null, 1000, 50], '§2.3, DESIGN product D7');
  assert.equal(refused(await call('GET', '/products/p-9')), '404 not_found', '§2.1');
});

test('API §3 and §4: the cart and the campaign codes', async () => {
  const t = await customer();
  const add = (productId: string, qty: unknown) => call('POST', '/cart/items', { productId, qty }, t);
  const empty = (await call('GET', '/cart', undefined, t)).body.cart;
  assert.deepEqual(empty, { lines: [], campaign: null, subtotalCents: 0, discountCents: 0, taxCents: 0, totalCents: 0 }, '§3.1');
  for (const qty of [0, -1, 1.5, '1', undefined]) assert.equal(refused(await add('p-1003', qty)), '400 invalid_quantity', `§3.2 ${qty}`);
  assert.equal(refused(await add('p-9', 1)), '404 not_found', '§3.2');
  assert.equal(refused(await add('p-1001', 11)), '400 quantity_limit', '§3.2 the limit is checked before the stock (5)');
  assert.equal(refused(await add('p-1001', 6)), '409 insufficient_stock', '§3.2');
  assert.equal((await add('p-1001', 3)).status, 200);
  assert.equal(refused(await add('p-1001', 3)), '409 insufficient_stock', '§3.2 units in the cart count');
  assert.equal((await call('DELETE', '/cart/items/p-1001', undefined, t)).body.cart.lines.length, 0, '§3.1');
  assert.equal((await call('DELETE', '/cart/items/p-1001', undefined, t)).status, 200, '§3.1 not an error');

  const one = (await add('p-1003', 1)).body.cart;
  assert.deepEqual(one.lines, [{ productId: 'p-1003', qty: 1, unitPriceCents: 1000, lineCents: 1000 }], '§3.1');
  const code = (c: string) => call('POST', '/cart/campaign', { code: c }, t);
  const saved = (await code('SAVE10')).body.cart;
  assert.deepEqual([saved.campaign, saved.discountCents, saved.taxCents, saved.totalCents], ['SAVE10', 100, 74, 974], '§4.1, DESIGN cart D8');
  const better = (await code('SAVE25')).body.cart;
  assert.deepEqual([better.campaign, better.discountCents, better.taxCents, better.totalCents], ['SAVE25', 250, 62, 812], '§4.1 replaced, DESIGN cart D8');
  assert.deepEqual((await code('SAVE10')).body.cart, saved);
  assert.equal(refused(await code('NOPE')), '404 campaign_unknown', '§4.2');
  assert.equal(refused(await code('OLD20')), '400 campaign_expired', '§4.2');
  assert.deepEqual((await call('GET', '/cart', undefined, t)).body.cart, saved, '§4.2 a refused code changes nothing');

  await call('POST', '/admin/price', { productId: 'p-1003', priceCents: 2000 });
  assert.equal((await call('GET', '/cart', undefined, t)).body.cart.lines[0].unitPriceCents, 2000, '§3.1, PRD §4.3 the current price');
  await call('POST', '/admin/price', { productId: 'p-1003', priceCents: 1000 });
});

test('API §5.1 and §5.2: a payment that is not approved answers 200 and changes neither the stock nor the cart', async () => {
  const t = await customer();
  for (const [productId, qty] of [['p-1003', 2], ['p-2001', 1]]) await call('POST', '/cart/items', { productId, qty }, t);
  await call('POST', '/cart/campaign', { code: 'SAVE10' }, t);
  const state = async () => [
    (await call('GET', '/cart', undefined, t)).body.cart,
    (await call('GET', '/products/p-1003')).body.stock,
    (await call('GET', '/products/p-2001')).body.stock,
  ];
  const before = await state();
  const checkout = async (name: string, status: string) => {
    const started = performance.now();
    const res = await call('POST', '/checkout', { paymentMethod: 'card' }, t);
    const took = performance.now() - started;
    assert.deepEqual([res.status, res.body.order?.status], [200, status], `§5.1 ${name}`);
    assert.equal((await call('GET', `/orders/${res.body.order.id}`, undefined, t)).body.status, status, `§5.2 ${name}, the stored order`);
    assert.deepEqual(await state(), before, `§5.2 ${name}`);
    return took;
  };
  for (const [mode, status] of [['decline', 'payment_declined'], ['three-ds-required', 'requires_action']]) {
    await call('POST', `${payment}/admin/mode`, { mode });
    await checkout(mode, status);
  }
  await call('POST', '/admin/config', { paymentUrl: `http://127.0.0.1:${await freePort()}` });
  await checkout('no connection', 'payment_timeout');
  assert.equal(refused(await call('POST', '/checkout', { paymentMethod: 'card' }, t)), '409 payment_result_unknown', '§5.5 the provider cannot be reached');
  await call('POST', '/admin/config', { paymentUrl: payment }); // it never received that payment, so the next one may start (§5.5)
  await call('POST', `${payment}/admin/mode`, { mode: 'timeout' }); // holds the answer for 10 seconds
  const took = await checkout('no answer', 'payment_timeout');
  // one quick question to the provider comes first, so there is a little more than 3 seconds
  assert.ok(took >= 2990 && took < 4000, `§5.2 3 seconds, and an answer in less than 4: ${Math.round(took)} ms`);
  await call('POST', `${payment}/admin/mode`, { mode: 'none' });
});

test('API §5, §6 and §8: checkout, the order, the webhook and the shipment', async () => {
  const t = await customer();
  const pay = (body: unknown = { paymentMethod: 'card' }) => call('POST', '/checkout', body, t);
  const order = async (id: string) => (await call('GET', `/orders/${id}`, undefined, t)).body;
  const add = () => call('POST', '/cart/items', { productId: 'p-1003', qty: 1 }, t);
  assert.equal(refused(await pay()), '400 cart_empty', '§5.1');
  await add();
  for (const b of [{}, { paymentMethod: 'cash' }]) assert.equal(refused(await pay(b)), '400 bad_request', '§5.1');
  await call('POST', '/cart/campaign', { code: 'SAVE10' }, t);
  const paid = (await pay()).body.order;
  assert.deepEqual(Object.keys(paid).sort(), ['id', 'lines', 'paidCents', 'shipment', 'shipmentError', 'status', 'totalCents'], '§5.3, §8.1');
  assert.match(paid.id, /^o-\d+$/, '§5.3');
  assert.deepEqual(paid.lines, [{ productId: 'p-1003', qty: 1, unitPriceCents: 1000, lineCents: 1000 }], '§5.3');
  assert.deepEqual([paid.status, paid.totalCents, paid.shipment.status, paid.shipmentError], ['paid', 974, 'created', null], '§5.2, §8.1');
  const cart = (await call('GET', '/cart', undefined, t)).body.cart;
  assert.deepEqual([cart.lines, cart.campaign], [[], null], '§5.2 the cart and its code are cleared');
  await call('POST', `${shipping}/admin/advance`);
  assert.equal((await order(paid.id)).shipment.status, 'in_transit', '§8.1, §8.2');
  assert.equal(refused(await call('GET', '/orders/o-999999', undefined, t)), '404 not_found', '§6.1');
  assert.equal(refused(await call('GET', `/orders/${paid.id}`, undefined, await customer())), '404 not_found', '§6.1');

  // the stock runs out between the cart and the checkout (Trail Backpack: 5)
  const other = await customer();
  for (const who of [t, other]) assert.equal((await call('POST', '/cart/items', { productId: 'p-1001', qty: 5 }, who)).status, 200);
  assert.equal((await call('POST', '/checkout', { paymentMethod: 'card' }, other)).body.order.status, 'paid');
  assert.equal(refused(await pay()), '409 insufficient_stock', '§5.1');
  assert.equal((await call('GET', '/cart', undefined, t)).body.cart.lines[0].qty, 5, '§5.1 the cart is kept');
  assert.equal((await call('GET', '/products/p-1001')).body.stock, 0, '§5.1 the stock never goes below 0');
  await call('DELETE', '/cart/items/p-1001', undefined, t);

  // a declined order that a webhook pays later gets no shipment
  await call('POST', `${payment}/admin/mode`, { mode: 'decline' });
  await add();
  const declined = (await pay()).body.order;
  await call('POST', `${payment}/admin/mode`, { mode: 'none' });
  assert.deepEqual([declined.status, declined.shipment, declined.shipmentError], ['payment_declined', null, null], '§5.2, §8.3');
  const hook = (b: unknown) => call('POST', '/webhooks/payment', b);
  assert.equal(refused(await hook({ eventId: 'e-spec-1', orderId: declined.id })), '400 bad_request', '§6.2');
  assert.equal(refused(await hook({ eventId: 'e-spec-2', orderId: 'o-999999', amountCents: 1 })), '404 not_found', '§6.2');
  for (let i = 0; i < 2; i++) assert.equal((await hook({ eventId: 'e-spec-3', orderId: declined.id, amountCents: 1083 })).status, 200, '§6.2');
  const later = await order(declined.id);
  assert.deepEqual([later.status, later.paidCents, later.shipment], ['paid', 1083, null], '§6.2, §8.1');

  // the recorded carrier errors
  for (const [mode, error] of [['address-rejected', 'address_rejected'], ['outage', 'shipping_unavailable']]) {
    await call('POST', `${shipping}/admin/mode`, { mode });
    await add();
    const o = (await pay()).body.order;
    assert.deepEqual([o.status, o.shipment, o.shipmentError], ['paid', null, error], `§8.4 ${mode}`);
  }
  await call('POST', `${shipping}/admin/mode`, { mode: 'none' });
  const cfg = (await call('GET', '/admin/config')).body;
  assert.deepEqual([cfg.paymentUrl, cfg.paymentClientTimeoutMs], [payment, 3000], '§5.4, §5.2 the default wait');
});

test('API §5.5, §5.6 and §6.2: a late approval on the real services', async () => {
  const t = await customer();
  const pay = () => call('POST', '/checkout', { paymentMethod: 'card' }, t);
  await call('POST', '/cart/items', { productId: 'p-1006', qty: 2 }, t);
  const stock = async () => (await call('GET', '/products/p-1006')).body.stock;
  const before = await stock();
  await call('POST', `${payment}/admin/mode`, { mode: 'late-approval' }); // approves after 4.5 seconds here
  const first = (await pay()).body.order;
  await call('POST', `${payment}/admin/mode`, { mode: 'none' });
  assert.equal(first.status, 'payment_timeout');
  assert.equal(refused(await pay()), '409 payment_result_unknown', '§5.5 still pending');
  assert.equal(await stock(), before);
  await call('POST', '/cart/items', { productId: 'p-1003', qty: 1 }, t);
  let o: any;
  for (let i = 0; i < 50 && !o?.shipment; i++) {
    await new Promise((r) => setTimeout(r, 100));
    o = (await call('GET', `/orders/${first.id}`, undefined, t)).body;
  }
  assert.deepEqual([o.status, o.paidCents, o.shipment?.status, o.shipmentError], ['paid', first.totalCents, 'created', null], '§5.6, found by the webhook');
  assert.equal(await stock(), before - 2, '§5.6');
  assert.deepEqual((await call('GET', '/cart', undefined, t)).body.cart.lines.map((l: any) => [l.productId, l.qty]), [['p-1003', 1]], '§5.6 what was added later stays');
});
