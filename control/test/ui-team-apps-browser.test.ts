// The phase 6D browser test: change a model and the lock on the Team tab,
// save, and see the saved state; open the Apps tab and see the web link with
// the right port. Playwright drives the real page against the real server
// (private state and settings, a free port); everything is closed and removed
// in the after hook. No model: the page never calls one.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-team-apps-')); tmpDirs.push(d); return d; };

const WORK = tmp();
const WEB_PORT = 4979; // nothing listens here: the link must still show the address
const ENV = {
  MOCK_STATE_DIR: path.join(WORK, 'state'),
  TEAM_CONFIG: path.join(WORK, 'team.json'),
  WEB_PORT: String(WEB_PORT),
  BE_PORT: '4978', // unused: the backend reload after apply is harmlessly refused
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

test('the Team tab saves a model and the lock, and the Apps tab shows the web link with the right port', async () => {
  uiProc = spawn('node', ['control/cli.ts', 'ui', '--port', '0'], { cwd: ROOT, env: { ...process.env, ...ENV }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  const base = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the UI did not start:\n${out}`)), 15_000);
    uiProc!.stdout!.on('data', (d) => {
      out += d;
      const m = /^UI (http:\/\/127\.0\.0\.1:\d+)\s*$/m.exec(out);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    uiProc!.on('exit', () => reject(new Error(`the UI exited early:\n${out}`)));
  });

  browser = await chromium.launch();
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(base);
  // the initial refreshAll() re-reads /api/team after the first render and
  // would re-enable the API option if it landed between the check and the
  // assertions: let the startup fetch chain settle first.
  await page.waitForLoadState('networkidle');

  // --- the Team tab: change a model and the lock, save, see the answer
  await page.locator('[data-testid="ui-tab-team"]').click();
  await page.locator('[data-testid="ui-team"]').waitFor({ timeout: 30_000 });
  await page.selectOption('[data-testid="ui-team-model-watcher"]', 'haiku');
  await page.locator('[data-testid="ui-team-lock-api"]').check();
  // the DOM update follows the click asynchronously: wait for both selects
  await page.waitForFunction(
    () => {
      const team = document.querySelector('[data-testid="ui-team-auth"] option[value=api]') as HTMLOptionElement | null;
      const run = document.querySelector('[data-testid="ui-run-auth"] option[value=api]') as HTMLOptionElement | null;
      return team?.disabled === true && run?.disabled === true;
    },
    undefined,
    { timeout: 10_000 },
  );
  // while ticked, the API option of both auth selects is disabled
  assert.equal(await page.locator('[data-testid="ui-team-auth"] option[value=api]').isDisabled(), true, 'the API option is disabled while the lock is on');
  assert.equal(await page.locator('[data-testid="ui-run-auth"] option[value=api]').isDisabled(), true, 'the run panel follows the lock');
  await page.locator('[data-testid="ui-team-save"]').click();
  await page.waitForFunction(
    () => (document.querySelector('[data-testid="ui-team-status"]')?.textContent ?? '').includes('saved: auth=subscription'),
    undefined,
    { timeout: 30_000 },
  );
  // the honest money sentence is shown
  assert.match((await page.locator('[data-testid="ui-team-status"]').textContent()) ?? '', /paid extra usage/);
  // the settings file on disk says the same, and the run panel follows the login
  const stored = JSON.parse(fs.readFileSync(ENV.TEAM_CONFIG, 'utf8'));
  assert.equal(stored.auth, 'subscription');
  assert.equal(stored.lockApi, true);
  assert.equal(stored.models.watcher, 'haiku');
  assert.equal(await page.locator('[data-testid="ui-run-auth"]').inputValue(), 'subscription');

  // --- the Apps tab: the services, the web link with the right port, the commands
  await page.locator('[data-testid="ui-tab-apps"]').click();
  await page.locator('[data-testid="ui-apps"]').waitFor({ timeout: 30_000 });
  const services = await page.locator('[data-testid="ui-apps-services"]').textContent();
  for (const name of ['web', 'backend', 'payment', 'sellers', 'shipping']) {
    assert.ok((services ?? '').includes(name), `the ${name} service is listed`);
    assert.ok(await page.locator(`[data-testid="ui-apps-service-${name}"]`).count() > 0, `the ${name} up/down mark exists`);
  }
  const link = page.locator('[data-testid="ui-apps-web"]');
  assert.equal(await link.getAttribute('href'), `http://127.0.0.1:${WEB_PORT}`);
  // the web is down: the link explains itself and does not navigate
  assert.equal(await link.getAttribute('aria-disabled'), 'true');
  assert.ok(((await page.locator('[data-testid="ui-apps"]').textContent()) ?? '').includes('not running'), 'the down state is explained');
  // the sign-in hint and the stack command
  const status = await page.locator('[data-testid="ui-apps-status"]').textContent();
  assert.match(status ?? '', /test mailbox/);
  assert.match((await page.locator('[data-testid="ui-apps-mailbox"]').getAttribute('href')) ?? '', /^http:\/\/127\.0\.0\.1:\d+\/admin\/mailbox$/);
  assert.match(status ?? '', /node control\/cli\.ts stack start/);
  // the iOS and Android blocks carry their commands with copy buttons
  assert.ok(await page.locator('[data-testid="ui-apps-ios"]').count() > 0);
  assert.match((await page.locator('[data-testid="ui-apps-ios"]').textContent()) ?? '', /npx expo run:ios/);
  assert.match((await page.locator('[data-testid="ui-apps-android"]').textContent()) ?? '', /npx expo prebuild --platform android/);
  assert.ok(await page.locator('[data-testid="ui-apps-copy"]').count() >= 5, 'every command has a copy button');
  // the refresh button re-renders without starting anything
  await page.locator('[data-testid="ui-apps-refresh"]').click();
  await page.locator('[data-testid="ui-apps"]').waitFor({ timeout: 30_000 });

  // the paid-extra-usage warning is on the Team tab (checked above); no page errors
  assert.deepEqual(errors, [], `the page threw: ${errors.join('\n')}`);
  // nothing was started by the panel: the web port is still closed
  const webOpen = await new Promise<boolean>((resolve) => {
    const s = net.connect({ port: WEB_PORT, host: '127.0.0.1' });
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });
  assert.equal(webOpen, false, 'the Apps panel started nothing');
});
