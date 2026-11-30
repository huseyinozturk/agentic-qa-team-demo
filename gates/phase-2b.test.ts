// Gate for phase 2B: Playwright, the service stack, web specs, runner support for the web surface. OWNER-ONLY: do not edit.
// This gate opens a real browser (Chromium). First run: npm install, then npx playwright install chromium.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, FIX, tmpdir, freePort, node, control } from './lib.ts';

const cli = (args: string[], env: Record<string, string> = {}) => node(['runner/src/cli.ts', ...args], env);
const lines = (s: string) => s.split('\n').map((l) => l.trim()).filter(Boolean);

async function ports() { return { BE_PORT: String(await freePort()), PAYMENT_PORT: String(await freePort()), WEB_PORT: String(await freePort()) }; }
const up = async (url: string) => { try { return (await fetch(url)).ok; } catch { return false; } };

async function withStack<T>(env: Record<string, string>, fn: (e: Record<string, string>) => Promise<T>): Promise<T> {
  const e = { ...env, MOCK_STATE_DIR: env.MOCK_STATE_DIR ?? tmpdir(), MOCK_RESULTS_DIR: env.MOCK_RESULTS_DIR ?? tmpdir(), MOCK_LOCK_FILE: path.join(tmpdir(), 'run.lock'), ...(await ports()) };
  const s = control(['stack', 'start'], e);
  assert.equal(s.status, 0, `stack start failed:\n${s.stdout}\n${s.stderr}`);
  try { return await fn(e); } finally { control(['stack', 'stop'], e); }
}
const readRuns = (dir: string) => fs.readFileSync(path.join(dir, 'runs.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('Playwright is installed and Chromium can start', () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'node_modules/@playwright/test')), 'run: npm install --save-dev @playwright/test (at the repository root)');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(pkg.devDependencies?.['@playwright/test'], 'package.json must list @playwright/test under devDependencies');
  const code = "import { chromium } from '@playwright/test'; const b = await chromium.launch(); const p = await b.newPage(); await p.goto('about:blank'); await b.close(); console.log('chromium ok');";
  const r = spawnSync('node', ['--input-type=module', '-e', code], { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}\nrun: npx playwright install chromium`);
  assert.match(r.stdout, /chromium ok/);
});

test('classify knows Playwright errors', async () => {
  const { classify } = await import(path.join(ROOT, 'runner/src/classify.ts'));
  assert.equal(classify("Error: expect(locator).toHaveText(expected) failed\n\nLocator: getByTestId('cart-tax-text')\nExpected: Tax USD 0.83\nReceived: Tax USD 0.82"), 'app');
  assert.equal(classify("Error: locator.click: Test timeout of 20000ms exceeded.\nCall log:\n  - waiting for getByTestId('pay-button')"), 'selector');
  assert.equal(classify('Error: page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:5173/'), 'env');
  assert.equal(classify("Error: browserType.launch: Executable doesn't exist at /x/chromium"), 'driver');
  // the old rules still work
  assert.equal(classify('Element not found: Id matching regex: buy-confirm-button'), 'selector');
  assert.equal(classify('Maestro driver did not start within 120s'), 'driver');
});

test('stack: start, health, the web build points at the backend, stop frees the ports', async () => {
  const e = { ...(await ports()), MOCK_STATE_DIR: tmpdir() };
  const s = control(['stack', 'start'], e);
  assert.equal(s.status, 0, `${s.stdout}\n${s.stderr}`);
  try {
    assert.match(s.stdout, /stack up/);
    assert.ok(await up(`http://127.0.0.1:${e.BE_PORT}/health`), 'backend not healthy');
    assert.ok(await up(`http://127.0.0.1:${e.PAYMENT_PORT}/health`), 'payment service not healthy');
    const html = await (await fetch(`http://127.0.0.1:${e.WEB_PORT}/`)).text();
    assert.match(html, /<div id="root"/);
    const assets = path.join(ROOT, 'web/dist/assets');
    const js = fs.readdirSync(assets).filter((f) => f.endsWith('.js')).map((f) => fs.readFileSync(path.join(assets, f), 'utf8')).join('\n');
    assert.ok(js.includes(`127.0.0.1:${e.BE_PORT}`), 'the web build must be made with VITE_API_URL pointing at the stack backend');
    const st = JSON.parse(control(['stack', 'status'], e).stdout);
    assert.equal(st.running, true);
    assert.equal(String(st.ports.be), e.BE_PORT);
    const again = control(['stack', 'start'], e);                                       // starting twice must not crash or duplicate
    assert.equal(again.status, 0, again.stderr);
  } finally { assert.equal(control(['stack', 'stop'], e).status, 0); }
  assert.equal(await up(`http://127.0.0.1:${e.BE_PORT}/health`), false, 'backend still running after stack stop');
  assert.equal(await up(`http://127.0.0.1:${e.WEB_PORT}/`), false, 'web still running after stack stop');
  assert.equal(JSON.parse(control(['stack', 'status'], e).stdout).running, false);
  assert.equal(control(['stack', 'stop'], e).status, 0, 'stopping a stopped stack must not fail');
});

test('stack: the payment service sends webhooks to the backend (paidCents comes from the webhook)', async () => {
  await withStack({}, async (e) => {
    const be = `http://127.0.0.1:${e.BE_PORT}`;
    const j = async (m: string, p: string, b?: unknown, t?: string) => (await fetch(be + p, { method: m, headers: { 'content-type': 'application/json', ...(t ? { authorization: `Bearer ${t}` } : {}) }, body: b ? JSON.stringify(b) : undefined })).json() as Promise<any>;
    await j('POST', '/otp/request', { email: 'stack@example.test' });
    const { items } = await j('GET', '/admin/mailbox?email=stack@example.test');
    const { token } = await j('POST', '/otp/verify', { email: 'stack@example.test', code: items[0].code });
    await j('POST', '/cart/items', { productId: 'p-1003', qty: 1 }, token);
    const { order } = await j('POST', '/checkout', { paymentMethod: 'card' }, token);
    assert.equal(order.status, 'paid');
    let paid = 0;
    for (let i = 0; i < 20 && paid === 0; i++) { await new Promise((r) => setTimeout(r, 250)); paid = (await j('GET', `/orders/${order.id}`, undefined, token)).paidCents; }
    assert.equal(paid, 1083, 'the webhook must arrive and count once');
  });
});

test('web specs: at least 6, with valid headers, covering the required cases', () => {
  const dir = path.join(ROOT, 'e2e/web');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith('.spec.ts')) : [];
  assert.ok(files.length >= 6, `need at least 6 *.spec.ts files under e2e/web, found ${files.length}`);
  const ids = files.map((f) => fs.readFileSync(path.join(dir, f), 'utf8').match(/^\/\/ case: ([a-z]+-\d{3})$/m)?.[1]);
  for (const need of ['signin-001', 'catalog-001', 'cart-001', 'cart-002', 'checkout-001', 'checkout-002']) assert.ok(ids.includes(need), `missing web spec for case ${need}`);
  for (const f of ['playwright.config.ts', 'support.ts']) assert.ok(fs.existsSync(path.join(dir, f)), `missing e2e/web/${f}`);
  const cart2 = fs.readFileSync(path.join(dir, files.find((f) => /cart-002/.test(f))!), 'utf8');
  assert.ok(cart2.includes('Tax USD 0.83'), 'cart-002 must assert "Tax USD 0.83" for one Desk Lamp (this is how a wrong tax is caught)');
});

test('lint --surface web: the real specs are clean', () => {
  const r = cli(['lint', '--surface', 'web']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /lint/);
});

test('lint --surface web: a bad spec is rejected with every problem named', () => {
  const r = cli(['lint', '--surface', 'web'], { E2E_WEB_DIR: path.join(FIX, 'web-bad') });
  assert.notEqual(r.status, 0);
  const err = r.stderr;
  assert.match(err, /does-not-exist-button/);
  assert.match(err, /skip/i);
  assert.match(err, /waitForTimeout/);
  assert.match(err, /header|case/i);
});

test('list --surface web prints the cases', () => {
  const r = cli(['list', '--surface', 'web']);
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout;
  for (const id of ['signin-001', 'catalog-001', 'cart-001', 'cart-002', 'checkout-001', 'checkout-002']) assert.ok(out.includes(id), `list lacks ${id}`);
});

test('the old Maestro commands still work', () => {
  assert.equal(cli(['lint']).status, 0);                                                // 0 flows is fine, the point is that it does not crash
  assert.equal(cli(['list']).status, 0);
  const r = spawnSync('npm', ['test', '--silent'], { cwd: ROOT, encoding: 'utf8', timeout: 240000 });
  assert.equal(r.status, 0, r.stdout.slice(-1500) + r.stderr.slice(-500));
});

test('live web run on a clean stack: every spec passes; recording is saved and can be replayed', async () => {
  const results = tmpdir();
  const rec = path.join(tmpdir(), 'web-recording.json');
  await withStack({ MOCK_RESULTS_DIR: results }, async (e) => {
    const r = cli(['run', '--surface', 'web', '--mode', 'live', '--suite', 'regression', '--env', 'local', '--save-recording', rec], e);
    assert.equal(r.status, 0, r.stdout + '\n' + r.stderr);
    const runs = readRuns(results);
    assert.ok(runs.length >= 6, `expected at least 6 records, got ${runs.length}`);
    for (const x of runs) {
      assert.equal(x.surface, 'web');
      assert.equal(x.platform, 'web-chromium');
      assert.equal(x.mode, 'live');
      assert.equal(x.env, 'local');
      assert.ok(x.durationMs > 0);
      assert.equal(x.ok, true, `${x.caseId} failed on a clean stack: ${x.error}`);
      assert.ok(x.build, 'records need a build field');
    }
    const reportOk = cli(['report', '--suite', 'regression'], e);
    assert.equal(reportOk.status, 0, reportOk.stderr);
  });
  const saved = JSON.parse(fs.readFileSync(rec, 'utf8'));
  assert.equal(saved.platform, 'web-chromium');
  assert.ok(Object.keys(saved.flows).length >= 6);
  assert.ok(saved.flows['cart-002'] && saved.flows['cart-002'].ok === true);

  const results2 = tmpdir();
  const rp = cli(['run', '--surface', 'web', '--mode', 'recorded', '--suite', 'regression', '--recording', rec], { MOCK_RESULTS_DIR: results2, MOCK_LOCK_FILE: path.join(tmpdir(), 'run.lock') });
  assert.equal(rp.status, 0, rp.stdout + rp.stderr);
  const replay = readRuns(results2);
  assert.equal(replay.length, Object.keys(saved.flows).length);
  assert.ok(replay.every((x: any) => x.mode === 'recorded' && x.surface === 'web' && x.ok === true));
});

test('live web run with a seeded backend bug: the right spec fails and is classified as an app failure', async () => {
  const state = tmpdir();
  const env0 = { MOCK_STATE_DIR: state, SCENARIOS_DIR: path.join(FIX, 'scenarios-web'), BUGS_REGISTRY: path.join(ROOT, 'bugs/registry.yaml'), MOCK_TOOLS_DIR: path.join(ROOT, 'mock-tools') };
  assert.equal(control(['scenario', 'apply', 'web-rounding'], env0).status, 0);
  const results = tmpdir();
  await withStack({ ...env0, MOCK_RESULTS_DIR: results }, async (e) => {
    const flags = await (await fetch(`http://127.0.0.1:${e.BE_PORT}/flags`)).json() as any;
    assert.equal(flags.flags['BE-rounding-error'], true, 'the scenario must reach the backend through the stack');
    const r = cli(['run', '--surface', 'web', '--mode', 'live', '--flow', 'cart-002', '--env', 'local'], e);
    assert.equal(r.status, 0, 'a failing spec is a result, not a runner error: ' + r.stderr);
    const runs = readRuns(results);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].caseId, 'cart-002');
    assert.equal(runs[0].ok, false);
    assert.equal(runs[0].failureClass, 'app');
    assert.match(String(runs[0].error), /expect|Expected|Received/i);
    assert.ok(runs[0].logPath, 'failed runs keep a log path');
  });
});

test('the run lock covers the browser: a second web run is refused while the lock is held', async () => {
  const lockFile = path.join(tmpdir(), 'run.lock');
  fs.writeFileSync(lockFile, JSON.stringify({ owner: 'automation-engineer', startedAt: new Date().toISOString(), pid: process.pid }));
  const r = cli(['run', '--surface', 'web', '--mode', 'recorded', '--suite', 'regression', '--recording', path.join(FIX, 'web-recording-min.json')], { MOCK_RESULTS_DIR: tmpdir(), MOCK_LOCK_FILE: lockFile });
  assert.equal(r.status, 3);
  assert.match(r.stderr, /automation-engineer/);
});

test('the gates were not edited', () => {
  const r = spawnSync('./gates/verify.sh', [], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
