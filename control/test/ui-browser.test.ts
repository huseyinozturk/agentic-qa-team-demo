// One browser-level test for the control UI (the phase 6A fix): the page's
// click handlers must actually fire (el() attaches event handlers with
// addEventListener, never setAttribute). Playwright drives the real page
// against the real server, started here with private state and scenario
// folders on a free port; nothing of the owner's is touched and nothing is
// left behind (the browser and the server are closed in the after hook).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-browser-')); tmpDirs.push(d); return d; };

const WORK = tmp();
const ENV = {
  MOCK_STATE_DIR: path.join(WORK, 'state'),
  SCENARIOS_LOCAL_DIR: path.join(WORK, 'local'),
  BE_PORT: '4998', // unused: the backend reload after apply is harmlessly refused
};

let uiProc: ChildProcess | null = null;
let BASE = '';
let browser: import('@playwright/test').Browser | null = null;

after(async () => {
  if (browser) await browser.close().catch(() => {});
  if (uiProc && uiProc.exitCode === null) {
    uiProc.kill('SIGTERM');
    await new Promise<void>((r) => { uiProc!.once('exit', () => r()); setTimeout(r, 3000).unref?.(); });
  }
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

test('the page works in a browser: apply a scenario, author a custom one, see it in the list', async () => {
  // the server, on a free port
  uiProc = spawn('node', ['control/cli.ts', 'ui', '--port', '0'], { cwd: ROOT, env: { ...process.env, ...ENV }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the UI did not start:\n${out}`)), 15_000);
    uiProc!.stdout!.on('data', (d) => {
      out += d;
      const m = /^UI (http:\/\/127\.0\.0\.1:\d+)\s*$/m.exec(out);
      if (m) {
        clearTimeout(timer);
        BASE = m[1];
        resolve();
      }
    });
    uiProc!.on('exit', () => reject(new Error(`the UI exited early:\n${out}`)));
  });

  // the browser, against the real page
  browser = await chromium.launch();
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(BASE);

  // the scenario list renders, and clicking Apply really applies
  await page.locator('[data-testid="ui-apply-baseline-clean"]').click();
  await page.waitForFunction(
    () => document.querySelector('[data-testid="ui-scenario-current"]')?.textContent?.trim() === 'baseline-clean',
    undefined,
    { timeout: 10_000 },
  );
  assert.equal((await page.locator('[data-testid="ui-scenario-current"]').textContent())?.trim(), 'baseline-clean');

  // New scenario, filled and saved with one ticket
  await page.locator('#editor-new').click();
  await page.locator('[data-testid="ui-name"]').fill('browser-check');
  await page.locator('[data-testid="ui-description"]').fill('Written by the browser test');
  await page.locator('[data-testid="ui-clock-field"]').fill('2026-03-16T08:00:00Z');
  await page.locator('[data-testid="ui-ticket-add"]').click();
  await page.locator('[data-testid="ui-ticket-key"]').last().fill('TM-950');
  await page.locator('[data-testid="ui-ticket-summary"]').last().fill('A ticket the browser test planted');
  await page.locator('[data-testid="ui-save"]').click();

  // the saved scenario appears in the list, marked custom with no key
  await page.locator('[data-testid="ui-scenario-browser-check"]').waitFor({ timeout: 10_000 });
  assert.match((await page.locator('[data-testid="ui-key-browser-check"]').textContent()) ?? '', /no key/);

  // the editor reported no problems (the errors box stays hidden)
  assert.ok(await page.locator('[data-testid="ui-editor-errors"]').isHidden(), 'the save must succeed without problems');

  // and the server really has it: the overlay ticket on disk, the applied scenario still the old one
  const overlay = fs.readFileSync(path.join(ENV.SCENARIOS_LOCAL_DIR, 'browser-check', 'overlays', 'tracker.yaml'), 'utf8');
  assert.match(overlay, /TM-950/);
  const state = JSON.parse(fs.readFileSync(path.join(ENV.MOCK_STATE_DIR, 'state.json'), 'utf8'));
  assert.equal(state.scenario, 'baseline-clean');

  assert.deepEqual(errors, [], `the page threw: ${errors.join('\n')}`);
});
