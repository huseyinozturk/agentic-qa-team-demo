// Web flags come from the bug registry: listed and default off, switchable at
// runtime, and switched on at boot through a scenario's surfaces.web.bugs.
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
const tmp = (prefix: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });

async function startBackend(extra: Record<string, string>): Promise<{ base: string; stop: () => Promise<void> }> {
  const dir = tmp('be-webflags-');
  const port = await freePort();
  const child = spawn('node', ['be/server.ts'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), BE_DB: path.join(dir, 'be.sqlite'), MOCK_STATE_DIR: path.join(dir, 'state'), ...extra },
  });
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

const j = async (p: string) => (await (await fetch(p)).json()) as Record<string, unknown>;

test('web bug flags are listed on GET /flags and default to false', async () => {
  const be = await startBackend({});
  try {
    const flags = (await j(`${be.base}/flags`)).flags as Record<string, boolean>;
    for (const id of ['WEB-cart-badge-stale', 'WEB-filter-resets-on-back', 'WEB-search-ignores-category', 'WEB-quantity-zero-swallowed', 'WEB-campaign-error-sticky', 'WEB-pay-double-submit', 'WEB-pay-button-hidden'])
      assert.equal(flags[id], false, `${id} should exist and default to false`);
    assert.equal(flags['BE-rounding-error'], false, 'the backend flags are still there');
  } finally { await be.stop(); }
});

test('web bug flags are switchable at runtime; unknown ids give 400', async () => {
  const be = await startBackend({});
  try {
    const set = (body: unknown) =>
      fetch(`${be.base}/admin/flags`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await set({ on: ['WEB-cart-badge-stale'] })).status, 200);
    assert.equal(((await j(`${be.base}/flags`)).flags as Record<string, boolean>)['WEB-cart-badge-stale'], true);
    assert.equal((await set({ off: ['WEB-cart-badge-stale'] })).status, 200);
    assert.equal(((await j(`${be.base}/flags`)).flags as Record<string, boolean>)['WEB-cart-badge-stale'], false);
    assert.equal((await set({ on: ['WEB-no-such-bug'] })).status, 400);
  } finally { await be.stop(); }
});

test('a scenario switches surfaces.web.bugs on at boot', async () => {
  const state = tmp('be-webflags-');
  fs.writeFileSync(path.join(state, 'state.json'), JSON.stringify({ scenario: 'web-boot', clock: '2026-03-05T08:00:00.000Z' }));
  const scenarios = path.join(state, 'scenarios');
  fs.mkdirSync(path.join(scenarios, 'web-boot'), { recursive: true });
  fs.writeFileSync(
    path.join(scenarios, 'web-boot', 'scenario.yaml'),
    'name: web-boot\ndescription: t\nclock: "2026-03-05T08:00:00Z"\nbackend:\n  modes: []\n  bugs: []\nsurfaces:\n  web:\n    bugs: [WEB-search-ignores-category, WEB-campaign-error-sticky]\n',
  );
  const be = await startBackend({ MOCK_STATE_DIR: state, SCENARIOS_DIR: scenarios });
  try {
    const flags = (await j(`${be.base}/flags`)).flags as Record<string, boolean>;
    assert.equal(flags['WEB-search-ignores-category'], true);
    assert.equal(flags['WEB-campaign-error-sticky'], true);
    assert.equal(flags['WEB-cart-badge-stale'], false, 'a bug not in the scenario stays off');
    assert.equal(flags['BE-rounding-error'], false);
  } finally { await be.stop(); }
});

test('a scenario switches surfaces.ios and surfaces.android bugs on at boot', async () => {
  const state = tmp('be-mobflags-');
  fs.writeFileSync(path.join(state, 'state.json'), JSON.stringify({ scenario: 'mob-boot', clock: '2026-03-05T08:00:00.000Z' }));
  const scenarios = path.join(state, 'scenarios');
  fs.mkdirSync(path.join(scenarios, 'mob-boot'), { recursive: true });
  fs.writeFileSync(
    path.join(scenarios, 'mob-boot', 'scenario.yaml'),
    'name: mob-boot\ndescription: t\nclock: "2026-03-05T08:00:00Z"\nbackend:\n  modes: []\n  bugs: []\nsurfaces:\n  mobile:\n    bugs: [MOB-cart-badge-stale]\n  ios:\n    bugs: [MOB-ios-email-shown-uppercase]\n  android:\n    bugs: [MOB-android-badge-hidden-when-zero]\n',
  );
  const be = await startBackend({ MOCK_STATE_DIR: state, SCENARIOS_DIR: scenarios });
  try {
    const flags = (await j(`${be.base}/flags`)).flags as Record<string, boolean>;
    assert.equal(flags['MOB-cart-badge-stale'], true, 'from surfaces.mobile.bugs');
    assert.equal(flags['MOB-ios-email-shown-uppercase'], true, 'from surfaces.ios.bugs');
    assert.equal(flags['MOB-android-badge-hidden-when-zero'], true, 'from surfaces.android.bugs');
    assert.equal(flags['MOB-campaign-error-sticky'], false, 'a bug not in the scenario stays off');
    assert.equal(flags['WEB-cart-badge-stale'], false, 'other surfaces stay off');
  } finally { await be.stop(); }
});
