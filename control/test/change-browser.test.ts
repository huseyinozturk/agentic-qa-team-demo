// The phase 7D-1 browser test: the change panel in the Workspace tab. Applying
// the example change from the page replaces the chat inputs, records it in the
// marker and switches the app's scenario; the team's work files stay; revert
// puts everything back. A fake claude stands in (no run is started here); the
// UI, the workspace and the state are temporary and removed in the after hook.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CHANGE = 'change-rename-chat';

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'change-browser-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const WORK = tmp();
const WS_DIR = path.join(WORK, 'ws');
const STATE = path.join(WORK, 'state');
const stub = tmp();
fs.writeFileSync(
  path.join(stub, 'claude'),
  `#!/usr/bin/env bash
if [ "$1" = auth ]; then printf '{"loggedIn":true,"authMethod":"claude.ai"}\\n'; exit 0; fi
printf '{"type":"result","result":"ok","total_cost_usd":0.1,"usage":{"input_tokens":1,"output_tokens":1},"duration_ms":1000,"num_turns":1}\\n'
`,
  { mode: 0o755 },
);
const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');

const ENV = { MOCK_STATE_DIR: STATE, QA_WORKSPACE: WS_DIR, PATH: `${stub}:${process.env.PATH}` };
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

test('the change panel: apply from the page, see the state and the files, then revert', async () => {
  const init = spawnSync('node', ['scripts/workspace.ts', 'init', '--scenario', 'baseline-clean'], { cwd: ROOT, env: { ...process.env, ...ENV }, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  // the team's work that must survive
  fs.mkdirSync(path.join(WS_DIR, 'docs/cases'), { recursive: true });
  fs.writeFileSync(path.join(WS_DIR, 'docs/cases/cart-001.md'), '# cart-001\nStep: add. Source: PRD §4.1\n');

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
  await page.locator('[data-testid="ui-ws-change"]').waitFor({ timeout: 30_000 });
  assert.match((await page.locator('[data-testid="ui-ws-change-state"]').textContent()) ?? '', /no change applied/);
  const text = (await page.locator('[data-testid="ui-ws-change"]').textContent()) ?? '';
  assert.match(text, /applying a change updates the app and the chat; the cases, specs and run records stay/);
  assert.equal(await page.locator(`[data-testid="ui-ws-change-card-${CHANGE}"]`).count(), 1);

  await page.locator(`[data-testid="ui-ws-change-apply-${CHANGE}"]`).click();
  await page.waitForFunction(
    () => (document.querySelector('[data-testid="ui-ws-change-state"]')?.textContent ?? '').startsWith('applied: change-rename-chat'),
    undefined,
    { timeout: 60_000 },
  );
  assert.ok(read(WS_DIR, 'inputs/chat/general.json').includes('add-to-basket-button'), 'the chat input carries the news');
  assert.equal(read(WS_DIR, 'docs/cases/cart-001.md'), '# cart-001\nStep: add. Source: PRD §4.1\n', 'the case is untouched');
  assert.equal(JSON.parse(read(WS_DIR, '.workspace.json')).change, CHANGE);
  assert.equal(JSON.parse(read(STATE, 'state.json')).scenario, CHANGE, 'the app state follows');
  assert.equal(await page.locator(`[data-testid="ui-ws-change-apply-${CHANGE}"]`).isDisabled(), true, 'apply disabled while applied');

  await page.locator('[data-testid="ui-ws-change-revert"]').click();
  await page.waitForFunction(
    () => (document.querySelector('[data-testid="ui-ws-change-state"]')?.textContent ?? '') === 'no change applied',
    undefined,
    { timeout: 60_000 },
  );
  assert.ok(!read(WS_DIR, 'inputs/chat/general.json').includes('add-to-basket-button'), 'the plain inputs are back');
  assert.equal(JSON.parse(read(WS_DIR, '.workspace.json')).change, undefined);
  assert.equal(JSON.parse(read(STATE, 'state.json')).scenario, 'baseline-clean');
  assert.deepEqual(errors, [], `the page threw: ${errors.join('\n')}`);
});
