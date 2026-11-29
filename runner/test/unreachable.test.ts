// A spec can make the payment provider or the carrier unreachable for the
// backend: the helper restores the address, also when its body throws, and the
// runner restores it when the spec never did. It also restores the modes and
// clears the carrier's old shipments. Real services on free ports.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Server } from 'node:http';
import { createShippingService } from '../../integrations/shipping/server.ts';
import { createSellersService } from '../../integrations/sellers/server.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PAYMENT = 'http://127.0.0.1:4921';
let SHIPPING = '';
let SELLERS = '';
const servers: Server[] = [];
const listen = async (s: Server): Promise<string> => {
  servers.push(s);
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(s.address() as net.AddressInfo).port}`;
};
const post = async (url: string, body: unknown = {}) =>
  (await (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json()) as Record<string, any>;
const state = async (base: string) => (await (await fetch(`${base}/admin/state`)).json()) as Record<string, any>;
let dir = '';
let port = 0;
let child: ChildProcess;
let support: typeof import('../../e2e/web/support.ts');

const config = async () => (await (await fetch(`http://127.0.0.1:${port}/admin/config`)).json()) as Record<string, unknown>;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unreachable-'));
  SHIPPING = await listen(createShippingService({ holdMs: 20 }));
  SELLERS = await listen(createSellersService({ staleHours: 72 }));
  port = await new Promise<number>((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
  });
  child = spawn('node', ['be/server.ts'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), BE_DB: path.join(dir, 'be.sqlite'), MOCK_STATE_DIR: path.join(dir, 'state'), PAYMENT_URL: PAYMENT, SHIPPING_URL: SHIPPING, SELLERS_URL: SELLERS },
  });
  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    up = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false);
    if (!up) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(up, 'the backend started');
  process.env.API_URL = `http://127.0.0.1:${port}`; // read when support.ts is imported
  process.env.SELLERS_URL = SELLERS;
  support = await import('../../e2e/web/support.ts');
});
after(async () => {
  await new Promise<void>((resolve) => { child.once('exit', () => resolve()); child.kill(); });
  for (const s of servers) await new Promise<void>((resolve) => { s.close(() => resolve()); s.closeAllConnections(); });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the sellers helpers: the sync under a mode, an unreachable service, a changed price', async () => {
  assert.deepEqual([(await support.syncCatalog()).body.imported], [6]);
  const refused = async (p: Promise<{ status: number; body: any }>) => { const r = await p; return `${r.status} ${r.body.error}`; };
  assert.equal(await refused(support.withSellersMode('stale-feed', support.syncCatalog)), '409 feed_stale');
  assert.equal((await support.withSellersMode('wrong-currency', support.syncCatalog)).body.skipped, 1);
  assert.equal(await refused(support.withSellersMode('outage', support.syncCatalog)), '502 sellers_unavailable');
  assert.equal(await refused(support.withSellersUnreachable(support.syncCatalog)), '502 sellers_unavailable');
  await assert.rejects(support.withSellersMode('outage', async () => { throw new Error('body failed'); }), /body failed/);
  assert.equal((await state(SELLERS)).mode, 'none', 'the mode is restored');
  await assert.rejects(support.withSellersMode('old-feed', async () => {}), /refuses the unknown sellers mode/);
  await support.setProductPrice('p-1003', 1005);
  assert.equal((await support.apiCall('GET', '/products/p-1003')).body.priceCents, 1005);
});

test('the helpers change only their own address and restore it, also when the body throws', async () => {
  const start = await config();
  assert.equal(start.paymentUrl, PAYMENT);
  assert.equal(start.shippingUrl, SHIPPING);
  const during = await support.withPaymentUnreachable(config);
  assert.deepEqual(during, { ...start, paymentUrl: 'http://127.0.0.1:1' });
  assert.deepEqual(await config(), start);
  await assert.rejects(support.withShippingUnreachable(async () => {
    assert.deepEqual(await config(), { ...start, shippingUrl: 'http://127.0.0.1:1' });
    throw new Error('body failed');
  }), /body failed/);
  assert.deepEqual(await config(), start);
});

test('an unreachable provider gives payment_timeout and keeps the cart', async () => {
  const token = await support.apiSignIn(support.uniqueEmail());
  assert.equal((await support.apiCall('POST', '/cart/items', { token, body: { productId: 'p-1003', qty: 1 } })).status, 200);
  const paid = await support.withPaymentUnreachable(() => support.apiCall('POST', '/checkout', { token, body: { paymentMethod: 'card' } }));
  assert.equal(paid.status, 200);
  assert.equal(paid.body.order.status, 'payment_timeout');
  assert.equal((await support.apiCall('GET', '/cart', { token })).body.cart.lines.length, 1);
  const refused = await support.apiCall('GET', '/cart');
  assert.deepEqual([refused.status, refused.body], [401, { error: 'unauthorized' }], 'a refusal is returned, not thrown');
});

test('the runner clears old shipments and restores the addresses and modes a stopped spec left behind', async () => {
  const start = await config();
  // an earlier spec delivered the shipment of o-1; the scenario's carrier mode is delayed-scans
  await post(`${SHIPPING}/shipments`, { orderId: 'o-1' });
  for (let i = 0; i < 2; i++) await post(`${SHIPPING}/admin/advance`);
  assert.equal((await post(`${SHIPPING}/shipments`, { orderId: 'o-1' })).status, 'delivered');
  await post(`${SHIPPING}/admin/mode`, { mode: 'delayed-scans' });
  const specs = path.join(dir, 'specs');
  const bin = path.join(dir, 'bin');
  const left = path.join(dir, 'left.json');
  fs.mkdirSync(specs);
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(specs, 'fake-001-x.spec.ts'), '// case: fake-001\n// tickets: [none]\n// name: x\n// tags: [regression]\n');
  // a fake Playwright: it changes the addresses and two modes and never restores them
  fs.writeFileSync(path.join(bin, 'npx'), `#!/usr/bin/env node
const fs = require('node:fs');
(async () => {
  const url = process.env.API_URL + '/admin/config';
  await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ paymentUrl: 'http://127.0.0.1:1', shippingUrl: 'http://127.0.0.1:1' }) });
  const send = (u, b) => fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  const shipment = await (await send(process.env.SHIPPING_URL + '/shipments', { orderId: 'o-1' })).json();
  await send(process.env.SHIPPING_URL + '/admin/mode', { mode: 'outage' });
  await send(process.env.SELLERS_URL + '/admin/mode', { mode: 'stale-feed' });
  fs.writeFileSync(${JSON.stringify(left)}, JSON.stringify({ ...(await (await fetch(url)).json()), shipment }));
  fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_NAME, JSON.stringify({ suites: [{ specs: [{ tests: [{ results: [{ status: 'passed' }] }] }] }] }));
})();
`, { mode: 0o755 });
  const r = await new Promise<{ status: number | null; out: string }>((resolve) => {
    const c = spawn('node', ['runner/src/cli.ts', 'run', '--surface', 'web', '--flow', 'fake-001', '--mode', 'live'], {
      cwd: ROOT,
      env: {
        ...process.env, PATH: `${bin}:${process.env.PATH}`, BE_PORT: String(port), E2E_WEB_DIR: specs,
        MOCK_RESULTS_DIR: path.join(dir, 'results'), MOCK_LOCK_FILE: path.join(dir, 'run.lock'),
        PAYMENT_PORT: '1', SELLERS_PORT: new URL(SELLERS).port, SHIPPING_PORT: new URL(SHIPPING).port,
      },
    });
    let out = '';
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (out += d));
    c.on('close', (status) => resolve({ status, out }));
  });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /PASS\s+fake-001/);
  const during = JSON.parse(fs.readFileSync(left, 'utf8'));
  assert.equal(during.paymentUrl, 'http://127.0.0.1:1', 'the spec left it broken');
  assert.equal(during.shipment.status, 'created', 'a new order gets a new shipment, not the delivered one');
  assert.deepEqual(await config(), start);
  assert.equal((await state(SHIPPING)).mode, 'delayed-scans', "the scenario's mode is back, not none");
  assert.equal((await state(SELLERS)).mode, 'none');
});
