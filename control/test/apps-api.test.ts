// Tests for the phase 6D Apps API: the addresses from the port variables,
// up/down probes against real listeners, the simulators from a fake xcrun,
// and the Android findings with and without the tools. The UI runs on a free
// port with private state; nothing is started or stopped by the panel itself
// except the two tiny listeners this test owns (closed in the after hook).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'apps-api-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

// a fake xcrun (simulators) and a fake adb; a dir with neither for the "missing" case
function makeTools(withXcrun: boolean, withAdb: boolean): string {
  const dir = tmp();
  if (withXcrun) {
    fs.writeFileSync(path.join(dir, 'xcrun'), `#!/usr/bin/env bash\nprintf '{"devices":{"iOS 17.0":[{"name":"Phone 15","udid":"FAKE-UDID-1","state":"Shutdown"},{"name":"Pad","udid":"FAKE-UDID-2","state":"Booted"}]}}'\n`, { mode: 0o755 });
  }
  if (withAdb) fs.writeFileSync(path.join(dir, 'adb'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  return dir;
}

const WORK = tmp();
// a fake SDK folder so the "sdk found" path is deterministic
const FAKE_SDK = tmp();
const ENV = (toolsDir: string, ports: Record<string, number>) => ({
  MOCK_STATE_DIR: path.join(WORK, 'state'),
  WEB_PORT: String(ports.web),
  BE_PORT: String(ports.backend),
  PAYMENT_PORT: String(ports.payment),
  SELLERS_PORT: String(ports.sellers),
  SHIPPING_PORT: String(ports.shipping),
  ANDROID_HOME: FAKE_SDK,
  PATH: `${toolsDir}:${process.env.PATH}`,
});

// two tiny listeners: the web (answers /) and the backend (answers /health)
let webSrv: http.Server | null = null;
let beSrv: http.Server | null = null;
const listen = (handler: http.RequestListener) =>
  new Promise<http.Server>((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
const portOf = (s: http.Server) => (s.address() as net.AddressInfo).port;

async function startUi(env: Record<string, string>): Promise<{ proc: ChildProcess; base: string }> {
  const proc = spawn('node', ['control/cli.ts', 'ui', '--port', '0'], { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  const base = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the UI did not start:\n${out}`)), 15_000);
    proc.stdout!.on('data', (d) => {
      out += d;
      const m = /^UI (http:\/\/127\.0\.0\.1:\d+)\s*$/m.exec(out);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    proc.on('exit', () => reject(new Error(`the UI exited early:\n${out}`)));
  });
  return { proc, base };
}

async function stopUi(u: { proc: ChildProcess } | null) {
  if (u && u.proc.exitCode === null) {
    u.proc.kill('SIGTERM');
    await new Promise<void>((r) => { u.proc.once('exit', () => r()); setTimeout(r, 3000).unref?.(); });
  }
}

async function getApps(base: string): Promise<any> {
  const r = await new Promise<{ status: number; text: string }>((resolve, reject) => {
    http.get(`${base}/api/apps`, (res) => {
      let raw = '';
      res.on('data', (d) => (raw += d));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: raw }));
    }).on('error', reject);
  });
  assert.equal(r.status, 200);
  return JSON.parse(r.text);
}

test('addresses from the port variables, up/down from real probes, simulators from xcrun', async () => {
  webSrv = await listen((_q, res) => { res.writeHead(200); res.end('web'); });
  beSrv = await listen((q, res) => { res.writeHead(q.url === '/health' ? 200 : 404); res.end('ok'); });
  const ports = { web: portOf(webSrv), backend: portOf(beSrv), payment: 4988, sellers: 4987, shipping: 4986 };
  const ui = await startUi(ENV(makeTools(true, true), ports));
  try {
    const apps = await getApps(ui.base);
    assert.deepEqual((apps.services as { name: string }[]).map((s) => s.name), ['web', 'backend', 'payment', 'sellers', 'shipping']);
    const by = Object.fromEntries((apps.services as { name: string; url: string; up: boolean }[]).map((s) => [s.name, s]));
    assert.equal(by.web.url, `http://127.0.0.1:${ports.web}`);
    assert.equal(by.backend.url, `http://127.0.0.1:${ports.backend}`);
    assert.equal(by.web.up, true, 'the web listener answers /');
    assert.equal(by.backend.up, true, 'the backend listener answers /health');
    assert.equal(by.payment.up, false, 'nothing listens on the payment port');
    assert.equal(by.sellers.up, false);
    assert.equal(by.shipping.up, false);
    assert.equal(apps.stack.running, false, 'the stack is not all up');
    assert.equal(apps.signIn.mailbox, `http://127.0.0.1:${ports.backend}/admin/mailbox`);
    assert.equal(apps.stackCommand, 'node control/cli.ts stack start');
    assert.deepEqual(apps.ios.simulators, [
      { name: 'Phone 15', udid: 'FAKE-UDID-1', state: 'Shutdown' },
      { name: 'Pad', udid: 'FAKE-UDID-2', state: 'Booted' },
    ]);
    assert.deepEqual(apps.ios.commands, ['node control/cli.ts stack start', 'cd mobile && npx expo run:ios']);
    assert.equal(apps.android.adb, true);
    assert.equal(apps.android.sdk, true, 'ANDROID_HOME points at a real folder');
    assert.ok(Array.isArray(apps.android.commands) && apps.android.commands.length === 3, 'the commands show even without tools');
  } finally {
    await stopUi(ui);
  }
});

test('no xcrun and no adb on the machine: empty simulators, the tools named as missing, commands still shown', async () => {
  const ports = { web: 4985, backend: 4984, payment: 4983, sellers: 4982, shipping: 4981 };
  // a PATH with nothing but node itself: every probe call now fails to find
  // its binary (xcrun, adb, emulator, claude), which is exactly the point
  const nodeOnly = tmp();
  fs.symlinkSync(process.execPath, path.join(nodeOnly, 'node'));
  const ui = await startUi({ ...ENV(makeTools(false, false), ports), PATH: nodeOnly, ANDROID_HOME: '', ANDROID_SDK_ROOT: '' });
  try {
    const apps = await getApps(ui.base);
    assert.deepEqual(apps.ios.simulators, []);
    assert.equal(apps.android.adb, false);
    assert.equal(apps.android.emulator, false);
    assert.equal(apps.android.sdk, false, 'no SDK folder anywhere: an honest false');
    assert.deepEqual(apps.android.commands, [
      'node control/cli.ts stack start',
      'cd mobile && npx expo prebuild --platform android',
      'cd mobile && npx expo run:android',
    ]);
    // every service is down and honestly reported
    assert.ok((apps.services as { up: boolean }[]).every((s) => s.up === false));
    assert.equal(apps.stack.running, false);
  } finally {
    await stopUi(ui);
  }
});

after(async () => {
  await new Promise<void>((r) => webSrv?.close(() => r()));
  await new Promise<void>((r) => beSrv?.close(() => r()));
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});
