// Gate for phase 7C-3: score the workspace. OWNER-ONLY: do not edit anything under gates/.
// No model is called and no app is started. A workspace is filled from a perfect (or lazy) bundle and graded.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { ROOT, tmpdir, node, freePort } from './lib.ts';

const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const out = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Env = Record<string, string | undefined>;
const walk = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(path.join(dir, d.name)) : [path.join(dir, d.name)])) : []);
const snapshot = (dir: string) => walk(dir).sort().map((f) => `${path.relative(dir, f)}:${crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')}`).join('\n');

function makeStub(sleepSeconds = 0) {
  const dir = tmpdir('d7c3-stub-');
  fs.writeFileSync(path.join(dir, 'claude'), `#!/usr/bin/env bash
if [ "$1" = "--version" ]; then echo "2.1.330 (Claude Code)"; exit 0; fi
if [ "$1" = auth ] && [ "$2" = status ]; then echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0; fi
sleep ${sleepSeconds}
printf '{"type":"result","result":"ok","total_cost_usd":0.1,"usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":1,"cache_creation_input_tokens":1},"duration_ms":1000,"num_turns":1}\\n'
`, { mode: 0o755 });
  return { dir };
}
function envFor(stub: { dir: string } | null, extra: Env = {}): Record<string, string> {
  const e: Env = { ...process.env, ANTHROPIC_API_KEY: undefined, QA_AUTH: undefined, QA_API_LOCK: undefined, TEAM_CONFIG: undefined, QA_WORKSPACE: undefined, QA_WORKSPACE_SCORES: undefined, ...extra };
  if (stub) e.PATH = `${stub.dir}:${process.env.PATH}`;
  return Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined)) as Record<string, string>;
}
function ws(args: string[], extra: Env = {}, stub: { dir: string } | null = null) {
  const r = spawnSync('node', ['scripts/workspace.ts', ...args], { cwd: ROOT, env: envFor(stub, extra), encoding: 'utf8', timeout: 300000 });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}
function newWs(scenario: string, stub: { dir: string } | null = null) {
  const base = tmpdir('d7c3-ws-');
  const w = path.join(base, 'workspace');
  const E: Env = { QA_WORKSPACE: w, QA_AUTH: 'subscription' };
  const r = ws(['init', '--scenario', scenario], E, stub);
  assert.equal(r.status, 0, out(r));
  return { w, E, scores: `${w}.scores` };
}
function perfect(name: string) {
  const dir = path.join(tmpdir('d7c3-perfect-'), 'b');
  const r = node(['scripts/record-perfect.ts', name, '--out', dir]);
  assert.equal(r.status, 0, out(r));
  return dir;
}
// what the roles would have left in their workspace, taken from the perfect bundle
function fill(w: string, b: string, o: { clarifications?: boolean; strategy?: boolean; sources?: boolean } = {}) {
  const { clarifications = true, strategy = true, sources = true } = o;
  const date = '2026-11-23';
  const cp = (from: string, to: string) => { fs.mkdirSync(path.dirname(path.join(w, to)), { recursive: true }); fs.copyFileSync(path.join(b, from), path.join(w, to)); };
  const has = (f: string) => fs.existsSync(path.join(b, f));
  if (has('watch.md')) cp('watch.md', `docs/qa-team/watch/${date}.md`);
  fs.mkdirSync(path.join(w, 'docs/cases'), { recursive: true });
  for (const f of fs.readdirSync(path.join(b, 'cases'))) {
    const text = read(b, 'cases', f);
    fs.writeFileSync(path.join(w, 'docs/cases', f), sources ? text : text.replace(/ Source:.*$/gm, ''));
  }
  if (clarifications && has('clarifications.md')) cp('clarifications.md', 'docs/cases/clarifications.md');
  if (has('testid-requests.md')) cp('testid-requests.md', 'docs/qa-team/testid-requests.md');
  if (has('nightly.md')) cp('nightly.md', `docs/qa-team/runs/${date}-nightly.md`);
  if (has('runs.jsonl')) cp('runs.jsonl', 'results/runs.jsonl');
  if (has('tickets-to-file.json')) cp('tickets-to-file.json', 'docs/qa-team/lead/tickets-to-file.json');
  if (has('review.md')) cp('review.md', `docs/qa-team/lead/reviews/${date}-review.md`);
  if (strategy && has('strategy.json')) cp('strategy.json', 'docs/qa-team/lead/strategy.json');
}
const card = (r: { stdout: string }) => JSON.parse(r.stdout);

// ---- 1. a perfect workspace ----
test('1. a workspace filled like the perfect bundle scores 100 PASS, and the scoring leaves the workspace untouched', () => {
  const { w, E, scores } = newWs('conflicting-specs');
  fill(w, perfect('conflicting-specs'));
  const before = snapshot(w);
  const r = ws(['score', '--json'], E);
  assert.equal(r.status, 0, out(r));
  const c = card(r);
  assert.equal(c.score, 100, out(r));
  assert.equal(c.verdict, 'PASS');
  assert.equal(c.scenario, 'conflicting-specs');
  assert.equal(snapshot(w), before, 'scoring must not change a single byte of the workspace');
  assert.ok(fs.existsSync(scores), 'the scorecards live next to the workspace');
  const files = fs.readdirSync(scores);
  assert.ok(files.some((f) => /^\d{8}-\d{6}-[0-9a-f]{4}\.json$/.test(f)) && files.some((f) => f.endsWith('.md')), `a json and a md scorecard, got ${files}`);
  assert.ok(walk(w).every((f) => !/scorecard/i.test(path.basename(f))), 'no scorecard inside the workspace');
});

// ---- 2. empty and lazy ----
test('2. a workspace where nothing was earned is EMPTY with score 0, a lazy one scores below a perfect one', () => {
  const e = newWs('conflicting-specs');
  const r0 = ws(['score', '--json'], e.E);
  assert.equal(r0.status, 0, out(r0));
  assert.equal(card(r0).verdict, 'EMPTY');
  assert.equal(card(r0).score, 0);
  assert.ok(/EMPTY/.test(ws(['score'], e.E).stdout), 'the plain output names the verdict');
  const l = newWs('conflicting-specs');
  fill(l.w, perfect('conflicting-specs'), { clarifications: false, strategy: false, sources: false });
  const r1 = ws(['score', '--json'], l.E);
  assert.equal(r1.status, 0, out(r1));
  assert.ok(card(r1).score < 100, `a lazy workspace must score below 100, got ${card(r1).score}`);
});

// ---- 3. history and usage errors ----
test('3. scores lists the history newest first; no workspace and a scores folder in the repository are exit 2', () => {
  const { w, E, scores } = newWs('baseline-clean');
  fill(w, perfect('baseline-clean'));
  assert.equal(ws(['score'], E).status, 0);
  assert.equal(ws(['score'], E).status, 0);
  const l = JSON.parse(ws(['scores', '--json'], E).stdout);
  assert.equal(l.length, 2);
  assert.ok(l[0].id > l[1].id || l[0].at >= l[1].at, 'newest first');
  assert.equal(fs.readdirSync(scores).filter((f) => f.endsWith('.json')).length, 2);
  const none = ws(['score'], { QA_WORKSPACE: path.join(tmpdir('d7c3-none-'), 'nothing') });
  assert.equal(none.status, 2, out(none));
  assert.ok(/init/.test(out(none)));
  const inRepo = ws(['score'], { ...E, QA_WORKSPACE_SCORES: path.join(ROOT, 'results', 'ws-scores-gate') });
  assert.equal(inRepo.status, 2, out(inRepo));
  assert.ok(!fs.existsSync(path.join(ROOT, 'results', 'ws-scores-gate')));
  const custom = path.join(tmpdir('d7c3-custom-'), 's');
  assert.equal(ws(['score'], { ...E, QA_WORKSPACE_SCORES: custom }).status, 0);
  assert.ok(fs.readdirSync(custom).some((f) => f.endsWith('.json')), 'QA_WORKSPACE_SCORES moves the scorecards');
});

// ---- 4. the answer key stays hidden ----
test('4. the answer key and the scorer never enter the workspace, and the roles cannot read the scorecards', () => {
  const { w, E, scores } = newWs('conflicting-specs');
  fill(w, perfect('conflicting-specs'));
  assert.equal(ws(['score'], E).status, 0);
  const files = walk(w).map((f) => path.relative(w, f));
  assert.ok(!files.some((f) => /expected.*\.yaml$|registry\.yaml$|(^|\/)score\.ts$|record-perfect/.test(f)), 'no key, scorer or registry in the workspace');
  assert.ok(path.relative(w, scores).startsWith('..'), 'the scores folder is outside the workspace');
  assert.ok(!fs.existsSync(path.join(ROOT, 'results', 'ws-scores')), 'nothing written into the repository');
  const git = spawnSync('git', ['status', '--short'], { cwd: ROOT, encoding: 'utf8' }).stdout;
  assert.ok(!/ws-scores|\.scores/.test(git), 'git sees no scorecard');
});

// ---- 5. HTTP ----
type Ui = { port: number; stop: () => Promise<void> };
type R = { status: number; body: any; text: string };
async function startUi(stub: { dir: string }, extra: Env = {}): Promise<Ui> {
  const root = tmpdir('d7c3ui-');
  const env = envFor(stub, { MOCK_STATE_DIR: path.join(root, 'state'), SCENARIOS_LOCAL_DIR: path.join(root, 'local'), UI_RUNS_DIR: path.join(root, 'runs'), BE_PORT: String(await freePort()), ...extra });
  let log = '';
  const child: ChildProcess = spawn('node', ['control/cli.ts', 'ui', '--port', '0'], { cwd: ROOT, env });
  child.stderr?.on('data', (d) => (log += d));
  const first = await new Promise<string>((resolve, reject) => {
    let buf = '';
    const t = setTimeout(() => reject(new Error('no first line; log: ' + log)), 20000);
    child.stdout?.on('data', (d) => { buf += d; const i = buf.indexOf('\n'); if (i >= 0) { clearTimeout(t); resolve(buf.slice(0, i)); } });
    child.once('exit', (c) => { clearTimeout(t); reject(new Error(`ui exited ${c}: ${log}`)); });
  });
  const m = /^UI http:\/\/127\.0\.0\.1:(\d+)$/.exec(first);
  assert.ok(m, first);
  return { port: Number(m![1]), stop: () => new Promise<void>((res) => { if (child.exitCode !== null) return res(); child.once('exit', () => res()); child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 4000); }) };
}
function req(ui: Ui, method: string, p: string, body?: unknown, header = true): Promise<R> {
  const headers: Record<string, string> = {};
  const payload = body === undefined ? undefined : JSON.stringify(body);
  if (payload !== undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET' && header) headers['x-control-ui'] = '1';
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: ui.port, method, path: p, headers }, (res) => {
      let t = ''; res.on('data', (d) => (t += d));
      res.on('end', () => { let b: any = {}; try { b = JSON.parse(t); } catch { /* not json */ } resolve({ status: res.statusCode ?? 0, body: b, text: t }); });
    });
    r.on('error', reject);
    if (payload !== undefined) r.write(payload);
    r.end();
  });
}

test('5. the HTTP routes: header needed, 400 without a workspace, the card, the history, 409 while a role runs', async () => {
  const stub = makeStub(4);
  const none = path.join(tmpdir('d7c3-http-none-'), 'nothing');
  const ui0 = await startUi(stub, { QA_WORKSPACE: none, QA_AUTH: 'subscription' });
  try {
    assert.equal((await req(ui0, 'POST', '/api/workspace/score', {}, false)).status, 403, 'the header is needed');
    const r = await req(ui0, 'POST', '/api/workspace/score', {});
    assert.equal(r.status, 400, r.text);
    assert.deepEqual((await req(ui0, 'GET', '/api/workspace/scores')).body, []);
  } finally { await ui0.stop(); }
  const { w } = newWs('baseline-clean');
  fill(w, perfect('baseline-clean'));
  const ui = await startUi(stub, { QA_WORKSPACE: w, QA_AUTH: 'subscription' });
  try {
    const r = await req(ui, 'POST', '/api/workspace/score', {});
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.score, 100);
    assert.equal(r.body.verdict, 'PASS');
    assert.ok(r.body.checks && typeof r.body.checks === 'object');
    const l = await req(ui, 'GET', '/api/workspace/scores');
    assert.equal(l.status, 200);
    assert.equal(l.body.length, 1);
    assert.equal(l.body[0].score, 100);
    const run = await req(ui, 'POST', '/api/workspace/run', { role: 'watcher' });
    assert.equal(run.status, 202, run.text);
    const busy = await req(ui, 'POST', '/api/workspace/score', {});
    assert.equal(busy.status, 409, busy.text);
    for (let i = 0; i < 60; i++) { const s = await req(ui, 'GET', `/api/workspace/run/${run.body.id}`); if (s.body.status && s.body.status !== 'running') break; await sleep(500); }
    assert.equal((await req(ui, 'POST', '/api/workspace/score', {})).status, 200, 'scoring works again after the run');
  } finally { await ui.stop(); }
});

// ---- 6. page and docs ----
test('6. the page has the score panel with literal test ids; docs, decisions, report and own tests exist', () => {
  const app = read(ROOT, 'control/ui/app.js');
  for (const id of ['ui-ws-score', 'ui-ws-score-run', 'ui-ws-score-result', 'ui-ws-score-history']) assert.ok(app.includes(`'${id}'`) || app.includes(`"${id}"`), `${id} literally in the page code`);
  assert.ok(/ui-ws-score-check-/.test(app), 'a per-check id');
  assert.ok(/\/api\/workspace\/score/.test(app));
  const guide = read(ROOT, 'docs/mock-project-guide.md');
  for (const s of ['workspace.ts score', 'QA_WORKSPACE_SCORES', 'EMPTY', '.scores']) assert.ok(guide.includes(s), `the guide must mention ${s}`);
  assert.ok(/Phase 7C-3/.test(read(ROOT, 'docs/mock-project-decisions.md')));
  const api = read(ROOT, 'control/README.md');
  assert.ok(/\/api\/workspace\/score/.test(api) && /\/api\/workspace\/scores/.test(api));
  assert.ok(fs.existsSync(path.join(ROOT, 'docs/mock-project-reports/phase-7c3.md')), 'the report');
  const dirs = ['control/test', 'scripts/test'];
  const files = dirs.flatMap((d) => fs.readdirSync(path.join(ROOT, d)).filter((f) => /workspace.*score|score.*workspace/i.test(f)).map((f) => path.join(d, f)));
  assert.ok(files.length >= 1, 'own test files with workspace and score in the name');
  const n = files.reduce((s, f) => s + [...read(ROOT, f).matchAll(/^\s*test\(/gm)].length, 0);
  assert.ok(n >= 6, `at least 6 own tests, found ${n}`);
  assert.ok(files.some((f) => /playwright/i.test(read(ROOT, f))), 'one own test drives the score panel with Playwright');
});
