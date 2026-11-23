// The phase 7C-2 browser test: the steps panel in the Workspace tab. The app is
// down (no listeners) -> the run buttons are disabled and the message is shown;
// then the listeners open on the stack's ports -> a step runs against the fake
// claude and its card shows the cost. No real app, stack or model is used; the
// UI and the listeners live only in this test.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-steps-browser-')); tmpDirs.push(d); return d; };
const servers: net.Server[] = [];
after(() => {
  for (const s of servers) s.close();
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

const WORK = tmp();
const WS_DIR = path.join(WORK, 'ws');
const stub = tmp();
fs.writeFileSync(
  path.join(stub, 'claude'),
  `#!/usr/bin/env bash
if [ "$1" = auth ]; then printf '{"loggedIn":true,"authMethod":"claude.ai"}\\n'; exit 0; fi
sleep 1
printf '{"type":"result","result":"ok","total_cost_usd":0.1,"usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":1,"cache_creation_input_tokens":1},"duration_ms":1000,"num_turns":1}\\n'
`,
  { mode: 0o755 },
);

// the five stack ports; web and api listen only after the first page view
const ports: Record<string, string> = {};
async function allocate() {
  const names = ['WEB_PORT', 'BE_PORT', 'PAYMENT_PORT', 'SELLERS_PORT', 'SHIPPING_PORT'];
  for (const v of names) {
    const s = net.createServer((c) => c.end());
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
    ports[v] = String((s.address() as net.AddressInfo).port);
    s.close();
  }
}
async function listen(v: string) {
  const s = net.createServer((c) => c.end());
  await new Promise<void>((r) => s.listen(Number(ports[v]), '127.0.0.1', () => r()));
  servers.push(s);
}

const ENV = {
  MOCK_STATE_DIR: path.join(WORK, 'state'),
  QA_WORKSPACE: WS_DIR,
  TEAM_CONFIG: path.join(WORK, 'team.json'),
  PATH: `${stub}:${process.env.PATH}`,
  BE_PORT: '', // filled after allocate()
};

let uiProc: ChildProcess | null = null;
let browser: import('@playwright/test').Browser | null = null;

after(async () => {
  if (browser) await browser.close().catch(() => {});
  if (uiProc && uiProc.exitCode === null) {
    uiProc.kill('SIGTERM');
    await new Promise<void>((r) => { uiProc!.once('exit', () => r()); setTimeout(r, 3000).unref?.(); });
  }
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

test('the steps panel: the app down disables the steps; the app up runs one and shows its cost', async () => {
  await allocate();
  Object.assign(ENV, ports);
  fs.writeFileSync(ENV.TEAM_CONFIG, '{"auth":"subscription","lockApi":true}\n');
  const init = spawnSync('node', ['scripts/workspace.ts', 'init', '--scenario', 'baseline-clean'], { cwd: ROOT, env: { ...process.env, ...ENV }, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);

  uiProc = spawn('node', ['control/cli.ts', 'ui', '--port', '0'], { cwd: ROOT, env: { ...process.env, ...ENV }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  const base = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the UI did not start:\n${out}`)), 30_000);
    uiProc!.stdout!.on('data', (d) => {
      out += d;
      const m = /^UI (http:\/\/127\.0\.0\.1:\d+)\s*$/m.exec(out);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    uiProc!.on('exit', () => reject(new Error(`the UI exited early:\n${out}`)));
  });

  browser = await chromium.launch();
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(base);
  await page.locator('[data-testid="ui-tab-workspace"]').click();
  await page.locator('[data-testid="ui-ws-app"]').waitFor({ timeout: 30_000 });

  // down: the message and the disabled run buttons
  const down = (await page.locator('[data-testid="ui-ws-app-state"]').textContent()) ?? '';
  assert.match(down, /the app is not running/);
  assert.match(down, /start the stack/);
  assert.equal(await page.locator('[data-testid="ui-ws-run-web"]').isDisabled(), true);
  assert.equal(await page.locator('[data-testid="ui-ws-run-live"]').isDisabled(), true);
  assert.equal(await page.locator('[data-testid="ui-ws-step-web"]').count(), 1);
  assert.equal(await page.locator('[data-testid="ui-ws-step-live"]').count(), 1);
  assert.ok(((await page.locator('[data-testid="ui-ws-brief-automation-engineer-web"]').inputValue()) ?? '').includes('ready'));

  // up: reload, the state flips and the step can run
  await listen('WEB_PORT');
  await listen('BE_PORT');
  await page.reload();
  await page.locator('[data-testid="ui-tab-workspace"]').click();
  await page.locator('[data-testid="ui-ws-app"]').waitFor({ timeout: 30_000 });
  await page.waitForFunction(
    () => (document.querySelector('[data-testid="ui-ws-app-state"]')?.textContent ?? '').includes('app: up'),
    undefined,
    { timeout: 30_000 },
  );
  await page.locator('[data-testid="ui-ws-run-web"]').click();
  await page.waitForFunction(
    () => (document.querySelector('[data-testid="ui-ws-cost-web"]')?.textContent ?? '').includes('usd 0.1'),
    undefined,
    { timeout: 120_000 },
  );
  const cost = (await page.locator('[data-testid="ui-ws-cost-web"]').textContent()) ?? '';
  assert.match(cost, /last run: done/);
  assert.match(cost, /turns 1/);
  const runs = fs.readdirSync(path.join(WS_DIR, '.runs')).filter((n) => n.endsWith('.json'));
  const rec = JSON.parse(fs.readFileSync(path.join(WS_DIR, '.runs', runs[0]), 'utf8'));
  assert.equal(rec.role, 'automation-engineer');
  assert.equal(rec.step, 'web');
  assert.deepEqual(errors, [], `the page threw: ${errors.join('\n')}`);
});
