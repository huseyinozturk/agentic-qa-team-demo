// Tests for web/src/api.ts against the real backend (and, for checkout, a live
// payment service instance).
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createApi, ApiError } from '../src/api.ts';
import { startBackend, wirePayment, type Backend } from './helpers.ts';
import { createPaymentService } from '../../integrations/payment/server.ts';

const rejects = async (p: Promise<unknown>, status: number, code: string) => {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof ApiError, `must throw an ApiError, got ${e}`);
    assert.equal((e as ApiError).status, status);
    assert.equal((e as ApiError).code, code);
    return true;
  });
};

const newestCode = async (base: string, email: string): Promise<string> =>
  ((await (await fetch(`${base}/admin/mailbox?email=${email}`)).json()) as { items: { code: string }[] }).items[0].code;

test('categories, search, filters and pagination', async () => {
  const be = await startBackend();
  try {
    const api = createApi(be.base);
    const cats = await api.categories();
    assert.equal(cats.length, 5);
    assert.ok(cats.some((c) => c.id === 'outdoor'));

    const all = await api.listProducts({ page: 1, pageSize: 10 });
    assert.equal(all.items.length, 10);
    assert.ok(all.total >= 30);
    assert.equal(all.pageSize, 10);

    const lamp = await api.listProducts({ q: 'lamp' });
    assert.equal(lamp.items[0].name, 'Desk Lamp');

    const garden = await api.listProducts({ category: 'garden', pageSize: 100 });
    assert.ok(garden.items.every((p) => p.category === 'garden'));
    const inStock = await api.listProducts({ category: 'garden', pageSize: 100, inStockOnly: true });
    assert.ok(inStock.items.every((p) => p.stock > 0));
    assert.ok(inStock.items.length < garden.items.length, 'inStockOnly must drop the zero-stock products');

    const cheap = await api.listProducts({ pageSize: 100, maxPriceCents: 1000 });
    assert.ok(cheap.items.every((p) => p.priceCents <= 1000));

    assert.equal((await api.getProduct('p-1001')).name, 'Trail Backpack');
    await rejects(api.getProduct('nope'), 404, 'not_found');
  } finally { await be.stop(); }
});

test('sign in: a wrong code is refused; the correct code stores the token', async () => {
  const be = await startBackend();
  try {
    const api = createApi(be.base);
    assert.equal(api.getToken(), null);
    await rejects(api.getCart(), 401, 'unauthorized'); // not signed in yet
    await api.requestCode('web@example.test');
    await rejects(api.verifyCode('web@example.test', '000000'), 401, 'invalid_code');
    const token = await api.verifyCode('web@example.test', await newestCode(be.base, 'web@example.test'));
    assert.ok(typeof token === 'string' && token.length > 5);
    assert.equal(api.getToken(), token);
    assert.equal((await api.getCart()).lines.length, 0);
  } finally { await be.stop(); }
});

test('cart: add, quantity limit, campaign, remove; the token is sent on every call', async () => {
  const be = await startBackend();
  try {
    const api = createApi(be.base);
    await api.requestCode('cart@example.test');
    await api.verifyCode('cart@example.test', await newestCode(be.base, 'cart@example.test'));
    const cart = await api.addToCart('p-1003', 2);
    assert.equal(cart.subtotalCents, 2000);
    assert.equal(cart.taxCents, 165);
    assert.equal(cart.totalCents, 2165);
    await rejects(api.addToCart('p-1003', 9), 400, 'quantity_limit');
    const withCode = await api.applyCampaign('SAVE10');
    assert.equal(withCode.campaign, 'SAVE10');
    assert.equal(withCode.discountCents, 200);
    await rejects(api.applyCampaign('OLD20'), 400, 'campaign_expired');
    await rejects(api.applyCampaign('NOPE'), 404, 'campaign_unknown');
    const empty = await api.removeFromCart('p-1003');
    assert.equal(empty.lines.length, 0);
    assert.equal((await api.getCart()).lines.length, 0);
  } finally { await be.stop(); }
});

test('checkout and order against a live payment service', async () => {
  const be = await startBackend();
  const paySrv = createPaymentService({ holdMs: 20, webhookDelayMs: 20, webhookUrl: '' });
  await new Promise<void>((r) => paySrv.listen(0, '127.0.0.1', () => r()));
  const payPort = (paySrv.address() as net.AddressInfo).port;
  try {
    await wirePayment(be, `http://127.0.0.1:${payPort}`);
    const api = createApi(be.base);
    await api.requestCode('buy@example.test');
    await api.verifyCode('buy@example.test', await newestCode(be.base, 'buy@example.test'));
    await api.addToCart('p-1003', 1); // total 1083
    const order = await api.checkout('card');
    assert.equal(order.status, 'paid');
    assert.equal(order.totalCents, 1083);
    const fetched = await api.getOrder(order.id);
    assert.equal(fetched.id, order.id);
    assert.equal(fetched.status, 'paid');
    // the cart is emptied by a paid checkout
    assert.equal((await api.getCart()).lines.length, 0);
    // someone else's (or an unknown) order is a 404
    await rejects(api.getOrder('o-99999'), 404, 'not_found');
  } finally {
    await new Promise<void>((r) => paySrv.close(() => r()));
    await be.stop();
  }
});
