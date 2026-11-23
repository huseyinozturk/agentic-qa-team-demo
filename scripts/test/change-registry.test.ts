// Tests for the change registry entry and its flag (phase 7D-1): the kind
// change, the scenario validation of surfaces.<s>.changes, the flag reaching a
// temporary backend, and the two test ids in the web source. No real app,
// stack or model is started.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CHANGE = 'change-rename-chat';

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'change-registry-')); tmpDirs.push(d); return d; };
const children: ChildProcess[] = [];
after(() => {
  for (const c of children) { try { c.kill('SIGTERM'); } catch { /* gone */ } }
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const freePort = async (): Promise<number> => {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
};
const getJson = (port: number, p: string): Promise<any> =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p }, (res) => {
      let t = ''; res.on('data', (d) => (t += d));
      res.on('end', () => { try { resolve(JSON.parse(t)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.end();
  });

test('the registry knows kind change and CHG-add-to-basket; a scenario lists changes under surfaces.<s>.changes', async () => {
  const reg = await import(path.join(ROOT, 'control/registry.ts'));
  assert.ok(reg.KINDS.includes('change'));
  const entries = reg.loadRegistry();
  assert.deepEqual(reg.validateRegistry(entries), []);
  const e = entries.find((x: any) => x.id === 'CHG-add-to-basket');
  assert.ok(e, 'the change entry');
  assert.equal(e.kind, 'change');
  assert.equal(e.surface, 'web');
  assert.equal(e.expected_failure_class, 'selector');
  assert.deepEqual([...e.caught_by_cases].sort(), ['cart-001', 'cart-002', 'cart-003', 'cart-004', 'checkout-001', 'checkout-002', 'checkout-003', 'checkout-004']);
  const sc = await import(path.join(ROOT, 'control/scenario.ts'));
  const base = { name: 'x', description: 'd', clock: '2026-03-16T08:00:00Z', backend: { modes: [], bugs: [] } };
  const v = (surfaces: any) => sc.validateScenario({ ...base, surfaces }, 'x', 'x/scenario.yaml', entries);
  assert.deepEqual(v({ web: { changes: ['CHG-add-to-basket'] } }), []);
  assert.ok(v({ web: { changes: ['CHG-nope'] } }).some((p: string) => /unknown change id: CHG-nope/.test(p)));
  assert.ok(v({ web: { changes: ['WEB-cart-badge-stale'] } }).some((p: string) => /not a change: WEB-cart-badge-stale/.test(p)));
  assert.ok(v({ web: { bugs: ['CHG-add-to-basket'] } }).some((p: string) => /not a bug: CHG-add-to-basket/.test(p)));
  assert.equal(spawnSync('node', ['control/cli.ts', 'registry', 'check'], { cwd: ROOT, encoding: 'utf8' }).status, 0);
  const readme = read(ROOT, 'bugs/README.md');
  assert.match(readme, /CHG-add-to-basket/);
  assert.match(readme, /kind: change|## Changes/);
});

test('the scenario switches the change flag on in a temporary backend, and off without it', async () => {
  const state = path.join(tmp(), 'state');
  const apply = spawnSync('node', ['control/cli.ts', 'scenario', 'apply', CHANGE], { cwd: ROOT, env: { ...process.env, MOCK_STATE_DIR: state }, encoding: 'utf8' });
  assert.equal(apply.status, 0, apply.stderr);
  const port = await freePort();
  const be = spawn('node', ['be/server.ts'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), BE_DB: path.join(tmp(), 'be.sqlite'), MOCK_STATE_DIR: state, SLOW_SEARCH_MS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(be);
  try {
    let flags: any = null;
    for (let i = 0; i < 80 && !flags; i++) {
      try { flags = (await getJson(port, '/flags')).flags; } catch { await new Promise((r) => setTimeout(r, 150)); }
    }
    assert.ok(flags, 'the backend answered');
    assert.equal(flags['CHG-add-to-basket'], true, JSON.stringify(flags));
    assert.deepEqual(Object.entries(flags).filter(([k, on]) => on && k !== 'CHG-add-to-basket'), [], 'nothing else is on');
  } finally {
    be.kill('SIGTERM');
    await new Promise<void>((r) => { be.once('exit', () => r()); setTimeout(r, 3000).unref?.(); });
  }
  // a fresh backend with a fresh state: the flag is off
  const port2 = await freePort();
  const be2 = spawn('node', ['be/server.ts'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port2), BE_DB: path.join(tmp(), 'be.sqlite'), MOCK_STATE_DIR: path.join(tmp(), 'state'), SLOW_SEARCH_MS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(be2);
  try {
    let flags: any = null;
    for (let i = 0; i < 80 && !flags; i++) {
      try { flags = (await getJson(port2, '/flags')).flags; } catch { await new Promise((r) => setTimeout(r, 150)); }
    }
    assert.equal(flags?.['CHG-add-to-basket'], false);
  } finally {
    be2.kill('SIGTERM');
    await new Promise<void>((r) => { be2.once('exit', () => r()); setTimeout(r, 3000).unref?.(); });
  }
});

test('the web source carries both test ids and the change flag; the repository specs keep the old id', async () => {
  const src = read(ROOT, 'web/src/screens/Product.tsx');
  for (const s of ['add-to-cart-button', 'add-to-basket-button', 'CHG-add-to-basket', 'Add to cart', 'Add to basket', 'add-to-cart-error-text']) {
    assert.ok(src.includes(s), `Product.tsx must contain ${s}`);
  }
  const lib = await import(path.join(ROOT, 'runner/src/weblint.ts'));
  const ids = lib.webTestIds();
  assert.ok(ids.static.includes('add-to-cart-button') && ids.static.includes('add-to-basket-button'), 'the runner lists both ids');
  assert.ok(read(ROOT, 'e2e/web/support.ts').includes('add-to-cart-button'), 'the repository specs are not changed');
});
