// Tests for the service stack: status/stop of a stopped stack, a full
// start/stop round trip on free ports, and a double start.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// rule 10: every temp folder is removed when the tests end, passed or failed
const tmpDirs: string[] = [];
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });

const cli = (args: string[], env: Record<string, string>) =>
  spawnSync('node', ['control/cli.ts', ...args], { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 180_000 });

const up = async (url: string) => {
  try {
    return (await fetch(url)).ok;
  } catch {
    return false;
  }
};

test('stack status of a stopped stack: running false, exit 0', () => {
  const state = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'stack-test-')); tmpDirs.push(d); return d; })();
  const r = cli(['stack', 'status'], { MOCK_STATE_DIR: state });
  assert.equal(r.status, 0, r.stderr);
  const st = JSON.parse(r.stdout);
  assert.equal(st.running, false);
});

test('stack stop of a stopped stack: exit 0', () => {
  const state = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'stack-test-')); tmpDirs.push(d); return d; })();
  const r = cli(['stack', 'stop'], { MOCK_STATE_DIR: state });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /not running/);
});

test('stack start/stop round trip on free ports', { timeout: 240_000 }, async () => {
  const state = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'stack-test-')); tmpDirs.push(d); return d; })();
  const be = await freePort();
  const payment = await freePort();
  const sellers = await freePort();
  const shipping = await freePort();
  const web = await freePort();
  const env = { MOCK_STATE_DIR: state, BE_PORT: String(be), PAYMENT_PORT: String(payment), SELLERS_PORT: String(sellers), SHIPPING_PORT: String(shipping), WEB_PORT: String(web) };

  const start = cli(['stack', 'start'], env);
  assert.equal(start.status, 0, `${start.stdout}\n${start.stderr}`);
  assert.match(start.stdout, /stack up/);
  try {
    assert.ok(await up(`http://127.0.0.1:${be}/health`), 'backend not healthy');
    assert.ok(await up(`http://127.0.0.1:${payment}/health`), 'payment service not healthy');
    assert.ok(await up(`http://127.0.0.1:${web}/`), 'web preview not up');
    assert.ok(fs.existsSync(path.join(state, 'stack.json')), 'stack.json missing');

    const st = JSON.parse(cli(['stack', 'status'], env).stdout);
    assert.equal(st.running, true);
    assert.equal(st.ports.be, be);
    assert.equal(st.ports.payment, payment);
    assert.equal(st.ports.web, web);
  } finally {
    assert.equal(cli(['stack', 'stop'], env).status, 0);
  }
  assert.equal(await up(`http://127.0.0.1:${be}/health`), false, 'backend still running after stop');
  assert.equal(await up(`http://127.0.0.1:${web}/`), false, 'web still running after stop');
  assert.equal(fs.existsSync(path.join(state, 'stack.json')), false, 'stack.json must be deleted on stop');
});

test('a second stack start while it is running: stack already up, exit 0', { timeout: 240_000 }, async () => {
  const state = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'stack-test-')); tmpDirs.push(d); return d; })();
  const be = await freePort();
  const payment = await freePort();
  const sellers = await freePort();
  const shipping = await freePort();
  const web = await freePort();
  const env = { MOCK_STATE_DIR: state, BE_PORT: String(be), PAYMENT_PORT: String(payment), SELLERS_PORT: String(sellers), SHIPPING_PORT: String(shipping), WEB_PORT: String(web) };
  const first = cli(['stack', 'start'], env);
  assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
  try {
    const again = cli(['stack', 'start'], env);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /stack already up/);
  } finally {
    assert.equal(cli(['stack', 'stop'], env).status, 0);
  }
});

test('the stack starts the sellers service, lists it in status, and syncs the catalog', { timeout: 240_000 }, async () => {
  const state = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'stack-test-')); tmpDirs.push(d); return d; })();
  const be = await freePort();
  const payment = await freePort();
  const sellers = await freePort();
  const shipping = await freePort();
  const web = await freePort();
  const env = { MOCK_STATE_DIR: state, BE_PORT: String(be), PAYMENT_PORT: String(payment), SELLERS_PORT: String(sellers), SHIPPING_PORT: String(shipping), WEB_PORT: String(web) };
  const start = cli(['stack', 'start'], env);
  assert.equal(start.status, 0, `${start.stdout}\n${start.stderr}`);
  assert.match(start.stdout, /catalog sync: imported 6/);
  try {
    const st = JSON.parse(cli(['stack', 'status'], env).stdout);
    assert.equal(st.ports.sellers, sellers);
    assert.ok(st.pids.sellers > 0);
    assert.ok(await up(`http://127.0.0.1:${sellers}/health`), 'sellers service not healthy');
    const p = (await (await fetch(`http://127.0.0.1:${be}/products/p-2001`)).json());
    assert.equal(p.name, 'Pocket Compass', 'the clean stack synced the catalog before stack up');
  } finally {
    assert.equal(cli(['stack', 'stop'], env).status, 0);
  }
  assert.equal(await up(`http://127.0.0.1:${sellers}/health`), false, 'sellers still running after stop');
});

test('the stack starts the shipping service, lists it in status, and stops it', { timeout: 240_000 }, async () => {
  const state = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'stack-test-')); tmpDirs.push(d); return d; })();
  const be = await freePort();
  const payment = await freePort();
  const sellers = await freePort();
  const shipping = await freePort();
  const web = await freePort();
  const env = { MOCK_STATE_DIR: state, BE_PORT: String(be), PAYMENT_PORT: String(payment), SELLERS_PORT: String(sellers), SHIPPING_PORT: String(shipping), WEB_PORT: String(web) };
  const start = cli(['stack', 'start'], env);
  assert.equal(start.status, 0, `${start.stdout}\n${start.stderr}`);
  try {
    const st = JSON.parse(cli(['stack', 'status'], env).stdout);
    assert.equal(st.ports.shipping, shipping);
    assert.ok(st.pids.shipping > 0);
    assert.ok(await up(`http://127.0.0.1:${shipping}/health`), 'shipping service not healthy');
    assert.equal((await (await fetch(`http://127.0.0.1:${shipping}/admin/state`)).json()).mode, 'none', 'no scenario: shipping mode none');
  } finally {
    assert.equal(cli(['stack', 'stop'], env).status, 0);
  }
  assert.equal(await up(`http://127.0.0.1:${shipping}/health`), false, 'shipping still running after stop');
});

test('a scenario sets the shipping mode, applied before the catalog sync', { timeout: 240_000 }, async () => {
  const state = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'stack-test-')); tmpDirs.push(d); return d; })();
  const scenarios = path.join(state, 'scenarios', 'lost');
  fs.mkdirSync(scenarios, { recursive: true });
  fs.writeFileSync(
    path.join(scenarios, 'scenario.yaml'),
    'name: lost\ndescription: t\nclock: "2026-03-05T08:00:00Z"\nbackend:\n  modes: []\n  bugs: []\nintegrations:\n  payment: { mode: none }\n  sellers: { mode: none }\n  shipping: { mode: lost-package }\n',
  );
  const be = await freePort();
  const payment = await freePort();
  const sellers = await freePort();
  const shipping = await freePort();
  const web = await freePort();
  const env = {
    MOCK_STATE_DIR: state, SCENARIOS_DIR: path.join(state, 'scenarios'), BUGS_REGISTRY: path.join(ROOT, 'bugs/registry.yaml'), MOCK_TOOLS_DIR: path.join(ROOT, 'mock-tools'),
    BE_PORT: String(be), PAYMENT_PORT: String(payment), SELLERS_PORT: String(sellers), SHIPPING_PORT: String(shipping), WEB_PORT: String(web),
  };
  assert.equal(cli(['scenario', 'apply', 'lost'], env).status, 0);
  const start = cli(['stack', 'start'], env);
  assert.equal(start.status, 0, `${start.stdout}\n${start.stderr}`);
  try {
    assert.equal((await (await fetch(`http://127.0.0.1:${shipping}/admin/state`)).json()).mode, 'lost-package', 'shipping mode from the scenario');
    assert.equal((await (await fetch(`http://127.0.0.1:${payment}/admin/state`)).json()).mode, 'none');
    // the catalog sync still ran (the mode application happens before it)
    assert.match(start.stdout, /catalog sync: imported 6/);
  } finally {
    assert.equal(cli(['stack', 'stop'], env).status, 0);
  }
});

test('a scenario sets integration modes and the stack start reports a refused sync', { timeout: 240_000 }, async () => {
  const state = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'stack-test-')); tmpDirs.push(d); return d; })();
  const scenarios = path.join(state, 'scenarios', 'stale');
  fs.mkdirSync(scenarios, { recursive: true });
  fs.writeFileSync(
    path.join(scenarios, 'scenario.yaml'),
    'name: stale\ndescription: t\nclock: "2026-03-05T08:00:00Z"\nbackend:\n  modes: []\n  bugs: []\nintegrations:\n  payment: { mode: decline }\n  sellers: { mode: stale-feed }\n',
  );
  const be = await freePort();
  const payment = await freePort();
  const sellers = await freePort();
  const shipping = await freePort();
  const web = await freePort();
  const env = {
    MOCK_STATE_DIR: state, SCENARIOS_DIR: path.join(state, 'scenarios'), BUGS_REGISTRY: path.join(ROOT, 'bugs/registry.yaml'), MOCK_TOOLS_DIR: path.join(ROOT, 'mock-tools'),
    BE_PORT: String(be), PAYMENT_PORT: String(payment), SELLERS_PORT: String(sellers), SHIPPING_PORT: String(shipping), WEB_PORT: String(web),
  };
  assert.equal(cli(['scenario', 'apply', 'stale'], env).status, 0);
  const start = cli(['stack', 'start'], env);
  assert.equal(start.status, 0, `${start.stdout}\n${start.stderr}`);
  try {
    assert.match(start.stdout, /catalog sync: feed_stale/, 'a refused sync is printed, not fatal');
    assert.equal((await (await fetch(`http://127.0.0.1:${payment}/admin/state`)).json()).mode, 'decline', 'payment mode from the scenario');
    assert.equal((await (await fetch(`http://127.0.0.1:${sellers}/admin/state`)).json()).mode, 'stale-feed', 'sellers mode from the scenario');
    assert.equal((await fetch(`http://127.0.0.1:${be}/products/p-2001`)).status, 404, 'the stale feed was refused');
  } finally {
    assert.equal(cli(['stack', 'stop'], env).status, 0);
  }
});

test('scenario apply on a running stack sets the integration modes and syncs the catalog', { timeout: 240_000 }, async () => {
  const state = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'stack-test-')); tmpDirs.push(d); return d; })();
  const be = await freePort();
  const payment = await freePort();
  const sellers = await freePort();
  const shipping = await freePort();
  const web = await freePort();
  // the repository scenarios: a clean stack first, then an outage applied while it runs
  const env = {
    MOCK_STATE_DIR: state,
    BE_PORT: String(be), PAYMENT_PORT: String(payment), SELLERS_PORT: String(sellers), SHIPPING_PORT: String(shipping), WEB_PORT: String(web),
  };
  const start = cli(['stack', 'start'], env);
  assert.equal(start.status, 0, `${start.stdout}\n${start.stderr}`);
  try {
    const mode = async (port: number) => (await (await fetch(`http://127.0.0.1:${port}/admin/state`)).json()).mode;
    assert.equal(await mode(payment), 'none', 'a clean stack starts with payment none');
    assert.equal(await mode(sellers), 'none', 'a clean stack starts with sellers none');

    const outage = cli(['scenario', 'apply', 'payment-outage'], env);
    assert.equal(outage.status, 0, `${outage.stdout}\n${outage.stderr}`);
    assert.match(outage.stdout, /^payment mode: timeout$/m, 'one line per service mode set');
    assert.match(outage.stdout, /^sellers mode: outage$/m);
    assert.match(outage.stdout, /^shipping mode: none$/m);
    assert.match(outage.stdout, /catalog sync: sellers_unavailable/, 'the refused sync is printed, not fatal');
    assert.equal(await mode(payment), 'timeout', 'scenario apply sets the payment mode on the running stack');
    assert.equal(await mode(sellers), 'outage', 'scenario apply sets the sellers mode on the running stack');
    assert.equal(await mode(shipping), 'none');

    const clean = cli(['scenario', 'apply', 'baseline-clean'], env);
    assert.equal(clean.status, 0, `${clean.stdout}\n${clean.stderr}`);
    assert.match(clean.stdout, /^payment mode: none$/m);
    assert.match(clean.stdout, /^sellers mode: none$/m);
    assert.match(clean.stdout, /^shipping mode: none$/m);
    assert.match(clean.stdout, /catalog sync: imported 6/, 'the catalog sync runs once after the modes');
    assert.equal(await mode(payment), 'none', 'baseline-clean puts payment back to none');
    assert.equal(await mode(sellers), 'none', 'baseline-clean puts sellers back to none');
    assert.equal(await mode(shipping), 'none', 'baseline-clean puts shipping back to none');
  } finally {
    assert.equal(cli(['stack', 'stop'], env).status, 0);
  }
});
