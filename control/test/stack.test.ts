// Tests for the service stack: status/stop of a stopped stack, a full
// start/stop round trip on free ports, and a double start.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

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
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'stack-test-'));
  const r = cli(['stack', 'status'], { MOCK_STATE_DIR: state });
  assert.equal(r.status, 0, r.stderr);
  const st = JSON.parse(r.stdout);
  assert.equal(st.running, false);
});

test('stack stop of a stopped stack: exit 0', () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'stack-test-'));
  const r = cli(['stack', 'stop'], { MOCK_STATE_DIR: state });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /not running/);
});

test('stack start/stop round trip on free ports', { timeout: 240_000 }, async () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'stack-test-'));
  const be = await freePort();
  const payment = await freePort();
  const web = await freePort();
  const env = { MOCK_STATE_DIR: state, BE_PORT: String(be), PAYMENT_PORT: String(payment), WEB_PORT: String(web) };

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
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'stack-test-'));
  const be = await freePort();
  const payment = await freePort();
  const web = await freePort();
  const env = { MOCK_STATE_DIR: state, BE_PORT: String(be), PAYMENT_PORT: String(payment), WEB_PORT: String(web) };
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
