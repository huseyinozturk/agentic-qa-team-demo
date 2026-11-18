// Tests for the shipping carrier mock: idempotent creation, hand-driven scans,
// every failure mode, and the outage's recoverable admin plane.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createShippingService } from '../server.ts';

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });

async function startShipping(holdMs = 40): Promise<{ base: string; stop: () => Promise<void> }> {
  const srv = createShippingService({ holdMs });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as net.AddressInfo).port;
  return { base: `http://127.0.0.1:${port}`, stop: () => new Promise((r) => srv.close(() => r())) };
}

const call = async (base: string, method: string, path: string, body?: unknown) => {
  const t0 = Date.now();
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  let j: Record<string, unknown> = {};
  try { j = (await res.json()) as Record<string, unknown>; } catch { /* empty */ }
  return { status: res.status, body: j, ms: Date.now() - t0 };
};
const addr = { line1: '1 Example Street', city: 'Sample Town', postalCode: '12345', country: 'US' };

test('create is idempotent per order; codes differ per order; the code matches the TRK pattern', async () => {
  const s = await startShipping();
  try {
    const a = await call(s.base, 'POST', '/shipments', { orderId: 'o-7', address: addr });
    assert.equal(a.status, 200);
    assert.match(String(a.body.trackingCode), /^TRK-[A-Za-z0-9-]+$/);
    assert.equal(a.body.status, 'created');
    const again = await call(s.base, 'POST', '/shipments', { orderId: 'o-7', address: addr });
    assert.equal(again.body.trackingCode, a.body.trackingCode, 'the same order gets the same shipment');
    const other = await call(s.base, 'POST', '/shipments', { orderId: 'o-8', address: addr });
    assert.notEqual(other.body.trackingCode, a.body.trackingCode);
    const g = await call(s.base, 'GET', `/shipments/${a.body.trackingCode}`);
    assert.equal(g.body.orderId, 'o-7');
    assert.equal(g.body.status, 'created');
    assert.ok(Array.isArray(g.body.events) && (g.body.events as { status: string }[])[0].status === 'created');
    assert.equal((await call(s.base, 'GET', '/shipments/TRK-NOPE')).status, 404);
    assert.equal((await call(s.base, 'GET', '/admin/state')).body.shipments, 2);
  } finally { await s.stop(); }
});

test('scans move shipments by hand only, and delivered is final', async () => {
  const s = await startShipping();
  try {
    const code = String((await call(s.base, 'POST', '/shipments', { orderId: 'o-1', address: addr })).body.trackingCode);
    const statusOf = async () => String((await call(s.base, 'GET', `/shipments/${code}`)).body.status);
    assert.equal(await statusOf(), 'created');
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(await statusOf(), 'created', 'nothing moves without POST /admin/advance');
    await call(s.base, 'POST', '/admin/advance');
    assert.equal(await statusOf(), 'in_transit');
    await call(s.base, 'POST', '/admin/advance');
    assert.equal(await statusOf(), 'delivered');
    await call(s.base, 'POST', '/admin/advance');
    assert.equal(await statusOf(), 'delivered', 'delivered is final');
    const events = (await call(s.base, 'GET', `/shipments/${code}`)).body.events as { status: string }[];
    assert.deepEqual(events.map((e) => e.status), ['created', 'in_transit', 'delivered']);
  } finally { await s.stop(); }
});

test('delayed-scans freezes the scans; switching back to none lets them through', async () => {
  const s = await startShipping();
  try {
    const code = String((await call(s.base, 'POST', '/shipments', { orderId: 'o-1', address: addr })).body.trackingCode);
    await call(s.base, 'POST', '/admin/mode', { mode: 'delayed-scans' });
    const r = await call(s.base, 'POST', '/admin/advance');
    assert.deepEqual(r.body, { advanced: 0 });
    assert.equal((await call(s.base, 'GET', `/shipments/${code}`)).body.status, 'created');
    await call(s.base, 'POST', '/admin/mode', { mode: 'none' });
    await call(s.base, 'POST', '/admin/advance');
    assert.equal((await call(s.base, 'GET', `/shipments/${code}`)).body.status, 'in_transit', 'scans work again from where the shipment is');
  } finally { await s.stop(); }
});

test('lost-package and tracking-regression change the scan rules', async () => {
  const s = await startShipping();
  try {
    await call(s.base, 'POST', '/admin/mode', { mode: 'lost-package' });
    let code = String((await call(s.base, 'POST', '/shipments', { orderId: 'o-2', address: addr })).body.trackingCode);
    await call(s.base, 'POST', '/admin/advance');
    assert.equal((await call(s.base, 'GET', `/shipments/${code}`)).body.status, 'in_transit');
    await call(s.base, 'POST', '/admin/advance');
    assert.equal((await call(s.base, 'GET', `/shipments/${code}`)).body.status, 'lost');
    await call(s.base, 'POST', '/admin/advance');
    assert.equal((await call(s.base, 'GET', `/shipments/${code}`)).body.status, 'lost', 'lost is final');

    await call(s.base, 'POST', '/admin/reset');
    await call(s.base, 'POST', '/admin/mode', { mode: 'tracking-regression' });
    code = String((await call(s.base, 'POST', '/shipments', { orderId: 'o-3', address: addr })).body.trackingCode);
    await call(s.base, 'POST', '/admin/advance');
    assert.equal((await call(s.base, 'GET', `/shipments/${code}`)).body.status, 'in_transit');
    await call(s.base, 'POST', '/admin/advance');
    assert.equal((await call(s.base, 'GET', `/shipments/${code}`)).body.status, 'created', 'the status goes backwards');
    const events = (await call(s.base, 'GET', `/shipments/${code}`)).body.events as { status: string }[];
    assert.deepEqual(events.map((e) => e.status), ['created', 'in_transit', 'created']);
  } finally { await s.stop(); }
});

test('address-rejected answers 422; create-timeout holds then 504', async () => {
  const s = await startShipping(60);
  try {
    await call(s.base, 'POST', '/admin/mode', { mode: 'address-rejected' });
    const rej = await call(s.base, 'POST', '/shipments', { orderId: 'o-4', address: addr });
    assert.equal(rej.status, 422);
    assert.equal(rej.body.error, 'address_rejected');

    await call(s.base, 'POST', '/admin/reset');
    await call(s.base, 'POST', '/admin/mode', { mode: 'create-timeout' });
    const t = await call(s.base, 'POST', '/shipments', { orderId: 'o-5', address: addr });
    assert.equal(t.status, 504);
    assert.equal(t.body.error, 'timeout');
    assert.ok(t.ms >= 50, `create-timeout must hold the request, took ${t.ms} ms`);
  } finally { await s.stop(); }
});

test('outage blocks the business endpoints but stays recoverable', async () => {
  const s = await startShipping();
  try {
    await call(s.base, 'POST', '/shipments', { orderId: 'o-1', address: addr });
    await call(s.base, 'POST', '/admin/mode', { mode: 'outage' });
    assert.equal((await call(s.base, 'POST', '/shipments', { orderId: 'o-6', address: addr })).status, 503);
    assert.equal((await call(s.base, 'GET', '/shipments/TRK-X')).status, 503);
    assert.equal((await call(s.base, 'GET', '/health')).status, 200, 'health still answers');
    assert.equal((await call(s.base, 'POST', '/admin/mode', { mode: 'no-such-mode' })).status, 400);
    await call(s.base, 'POST', '/admin/reset');
    const st = await call(s.base, 'GET', '/admin/state');
    assert.equal(st.body.mode, 'none');
    assert.equal(st.body.shipments, 0, 'reset forgets all shipments');
    assert.equal((await call(s.base, 'POST', '/shipments', { orderId: 'o-7', address: addr })).status, 200);
  } finally { await s.stop(); }
});
