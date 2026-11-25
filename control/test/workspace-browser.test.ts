// The phase 7A browser test: open the Workspace tab, create the workspace,
// edit a brief, run a role against a fake claude and see its cost. Playwright
// drives the real page against the real server (private state, team file and
// workspace outside the repository, a free port); the fake claude is in front
// of the real one, so no model is ever called. Everything is closed and
// removed in the after hook.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { actAndWaitForRerender, responseFor } from './browser-wait.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-browser-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const WORK = tmp();
const WS_DIR = path.join(WORK, 'ws');
const stub = tmp();
fs.writeFileSync(
  path.join(stub, 'claude'),
  `#!/usr/bin/env bash
if [ "$1" = "auth" ]; then printf '{"loggedIn":true,"authMethod":"claude.ai"}\\n'; exit 0; fi
sleep 1
printf '{"type":"result","result":"ok","usage":{"input_tokens":100,"output_tokens":10},"duration_ms":1000,"num_turns":2,"total_cost_usd":0.05,"permission_denials":[{"tool_name":"Bash","tool_input":{"command":"node scripts/lead-check.ts 2>&1 | head"}},{"tool_name":"Bash","tool_input":{"command":"cd app && npm test"}}]}\\n'
`,
  { mode: 0o755 },
);

const ENV = {
  MOCK_STATE_DIR: path.join(WORK, 'state'),
  QA_WORKSPACE: WS_DIR,
  TEAM_CONFIG: path.join(WORK, 'team.json'),
  PATH: `${stub}:${process.env.PATH}`,
  BE_PORT: '4979',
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

test('the Workspace tab: create, edit a brief, run a role, see its cost', async () => {
  fs.writeFileSync(ENV.TEAM_CONFIG, '{"auth":"subscription"}\n');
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

  // open the tab: no workspace yet
  await page.locator('[data-testid="ui-tab-workspace"]').click();
  await page.locator('[data-testid="ui-workspace"]').waitFor({ timeout: 30_000 });
  assert.match((await page.locator('[data-testid="ui-ws-status"]').textContent()) ?? '', /no workspace yet/);
  // the auth note names the effective auth and the honest money sentence
  const note = (await page.locator('[data-testid="ui-ws-auth-note"]').textContent()) ?? '';
  assert.match(note, /subscription/);
  assert.match(note, /plan limits/);

  // create the workspace from the selected scenario (baseline-clean by default)
  await page.selectOption('[data-testid="ui-ws-scenario"]', 'baseline-clean');
  await page.locator('[data-testid="ui-ws-init"]').click();
  await page.waitForFunction(
    () => (document.querySelector('[data-testid="ui-ws-status"]')?.textContent ?? '').includes('scenario baseline-clean'),
    undefined,
    { timeout: 60_000 },
  );
  await page.locator('[data-testid="ui-ws-role-watcher"]').waitFor({ timeout: 30_000 });
  assert.ok(fs.existsSync(path.join(WS_DIR, '.workspace.json')), 'the workspace exists on disk with its marker');
  // the role cards show the five roles and their models
  for (const role of ['watcher', 'analyst', 'automation-engineer', 'runner', 'qa-lead']) {
    assert.equal(await page.locator(`[data-testid="ui-ws-role-${role}"]`).count(), 1, `${role} card`);
    assert.ok(((await page.locator(`[data-testid="ui-ws-model-${role}"]`).inputValue()) ?? '').length > 0, `${role} model shown`);
  }

  // edit the watcher brief and save it: wait for the PUT and the re-render it
  // causes (the old textarea is detached and a fresh one shows the stored text),
  // not for an unrelated element that can already be non-empty
  await page.locator('[data-testid="ui-ws-brief-watcher"]').fill('My own brief for the watcher: read inputs/watch and report.');
  const saved = responseFor(page, 'PUT', '/api/workspace/brief/watcher');
  await actAndWaitForRerender(page, '[data-testid="ui-ws-brief-watcher"]', () =>
    page.locator('[data-testid="ui-ws-brief-save-watcher"]').click(),
  );
  assert.equal((await saved).status(), 200, 'the brief save answered');
  await page.waitForFunction(
    () => ((document.querySelector('[data-testid="ui-ws-brief-watcher"]') as HTMLTextAreaElement | null)?.value ?? '').startsWith('My own brief for the watcher'),
    undefined,
    { timeout: 30_000 },
  );
  assert.match(await page.locator('[data-testid="ui-ws-brief-watcher"]').inputValue(), /^My own brief for the watcher/);

  // run the role: the stop button appears, then the cost line with the numbers
  await page.locator('[data-testid="ui-ws-run-watcher"]').click();
  await page.waitForFunction(
    () => (document.querySelector('[data-testid="ui-ws-cost-watcher"]')?.textContent ?? '').includes('usd 0.05'),
    undefined,
    { timeout: 120_000 },
  );
  const cost = (await page.locator('[data-testid="ui-ws-cost-watcher"]').textContent()) ?? '';
  assert.match(cost, /last run: done/);
  assert.match(cost, /turns 2/);
  // the denied calls of that run are counted on the card
  const denials = (await page.locator('[data-testid="ui-ws-denials-watcher"]').textContent()) ?? '';
  assert.match(denials, /2 command\(s\) denied/);
  assert.match(denials, /docs\/qa-team\/denials\.log/);
  // the record is on disk
  const runs = fs.readdirSync(path.join(WS_DIR, '.runs')).filter((n) => n.endsWith('.json'));
  assert.equal(runs.length, 1);
  const rec = JSON.parse(fs.readFileSync(path.join(WS_DIR, '.runs', runs[0]), 'utf8'));
  assert.equal(rec.role, 'watcher');
  assert.equal(rec.denials, 2);
  // and the log next to the cost log has the two records
  assert.equal(fs.readFileSync(path.join(WS_DIR, 'docs', 'qa-team', 'denials.log'), 'utf8').trim().split('\n').length, 2);

  assert.deepEqual(errors, [], `the page threw: ${errors.join('\n')}`);
});
