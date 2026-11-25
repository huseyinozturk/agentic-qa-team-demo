// The phase 7B-2 browser test: the strategy panel in the Workspace tab.
// Playwright drives the real page against the real server: accept the lead's
// proposal as it is, then edit a test type and save, and check the state word
// and the files on disk. A fake claude is in front of the real one (no run is
// started here, and no model is ever called); the workspace and the state live
// in temporary folders outside the repository. Everything is closed in the
// after hook.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { actAndWaitForRerender, responseFor } from './browser-wait.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-strategy-browser-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const WORK = tmp();
const WS_DIR = path.join(WORK, 'ws');
const stub = tmp();
fs.writeFileSync(
  path.join(stub, 'claude'),
  `#!/usr/bin/env bash
if [ "$1" = "auth" ]; then printf '{"loggedIn":true,"authMethod":"claude.ai"}\\n'; exit 0; fi
printf '{"type":"result","result":"ok","total_cost_usd":0.05,"usage":{"input_tokens":10,"output_tokens":1},"duration_ms":1000,"num_turns":2}\\n'
`,
  { mode: 0o755 },
);
const ENV = {
  MOCK_STATE_DIR: path.join(WORK, 'state'),
  QA_WORKSPACE: WS_DIR,
  TEAM_CONFIG: path.join(WORK, 'team.json'),
  PATH: `${stub}:${process.env.PATH}`,
  BE_PORT: '4989',
};
fs.writeFileSync(ENV.TEAM_CONFIG, '{"auth":"subscription","lockApi":true}\n');

const proposal = {
  groups: [
    { id: 'sign-in', title: 'Sign in', inputs: ['PRD §1.1', 'API §1.1'], test_types: ['smoke', 'api'], why: 'The entry path.' },
    { id: 'cart-limit', title: 'Cart limit', inputs: ['PRD §4.2'], test_types: ['regression'], why: 'A visible rule.' },
  ],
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

test('the strategy panel: accept the proposal, then edit a type and save', async () => {
  // a workspace with the lead's proposal already written (no run needed)
  const init = spawnSync('node', ['scripts/workspace.ts', 'init', '--scenario', 'baseline-clean'], { cwd: ROOT, env: { ...process.env, ...ENV }, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  const proposalFile = path.join(WS_DIR, 'docs/qa-team/lead/strategy.json');
  const proposalText = JSON.stringify(proposal, null, 2) + '\n';
  fs.writeFileSync(proposalFile, proposalText);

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
  await page.locator('[data-testid="ui-ws-strategy"]').waitFor({ timeout: 30_000 });

  // the proposed state and the groups with one checkbox per type
  await page.waitForFunction(
    () => (document.querySelector('[data-testid="ui-ws-strategy-state"]')?.textContent ?? '') === 'proposed',
    undefined,
    { timeout: 30_000 },
  );
  assert.equal((await page.locator('[data-testid="ui-ws-strategy-state"]').textContent()) ?? '', 'proposed');
  const sentence = (await page.locator('[data-testid="ui-ws-strategy"]').textContent()) ?? '';
  assert.match(sentence, /analyst cannot start/i, 'the panel says the analyst cannot start yet');
  for (const g of proposal.groups) {
    assert.equal(await page.locator(`[data-testid="ui-ws-strategy-group-${g.id}"]`).count(), 1, `${g.id} row`);
    for (const t of ['smoke', 'regression', 'api']) {
      assert.equal(await page.locator(`[data-testid="ui-ws-strategy-type-${g.id}-${t}"]`).isChecked(), g.test_types.includes(t), `${g.id}/${t}`);
    }
  }
  assert.equal(await page.locator('[data-testid="ui-ws-strategy-accept"]').isDisabled(), false);
  assert.equal(
    (await page.locator('[data-testid="ui-ws-strategy-state-line"]').textContent()) ?? '',
    'Proposed - read it, then accept it or edit and save.',
    'the state line next to the buttons explains the proposed state',
  );

  // accept as proposed: wait for the PUT and for the panel's own re-render (the
  // old group row is detached and a fresh one appears) before touching the
  // checkboxes, so a late re-render can never reset the edit
  const acceptedResp = responseFor(page, 'PUT', '/api/workspace/strategy');
  await actAndWaitForRerender(page, '[data-testid="ui-ws-strategy-group-sign-in"]', () =>
    page.locator('[data-testid="ui-ws-strategy-accept"]').click(),
  );
  assert.equal((await acceptedResp).status(), 200, 'the accept answered');
  // the state label is updated in the same panel but can be observed a tick after
  // the group row: poll for it instead of reading it once
  await page.waitForFunction(
    () => (document.querySelector('[data-testid="ui-ws-strategy-state"]')?.textContent ?? '') === 'accepted',
    undefined,
    { timeout: 30_000 },
  );
  assert.equal((await page.locator('[data-testid="ui-ws-strategy-state"]').textContent()) ?? '', 'accepted');
  // the line next to the buttons shows the decision and its local time, and
  // the accept button is disabled now that this proposal is already accepted
  await page.waitForFunction(
    () => /^Accepted at .+ - the analyst may start\.$/.test(document.querySelector('[data-testid="ui-ws-strategy-state-line"]')?.textContent ?? ''),
    undefined,
    { timeout: 30_000 },
  );
  assert.match(
    (await page.locator('[data-testid="ui-ws-strategy-state-line"]').textContent()) ?? '',
    /^Accepted at .+ - the analyst may start\.$/,
    'the accepted state line has the decided time',
  );
  assert.equal(await page.locator('[data-testid="ui-ws-strategy-accept"]').isDisabled(), true, 'accept is disabled once accepted');
  const decisionFile = path.join(WS_DIR, 'docs/qa-team/lead/strategy-decision.json');
  const accepted = JSON.parse(fs.readFileSync(decisionFile, 'utf8'));
  assert.equal(accepted.status, 'accepted');
  assert.deepEqual(accepted.groups, proposal.groups);
  assert.equal(fs.readFileSync(proposalFile, 'utf8'), proposalText, 'the lead proposal is never changed');
  // the fresh panel shows the accepted types (polled, then asserted)
  await page.waitForFunction(
    () => {
      const checked = (t: string) => (document.querySelector(`[data-testid="ui-ws-strategy-type-sign-in-${t}"]`) as HTMLInputElement | null)?.checked;
      return checked('smoke') === true && checked('api') === true && checked('regression') === false;
    },
    undefined,
    { timeout: 30_000 },
  );
  assert.equal(await page.locator('[data-testid="ui-ws-strategy-type-sign-in-smoke"]').isChecked(), true);
  assert.equal(await page.locator('[data-testid="ui-ws-strategy-type-sign-in-api"]').isChecked(), true);
  assert.equal(await page.locator('[data-testid="ui-ws-strategy-type-sign-in-regression"]').isChecked(), false);

  // edit: drop api, add regression on the first group, then save; wait for the
  // save request and the re-render it causes before reading the decision file
  await page.locator('[data-testid="ui-ws-strategy-type-sign-in-api"]').uncheck();
  await page.locator('[data-testid="ui-ws-strategy-type-sign-in-regression"]').check();
  const savedResp = responseFor(page, 'PUT', '/api/workspace/strategy');
  await actAndWaitForRerender(page, '[data-testid="ui-ws-strategy-group-sign-in"]', () =>
    page.locator('[data-testid="ui-ws-strategy-save"]').click(),
  );
  const saved = await savedResp;
  assert.equal(saved.status(), 200, 'the save answered');
  assert.deepEqual((saved.request().postDataJSON() as { groups: { test_types: string[] }[] }).groups[0].test_types.sort(), ['regression', 'smoke']);
  await page.waitForFunction(() => (document.querySelector('[data-testid="ui-ws-strategy-state"]')?.textContent ?? '') === 'edited', undefined, { timeout: 30_000 });
  await page.waitForFunction(
    () => /^Edited at .+ - the analyst may start\.$/.test(document.querySelector('[data-testid="ui-ws-strategy-state-line"]')?.textContent ?? ''),
    undefined,
    { timeout: 30_000 },
  );
  assert.match(
    (await page.locator('[data-testid="ui-ws-strategy-state-line"]').textContent()) ?? '',
    /^Edited at .+ - the analyst may start\.$/,
    'the edited state line has the decided time',
  );
  assert.equal(await page.locator('[data-testid="ui-ws-strategy-accept"]').isDisabled(), false, 'accept is enabled again after an edit');
  const edited = JSON.parse(fs.readFileSync(decisionFile, 'utf8'));
  assert.equal(edited.status, 'edited');
  assert.deepEqual(edited.groups[0].test_types.sort(), ['regression', 'smoke']);
  assert.deepEqual(edited.groups[1].test_types, ['regression'], 'the second group is untouched');
  assert.equal(fs.readFileSync(proposalFile, 'utf8'), proposalText);

  // the strategy brief is in the panel (polled, then asserted, after the re-render)
  await page.waitForFunction(
    () => ((document.querySelector('[data-testid="ui-ws-brief-qa-lead-strategy"]') as HTMLTextAreaElement | null)?.value ?? '').includes('test types'),
    undefined,
    { timeout: 30_000 },
  );
  assert.ok(((await page.locator('[data-testid="ui-ws-brief-qa-lead-strategy"]').inputValue()) ?? '').includes('test types'));
  assert.deepEqual(errors, [], `the page threw: ${errors.join('\n')}`);
});
