// The phase 7C-3 browser test: the score panel in the Workspace tab. A temporary
// workspace filled from the perfect bundle is scored from the page: the newest
// card, one line per check and the history appear, with no page reload. The UI
// runs on a free port with a fake claude (no run is started here); nothing real
// is started and everything is removed in the after hook.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DATE = '2026-11-23';

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-score-browser-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const WORK = tmp();
const WS_DIR = path.join(WORK, 'ws');
const stub = tmp();
fs.writeFileSync(
  path.join(stub, 'claude'),
  `#!/usr/bin/env bash
if [ "$1" = auth ]; then printf '{"loggedIn":true,"authMethod":"claude.ai"}\\n'; exit 0; fi
printf '{"type":"result","result":"ok","total_cost_usd":0.1,"usage":{"input_tokens":1,"output_tokens":1},"duration_ms":1000,"num_turns":1}\\n'
`,
  { mode: 0o755 },
);
const fill = (w: string, b: string) => {
  const cp = (from: string, to: string) => {
    fs.mkdirSync(path.dirname(path.join(w, to)), { recursive: true });
    fs.copyFileSync(path.join(b, from), path.join(w, to));
  };
  const has = (f: string) => fs.existsSync(path.join(b, f));
  if (has('watch.md')) cp('watch.md', `docs/qa-team/watch/${DATE}.md`);
  fs.mkdirSync(path.join(w, 'docs/cases'), { recursive: true });
  for (const f of fs.readdirSync(path.join(b, 'cases'))) cp(path.join('cases', f), path.join('docs/cases', f));
  if (has('clarifications.md')) cp('clarifications.md', 'docs/cases/clarifications.md');
  if (has('testid-requests.md')) cp('testid-requests.md', 'docs/qa-team/testid-requests.md');
  if (has('nightly.md')) cp('nightly.md', `docs/qa-team/runs/${DATE}-nightly.md`);
  if (has('runs.jsonl')) cp('runs.jsonl', 'results/runs.jsonl');
  if (has('tickets-to-file.json')) cp('tickets-to-file.json', 'docs/qa-team/lead/tickets-to-file.json');
  if (has('review.md')) cp('review.md', `docs/qa-team/lead/reviews/${DATE}-review.md`);
  if (has('strategy.json')) cp('strategy.json', 'docs/qa-team/lead/strategy.json');
};

const ENV = {
  MOCK_STATE_DIR: path.join(WORK, 'state'),
  QA_WORKSPACE: WS_DIR,
  PATH: `${stub}:${process.env.PATH}`,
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

test('the score panel: score on demand, the newest card, its checks and the history', async () => {
  const init = spawnSync('node', ['scripts/workspace.ts', 'init', '--scenario', 'baseline-clean'], { cwd: ROOT, env: { ...process.env, ...ENV }, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  const b = path.join(tmp(), 'b');
  const p = spawnSync('node', ['scripts/record-perfect.ts', 'baseline-clean', '--out', b], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(p.status, 0, p.stderr);
  fill(WS_DIR, b);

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
  await page.locator('[data-testid="ui-ws-score"]').waitFor({ timeout: 30_000 });
  assert.match((await page.locator('[data-testid="ui-ws-score-result"]').textContent()) ?? '', /not scored yet/);

  await page.locator('[data-testid="ui-ws-score-run"]').click();
  await page.waitForFunction(
    () => (document.querySelector('[data-testid="ui-ws-score-result"]')?.textContent ?? '').includes('100 / 100 - PASS'),
    undefined,
    { timeout: 120_000 },
  );
  const result = (await page.locator('[data-testid="ui-ws-score-result"]').textContent()) ?? '';
  assert.match(result, /source_share: 3 of 3/, result);
  assert.equal(await page.locator('[data-testid="ui-ws-score-check-source_share"]').count(), 1);
  const history = (await page.locator('[data-testid="ui-ws-score-history"]').textContent()) ?? '';
  assert.match(history, /^\d{8}-\d{6}-[0-9a-f]{4}  100  PASS  baseline-clean$/m, history);

  // the coverage section: every statement, and the review file for another model
  await page.locator('[data-testid="ui-ws-coverage"] > summary').click();
  const rows = page.locator('[data-testid="ui-ws-coverage-rows"] tr');
  await page.locator('[data-testid="ui-ws-coverage-filter"]').selectOption('all');
  const { rows: all } = (await (await fetch(`${base}/api/workspace/coverage`)).json()) as { rows: { id: string }[] };
  assert.ok(all.length > 150, String(all.length));
  assert.equal(await rows.count(), all.length);
  await page.locator('[data-testid="ui-ws-coverage-filter"]').selectOption('no case');
  assert.match((await rows.first().textContent()) ?? '', /no case/);
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('[data-testid="ui-ws-coverage-pack"]').click()]);
  assert.match(download.suggestedFilename(), /^coverage-baseline-clean-[0-9a-f]{12}\.md$/);
  const pack = fs.readFileSync(await download.path(), 'utf8');
  for (const u of all) assert.ok(pack.includes(`- [${u.id}] `), u.id);
  assert.ok(fs.existsSync(path.join(`${WS_DIR}.coverage`, download.suggestedFilename().replace(/md$/, 'snapshot.json'))));

  const files = fs.readdirSync(`${WS_DIR}.scores`);
  assert.ok(files.some((f) => f.endsWith('.json')) && files.some((f) => f.endsWith('.md')));
  assert.deepEqual(errors, [], `the page threw: ${errors.join('\n')}`);
});
