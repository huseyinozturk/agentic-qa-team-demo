// Tests for checkout, orders and the payment webhook in the backend.
// Uses a real payment service instance on an ephemeral port (fast timings) and a temp DB.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import type { DatabaseSync } from 'node:sqlite';
import { openDb, requestOtp, verifyOtp, userByToken, requireProduct, resetDb } from '../db.ts';
import { setFlags, flagIds } from '../flags.ts';
import { addItem } from '../cart.ts';
import { checkout, handlePaymentWebhook, getOrder, orderRow, createOrder } from '../checkout.ts';
import { createPaymentService } from '../../integrations/payment/server.ts';

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'be-checkout-'));
tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });
const clearFlags = () => setFlags([], flagIds());
const newUser = (db: DatabaseSync, email = 't@example.test'): number => {
  requestOtp(db, email);
  return userByToken(db, verifyOtp(db, email, '123456'))!.id;
};

type Stack = { db: DatabaseSync; dbFile: string; payBase: string; stop: () => Promise<void>; cfg: { paymentUrl: string; paymentClientTimeoutMs: number } };
async function stack(over: { holdMs?: number; timeoutMs?: number } = {}): Promise<Stack> {
  const dbFile = path.join(tmp(), 'be.sqlite');
  const db = openDb(dbFile);
  const srv = createPaymentService({ holdMs: over.holdMs ?? 20, webhookDelayMs: 20, webhookUrl: '' });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as net.AddressInfo).port;
  const payBase = `http://127.0.0.1:${port}`;
  return {
    db,
    dbFile,
    payBase,
    cfg: { paymentUrl: payBase, paymentClientTimeoutMs: over.timeoutMs ?? 1000 },
    stop: async () => {
      await new Promise((r) => srv.close(() => r()));
      db.close();
    },
  };
}

test('an empty cart is refused with cart_empty', async () => {
  const s = await stack();
  try {
    const uid = newUser(s.db);
    await assert.rejects(() => checkout(s.db, uid, 'card', s.cfg), (e: Error & { code: string }) => e.code === 'cart_empty');
  } finally { await s.stop(); }
});

test('approved: order paid, stock down, cart emptied; the answer itself never adds to paidCents', async () => {
  const s = await stack();
  try {
    clearFlags();
    const uid = newUser(s.db);
    addItem(s.db, uid, 'p-1003', 1); // total 1083
    const order = await checkout(s.db, uid, 'card', s.cfg);
    assert.equal(order.status, 'paid');
    assert.equal(order.totalCents, 1083);
    assert.equal(order.paidCents, 0, 'paidCents comes only from webhooks, none was sent here');
    assert.deepEqual(order.lines.map((l) => [l.productId, l.qty, l.unitPriceCents, l.lineCents]), [['p-1003', 1, 1000, 1000]]);
    assert.equal(requireProduct(s.db, 'p-1003').stock, 49);
    assert.equal(s.db.prepare('SELECT count(*) AS n FROM cart_lines').get().n, 0, 'the cart is emptied');
    const again = await getOrder(s.db, uid, Number(order.id.slice(2)));
    assert.equal(again.status, 'paid');
  } finally { await s.stop(); }
});

test('decline: payment_declined, stock unchanged, cart kept', async () => {
  const s = await stack();
  try {
    clearFlags();
    await fetch(`${s.payBase}/admin/mode`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'decline' }) });
    const uid = newUser(s.db);
    addItem(s.db, uid, 'p-1003', 1);
    const order = await checkout(s.db, uid, 'card', s.cfg);
    assert.equal(order.status, 'payment_declined');
    assert.equal(requireProduct(s.db, 'p-1003').stock, 50);
    assert.equal(s.db.prepare('SELECT count(*) AS n FROM cart_lines').get().n, 1, 'the cart is kept');
  } finally { await s.stop(); }
});

test('client timeout: payment_timeout when the provider is too slow; stock and cart kept', async () => {
  const s = await stack({ holdMs: 400, timeoutMs: 60 }); // provider holds 400 ms, client gives up at 60 ms
  try {
    clearFlags();
    await fetch(`${s.payBase}/admin/mode`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'timeout' }) });
    const uid = newUser(s.db);
    addItem(s.db, uid, 'p-1003', 1);
    const order = await checkout(s.db, uid, 'card', s.cfg);
    assert.equal(order.status, 'payment_timeout');
    assert.equal(requireProduct(s.db, 'p-1003').stock, 50);
    assert.equal(s.db.prepare('SELECT count(*) AS n FROM cart_lines').get().n, 1);
  } finally { await s.stop(); }
});

test('requires_action: order requires_action, stock unchanged, cart kept', async () => {
  const s = await stack();
  try {
    clearFlags();
    await fetch(`${s.payBase}/admin/mode`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'three-ds-required' }) });
    const uid = newUser(s.db);
    addItem(s.db, uid, 'p-1003', 1);
    const order = await checkout(s.db, uid, 'card', s.cfg);
    assert.equal(order.status, 'requires_action');
    assert.equal(requireProduct(s.db, 'p-1003').stock, 50);
    assert.equal(s.db.prepare('SELECT count(*) AS n FROM cart_lines').get().n, 1);
  } finally { await s.stop(); }
});

test('webhook: the first event pays; a repeated eventId is ignored; the bug flag makes repeats count', () => {
  const file = path.join(tmp(), 'be.sqlite');
  const db = openDb(file);
  try {
    for (const bug of [false, true]) {
      resetDb(db);
      clearFlags();
      const uid = newUser(db, 'w@example.test');
      if (bug) setFlags(['BE-duplicate-webhook-double-credit']);
      addItem(db, uid, 'p-1003', 1);
      const order = checkoutSyncPlace(db, uid);
      const oid = order.id;
      const first = handlePaymentWebhook(db, 'evt-1', oid, 1083);
      assert.equal(first.ok, true);
      handlePaymentWebhook(db, 'evt-1', oid, 1083); // the duplicate
      const paid = orderRow(db, Number(oid.slice(2)))!.paidCents;
      assert.equal(paid, bug ? 2166 : 1083, `bug ${bug ? 'ON' : 'OFF'}`);
      assert.equal(orderRow(db, Number(oid.slice(2)))!.status, 'paid');
    }
  } finally { db.close(); }
});

test('webhook: unknown order 404; another customer order 404 via getOrder; bad body 400', async () => {
  const file = path.join(tmp(), 'be.sqlite');
  const db = openDb(file);
  try {
    clearFlags();
    assert.throws(() => handlePaymentWebhook(db, 'evt-x', 'o-99999', 5), (e: Error & { status: number }) => e.status === 404);
    assert.throws(() => handlePaymentWebhook(db, '', 'o-1', 5), (e: Error & { status: number }) => e.status === 400);
    assert.throws(() => handlePaymentWebhook(db, 'evt-y', 'not-an-order', 5), (e: Error & { status: number }) => e.status === 400);
    const uid = newUser(db);
    addItem(db, uid, 'p-1003', 1);
    const other = newUser(db, 'other@example.test');
    const order = checkoutSyncPlace(db, uid);
    await assert.rejects(getOrder(db, other, Number(order.id.slice(2))), (e: Error & { status: number }) => e.status === 404);
  } finally { db.close(); }
});

test('orders: BE-order-visible-to-others OFF answers 404 to another customer, ON returns the order; an unknown order is 404 either way', async () => {
  const file = path.join(tmp(), 'be.sqlite');
  const db = openDb(file);
  const is404 = (e: Error & { status: number }) => e.status === 404;
  try {
    clearFlags();
    const owner = newUser(db, 'owner@example.test');
    const other = newUser(db, 'other@example.test');
    addItem(db, owner, 'p-1003', 1);
    const order = checkoutSyncPlace(db, owner);
    const oid = Number(order.id.slice(2));
    assert.equal((await getOrder(db, owner, oid)).id, order.id);
    await assert.rejects(getOrder(db, other, oid), is404);
    setFlags(['BE-order-visible-to-others']);
    assert.equal((await getOrder(db, other, oid)).id, order.id);
    await assert.rejects(getOrder(db, other, 99999), is404);
  } finally { clearFlags(); db.close(); }
});

// Place an order directly (no payment call): for webhook-only tests.
function checkoutSyncPlace(db: DatabaseSync, uid: number): { id: string } {
  const oid = createOrder(db, uid, 'pending', 1083, [{ productId: 'p-1003', qty: 1, unitPriceCents: 1000, lineCents: 1000 }]);
  return { id: `o-${oid}` };
}
