// Tests for shipments in orders: a paid order gets a tracking code that follows
// the carrier forward only, a carrier problem never fails a checkout, and an
// unpaid order never calls the carrier.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// rule 10: every temp folder is removed when the tests end, passed or failed
const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'be-ship-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });

async function startServer(script: string, env: Record<string, string>): Promise<{ base: string; stop: () => Promise<void> }> {
  const port = await freePort();
  const child = spawn('node', [script], { cwd: ROOT, env: { ...process.env, PORT: String(port), ...env } });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${base}/health`)).ok) break;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return { base, stop: () => new Promise((r) => { child.once('exit', () => r(undefined)); child.kill(); }) };
}

// A backend + payment + shipping trio, like the gate's.
async function trio() {
  const dir = tmp();
  const shipping = await startServer('integrations/shipping/server.ts', { SHIPPING_HOLD_MS: '800' });
  const payment = await startServer('integrations/payment/server.ts', {});
  const be = await startServer('be/server.ts', { BE_DB: path.join(dir, 'be.sqlite'), MOCK_STATE_DIR: path.join(dir, 'state') });
  await call('POST', `${be.base}/admin/config`, { paymentUrl: payment.base, paymentClientTimeoutMs: 1500, shippingUrl: shipping.base, shippingClientTimeoutMs: 500 });
  const setShipMode = (m: string) => call('POST', `${shipping.base}/admin/mode`, { mode: m });
  const setPayMode = (m: string) => call('POST', `${payment.base}/admin/mode`, { mode: m });
  const advance = () => call('POST', `${shipping.base}/admin/advance`);
  const buy = async (email = 'ship@example.test') => {
    await call('POST', `${be.base}/otp/request`, { email });
    const t = String(((await call('POST', `${be.base}/otp/verify`, { email, code: await newestCode(be.base, email) })).body as Record<string, unknown>).token);
    await call('POST', `${be.base}/cart/items`, { productId: 'p-1003', qty: 1 }, t);
    const r = await call('POST', `${be.base}/checkout`, { paymentMethod: 'card' }, t);
    return { t, order: r.body.order as Record<string, any> };
  };
  const order = async (t: string, id: string) => (await call('GET', `${be.base}/orders/${id}`, undefined, t)).body as Record<string, any>;
  return {
    shipping, payment, be, setShipMode, setPayMode, advance, buy, order,
    stop: async () => { await be.stop(); await payment.stop(); await shipping.stop(); },
  };
}

const newestCode = async (base: string, email: string): Promise<string> => (await call('GET', `${base}/admin/mailbox?email=${email}`)).body.items[0].code;
async function call(method: string, url: string, body?: unknown, token?: string): Promise<{ status: number; body: Record<string, any> }> {
  const res = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let j: Record<string, any> = {};
  try { j = (await res.json()) as Record<string, any>; } catch { /* empty */ }
  return { status: res.status, body: j };
}

test('a paid order gets a shipment whose status follows the carrier forward', async () => {
  const x = await trio();
  try {
    const { t, order: o } = await x.buy();
    assert.equal(o.status, 'paid');
    assert.match(o.shipment.trackingCode, /^TRK-/);
    assert.equal(o.shipment.status, 'created');
    assert.equal(o.shipmentError, null);
    assert.equal((await x.order(t, o.id)).shipment.trackingCode, o.shipment.trackingCode);
    await x.advance();
    assert.equal((await x.order(t, o.id)).shipment.status, 'in_transit');
    await x.advance();
    assert.equal((await x.order(t, o.id)).shipment.status, 'delivered');
    await x.advance();
    assert.equal((await x.order(t, o.id)).shipment.status, 'delivered', 'delivered is final');
  } finally { await x.stop(); }
});

test('a lost package shows as lost', async () => {
  const x = await trio();
  try {
    await x.setShipMode('lost-package');
    const { t, order: o } = await x.buy();
    await x.advance();
    await x.advance();
    assert.equal((await x.order(t, o.id)).shipment.status, 'lost');
  } finally { await x.stop(); }
});

test('a backwards status is ignored; BE-tracking-accepts-regression lets it through', async () => {
  const x = await trio();
  try {
    await x.setShipMode('tracking-regression');
    const { t, order: o } = await x.buy();
    await x.advance();
    assert.equal((await x.order(t, o.id)).shipment.status, 'in_transit');
    await x.advance(); // the carrier now says "created" again
    assert.equal((await x.order(t, o.id)).shipment.status, 'in_transit', 'a backwards status from the carrier is ignored');
    await call('POST', `${x.be.base}/admin/flags`, { on: ['BE-tracking-accepts-regression'] });
    assert.equal((await x.order(t, o.id)).shipment.status, 'created', 'with the bug on, the backwards status is shown');
    await call('POST', `${x.be.base}/admin/flags`, { off: ['BE-tracking-accepts-regression'] });
  } finally { await x.stop(); }
});

test('a shipping problem never fails the order: address, timeout, outage, unreachable', async () => {
  const x = await trio();
  try {
    await x.setShipMode('address-rejected');
    let b = await x.buy('a@example.test');
    assert.equal(b.order.status, 'paid');
    assert.equal(b.order.shipment, null);
    assert.equal(b.order.shipmentError, 'address_rejected');

    await call('POST', `${x.shipping.base}/admin/reset`);
    await x.setShipMode('create-timeout');
    b = await x.buy('b@example.test');
    assert.equal(b.order.status, 'paid');
    assert.equal(b.order.shipmentError, 'shipping_timeout');

    await call('POST', `${x.shipping.base}/admin/reset`);
    await x.setShipMode('outage');
    b = await x.buy('c@example.test');
    assert.equal(b.order.status, 'paid');
    assert.equal(b.order.shipmentError, 'shipping_unavailable');

    await call('POST', `${x.be.base}/admin/config`, { shippingUrl: 'http://127.0.0.1:1' }); // not running at all
    b = await x.buy('d@example.test');
    assert.equal(b.order.status, 'paid');
    assert.equal(b.order.shipmentError, 'shipping_unavailable');
  } finally { await x.stop(); }
});

test('an order that was not paid never gets a shipment', async () => {
  const x = await trio();
  try {
    await x.setPayMode('decline');
    const { order: o } = await x.buy();
    assert.equal(o.status, 'payment_declined');
    assert.equal(o.shipment, null);
    assert.equal(o.shipmentError, null);
    const st = await call('GET', `${x.shipping.base}/admin/state`);
    assert.equal(st.body.shipments, 0, 'the carrier must not be called for an unpaid order');
  } finally { await x.stop(); }
});

test('the old checkout behaviour works with no shipping service at all', async () => {
  const dir = tmp();
  const payment = await startServer('integrations/payment/server.ts', {});
  const be = await startServer('be/server.ts', { BE_DB: path.join(dir, 'be.sqlite'), MOCK_STATE_DIR: path.join(dir, 'state') });
  try {
    await call('POST', `${be.base}/admin/config`, { paymentUrl: payment.base, paymentClientTimeoutMs: 1500 });
    await call('POST', `${be.base}/otp/request`, { email: 'noship@example.test' });
    const t = String(((await call('POST', `${be.base}/otp/verify`, { email: 'noship@example.test', code: await newestCode(be.base, 'noship@example.test') })).body as Record<string, unknown>).token);
    await call('POST', `${be.base}/cart/items`, { productId: 'p-1003', qty: 1 }, t);
    const r = await call('POST', `${be.base}/checkout`, { paymentMethod: 'card' }, t);
    assert.equal(r.body.order.status, 'paid');
    assert.equal(r.body.order.shipment, null);
    assert.equal(r.body.order.shipmentError, 'shipping_unavailable'); // nothing listens on the default shipping port
  } finally { await be.stop(); await payment.stop(); }
});
