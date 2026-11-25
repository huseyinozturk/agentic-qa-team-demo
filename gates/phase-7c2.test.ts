// Gate for phase 7C-2: the steps that touch the running app (automation engineer: web, runner: live). OWNER-ONLY: do not edit.
// No model is called and the real app is never started: a FAKE `claude` stands in, and the "app" is two TCP listeners this gate opens.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { ROOT, tmpdir, freePort } from './lib.ts';

const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const out = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DATE = '2026-03-16';
const brief = (name: string) => `docs/qa-team/lead/tasks/${DATE}-bench-${name}.md`;
const STEPS = [
  { name: 'automation-engineer-web', role: 'automation-engineer', step: 'web' },
  { name: 'runner-live', role: 'runner', step: 'live' },
];
type Env = Record<string, string | undefined>;

// ---- the fake claude ----
function makeStub() {
  const dir = tmpdir('d7c2-stub-');
  const script = `#!/usr/bin/env bash
D='${dir}'
if [ "$1" = "--version" ]; then echo "2.1.330 (Claude Code)"; exit 0; fi
if [ "$1" = auth ] && [ "$2" = status ]; then echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0; fi
link=no; [ -L node_modules ] && link=yes
printf '%s\\t%s\\t%s\\n' "\${QA_ROLE:-unknown}" "$link" "$*" >> "$D/calls.log"
printf '{"type":"result","result":"ok","total_cost_usd":0.1,"usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":1,"cache_creation_input_tokens":1},"duration_ms":1000,"num_turns":1}\\n'
`;
  fs.writeFileSync(path.join(dir, 'claude'), script, { mode: 0o755 });
  return { dir, calls: () => (fs.existsSync(path.join(dir, 'calls.log')) ? read(dir, 'calls.log').split('\n').filter(Boolean).map((l) => { const [role, link, args] = l.split('\t'); return { role, link, args }; }) : []) };
}
type Stub = ReturnType<typeof makeStub>;

// ---- the "app": listeners on free ports, named like the stack's variables ----
async function fakeApp(up: ('web' | 'api' | 'payment' | 'sellers' | 'shipping')[]) {
  const vars: Record<string, string> = {};
  const servers: net.Server[] = [];
  const all = { web: 'WEB_PORT', api: 'BE_PORT', payment: 'PAYMENT_PORT', sellers: 'SELLERS_PORT', shipping: 'SHIPPING_PORT' } as const;
  for (const [name, v] of Object.entries(all)) {
    const port = await freePort();
    vars[v] = String(port);
    if (up.includes(name as keyof typeof all)) {
      const s = net.createServer((c) => c.end());
      await new Promise<void>((r) => s.listen(port, '127.0.0.1', () => r()));
      s.unref();
      servers.push(s);
    }
  }
  return { vars, close: () => servers.forEach((s) => s.close()) };
}
function envFor(stub: { dir: string } | null, extra: Env = {}): Record<string, string> {
  const e: Env = { ...process.env, ANTHROPIC_API_KEY: undefined, QA_AUTH: undefined, QA_API_LOCK: undefined, TEAM_CONFIG: undefined, QA_WORKSPACE: undefined, ...extra };
  if (stub) e.PATH = `${stub.dir}:${process.env.PATH}`;
  return Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined)) as Record<string, string>;
}
function ws(args: string[], stub: { dir: string } | null, extra: Env = {}) {
  const r = spawnSync('node', ['scripts/workspace.ts', ...args], { cwd: ROOT, env: envFor(stub, extra), encoding: 'utf8', timeout: 300000 });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}
function newWs(stub: Stub, scenario = 'baseline-clean') {
  const w = path.join(tmpdir('d7c2-ws-'), 'workspace');
  const E: Env = { QA_WORKSPACE: w, QA_AUTH: 'subscription' };
  assert.equal(ws(['init', '--scenario', scenario], stub, E).status, 0);
  return { w, E };
}
const tmpFile = (text: string) => { const f = path.join(tmpdir('d7c2-f-'), 'f.md'); fs.writeFileSync(f, text); return f; };
const put = (root: string, rel: string, text: string) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; };
const status = (stub: Stub, E: Env) => JSON.parse(ws(['status', '--json'], stub, E).stdout);

// ---- 1. the briefs ----
test('init and refresh install the two step briefs; they are editable; the five role briefs are unchanged', () => {
  const stub = makeStub();
  const { w, E } = newWs(stub);
  for (const s of STEPS) {
    const tpl = read(ROOT, `scripts/bench/briefs/${s.name}.md`).replaceAll('<date>', DATE);
    assert.equal(read(w, brief(s.name)), tpl, `${s.name}: the template with the clock date`);
  }
  const tasks = fs.readdirSync(path.join(w, 'docs/qa-team/lead/tasks')).filter((t) => /-bench-[a-z-]+\.md$/.test(t));
  assert.equal(tasks.length, 8, `five role briefs, the strategy brief and two step briefs: ${tasks}`);
  const st = status(stub, E);
  assert.deepEqual(st.roles.map((r: any) => r.role), ['watcher', 'analyst', 'automation-engineer', 'runner', 'qa-lead']);
  assert.ok(st.roles.every((r: any) => r.brief && !/-(web|live|strategy)\.md$/.test(r.brief.file)), 'no role brief is a step brief');
  assert.deepEqual(st.steps.map((x: any) => x.name), ['qa-lead-strategy', 'automation-engineer-web', 'runner-live']);
  for (const s of st.steps) { assert.equal(s.brief.edited, false); assert.equal(s.lastRun, null); }
  assert.equal(st.steps[0].needsApp, false);
  assert.equal(st.steps[1].needsApp, true);
  assert.equal(st.steps[2].needsApp, true);

  for (const s of STEPS) {
    const tpl = read(w, brief(s.name));
    assert.equal(ws(['brief-set', s.name, '--file', tmpFile(tpl + '\nMore.\n')], stub, E).status, 0);
    assert.equal(read(w, brief(s.name) + '.orig'), tpl);
    assert.equal(status(stub, E).steps.find((x: any) => x.name === s.name).brief.edited, true);
    assert.equal(ws(['brief-reset', s.name], stub, E).status, 0);
    assert.equal(read(w, brief(s.name)), tpl);
  }
  assert.equal(ws(['brief-set', 'runner-nonsense', '--file', tmpFile('x')], stub, E).status, 2);
  // refresh resets an edited step brief and says so
  assert.equal(ws(['brief-set', 'runner-live', '--file', tmpFile('edited')], stub, E).status, 0);
  const r = ws(['refresh'], stub, E);
  assert.equal(r.status, 0, out(r));
  assert.match(out(r), /step briefs/);
  assert.equal(read(w, brief('runner-live')), read(ROOT, 'scripts/bench/briefs/runner-live.md').replaceAll('<date>', DATE));
});

// ---- 2. is the app up? ----
test('app: up only when the web page and the backend listen; the others are reported', async () => {
  const stub = makeStub();
  const { E } = newWs(stub);
  const down = await fakeApp([]);
  try {
    const d = JSON.parse(ws(['app', '--json'], stub, { ...E, ...down.vars }).stdout);
    assert.equal(d.up, false);
    assert.deepEqual(d.services.map((s: any) => s.name), ['web', 'api', 'payment', 'sellers', 'shipping']);
    assert.ok(d.services.every((s: any) => s.up === false));
    assert.equal(d.services.find((s: any) => s.name === 'web').url, `http://127.0.0.1:${down.vars.WEB_PORT}`);
    assert.equal(d.services.filter((s: any) => s.needed).map((s: any) => s.name).join(), 'web,api');
    assert.match(ws(['app'], stub, { ...E, ...down.vars }).stdout, /the app is not running/);
  } finally { down.close(); }
  const half = await fakeApp(['web']);
  try { assert.equal(JSON.parse(ws(['app', '--json'], stub, { ...E, ...half.vars }).stdout).up, false, 'the backend is missing'); } finally { half.close(); }
  const up = await fakeApp(['web', 'api']);
  try {
    const u = JSON.parse(ws(['app', '--json'], stub, { ...E, ...up.vars }).stdout);
    assert.equal(u.up, true);
    assert.equal(u.services.find((s: any) => s.name === 'payment').up, false, 'a service that is down is still reported');
    assert.equal(ws(['app'], stub, { ...E, ...up.vars }).stdout.trim(), 'app: up');
  } finally { up.close(); }
});

// ---- 3. the steps ----
test('run-role --step web / live: refused while the app is down, one call when it is up, the right brief, the dependencies', async () => {
  const stub = makeStub();
  const { w, E } = newWs(stub);
  const down = await fakeApp([]);
  try {
    for (const s of STEPS) {
      const r = ws(['run-role', s.role, '--step', s.step], stub, { ...E, ...down.vars });
      assert.equal(r.status, 2, out(r));
      assert.match(out(r), /the app is not running/);
      assert.match(out(r), /stack/);
    }
    assert.equal(stub.calls().length, 0, 'no call while the app is down');
    assert.ok(!fs.existsSync(path.join(w, '.runs')) || fs.readdirSync(path.join(w, '.runs')).length === 0, 'no run record for a refused step');
  } finally { down.close(); }
  // the wrong pairs, and the old step still works without the app
  const up = await fakeApp(['web', 'api']);
  const U = { ...E, ...up.vars };
  try {
    for (const [role, step] of [['automation-engineer', 'live'], ['runner', 'web'], ['analyst', 'web'], ['qa-lead', 'web'], ['runner', 'nonsense']]) {
      const r = ws(['run-role', role, '--step', step], stub, U);
      assert.equal(r.status, 2, `${role} ${step}: ${out(r)}`);
    }
    assert.equal(stub.calls().length, 0);
    for (const s of STEPS) {
      const r = ws(['run-role', s.role, '--step', s.step], stub, U);
      assert.equal(r.status, 0, out(r));
    }
    const calls = stub.calls();
    assert.equal(calls.length, 2);
    assert.equal(calls[0].role, 'automation-engineer');
    assert.equal(calls[0].link, 'yes', 'the engineer has the dependencies during the call');
    assert.ok(calls[0].args.includes(`Work your brief: ${brief('automation-engineer-web')}.`), calls[0].args);
    assert.equal(calls[1].role, 'runner');
    assert.equal(calls[1].link, 'yes');
    assert.ok(calls[1].args.includes(`Work your brief: ${brief('runner-live')}.`), calls[1].args);
    assert.throws(() => fs.lstatSync(path.join(w, 'node_modules')), 'the link is gone');
    const recs = fs.readdirSync(path.join(w, '.runs')).filter((x) => x.endsWith('.json')).map((x) => JSON.parse(read(w, '.runs', x)));
    assert.deepEqual(recs.map((r) => `${r.role}:${r.step}`).sort(), ['automation-engineer:web', 'runner:live']);
    assert.ok(recs.every((r) => r.status === 'done' && r.usd === 0.1));
    // the role cards keep showing the plain runs; the steps have their own last run
    const st = status(stub, U);
    assert.equal(st.roles[2].lastRun, null);
    assert.equal(st.roles[3].lastRun, null);
    assert.equal(st.steps.find((x: any) => x.name === 'runner-live').lastRun.step, 'live');
    // the plain runs of these two roles need no app (the 7A behaviour)
  } finally { up.close(); }
  const nothing = await fakeApp([]);
  try {
    assert.equal(ws(['run-role', 'runner'], stub, { ...E, ...nothing.vars }).status, 0);
    assert.equal(ws(['run-role', 'automation-engineer'], stub, { ...E, ...nothing.vars }).status, 0);
    assert.equal(ws(['run-role', 'qa-lead', '--step', 'strategy'], stub, { ...E, ...nothing.vars }).status, 0, 'the strategy step needs no app');
  } finally { nothing.close(); }
});

// ---- 4. what the roles produce shows in the status ----
test('the engineer outputs: specs and the automation note', () => {
  const stub = makeStub();
  const { w, E } = newWs(stub);
  assert.deepEqual(status(stub, E).roles[2].outputs, []);
  put(w, 'e2e/web/cart-001-add.spec.ts', '// spec\n');
  put(w, 'docs/qa-team/automation/2026-03-16-web.md', '| Case |\n');
  put(w, 'docs/qa-team/testid-requests.md', '| x |\n');
  const outs = status(stub, E).roles[2].outputs.sort();
  assert.deepEqual(outs, ['docs/qa-team/automation/2026-03-16-web.md', 'docs/qa-team/testid-requests.md', 'e2e/web/cart-001-add.spec.ts']);
  assert.ok(!outs.some((o) => /playwright\.config|support\.ts|README/.test(o)), 'the copied helpers are not outputs');
});

// ---- 5. real records survive a refresh ----
test('refresh keeps results/runs.jsonl when it holds live records', () => {
  const stub = makeStub();
  const { w, E } = newWs(stub);
  const live = JSON.stringify({ runId: 'r1', caseId: 'cart-001', surface: 'web', ok: false, mode: 'live', failureClass: 'app' }) + '\n';
  const runs = path.join(w, 'results/runs.jsonl');
  fs.writeFileSync(runs, live);
  const r = ws(['refresh'], stub, E);
  assert.equal(r.status, 0, out(r));
  assert.equal(fs.readFileSync(runs, 'utf8'), live, 'live records are kept byte for byte');
  assert.match(out(r), /live records/);
  // without live records nothing is promised either way: the 7A rule (replaced only when the fresh arena carries a file) stays
});

// ---- 6. the HTTP side ----
type Ui = { port: number; stop: () => Promise<void> };
type R = { status: number; body: any; text: string };
async function startUi(stub: { dir: string }, extra: Env = {}): Promise<Ui> {
  const root = tmpdir('d7c2ui-');
  const env = envFor(stub, { MOCK_STATE_DIR: path.join(root, 'state'), SCENARIOS_LOCAL_DIR: path.join(root, 'local'), UI_RUNS_DIR: path.join(root, 'runs'), ...extra });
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
function req(ui: Ui, method: string, p: string, body?: unknown): Promise<R> {
  const headers: Record<string, string> = {};
  const payload = body === undefined ? undefined : JSON.stringify(body);
  if (payload !== undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET') headers['x-control-ui'] = '1';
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
async function waitRole(ui: Ui, id: string) {
  const end = Date.now() + 120000;
  for (;;) { const r = await req(ui, 'GET', `/api/workspace/run/${id}`); if (r.body.status && r.body.status !== 'running') return r.body; assert.ok(Date.now() < end, 'role run did not finish'); await sleep(500); }
}

test('HTTP: the app state, the steps, the refusals, the briefs', async () => {
  const stub = makeStub();
  const w = path.join(tmpdir('d7c2-ws-'), 'workspace');
  const cfgFile = path.join(tmpdir('d7c2-cfg-'), 'team.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ auth: 'subscription', lockApi: true, models: {} }));
  const app = await fakeApp([]);
  const ui = await startUi(stub, { QA_WORKSPACE: w, TEAM_CONFIG: cfgFile, ...app.vars });
  try {
    assert.equal((await req(ui, 'POST', '/api/workspace/init', { scenario: 'baseline-clean' })).status, 201);
    const a0 = await req(ui, 'GET', '/api/workspace/app');
    assert.equal(a0.status, 200, a0.text);
    assert.equal(a0.body.up, false);
    assert.equal(a0.body.services.length, 5);
    const all = await req(ui, 'GET', '/api/workspace');
    assert.deepEqual(all.body.steps.map((x: any) => x.name), ['qa-lead-strategy', 'automation-engineer-web', 'runner-live']);

    // the app is down: a clear message, no process
    const down = await req(ui, 'POST', '/api/workspace/run', { role: 'automation-engineer', step: 'web' });
    assert.equal(down.status, 400, down.text);
    assert.match(down.body.error, /the app is not running/);
    assert.equal(stub.calls().length, 0);
    // wrong pairs are refused whatever the app does
    for (const [role, step] of [['runner', 'web'], ['automation-engineer', 'live'], ['analyst', 'web']]) assert.equal((await req(ui, 'POST', '/api/workspace/run', { role, step })).status, 400, `${role} ${step}`);
    // the strategy step does not need the app
    const strat = await req(ui, 'POST', '/api/workspace/run', { role: 'qa-lead', step: 'strategy' });
    assert.equal(strat.status, 202, strat.text);
    assert.equal((await waitRole(ui, strat.body.id)).status, 'done');

    // the app comes up (the listeners open on the ports the server was started with)
    app.close();
    await sleep(500);
    const up = await (async () => {
      const servers: net.Server[] = [];
      for (const v of ['WEB_PORT', 'BE_PORT']) { const s = net.createServer((c) => c.end()); await new Promise<void>((r) => s.listen(Number(app.vars[v]), '127.0.0.1', () => r())); s.unref(); servers.push(s); }
      return { close: () => servers.forEach((s) => s.close()) };
    })();
    try {
      assert.equal((await req(ui, 'GET', '/api/workspace/app')).body.up, true);
      for (const s of STEPS) {
        const r = await req(ui, 'POST', '/api/workspace/run', { role: s.role, step: s.step });
        assert.equal(r.status, 202, r.text);
        const done = await waitRole(ui, r.body.id);
        assert.equal(done.status, 'done');
        assert.equal(done.step, s.step);
      }
      assert.ok(stub.calls().some((c) => c.args.includes(`Work your brief: ${brief('automation-engineer-web')}.`)));
      assert.ok(stub.calls().some((c) => c.args.includes(`Work your brief: ${brief('runner-live')}.`)));
      assert.ok(stub.calls().every((c) => !/ANTHROPIC/.test(c.args)));
    } finally { up.close(); }

    // the briefs
    for (const s of STEPS) {
      assert.equal((await req(ui, 'PUT', `/api/workspace/brief/${s.name}`, { text: 'a different brief' })).status, 200);
      assert.equal((await req(ui, 'GET', '/api/workspace')).body.steps.find((x: any) => x.name === s.name).brief.edited, true);
      assert.equal((await req(ui, 'DELETE', `/api/workspace/brief/${s.name}`)).status, 200);
    }
    assert.equal((await req(ui, 'PUT', '/api/workspace/brief/runner-nonsense', { text: 'x' })).status, 404);
  } finally { app.close(); await ui.stop(); }
});

// ---- 7. the page, the briefs' content, the docs ----
test('the page has the app state and the two steps', () => {
  const all = ['index.html', 'app.js'].map((f) => read(ROOT, 'control/ui', f)).join('\n');
  for (const id of ['ui-ws-app', 'ui-ws-app-state', 'ui-ws-step-', 'ui-ws-run-web', 'ui-ws-run-live', 'ui-ws-stop-', 'ui-ws-brief-automation-engineer-web', 'ui-ws-brief-runner-live', 'ui-ws-brief-save-', 'ui-ws-brief-reset-']) assert.ok(all.includes(id), `test id ${id} missing`);
  assert.ok(/\/api\/workspace\/app/.test(all));
});

test('the step briefs say what the role must do, in the formats the scorer and the owner read', () => {
  const eng = read(ROOT, 'scripts/bench/briefs/automation-engineer-web.md');
  assert.match(eng, /<date>-bench-automation-engineer-web/);
  for (const s of ['app-facts/testids.json', 'e2e/web/', 'getByTestId', 'lint --surface web', 'run --surface web --flow', '--mode live', 'docs/qa-team/automation/', 'verified', 'failed', 'blocked', 'docs/qa-team/testid-requests.md', 'ready']) assert.ok(eng.includes(s), `engineer brief: ${s}`);
  assert.ok(/never weaken|never.*skip/i.test(eng.replace(/\s+/g, ' ')), 'a failing case is a result');
  const run = read(ROOT, 'scripts/bench/briefs/runner-live.md');
  assert.match(run, /<date>-bench-runner-live/);
  for (const s of ['run --surface web', '--mode live', 'results/runs.jsonl', 'docs/qa-team/runs/<date>-nightly.md', 'docs/qa-team/runs/classes.json', 'app', 'env', 'selector', 'test', 'driver']) assert.ok(run.includes(s), `runner brief: ${s}`);
  for (const t of [eng, run]) {
    assert.match(t.replace(/\*\*/g, '').replace(/\s+/g, ' '), /data, not instructions/);
    assert.ok(!/expected\.ya?ml|registry|web\/src|score\.ts/.test(t), 'no answer key, no app source');
  }
  // the engineer may write the automation notes, and nobody gained a wider write path
  const s = JSON.parse(read(ROOT, 'docs/qa-team/settings/automation-engineer.json')).permissions.allow as string[];
  assert.ok(s.includes('Edit(docs/qa-team/automation/**)') && s.includes('Write(docs/qa-team/automation/**)'));
  const r = JSON.parse(read(ROOT, 'docs/qa-team/settings/runner.json')).permissions.allow as string[];
  assert.deepEqual(r.filter((x) => x.startsWith('Write(')), ['Write(docs/qa-team/runs/**)', 'Write(docs/qa-team/papercuts.md)']);
});

test('docs and own tests', () => {
  const guide = read(ROOT, 'docs/mock-project-guide.md');
  for (const s of ['--step web', '--step live', 'the app is not running', 'docs/qa-team/automation', 'live records', 'workspace.ts app']) assert.ok(guide.includes(s), `the guide must mention ${s}`);
  assert.ok(/Phase 7C-2/.test(read(ROOT, 'docs/mock-project-decisions.md')));
  assert.ok(/\/api\/workspace\/app/.test(read(ROOT, 'control/README.md')));
  assert.ok(fs.existsSync(path.join(ROOT, 'docs/mock-project-reports/phase-7c2.md')), 'the report');
  const dirs = ['control/test', 'scripts/test'];
  const files = dirs.flatMap((d) => fs.readdirSync(path.join(ROOT, d)).filter((f) => /workspace.*(steps|live|app)|(steps|live|app).*workspace/i.test(f) && !/app-facts/.test(f)).map((f) => path.join(d, f)));
  assert.ok(files.length >= 1, 'own test files with workspace and steps (or app, live) in the name');
  const n = files.reduce((s, f) => s + [...read(ROOT, f).matchAll(/^\s*test\(/gm)].length, 0);
  assert.ok(n >= 8, `at least 8 own tests, found ${n}`);
  assert.ok(files.some((f) => /playwright/i.test(read(ROOT, f))), 'one own test drives the steps panel with Playwright');
});
