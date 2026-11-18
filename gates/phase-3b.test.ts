// Gate for phase 3B: the shipping mock service, shipments and tracking in orders, web tracking line. OWNER-ONLY: do not edit.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, FIX, tmpdir, freePort, node, control, startServer, call, login, type Server } from './lib.ts';

const cli = (args: string[], env: Record<string, string> = {}) => node(['runner/src/cli.ts', ...args], env);
const ship = (extra: Record<string, string> = {}) => startServer('integrations/shipping/server.ts', { SHIPPING_HOLD_MS: '800', ...extra });
const mode = (s: Server, m: string) => call('POST', `${s.base}/admin/mode`, { mode: m });
const advance = (s: Server) => call('POST', `${s.base}/admin/advance`);
const create = (s: Server, orderId = 'o-1') => call('POST', `${s.base}/shipments`, { orderId, address: { line1: '1 Example Street', city: 'Sample Town', postalCode: '12345', country: 'US' } });
const status = async (s: Server, code: string) => (await call('GET', `${s.base}/shipments/${code}`)).body.status as string;

test('shipping service: create a shipment, idempotent per order, read it back', async () => {
  const s = await ship();
  try {
    const a = await create(s, 'o-7');
    assert.equal(a.status, 200);
    assert.match(a.body.trackingCode, /^TRK-[A-Za-z0-9-]+$/);
    assert.equal(a.body.status, 'created');
    const again = await create(s, 'o-7');
    assert.equal(again.body.trackingCode, a.body.trackingCode, 'the same order gets the same shipment');
    const other = await create(s, 'o-8');
    assert.notEqual(other.body.trackingCode, a.body.trackingCode);
    const g = await call('GET', `${s.base}/shipments/${a.body.trackingCode}`);
    assert.equal(g.status, 200);
    assert.equal(g.body.orderId, 'o-7');
    assert.equal(g.body.status, 'created');
    assert.ok(Array.isArray(g.body.events) && g.body.events.length >= 1 && g.body.events[0].status === 'created' && g.body.events[0].at);
    assert.equal((await call('GET', `${s.base}/shipments/TRK-NOPE`)).status, 404);
    const st = (await call('GET', `${s.base}/admin/state`)).body;
    assert.equal(st.mode, 'none');
    assert.equal(st.shipments, 2);
  } finally { await s.stop(); }
});

test('shipping service: scans advance by hand, never by the clock', async () => {
  const s = await ship();
  try {
    const { trackingCode: c } = (await create(s)).body;
    assert.equal(await status(s, c), 'created');
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(await status(s, c), 'created', 'nothing moves without POST /admin/advance');
    await advance(s); assert.equal(await status(s, c), 'in_transit');
    await advance(s); assert.equal(await status(s, c), 'delivered');
    await advance(s); assert.equal(await status(s, c), 'delivered', 'delivered is final');
    const ev = (await call('GET', `${s.base}/shipments/${c}`)).body.events.map((e: any) => e.status);
    assert.deepEqual(ev, ['created', 'in_transit', 'delivered']);
  } finally { await s.stop(); }
});

test('shipping service: every failure mode', async () => {
  const s = await ship();
  try {
    await mode(s, 'delayed-scans');
    let c = (await create(s, 'o-1')).body.trackingCode;
    await advance(s); await advance(s);
    assert.equal(await status(s, c), 'created', 'delayed-scans: the package never moves');
    await mode(s, 'none');
    await advance(s);
    assert.equal(await status(s, c), 'in_transit', 'switching back lets scans through');

    await call('POST', `${s.base}/admin/reset`);
    await mode(s, 'lost-package');
    c = (await create(s, 'o-2')).body.trackingCode;
    await advance(s); assert.equal(await status(s, c), 'in_transit');
    await advance(s); assert.equal(await status(s, c), 'lost');
    await advance(s); assert.equal(await status(s, c), 'lost', 'lost is final');

    await call('POST', `${s.base}/admin/reset`);
    await mode(s, 'tracking-regression');
    c = (await create(s, 'o-3')).body.trackingCode;
    await advance(s); assert.equal(await status(s, c), 'in_transit');
    await advance(s); assert.equal(await status(s, c), 'created', 'tracking-regression: the status goes backwards');

    await call('POST', `${s.base}/admin/reset`);
    await mode(s, 'address-rejected');
    const rej = await create(s, 'o-4');
    assert.equal(rej.status, 422);
    assert.equal(rej.body.error, 'address_rejected');

    await call('POST', `${s.base}/admin/reset`);
    await mode(s, 'create-timeout');
    const t = await create(s, 'o-5');
    assert.equal(t.status, 504);
    assert.ok(t.ms >= 700, `create-timeout must hold the request (SHIPPING_HOLD_MS=800), took ${t.ms} ms`);

    await call('POST', `${s.base}/admin/reset`);
    await mode(s, 'outage');
    assert.equal((await create(s, 'o-6')).status, 503);
    assert.equal((await call('GET', `${s.base}/shipments/TRK-X`)).status, 503);
    assert.equal((await call('GET', `${s.base}/health`)).status, 200, 'health still answers in outage');

    assert.equal((await mode(s, 'no-such-mode')).status, 400);
    await call('POST', `${s.base}/admin/reset`);
    const st = (await call('GET', `${s.base}/admin/state`)).body;
    assert.equal(st.mode, 'none');
    assert.equal(st.shipments, 0, 'reset forgets all shipments');
  } finally { await s.stop(); }
});

async function trio(beEnv: Record<string, string> = {}, shipEnv: Record<string, string> = {}) {
  const dir = tmpdir();
  const shipping = await ship(shipEnv);
  const payment = await startServer('integrations/payment/server.ts', {});
  const be = await startServer('be/server.ts', { BE_DB: path.join(dir, 'be.sqlite'), MOCK_STATE_DIR: path.join(dir, 's'), ...beEnv });
  await call('POST', `${be.base}/admin/config`, { paymentUrl: payment.base, paymentClientTimeoutMs: 1500, shippingUrl: shipping.base, shippingClientTimeoutMs: 500 });
  const buy = async (email = 'ship@example.test') => {
    const t = await login(be.base, email);
    await call('POST', `${be.base}/cart/items`, { productId: 'p-1003', qty: 1 }, t);
    const r = await call('POST', `${be.base}/checkout`, { paymentMethod: 'card' }, t);
    return { t, order: r.body.order, status: r.status };
  };
  const get = async (t: string, id: string) => { const b = (await call('GET', `${be.base}/orders/${id}`, undefined, t)).body; return b.order ?? b; };
  return { shipping, payment, be, buy, get, stop: async () => { await be.stop(); await payment.stop(); await shipping.stop(); } };
}

test('orders: a paid order gets a shipment, and its status follows the carrier', async () => {
  const x = await trio();
  try {
    const { t, order, status: http } = await x.buy();
    assert.equal(http, 200);
    assert.equal(order.status, 'paid');
    assert.match(order.shipment.trackingCode, /^TRK-/);
    assert.equal(order.shipment.status, 'created');
    assert.equal(order.shipmentError, null);
    assert.equal((await x.get(t, order.id)).shipment.trackingCode, order.shipment.trackingCode);
    await advance(x.shipping);
    assert.equal((await x.get(t, order.id)).shipment.status, 'in_transit');
    await advance(x.shipping);
    assert.equal((await x.get(t, order.id)).shipment.status, 'delivered');
  } finally { await x.stop(); }
});

test('orders: a lost package shows as lost', async () => {
  const x = await trio();
  try {
    await mode(x.shipping, 'lost-package');
    const { t, order } = await x.buy();
    await advance(x.shipping); await advance(x.shipping);
    assert.equal((await x.get(t, order.id)).shipment.status, 'lost');
  } finally { await x.stop(); }
});

test('orders: the status never goes backwards; BE-tracking-accepts-regression lets it', async () => {
  const x = await trio();
  try {
    await mode(x.shipping, 'tracking-regression');
    const { t, order } = await x.buy();
    await advance(x.shipping);
    assert.equal((await x.get(t, order.id)).shipment.status, 'in_transit');
    await advance(x.shipping);                                                           // the carrier now says "created" again
    assert.equal((await x.get(t, order.id)).shipment.status, 'in_transit', 'a backwards status from the carrier is ignored');
    await call('POST', `${x.be.base}/admin/flags`, { on: ['BE-tracking-accepts-regression'] });
    assert.equal((await x.get(t, order.id)).shipment.status, 'created', 'with the bug on, the backwards status is shown');
  } finally { await x.stop(); }
});

test('orders: a shipping problem never fails the order', async () => {
  const x = await trio();
  try {
    await mode(x.shipping, 'address-rejected');
    let b = await x.buy('a@example.test');
    assert.equal(b.order.status, 'paid');
    assert.equal(b.order.shipment, null);
    assert.equal(b.order.shipmentError, 'address_rejected');

    await call('POST', `${x.shipping.base}/admin/reset`);
    await mode(x.shipping, 'create-timeout');
    b = await x.buy('b@example.test');
    assert.equal(b.order.status, 'paid');
    assert.equal(b.order.shipment, null);
    assert.equal(b.order.shipmentError, 'shipping_timeout');

    await call('POST', `${x.shipping.base}/admin/reset`);
    await mode(x.shipping, 'outage');
    b = await x.buy('c@example.test');
    assert.equal(b.order.status, 'paid');
    assert.equal(b.order.shipmentError, 'shipping_unavailable');

    await call('POST', `${x.be.base}/admin/config`, { shippingUrl: 'http://127.0.0.1:1' });   // not running at all
    b = await x.buy('d@example.test');
    assert.equal(b.order.status, 'paid');
    assert.equal(b.order.shipmentError, 'shipping_unavailable');
  } finally { await x.stop(); }
});

test('orders: no shipment for an order that was not paid', async () => {
  const x = await trio();
  try {
    await call('POST', `${x.payment.base}/admin/mode`, { mode: 'decline' });
    const { order } = await x.buy();
    assert.equal(order.status, 'payment_declined');
    assert.equal(order.shipment, null);
    assert.equal(order.shipmentError, null);
    assert.equal((await call('GET', `${x.shipping.base}/admin/state`)).body.shipments, 0, 'the carrier must not be called for an unpaid order');
  } finally { await x.stop(); }
});

test('the old checkout behaviour works with no shipping service at all', async () => {
  const dir = tmpdir();
  const payment = await startServer('integrations/payment/server.ts', {});
  const be = await startServer('be/server.ts', { BE_DB: path.join(dir, 'be.sqlite'), MOCK_STATE_DIR: path.join(dir, 's') });
  try {
    await call('POST', `${be.base}/admin/config`, { paymentUrl: payment.base, paymentClientTimeoutMs: 1500 });
    const t = await login(be.base);
    await call('POST', `${be.base}/cart/items`, { productId: 'p-1003', qty: 1 }, t);
    const r = await call('POST', `${be.base}/checkout`, { paymentMethod: 'card' }, t);
    assert.equal(r.body.order.status, 'paid');
    assert.equal(r.body.order.shipment, null);
  } finally { await be.stop(); await payment.stop(); }
});

test('the new backend bug is a flag and is in the registry', async () => {
  const t = fs.readFileSync(path.join(ROOT, 'bugs/registry.yaml'), 'utf8');
  assert.ok(t.includes('id: BE-tracking-accepts-regression'));
  const src = fs.readdirSync(path.join(ROOT, 'be')).filter((f) => f.endsWith('.ts')).map((f) => fs.readFileSync(path.join(ROOT, 'be', f), 'utf8')).join('\n');
  assert.ok(src.includes('SEEDED BUG BE-tracking-accepts-regression'));
  const control_ = control(['registry', 'validate'], { BUGS_REGISTRY: path.join(ROOT, 'bugs/registry.yaml') });
  assert.equal(control_.status, 0, control_.stderr);
});

test('scenario validation checks shipping modes', () => {
  const base = { SCENARIOS_DIR: path.join(FIX, 'scenarios-int'), BUGS_REGISTRY: path.join(ROOT, 'bugs/registry.yaml'), MOCK_TOOLS_DIR: path.join(ROOT, 'mock-tools') };
  const bad = control(['scenario', 'apply', 'ship-bad'], { ...base, MOCK_STATE_DIR: tmpdir() });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /banana/);
  assert.match(bad.stderr, /shipping/);
  assert.equal(control(['scenario', 'apply', 'ship-demo'], { ...base, MOCK_STATE_DIR: tmpdir() }).status, 0);
});

async function stackPorts() {
  return { BE_PORT: String(await freePort()), PAYMENT_PORT: String(await freePort()), WEB_PORT: String(await freePort()), SELLERS_PORT: String(await freePort()), SHIPPING_PORT: String(await freePort()) };
}
async function withStack<T>(env: Record<string, string>, fn: (e: Record<string, string>) => Promise<T>): Promise<T> {
  const e = { ...env, MOCK_STATE_DIR: env.MOCK_STATE_DIR ?? tmpdir(), MOCK_RESULTS_DIR: env.MOCK_RESULTS_DIR ?? tmpdir(), MOCK_LOCK_FILE: path.join(tmpdir(), 'run.lock'), ...(await stackPorts()) };
  const s = control(['stack', 'start'], e);
  assert.equal(s.status, 0, `stack start failed:\n${s.stdout}\n${s.stderr}`);
  try { return await fn(e); } finally { control(['stack', 'stop'], e); }
}

test('stack: starts the shipping service and applies its scenario mode', async () => {
  const state = tmpdir();
  const env0 = { MOCK_STATE_DIR: state, SCENARIOS_DIR: path.join(FIX, 'scenarios-int'), BUGS_REGISTRY: path.join(ROOT, 'bugs/registry.yaml'), MOCK_TOOLS_DIR: path.join(ROOT, 'mock-tools') };
  assert.equal(control(['scenario', 'apply', 'ship-demo'], env0).status, 0);
  let shipPort = '';
  await withStack(env0, async (e) => {
    shipPort = e.SHIPPING_PORT;
    const st = JSON.parse(control(['stack', 'status'], e).stdout);
    assert.equal(String(st.ports.shipping), e.SHIPPING_PORT);
    assert.equal((await call('GET', `http://127.0.0.1:${e.SHIPPING_PORT}/admin/state`)).body.mode, 'lost-package');
    assert.equal((await call('GET', `http://127.0.0.1:${e.SELLERS_PORT}/admin/state`)).body.mode, 'none');
  });
  await assert.rejects(fetch(`http://127.0.0.1:${shipPort}/health`), undefined, 'the shipping service must stop with the stack');
});

test('web: the order page shows tracking; the new spec; docs', () => {
  const src = fs.readdirSync(path.join(ROOT, 'web/src/screens')).map((f) => fs.readFileSync(path.join(ROOT, 'web/src/screens', f), 'utf8')).join('\n');
  assert.ok(src.includes('data-testid="order-tracking-text"'), 'Order screen needs order-tracking-text');
  const sup = fs.readFileSync(path.join(ROOT, 'e2e/web/support.ts'), 'utf8');
  assert.ok(/export const SHIPPING_URL/.test(sup) && /export async function advanceShipments/.test(sup), 'support.ts needs SHIPPING_URL and advanceShipments()');
  assert.ok(fs.readFileSync(path.join(ROOT, 'runner/src/webrun.ts'), 'utf8').includes('SHIPPING_URL'), 'the runner must pass SHIPPING_URL to Playwright');
  const docs = ['prd.md', 'api-spec.md', 'design-notes.md'].map((f) => fs.readFileSync(path.join(ROOT, 'mock-tools/docs', f), 'utf8'));
  for (const d of docs) assert.ok(/tracking/i.test(d), 'every source document must mention tracking');
  assert.ok(/forward/i.test(docs[1]), 'api-spec must say that a tracking status only moves forward');
  assert.ok(/in transit/i.test(docs[0]) || /in transit/i.test(docs[2]), 'the visible status words must be documented');
});

test('browser: the tracking spec and the whole web suite pass on a clean stack', async () => {
  const dir = path.join(ROOT, 'e2e/web');
  const spec = fs.readdirSync(dir).find((f) => f.startsWith('checkout-004'));
  assert.ok(spec, 'missing e2e/web/checkout-004-*.spec.ts');
  const text = fs.readFileSync(path.join(dir, spec!), 'utf8');
  assert.ok(text.includes('advanceShipments') && text.includes('in transit'), 'checkout-004 must advance the shipment and expect "in transit"');
  assert.equal(cli(['lint', '--surface', 'web']).status, 0);
  const results = tmpdir();
  await withStack({ MOCK_RESULTS_DIR: results }, async (e) => {
    const r = cli(['run', '--surface', 'web', '--mode', 'live', '--suite', 'regression', '--env', 'local'], e);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const runs = fs.readFileSync(path.join(results, 'runs.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(runs.length >= 13, `expected at least 13 records, got ${runs.length}`);
    for (const x of runs) assert.equal(x.ok, true, `${x.caseId} fails on a clean stack: ${x.error}`);
  });
});

test('the older surfaces and gates still work', () => {
  const r = spawnSync('npm', ['test', '--silent'], { cwd: ROOT, encoding: 'utf8', timeout: 300000 });
  assert.equal(r.status, 0, r.stdout.slice(-1500) + r.stderr.slice(-500));
});

test('the gates were not edited', () => {
  const r = spawnSync('./gates/verify.sh', [], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
