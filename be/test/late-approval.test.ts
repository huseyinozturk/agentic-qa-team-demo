// Late approvals (PRD §6.4, API §5.5 and §5.6): after a payment without an answer
// the customer is never charged twice. The provider is a small server in the
// test, so every answer and its moment are chosen; a temporary database is used.
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDb, requestOtp, verifyOtp, userByToken, requireProduct, type ApiError } from '../db.ts';
import { flagIds, setFlags } from '../flags.ts';
import { addItem, applyCampaign, buildCart, removeItem } from '../cart.ts';
import { checkout, getOrder, handlePaymentWebhook } from '../checkout.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'late-approval-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
beforeEach(() => setFlags([], flagIds()));

type Answer = { status: number; body: unknown };
const APPROVED: Answer = { status: 200, body: { status: 'approved' } };
const PENDING: Answer = { status: 200, body: { status: 'pending' } };
const FAILED: Answer = { status: 200, body: { status: 'failed' } };

let dbs = 0;
async function world(run: (w: {
  db: DatabaseSync;
  cfg: { paymentUrl: string; paymentClientTimeoutMs: number; shippingUrl: string; shippingClientTimeoutMs: number };
  provider: { pay: Answer | 'silent'; result: Answer | 'silent'; payments: { orderId: string; reference: string }[]; asked: string[]; onPay: (orderId: string) => void; shipments: string[] };
  customer: () => number;
  pay: (uid: number) => Promise<any>;
  refused: (uid: number) => Promise<void>;
  orders: () => number;
}) => Promise<void>) {
  const provider = { pay: 'silent' as Answer | 'silent', result: PENDING as Answer | 'silent', payments: [] as { orderId: string; reference: string }[], asked: [] as string[], onPay: (_: string) => {}, shipments: [] as string[] };
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const reply = (a: Answer | 'silent') => {
        if (a === 'silent') return; // never answers; the client gives up
        res.writeHead(a.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(a.body));
      };
      const url = req.url ?? '';
      if (url === '/shipments') {
        provider.shipments.push(JSON.parse(raw).orderId);
        return reply({ status: 200, body: { trackingCode: `TRK-${provider.shipments.length}`, status: 'created' } });
      }
      if (req.method === 'POST' && url === '/payments') {
        const b = JSON.parse(raw);
        provider.payments.push(b);
        provider.onPay(b.orderId);
        return reply(provider.pay);
      }
      provider.asked.push(url.replace('/payments/', ''));
      reply(provider.result);
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`;
  const cfg = { paymentUrl: base, paymentClientTimeoutMs: 150, shippingUrl: base, shippingClientTimeoutMs: 1000 };
  const db = openDb(path.join(dir, `be-${++dbs}.sqlite`));
  let users = 0;
  const customer = () => {
    const email = `late-${++users}@example.test`;
    return userByToken(db, verifyOtp(db, email, requestOtp(db, email)))!.id;
  };
  const pay = (uid: number) => checkout(db, uid, 'card', cfg);
  const orders = () => (db.prepare('SELECT count(*) AS n FROM orders').get() as { n: number }).n;
  const refused = (uid: number) => assert.rejects(pay(uid), (e: ApiError) => e.status === 409 && e.code === 'payment_result_unknown');
  try {
    await run({ db, cfg, provider, customer, pay, refused, orders });
  } finally {
    srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
    db.close();
  }
}
const lines = (db: DatabaseSync, uid: number) => buildCart(db, uid).lines.map((l) => [l.productId, l.qty]);
const stock = (db: DatabaseSync, id: string) => requireProduct(db, id).stock;
const num = (o: { id: string }) => Number(o.id.slice(2));

test('while the result is unknown, every new payment is refused and nothing changes', async () => {
  await world(async ({ db, cfg, provider, customer, pay, refused, orders }) => {
    const uid = customer();
    addItem(db, uid, 'p-1003', 2);
    applyCampaign(db, uid, 'SAVE10');
    assert.equal((await pay(uid)).status, 'payment_timeout');
    const before = buildCart(db, uid);
    const unclear: (Answer | 'silent')[] = [PENDING, 'silent', { status: 500, body: {} }, { status: 404, body: {} }, { status: 200, body: { status: 'requires_action' } }];
    for (const result of unclear) {
      provider.result = result;
      await refused(uid);
    }
    await assert.rejects(checkout(db, uid, 'card', { ...cfg, paymentUrl: 'http://127.0.0.1:1' }), (e: ApiError) => e.code === 'payment_result_unknown', 'no connection');
    assert.deepEqual([provider.payments.length, orders(), stock(db, 'p-1003')], [1, 1, 50], 'one payment, one order, the same stock');
    assert.deepEqual(buildCart(db, uid), before, 'the cart is kept');
    assert.deepEqual([...new Set(provider.asked)], [provider.payments[0].reference], 'it asks for that payment only');
    const asked = provider.asked.length;
    await assert.rejects(checkout(db, uid, 'cash', cfg), (e: ApiError) => e.code === 'bad_request', 'a wrong method is refused first');
    assert.equal(provider.asked.length, asked);

    provider.pay = APPROVED;
    const other = customer();
    addItem(db, other, 'p-1003', 1);
    assert.equal((await pay(other)).status, 'paid', 'another customer is not blocked');
  });
});

test('approved late, found by the next checkout: no second payment; later units, products and codes stay', async () => {
  await world(async ({ db, provider, customer, pay, orders }) => {
    const uid = customer();
    addItem(db, uid, 'p-1003', 2);
    addItem(db, uid, 'p-1004', 1);
    applyCampaign(db, uid, 'SAVE10');
    const first = await pay(uid);
    addItem(db, uid, 'p-1003', 3); // more units of an ordered product
    addItem(db, uid, 'p-1006', 1); // a new product
    removeItem(db, uid, 'p-1004'); // an ordered product that is no longer in the cart
    applyCampaign(db, uid, 'SAVE25'); // another code than the order's
    provider.result = APPROVED;
    const answer = await pay(uid);
    assert.deepEqual([answer.id, answer.status, answer.paidCents, answer.shipment?.status, answer.shipmentError], [first.id, 'paid', 0, 'created', null]);
    assert.deepEqual([provider.payments.length, orders(), provider.shipments], [1, 1, [first.id]], 'no new payment or order, one shipment');
    assert.deepEqual(lines(db, uid), [['p-1003', 3], ['p-1006', 1]]);
    assert.equal(buildCart(db, uid).campaign, 'SAVE25');
    assert.deepEqual([stock(db, 'p-1003'), stock(db, 'p-1004'), stock(db, 'p-1006')], [48, 39, 60]);

    // its webhook comes after that: it only counts the money
    assert.equal(handlePaymentWebhook(db, 'evt-late', first.id, first.totalCents).ship, false);
    assert.equal((await getOrder(db, uid, num(first))).paidCents, first.totalCents);
    assert.deepEqual([lines(db, uid), stock(db, 'p-1003')], [[['p-1003', 3], ['p-1006', 1]], 48]);

    provider.pay = APPROVED;
    const next = await pay(uid);
    assert.notEqual(next.id, first.id);
    assert.deepEqual([next.status, next.lines.length, provider.payments.length], ['paid', 2, 2], 'the rest can be bought');
  });
});

test('approved late, found by the webhook: applied once, and the next checkout asks nothing', async () => {
  await world(async ({ db, provider, customer, pay }) => {
    const uid = customer();
    addItem(db, uid, 'p-1003', 2);
    applyCampaign(db, uid, 'SAVE10');
    const first = await pay(uid);
    assert.equal(handlePaymentWebhook(db, 'evt-1', first.id, first.totalCents).ship, true, 'the server asks for the shipment');
    assert.equal(handlePaymentWebhook(db, 'evt-1', first.id, first.totalCents).ship, false, 'a repeated event');
    assert.equal(handlePaymentWebhook(db, 'evt-2', first.id, 0).ship, false, 'another event for the same order');
    const cart = buildCart(db, uid);
    assert.deepEqual([cart.lines, cart.campaign, stock(db, 'p-1003')], [[], null, 48]);
    const order = await getOrder(db, uid, num(first));
    assert.deepEqual([order.status, order.paidCents], ['paid', first.totalCents]);
    provider.pay = APPROVED;
    addItem(db, uid, 'p-1003', 1);
    assert.equal((await pay(uid)).status, 'paid');
    assert.deepEqual([provider.asked, provider.payments.length], [[], 2]);
  });
});

test('the webhook and two checkouts at the same time apply a late approval once', async () => {
  await world(async ({ db, provider, customer, pay, orders }) => {
    const uid = customer();
    addItem(db, uid, 'p-1003', 2);
    const first = await pay(uid);
    addItem(db, uid, 'p-1006', 1);
    provider.result = APPROVED;
    const both = Promise.all([pay(uid), pay(uid)]);
    const hook = handlePaymentWebhook(db, 'evt-1', first.id, first.totalCents); // before the provider can answer
    assert.deepEqual((await both).map((o) => o.id), [first.id, first.id], 'both get the paid order');
    assert.deepEqual([hook.ship, provider.shipments.length, stock(db, 'p-1003'), provider.payments.length, orders()], [true, 0, 48, 1, 1]);
    assert.deepEqual(lines(db, uid), [['p-1006', 1]]);
  });
});

test('not approved, or never received: the customer can pay again and the first order stays unpaid', async () => {
  for (const result of [FAILED, { status: 200, body: { status: 'declined' } }, { status: 404, body: { error: 'payment_not_found' } }])
    await world(async ({ db, provider, customer, pay }) => {
      const uid = customer();
      addItem(db, uid, 'p-1003', 2);
      const first = await pay(uid);
      provider.result = result;
      provider.pay = APPROVED;
      const second = await pay(uid);
      assert.notEqual(second.id, first.id);
      assert.deepEqual([second.status, (await getOrder(db, uid, num(first))).status], ['paid', 'payment_timeout']);
      assert.deepEqual([stock(db, 'p-1003'), provider.payments.length, provider.asked.length], [48, 2, 1]);
      assert.notEqual(provider.payments[0].reference, provider.payments[1].reference);
    });
});

test('the stock does not cover one line: the order is paid, but no stock changes and no shipment is requested', async () => {
  for (const by of ['checkout', 'webhook'])
    await world(async ({ db, provider, customer, pay }) => {
      const uid = customer();
      addItem(db, uid, 'p-1001', 5); // all 5
      addItem(db, uid, 'p-1003', 2);
      const first = await pay(uid);
      provider.pay = APPROVED;
      const other = customer();
      addItem(db, other, 'p-1001', 1);
      assert.equal((await pay(other)).status, 'paid');
      const sent = provider.shipments.length;
      provider.result = APPROVED;
      if (by === 'checkout') assert.equal((await pay(uid)).id, first.id);
      else assert.equal(handlePaymentWebhook(db, 'evt-1', first.id, first.totalCents).ship, false);
      const order = await getOrder(db, uid, num(first));
      assert.deepEqual([order.status, order.shipment, order.shipmentError], ['paid', null, 'insufficient_stock'], by);
      assert.deepEqual([stock(db, 'p-1001'), stock(db, 'p-1003'), provider.shipments.length], [4, 50, sent], by);
      assert.deepEqual(lines(db, uid), [], `${by}: the customer is not charged again for these units`);
    });
});

test('the question to the provider gets at most 0.5 seconds, also with the 3-second payment wait', async () => {
  await world(async ({ db, cfg, provider, customer, pay }) => {
    const uid = customer();
    addItem(db, uid, 'p-1003', 1);
    await pay(uid);
    provider.result = 'silent';
    const started = performance.now();
    await assert.rejects(checkout(db, uid, 'card', { ...cfg, paymentClientTimeoutMs: 3000 }), (e: ApiError) => e.code === 'payment_result_unknown');
    const took = performance.now() - started;
    assert.ok(took >= 490 && took < 1000, `${Math.round(took)} ms`);
  });
});

test('the webhook arrives while the payment request is still running and no answer comes: the order is paid', async () => {
  await world(async ({ db, provider, customer, pay }) => {
    const uid = customer();
    addItem(db, uid, 'p-1003', 2);
    provider.onPay = (orderId) => void handlePaymentWebhook(db, 'evt-early', orderId, 2165);
    const order = await pay(uid);
    assert.deepEqual([order.status, order.paidCents, order.shipment?.status], ['paid', 2165, 'created']);
    assert.deepEqual([lines(db, uid), stock(db, 'p-1003'), provider.shipments.length], [[], 48, 1]);
  });
});
