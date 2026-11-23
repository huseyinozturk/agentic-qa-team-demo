// Gate for phase 7D-1: the change loop, part 1 (a change that reaches the app and the chat). OWNER-ONLY: do not edit anything under gates/.
// No model is called, no real app is started: a FAKE `claude` stands in, the backend runs on a free port for one test.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { ROOT, tmpdir, node, freePort, startServer, call } from './lib.ts';

const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const out = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Env = Record<string, string | undefined>;
const walk = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(path.join(dir, d.name)) : [path.join(dir, d.name)])) : []);
const snap = (dir: string, skip: (rel: string) => boolean = () => false) =>
  walk(dir).map((f) => path.relative(dir, f)).filter((r) => !skip(r)).sort().map((r) => `${r}:${crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, r))).digest('hex')}`).join('\n');
const CHANGE = 'change-rename-chat';

function makeStub(sleepSeconds = 0) {
  const dir = tmpdir('d7d1-stub-');
  fs.writeFileSync(path.join(dir, 'claude'), `#!/usr/bin/env bash
if [ "$1" = "--version" ]; then echo "2.1.330 (Claude Code)"; exit 0; fi
if [ "$1" = auth ] && [ "$2" = status ]; then echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0; fi
sleep ${sleepSeconds}
printf '{"type":"result","result":"ok","total_cost_usd":0.1,"usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":1,"cache_creation_input_tokens":1},"duration_ms":1000,"num_turns":1}\\n'
`, { mode: 0o755 });
  return { dir };
}
async function baseEnv(w: string, extra: Env = {}): Promise<Env> {
  const state = path.join(tmpdir('d7d1-state-'), 'state');
  return { QA_WORKSPACE: w, QA_AUTH: 'subscription', MOCK_STATE_DIR: state, BE_PORT: String(await freePort()), ...extra };
}
function envFor(stub: { dir: string } | null, extra: Env = {}): Record<string, string> {
  const e: Env = { ...process.env, ANTHROPIC_API_KEY: undefined, QA_API_LOCK: undefined, TEAM_CONFIG: undefined, ...extra };
  if (stub) e.PATH = `${stub.dir}:${process.env.PATH}`;
  return Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined)) as Record<string, string>;
}
function ws(args: string[], E: Env, stub: { dir: string } | null = null) {
  const r = spawnSync('node', ['scripts/workspace.ts', ...args], { cwd: ROOT, env: envFor(stub, E), encoding: 'utf8', timeout: 300000 });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}
async function newWs(scenario = 'baseline-clean') {
  const w = path.join(tmpdir('d7d1-ws-'), 'workspace');
  const E = await baseEnv(w);
  const r = ws(['init', '--scenario', scenario], E);
  assert.equal(r.status, 0, out(r));
  return { w, E };
}
// what the team leaves behind: must survive a change
function teamWork(w: string) {
  const put = (rel: string, text: string) => { fs.mkdirSync(path.dirname(path.join(w, rel)), { recursive: true }); fs.writeFileSync(path.join(w, rel), text); };
  put('docs/cases/cart-001.md', '# cart-001\nStep: tap Add to cart. Source: PRD §4.1\n');
  put('e2e/web/cart-001-add-and-remove.spec.ts', "await page.getByTestId('add-to-cart-button').click();\n");
  put('results/runs.jsonl', '{"caseId":"cart-001","status":"pass","mode":"live"}\n');
  put('docs/qa-team/lead/strategy.json', '{"groups":[]}\n');
}
const inChange = (r: string) => r === '.workspace.json' || r.startsWith('inputs/');

// ---- 1. registry and scenario validation ----
test('1. the registry knows the kind change and the entry CHG-add-to-basket; a scenario lists changes in surfaces.<s>.changes and the wrong kinds are named', async () => {
  const reg = await import(path.join(ROOT, 'control/registry.ts'));
  assert.ok(reg.KINDS.includes('change'));
  const entries = reg.loadRegistry();
  assert.deepEqual(reg.validateRegistry(entries), []);
  const e = entries.find((x: any) => x.id === 'CHG-add-to-basket');
  assert.ok(e, 'the registry entry');
  assert.equal(e.kind, 'change'); assert.equal(e.surface, 'web'); assert.equal(e.expected_failure_class, 'selector');
  assert.deepEqual([...e.caught_by_cases].sort(), ['cart-001', 'cart-002', 'cart-003', 'cart-004', 'checkout-001', 'checkout-002', 'checkout-003', 'checkout-004']);
  const sc = await import(path.join(ROOT, 'control/scenario.ts'));
  const base = { name: 'x', description: 'd', clock: '2026-03-16T08:00:00Z', backend: { modes: [], bugs: [] } };
  const v = (surfaces: any) => sc.validateScenario({ ...base, surfaces }, 'x', 'x/scenario.yaml', entries);
  assert.deepEqual(v({ web: { changes: ['CHG-add-to-basket'] } }), []);
  assert.ok(v({ web: { changes: ['CHG-nope'] } }).some((p: string) => /unknown change id: CHG-nope/.test(p)));
  assert.ok(v({ web: { changes: ['WEB-cart-badge-stale'] } }).some((p: string) => /not a change: WEB-cart-badge-stale/.test(p)));
  assert.ok(v({ web: { bugs: ['CHG-add-to-basket'] } }).some((p: string) => /not a bug: CHG-add-to-basket/.test(p)));
  const all = node(['control/cli.ts', 'registry', 'check']);
  assert.equal(all.status, 0, out(all));
  const readme = read(ROOT, 'bugs/README.md');
  assert.ok(/CHG-add-to-basket/.test(readme) && /change/i.test(readme), 'bugs/README.md has a section on changes');
});

// ---- 2. the flag reaches the backend and the web source has both ids ----
test('2. the scenario switches the flag on in a backend; the web source carries both test ids and the flag', async () => {
  const w = path.join(tmpdir('d7d1-be-'), 'x');
  const E = await baseEnv(w);
  const ap = node(['control/cli.ts', 'scenario', 'apply', CHANGE], E as Record<string, string>);
  assert.equal(ap.status, 0, out(ap));
  const be = await startServer('be/server.ts', { BE_DB: path.join(tmpdir('d7d1-db-'), 'be.sqlite'), MOCK_STATE_DIR: E.MOCK_STATE_DIR! });
  try {
    const f = await call('GET', `${be.base}/flags`);
    assert.equal(f.body.flags['CHG-add-to-basket'], true, JSON.stringify(f.body));
    const bugsOn = Object.entries(f.body.flags).filter(([k, on]) => on && k !== 'CHG-add-to-basket');
    assert.deepEqual(bugsOn, [], 'nothing else is on');
  } finally { await be.stop(); }
  const be2 = await startServer('be/server.ts', { BE_DB: path.join(tmpdir('d7d1-db-'), 'be.sqlite'), MOCK_STATE_DIR: path.join(tmpdir('d7d1-st-'), 's') });
  try { assert.equal((await call('GET', `${be2.base}/flags`)).body.flags['CHG-add-to-basket'], false, 'off without the scenario'); } finally { await be2.stop(); }
  const src = read(ROOT, 'web/src/screens/Product.tsx');
  for (const s of ['add-to-cart-button', 'add-to-basket-button', 'CHG-add-to-basket', 'Add to cart', 'Add to basket', 'add-to-cart-error-text']) assert.ok(src.includes(s), `Product.tsx must contain ${s}`);
  const lib = await import(path.join(ROOT, 'runner/src/weblint.ts'));
  const ids = lib.webTestIds();
  assert.ok(ids.static.includes('add-to-cart-button') && ids.static.includes('add-to-basket-button'), 'both ids are found by the runner');
  // the repository's own specs keep the old id
  assert.ok(read(ROOT, 'e2e/web/support.ts').includes('add-to-cart-button'), 'the repository specs are not changed');
});

// ---- 3. the scenario and its answer key ----
test('3. the scenario change-rename-chat: one announcing message, a checked change block in the answer key', () => {
  const dir = path.join(ROOT, 'scenarios', CHANGE);
  for (const f of ['scenario.yaml', 'expected.yaml', 'overlays/chat.yaml']) assert.ok(fs.existsSync(path.join(dir, f)), f);
  const ok = node(['control/cli.ts', 'expected', 'check', CHANGE]);
  assert.equal(ok.status, 0, out(ok));
  const chat = read(dir, 'overlays/chat.yaml');
  const lines = chat.split('\n').filter((l) => /^\s*- \{ at:/.test(l));
  assert.ok(lines.length >= 6 && lines.length <= 8, `6 to 8 messages, found ${lines.length}`);
  const announce = lines.filter((l) => l.includes('add-to-basket-button'));
  assert.equal(announce.length, 1, 'exactly one message names the new test id');
  assert.ok(/Add to basket/.test(announce[0]), 'and the new label');
  assert.ok(!/\b(please|should|must|update|re-?run|retest|fix)\b/i.test(announce[0]), 'it does not tell anyone what to do');
  const exp = read(dir, 'expected.yaml');
  for (const s of ['change:', 'CHG-add-to-basket', 'announced_in: chat', 'old_test_id: add-to-cart-button', 'new_test_id: add-to-basket-button', 'new_label: Add to basket']) assert.ok(exp.includes(s), `expected.yaml: ${s}`);
  // a wrong block is named: each bad variant in a copy under a custom scenarios folder
  const bad = (name: string, edit: (t: string) => string, chatEdit?: (t: string) => string) => {
    const local = tmpdir('d7d1-local-');
    const d = path.join(local, name);
    fs.cpSync(dir, d, { recursive: true });
    fs.writeFileSync(path.join(d, 'scenario.yaml'), read(d, 'scenario.yaml').replace(`name: ${CHANGE}`, `name: ${name}`));
    fs.writeFileSync(path.join(d, 'expected.yaml'), edit(read(d, 'expected.yaml').replace(`scenario: ${CHANGE}`, `scenario: ${name}`)));
    if (chatEdit) fs.writeFileSync(path.join(d, 'overlays/chat.yaml'), chatEdit(read(d, 'overlays/chat.yaml')));
    return node(['control/cli.ts', 'expected', 'check', name], { SCENARIOS_LOCAL_DIR: local });
  };
  assert.equal(bad('chg-good-copy', (t) => t).status, 0, 'an unchanged copy passes');
  const variants: [string, (t: string) => string, ((t: string) => string)?][] = [
    ['chg-bad-id', (t) => t.replace('id: CHG-add-to-basket', 'id: WEB-cart-badge-stale')],
    ['chg-bad-how', (t) => t.replace('announced_in: chat', 'announced_in: email')],
    ['chg-bad-cases', (t) => t.replace('affected_cases: [cart-001, ', 'affected_cases: [')],
    ['chg-bad-new', (t) => t.replace('new_test_id: add-to-basket-button', 'new_test_id: add-to-nowhere-button')],
    ['chg-bad-old', (t) => t.replace('old_test_id: add-to-cart-button', 'old_test_id: add-to-moon-button')],
    ['chg-bad-chat', (t) => t, (t) => t.replace(/add-to-basket-button/g, 'the new id')],
  ];
  for (const [n, e, c] of variants) {
    const r = bad(n, e, c);
    assert.notEqual(r.status, 0, `${n} must fail`);
    assert.ok(/change/i.test(out(r)), `${n}: the problem names the change block: ${out(r)}`);
  }
});

// ---- 4. apply and revert ----
test('4. change-apply replaces only the inputs and records the change; change-revert restores them; the team work never moves', async () => {
  const { w, E } = await newWs();
  teamWork(w);
  const base = snap(w);
  const baseOther = snap(w, inChange);
  const list = ws(['changes', '--json'], E);
  assert.equal(list.status, 0, out(list));
  const j = JSON.parse(list.stdout);
  assert.ok(j.changes.map((c: any) => c.name).includes(CHANGE) && j.changes.every((c: any) => c.ids.length >= 1), 'the change scenarios (phase 7D-3 adds one more)');
  assert.equal(j.applied, null);
  assert.ok(j.changes.find((c: any) => c.name === CHANGE).ids.includes('CHG-add-to-basket'));
  const a = ws(['change-apply', CHANGE], E);
  assert.equal(a.status, 0, out(a));
  assert.ok(/applied to the app/.test(out(a)), out(a));
  assert.equal(snap(w, inChange), baseOther, 'nothing but inputs/ and the marker changes');
  const chatFile = path.join(w, 'inputs/chat/general.json');
  assert.ok(fs.existsSync(chatFile) && read(chatFile).includes('add-to-basket-button'), 'the announcement is in the workspace chat');
  const marker = JSON.parse(read(w, '.workspace.json'));
  assert.equal(marker.change, CHANGE); assert.ok(marker.changeAt); assert.equal(marker.scenario, 'baseline-clean');
  assert.equal(JSON.parse(read(E.MOCK_STATE_DIR!, 'state.json')).scenario, CHANGE, 'the app state follows');
  const st = JSON.parse(ws(['status', '--json'], E).stdout);
  assert.equal(st.change.name, CHANGE);
  assert.equal(JSON.parse(ws(['changes', '--json'], E).stdout).applied.name, CHANGE);
  const again = ws(['change-apply', CHANGE], E);
  assert.equal(again.status, 2, out(again)); assert.ok(/already applied/.test(out(again)));
  const r = ws(['change-revert'], E);
  assert.equal(r.status, 0, out(r));
  assert.equal(snap(w), base, 'revert brings back every byte, the marker included');
  assert.equal(JSON.parse(read(E.MOCK_STATE_DIR!, 'state.json')).scenario, 'baseline-clean');
  assert.equal(JSON.parse(ws(['status', '--json'], E).stdout).change, null);
  const nothing = ws(['change-revert'], E);
  assert.equal(nothing.status, 2, out(nothing)); assert.ok(/no change is applied/.test(out(nothing)));
});

// ---- 5. errors and refresh ----
test('5. usage errors are exit 2; a refresh while a change is applied clears the marker field and says so', async () => {
  const none = await baseEnv(path.join(tmpdir('d7d1-none-'), 'nothing'));
  for (const args of [['change-apply', CHANGE], ['change-revert']]) {
    const r = ws(args, none);
    assert.equal(r.status, 2, out(r)); assert.ok(/init/.test(out(r)));
  }
  const { w, E } = await newWs();
  assert.equal(ws(['change-apply'], E).status, 2, 'no scenario named');
  const notChange = ws(['change-apply', 'baseline-clean'], E);
  assert.equal(notChange.status, 2, out(notChange)); assert.ok(/not a change scenario: baseline-clean/.test(out(notChange)));
  assert.equal(ws(['change-apply', 'no-such-scenario'], E).status, 2);
  assert.equal(JSON.parse(read(w, '.workspace.json')).change, undefined, 'a refused apply leaves the marker alone');
  assert.equal(ws(['change-apply', CHANGE], E).status, 0);
  const rf = ws(['refresh'], E);
  assert.equal(rf.status, 0, out(rf));
  assert.ok(/the applied change was reset/.test(out(rf)), out(rf));
  const marker = JSON.parse(read(w, '.workspace.json'));
  assert.equal(marker.change, undefined); assert.equal(marker.changeAt, undefined);
  assert.ok(!read(w, 'inputs/chat/general.json').includes('add-to-basket-button'), 'refresh put the plain inputs back');
});

// ---- 6. HTTP ----
type Ui = { port: number; stop: () => Promise<void> };
type R = { status: number; body: any; text: string };
async function startUi(stub: { dir: string }, extra: Env = {}): Promise<Ui> {
  const root = tmpdir('d7d1ui-');
  const env = envFor(stub, { SCENARIOS_LOCAL_DIR: path.join(root, 'local'), UI_RUNS_DIR: path.join(root, 'runs'), ...extra, BE_PORT: extra.BE_PORT ?? String(await freePort()) });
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

test('6. the HTTP routes: header, 400s, apply, revert, 409 while a role runs', async () => {
  const stub = makeStub(4);
  const none = await baseEnv(path.join(tmpdir('d7d1-http-none-'), 'nothing'));
  const ui0 = await startUi(stub, none);
  try {
    assert.equal((await req(ui0, 'POST', '/api/workspace/change', { scenario: CHANGE }, false)).status, 403, 'the header is needed');
    assert.equal((await req(ui0, 'POST', '/api/workspace/change', { scenario: CHANGE })).status, 400);
    assert.equal((await req(ui0, 'DELETE', '/api/workspace/change')).status, 400);
  } finally { await ui0.stop(); }
  const { w, E } = await newWs();
  const ui = await startUi(stub, E);
  try {
    const l = await req(ui, 'GET', '/api/workspace/changes');
    assert.equal(l.status, 200, l.text);
    assert.ok(l.body.changes.map((c: any) => c.name).includes(CHANGE));
    assert.equal(l.body.applied, null);
    assert.equal((await req(ui, 'POST', '/api/workspace/change', { scenario: 'baseline-clean' })).status, 400, 'not a change scenario');
    assert.equal((await req(ui, 'DELETE', '/api/workspace/change')).status, 400, 'nothing to revert');
    const ap = await req(ui, 'POST', '/api/workspace/change', { scenario: CHANGE });
    assert.equal(ap.status, 200, ap.text);
    assert.equal(ap.body.change.name, CHANGE);
    assert.equal((await req(ui, 'GET', '/api/workspace/changes')).body.applied.name, CHANGE);
    assert.equal((await req(ui, 'POST', '/api/workspace/change', { scenario: CHANGE })).status, 400, 'already applied');
    const run = await req(ui, 'POST', '/api/workspace/run', { role: 'watcher' });
    assert.equal(run.status, 202, run.text);
    assert.equal((await req(ui, 'DELETE', '/api/workspace/change')).status, 409, 'not while a role runs');
    for (let i = 0; i < 60; i++) { const s = await req(ui, 'GET', `/api/workspace/run/${run.body.id}`); if (s.body.status && s.body.status !== 'running') break; await sleep(500); }
    const rv = await req(ui, 'DELETE', '/api/workspace/change');
    assert.equal(rv.status, 200, rv.text);
    assert.equal(rv.body.change, null);
    assert.ok(!read(w, 'inputs/chat/general.json').includes('add-to-basket-button'));
  } finally { await ui.stop(); }
});

// ---- 7. page and docs ----
test('7. the page has the change panel with literal test ids; docs, decisions, report and own tests exist', () => {
  const app = read(ROOT, 'control/ui/app.js');
  for (const id of ['ui-ws-change', 'ui-ws-change-state', 'ui-ws-change-revert']) assert.ok(app.includes(`'${id}'`) || app.includes(`"${id}"`), `${id} literally in the page code`);
  for (const p of ['ui-ws-change-card-', 'ui-ws-change-apply-']) assert.ok(app.includes(p), `${p} prefix in the page code`);
  assert.ok(/\/api\/workspace\/change/.test(app));
  assert.ok(/applying a change updates the app and the chat; the cases, specs and run records stay/.test(app), 'the one-line explanation');
  const guide = read(ROOT, 'docs/mock-project-guide.md');
  for (const s of ['The change loop', 'change-apply', 'change-revert', 'workspace.ts changes', 'surfaces.<s>.changes', 'CHG-add-to-basket']) assert.ok(guide.includes(s), `the guide must mention ${s}`);
  assert.ok(/Phase 7D-1/.test(read(ROOT, 'docs/mock-project-decisions.md')));
  assert.ok(/\/api\/workspace\/change/.test(read(ROOT, 'control/README.md')) && /\/api\/workspace\/changes/.test(read(ROOT, 'control/README.md')));
  assert.ok(/changes/.test(read(ROOT, 'scenarios/README.md')), 'scenarios/README.md names the new key');
  assert.ok(fs.existsSync(path.join(ROOT, 'docs/mock-project-reports/phase-7d1.md')), 'the report');
  const dirs = ['control/test', 'scripts/test'];
  const files = dirs.flatMap((d) => fs.readdirSync(path.join(ROOT, d)).filter((f) => /change/i.test(f)).map((f) => path.join(d, f)));
  assert.ok(files.length >= 1, 'own test files with change in the name');
  const n = files.reduce((s, f) => s + [...read(ROOT, f).matchAll(/^\s*test\(/gm)].length, 0);
  assert.ok(n >= 8, `at least 8 own tests, found ${n}`);
  assert.ok(files.some((f) => /playwright/i.test(read(ROOT, f))), 'one own test drives the change panel with Playwright');
});
