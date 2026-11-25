// The phase 7E browser test: the Round report button shows the report in the
// viewer, and a role card's output link opens that file's text in the same
// viewer. A temporary workspace on a free port; no model, app or run starts.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DATE = '2026-11-25';

const tmpDirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-report-browser-'));
  tmpDirs.push(d);
  return d;
};
after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

const WORK = tmp();
const WS_DIR = path.join(WORK, 'ws');
const ENV = {
  MOCK_STATE_DIR: path.join(WORK, 'state'),
  QA_WORKSPACE: WS_DIR,
  TEAM_CONFIG: '',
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

test('the Round report button and an output link open text in the viewer', async () => {
  const init = spawnSync('node', ['scripts/workspace.ts', 'init', '--scenario', 'baseline-clean'], { cwd: ROOT, env: { ...process.env, ...ENV }, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  fs.mkdirSync(path.join(WS_DIR, 'docs', 'qa-team', 'watch'), { recursive: true });
  fs.writeFileSync(path.join(WS_DIR, 'docs', 'qa-team', 'watch', `${DATE}.md`), '# Watch\n\nthe catalog changed\n');

  uiProc = spawn('node', ['control/cli.ts', 'ui', '--port', '0'], { cwd: ROOT, env: { ...process.env, ...ENV }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  const base = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the UI did not start:\n${out}`)), 30_000);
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
  await page.locator('[data-testid="ui-tab-workspace"]').click();
  await page.locator('[data-testid="ui-ws-report-open"]').waitFor({ timeout: 30_000 });

  await page.locator('[data-testid="ui-ws-report-open"]').click();
  const report = page.locator('[data-testid="ui-ws-report-view"]');
  await report.waitFor({ state: 'visible', timeout: 30_000 });
  const reportText = (await report.textContent()) ?? '';
  assert.match(reportText, /Round report/, reportText);
  assert.match(reportText, /baseline-clean/, reportText);
  assert.match(reportText, /not scored yet/, reportText);
  assert.match(reportText, /watcher/, reportText);

  const link = page.locator('[data-testid="ui-ws-output-link-watcher-0"]');
  await link.waitFor({ state: 'visible', timeout: 30_000 });
  await link.click();
  const file = page.locator('[data-testid="ui-ws-file-view"]');
  await file.waitFor({ state: 'visible', timeout: 30_000 });
  const fileText = (await file.textContent()) ?? '';
  assert.match(fileText, new RegExp(`docs/qa-team/watch/${DATE}\\.md`), fileText);
  assert.match(fileText, /the catalog changed/, fileText);
  assert.deepEqual(errors, [], `the page threw: ${errors.join('\n')}`);
});
