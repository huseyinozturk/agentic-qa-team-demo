// Gate for phase 7B-2: the lead's strategy step in the workspace and the owner's decision. OWNER-ONLY: do not edit.
// A FAKE `claude` (written by this gate) is first on the PATH of every call; no model is ever called.
// Every test works in a temporary workspace outside the repository (QA_WORKSPACE).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { ROOT, tmpdir, freePort } from './lib.ts';

const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const out = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DATE = '2026-03-16';
const STRATEGY_BRIEF = `docs/qa-team/lead/tasks/${DATE}-bench-qa-lead-strategy.md`;
type Env = Record<string, string | undefined>;
const group = (o: Record<string, unknown> = {}) => ({ id: 'sign-in', title: 'Sign in', inputs: ['PRD §1.1', 'API §1.1'], test_types: ['smoke', 'api'], why: 'The core path; the code check is a backend rule.', ...o });
const proposal = (...g: any[]) => JSON.stringify({ groups: g.length ? g : [group(), group({ id: 'cart-limit', title: 'Cart limit', inputs: ['PRD §4.2'], test_types: ['regression'] })] }, null, 2);

// ---- the fake claude: logs role, key, args; the strategy step writes the proposal the gate put in "propose" ----
function makeStub() {
  const dir = tmpdir('d7b-stub-');
  const script = `#!/usr/bin/env bash
D='${dir}'
if [ "$1" = "--version" ]; then echo "2.1.330 (Claude Code)"; exit 0; fi
if [ "$1" = auth ] && [ "$2" = status ]; then echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0; fi
role="\${QA_ROLE:-unknown}"
prompt="\${@: -1}"
key=no; [ -n "\${ANTHROPIC_API_KEY+x}" ] && key=yes
printf '%s\\t%s\\t%s\\n' "$role" "$key" "$*" >> "$D/calls.log"
case "$prompt" in *bench-qa-lead-strategy*) [ -f "$D/propose" ] && { mkdir -p docs/qa-team/lead; cp "$D/propose" docs/qa-team/lead/strategy.json; } ;; esac
[ -f "$D/slow" ] && sleep 30
case "$role" in watcher) n=1;; analyst) n=2;; automation-engineer) n=3;; runner) n=4;; qa-lead) n=5;; *) n=9;; esac
printf '{"type":"result","result":"ok","total_cost_usd":%s,"usage":{"input_tokens":%d,"output_tokens":%d,"cache_read_input_tokens":%d,"cache_creation_input_tokens":%d},"duration_ms":%d,"num_turns":%d}\\n' "0.$n" $((n*1000)) $((n*100)) $((n*5000)) $((n*300)) $((n*4000)) $((n*2))
`;
  fs.writeFileSync(path.join(dir, 'claude'), script, { mode: 0o755 });
  return {
    dir,
    propose: (text: string | null) => { const f = path.join(dir, 'propose'); if (text === null) fs.rmSync(f, { force: true }); else fs.writeFileSync(f, text); },
    set: (name: string, on: boolean) => { const f = path.join(dir, name); if (on) fs.writeFileSync(f, '1'); else fs.rmSync(f, { force: true }); },
    calls: () => (fs.existsSync(path.join(dir, 'calls.log')) ? read(dir, 'calls.log').split('\n').filter(Boolean).map((l) => { const [role, key, args] = l.split('\t'); return { role, key, args }; }) : []),
  };
}
type Stub = ReturnType<typeof makeStub>;
const sha1 = (s: string) => crypto.createHash('sha1').update(s).digest('hex');
const wsPath = () => path.join(tmpdir('d7b-ws-'), 'workspace');
function envFor(stub: { dir: string } | null, extra: Env = {}): Record<string, string> {
  const e: Env = { ...process.env, ANTHROPIC_API_KEY: undefined, QA_AUTH: undefined, QA_API_LOCK: undefined, TEAM_CONFIG: undefined, QA_WORKSPACE: undefined, ...extra };
  if (stub) e.PATH = `${stub.dir}:${process.env.PATH}`;
  return Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined)) as Record<string, string>;
}
function ws(args: string[], stub: { dir: string } | null, extra: Env = {}, timeout = 300000) {
  const r = spawnSync('node', ['scripts/workspace.ts', ...args], { cwd: ROOT, env: envFor(stub, extra), encoding: 'utf8', timeout });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}
const walk = (dir: string, base = dir): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(path.join(dir, d.name), base) : [path.relative(base, path.join(dir, d.name))]));
const put = (root: string, rel: string, text: string) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; };
const tmpFile = (text: string) => { const f = path.join(tmpdir('d7b-f-'), 'f.json'); fs.writeFileSync(f, text); return f; };
const strategy = (stub: Stub, E: Env) => JSON.parse(ws(['strategy', '--json'], stub, E).stdout);
function newWs(stub: Stub) {
  const w = wsPath();
  const E: Env = { QA_WORKSPACE: w };
  assert.equal(ws(['init', '--scenario', 'baseline-clean'], stub, E).status, 0);
  return { w, E: { ...E, QA_AUTH: 'subscription' } as Env };
}
const lead = (w: string, n: string) => path.join(w, 'docs/qa-team/lead', n);

// ---- 1. the strategy brief lives in the workspace ----
test('init and refresh install the lead strategy brief; it is editable and the role briefs are unchanged', () => {
  const stub = makeStub();
  const { w, E } = newWs(stub);
  const tpl = read(ROOT, 'scripts/bench/briefs/qa-lead-strategy.md').replaceAll('<date>', DATE);
  assert.equal(read(w, STRATEGY_BRIEF), tpl, 'the template with the clock date');
  const tasks = fs.readdirSync(path.join(w, 'docs/qa-team/lead/tasks')).sort();
  for (const n of ['watcher', 'analyst', 'automation-engineer', 'runner', 'qa-lead', 'qa-lead-strategy']) assert.ok(tasks.some((t) => t === `${DATE}-bench-${n}.md`), `the brief ${n}: ${tasks}`);
  const st = JSON.parse(ws(['status', '--json'], stub, E).stdout);
  assert.deepEqual(st.roles.map((r: any) => r.role), ['watcher', 'analyst', 'automation-engineer', 'runner', 'qa-lead']);
  assert.ok(st.roles.every((r: any) => r.brief && !/strategy/.test(r.brief.file)), 'no role brief is the strategy brief');
  assert.equal(st.strategy.exists, true);
  assert.equal(st.strategy.state, 'none');
  assert.equal(st.strategy.brief.file, STRATEGY_BRIEF);
  assert.equal(st.strategy.brief.edited, false);
  assert.equal(st.strategy.proposal.exists, false);
  assert.equal(st.strategy.decision, null);
  // no workspace: the view says so
  assert.equal(JSON.parse(ws(['strategy', '--json'], stub, { QA_WORKSPACE: wsPath() }).stdout).exists, false);

  // edit keeps the original once; refresh resets it and says so
  const edited = tpl + '\nExtra line from the owner.\n';
  assert.equal(ws(['brief-set', 'qa-lead-strategy', '--file', tmpFile(edited)], stub, E).status, 0);
  assert.equal(read(w, STRATEGY_BRIEF), edited);
  assert.equal(read(w, STRATEGY_BRIEF + '.orig'), tpl);
  assert.equal(strategy(stub, E).brief.edited, true);
  const r = ws(['refresh'], stub, E);
  assert.equal(r.status, 0, out(r));
  assert.match(out(r), /strategy brief/);
  assert.equal(read(w, STRATEGY_BRIEF), tpl);
  assert.ok(!fs.existsSync(path.join(w, STRATEGY_BRIEF + '.orig')));
  assert.equal(ws(['brief-set', 'qa-lead-strategy', '--file', tmpFile(edited)], stub, E).status, 0);
  assert.equal(ws(['brief-reset', 'qa-lead-strategy'], stub, E).status, 0);
  assert.equal(read(w, STRATEGY_BRIEF), tpl);
  assert.equal(ws(['brief-set', 'qa-lead-nonsense', '--file', tmpFile('x')], stub, E).status, 2);
  // the answer key is nowhere
  for (const f of walk(w)) assert.ok(!/expected\.ya?ml$/.test(f), `no answer key in the workspace: ${f}`);
});

// ---- 2. running the strategy step ----
test('run-role qa-lead --step strategy: the strategy brief, the record, the refusals', () => {
  const stub = makeStub();
  const { w, E } = newWs(stub);
  stub.propose(proposal());
  const bad = ws(['run-role', 'qa-lead', '--step', 'nonsense'], stub, E);
  assert.equal(bad.status, 2, out(bad));
  const other = ws(['run-role', 'analyst', '--step', 'strategy'], stub, E);
  assert.equal(other.status, 2, out(other));
  assert.match(out(other), /qa-lead/);
  assert.equal(stub.calls().length, 0, 'no call for a refused step');

  const r = ws(['run-role', 'qa-lead', '--step', 'strategy'], stub, E);
  assert.equal(r.status, 0, out(r));
  const calls = stub.calls();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].role, 'qa-lead');
  assert.equal(calls[0].key, 'no');
  assert.ok(calls[0].args.includes(`Work your brief: ${STRATEGY_BRIEF}.`), calls[0].args);
  const runs = fs.readdirSync(path.join(w, '.runs')).filter((x) => x.endsWith('.json'));
  const rec = JSON.parse(read(w, '.runs', runs[0]));
  assert.equal(rec.role, 'qa-lead');
  assert.equal(rec.step, 'strategy');
  assert.equal(rec.status, 'done');
  assert.equal(rec.usd, 0.5);
  const s = strategy(stub, E);
  assert.equal(s.state, 'proposed');
  assert.equal(s.proposal.exists, true);
  assert.equal(s.proposal.valid, true);
  assert.equal(s.proposal.groups.length, 2);
  assert.equal(s.lastRun.id, rec.id);
  assert.equal(JSON.parse(ws(['status', '--json'], stub, E).stdout).roles[4].lastRun, null, 'a strategy run is not the lead\'s review run');
  // the plain lead run still uses the review brief and has no step
  assert.equal(ws(['run-role', 'qa-lead'], stub, E).status, 0);
  assert.ok(stub.calls()[1].args.includes(`Work your brief: docs/qa-team/lead/tasks/${DATE}-bench-qa-lead.md.`));
  const plain = readRuns(w).find((x) => x.id !== rec.id);
  assert.equal(plain.step, undefined);
  // the lead's own role card still shows the review run, not the strategy run
  assert.equal(JSON.parse(ws(['status', '--json'], stub, E).stdout).roles[4].lastRun.id, plain.id);
});
const readRuns = (w: string) => fs.readdirSync(path.join(w, '.runs')).filter((x) => x.endsWith('.json')).map((x) => JSON.parse(read(w, '.runs', x))).sort((a, b) => a.startedAt.localeCompare(b.startedAt));

// ---- 3. the owner decides ----
test('strategy-decide: accept, edit, the refusals, a new proposal makes the decision stale', () => {
  const stub = makeStub();
  const { w, E } = newWs(stub);
  // nothing to decide yet
  const none = ws(['strategy-decide', '--accept'], stub, E);
  assert.equal(none.status, 2, out(none));
  assert.match(out(none), /not proposed/);
  assert.ok(!fs.existsSync(lead(w, 'strategy-decision.json')));
  assert.equal(ws(['strategy-decide'], stub, E).status, 2, 'usage');

  // a proposal with problems cannot be accepted, and says why
  put(w, 'docs/qa-team/lead/strategy.json', proposal(group({ test_types: ['unit'] })));
  assert.equal(strategy(stub, E).state, 'invalid');
  const inv = ws(['strategy-decide', '--accept'], stub, E);
  assert.equal(inv.status, 2, out(inv));
  assert.match(out(inv), /invalid test type "unit"/);
  assert.ok(!fs.existsSync(lead(w, 'strategy-decision.json')));

  // a good proposal is accepted as it is
  const text = proposal();
  put(w, 'docs/qa-team/lead/strategy.json', text);
  assert.equal(strategy(stub, E).state, 'proposed');
  const ok = ws(['strategy-decide', '--accept'], stub, E);
  assert.equal(ok.status, 0, out(ok));
  const d = JSON.parse(read(lead(w, 'strategy-decision.json')));
  assert.equal(d.status, 'accepted');
  assert.deepEqual(d.groups, JSON.parse(text).groups);
  assert.equal(d.proposalSha, crypto.createHash('sha256').update(text).digest('hex'));
  assert.ok(Date.parse(d.decidedAt) > 0);
  assert.equal(read(lead(w, 'strategy.json')), text, 'the proposal itself is never changed');
  assert.equal(strategy(stub, E).state, 'accepted');
  assert.equal(strategy(stub, E).decision.stale, false);

  // the owner edits: a type removed, one added
  const edited = JSON.parse(text).groups;
  edited[0].test_types = ['smoke'];
  edited[1].test_types = ['regression', 'api'];
  const e = ws(['strategy-decide', '--file', tmpFile(JSON.stringify({ groups: edited }))], stub, E);
  assert.equal(e.status, 0, out(e));
  const d2 = JSON.parse(read(lead(w, 'strategy-decision.json')));
  assert.equal(d2.status, 'edited');
  assert.deepEqual(d2.groups[0].test_types, ['smoke']);
  assert.equal(strategy(stub, E).state, 'edited');
  assert.equal(read(lead(w, 'strategy.json')), text, 'still the lead\'s own proposal');
  // a bad edit changes nothing
  const before = read(lead(w, 'strategy-decision.json'));
  const badEdit = ws(['strategy-decide', '--file', tmpFile(JSON.stringify({ groups: [group({ test_types: ['security'] })] }))], stub, E);
  assert.equal(badEdit.status, 2, out(badEdit));
  assert.match(out(badEdit), /security/);
  assert.equal(read(lead(w, 'strategy-decision.json')), before);
  assert.equal(ws(['strategy-decide', '--file', path.join(tmpdir(), 'missing.json')], stub, E).status, 2);

  // the lead proposes again: the decision is stale until the owner decides again
  put(w, 'docs/qa-team/lead/strategy.json', proposal(group({ id: 'other' })));
  const s = strategy(stub, E);
  assert.equal(s.state, 'stale');
  assert.equal(s.decision.stale, true);
  assert.equal(ws(['strategy-decide', '--accept'], stub, E).status, 0);
  assert.equal(strategy(stub, E).state, 'accepted');
});

// ---- 4. the analyst waits ----
test('the analyst waits for the owner once the lead has proposed; nobody else does', () => {
  const stub = makeStub();
  const { w, E } = newWs(stub);
  // no proposal: nothing changes for the analyst (phase 7A behaviour)
  assert.equal(ws(['run-role', 'analyst'], stub, E).status, 0);
  assert.ok(!stub.calls()[0].args.includes('strategy-decision.json'), 'no decision, no strategy sentence in the prompt');

  // proposed but undecided: refused before any call
  put(w, 'docs/qa-team/lead/strategy.json', proposal());
  const n = stub.calls().length;
  const wait = ws(['run-role', 'analyst'], stub, E);
  assert.equal(wait.status, 2, out(wait));
  assert.match(out(wait), /decide the test strategy first/);
  assert.equal(stub.calls().length, n, 'no call');
  assert.equal(ws(['run-role', 'watcher'], stub, E).status, 0, 'the other roles are never gated');
  assert.equal(ws(['run-role', 'qa-lead'], stub, E).status, 0);

  // decided: the analyst runs and is told where the decision is
  assert.equal(ws(['strategy-decide', '--accept'], stub, E).status, 0);
  assert.equal(ws(['run-role', 'analyst'], stub, E).status, 0);
  const call = stub.calls().at(-1)!;
  assert.equal(call.role, 'analyst');
  assert.ok(call.args.includes(`Work your brief: docs/qa-team/lead/tasks/${DATE}-bench-analyst.md.`));
  assert.ok(call.args.includes('docs/qa-team/lead/strategy-decision.json'), call.args);
  for (const t of ['smoke', 'regression', 'api']) assert.ok(call.args.includes(t), `the prompt names ${t}`);
  // the analyst brief itself is not rewritten
  assert.equal(read(w, `docs/qa-team/lead/tasks/${DATE}-bench-analyst.md`), read(ROOT, 'scripts/bench/briefs/analyst.md').replaceAll('<date>', DATE));

  // a new proposal: stale, refused again
  put(w, 'docs/qa-team/lead/strategy.json', proposal(group({ id: 'changed' })));
  const stale = ws(['run-role', 'analyst'], stub, E);
  assert.equal(stale.status, 2, out(stale));
  assert.match(out(stale), /decide the test strategy first/);
});

// ---- 5. refresh keeps the owner's work ----
test('refresh keeps the proposal and the decision byte for byte', () => {
  const stub = makeStub();
  const { w, E } = newWs(stub);
  put(w, 'docs/qa-team/lead/strategy.json', proposal());
  assert.equal(ws(['strategy-decide', '--accept'], stub, E).status, 0);
  const before = { p: read(lead(w, 'strategy.json')), d: read(lead(w, 'strategy-decision.json')) };
  const r = ws(['refresh', '--scenario', 'conflicting-specs'], stub, E);
  assert.equal(r.status, 0, out(r));
  assert.equal(read(lead(w, 'strategy.json')), before.p);
  assert.equal(read(lead(w, 'strategy-decision.json')), before.d);
  assert.equal(strategy(stub, E).state, 'accepted');
  assert.equal(read(w, STRATEGY_BRIEF), read(ROOT, 'scripts/bench/briefs/qa-lead-strategy.md').replaceAll('<date>', DATE));
});

// ---- 6. the HTTP side ----
type Ui = { port: number; stop: () => Promise<void> };
type R = { status: number; body: any; text: string };
async function startUi(stub: { dir: string }, extra: Env = {}): Promise<Ui> {
  const root = tmpdir('d7bui-');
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
async function waitRole(ui: Ui, id: string) {
  const end = Date.now() + 120000;
  for (;;) { const r = await req(ui, 'GET', `/api/workspace/run/${id}`); if (r.body.status && r.body.status !== 'running') return r.body; assert.ok(Date.now() < end, 'role run did not finish'); await sleep(500); }
}

test('HTTP: the strategy view, the step, the decision, the analyst gate', async () => {
  const stub = makeStub();
  const w = wsPath();
  const cfgFile = path.join(tmpdir('d7b-cfg-'), 'team.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ auth: 'subscription', lockApi: true, models: {} }));
  const ui = await startUi(stub, { QA_WORKSPACE: w, TEAM_CONFIG: cfgFile, ANTHROPIC_API_KEY: 'sk-fake-for-gate-7b' });
  try {
    // no workspace
    const g0 = await req(ui, 'GET', '/api/workspace/strategy');
    assert.equal(g0.status, 200, g0.text);
    assert.equal(g0.body.exists, false);
    assert.equal((await req(ui, 'POST', '/api/workspace/init', { scenario: 'baseline-clean' })).status, 201);
    const g1 = await req(ui, 'GET', '/api/workspace/strategy');
    assert.equal(g1.body.state, 'none');
    assert.equal(g1.body.brief.file, STRATEGY_BRIEF);
    const all = await req(ui, 'GET', '/api/workspace');
    assert.equal(all.body.strategy.state, 'none', 'the workspace view carries the strategy');

    // the owner's header is needed to decide
    assert.equal((await req(ui, 'PUT', '/api/workspace/strategy', { accept: true }, false)).status, 403);
    const early = await req(ui, 'PUT', '/api/workspace/strategy', { accept: true });
    assert.equal(early.status, 400, early.text);
    assert.match(early.body.error, /not proposed/);
    assert.equal((await req(ui, 'PATCH', '/api/workspace/strategy', {})).status, 405);

    // the step: refused for other roles and other steps, accepted for the lead
    stub.propose(proposal());
    const badStep = await req(ui, 'POST', '/api/workspace/run', { role: 'analyst', step: 'strategy' });
    assert.equal(badStep.status, 400, badStep.text);
    assert.equal((await req(ui, 'POST', '/api/workspace/run', { role: 'qa-lead', step: 'review' })).status, 400);
    assert.equal(stub.calls().length, 0);
    const run = await req(ui, 'POST', '/api/workspace/run', { role: 'qa-lead', step: 'strategy' });
    assert.equal(run.status, 202, run.text);
    const done = await waitRole(ui, run.body.id);
    assert.equal(done.status, 'done');
    assert.equal(done.step, 'strategy');
    assert.ok(stub.calls()[0].args.includes(`Work your brief: ${STRATEGY_BRIEF}.`));
    const g2 = await req(ui, 'GET', '/api/workspace/strategy');
    assert.equal(g2.body.state, 'proposed');
    assert.equal(g2.body.proposal.groups.length, 2);
    assert.equal(g2.body.lastRun.id, run.body.id);

    // the analyst waits: refused with a message, before any process starts
    const n = stub.calls().length;
    const wait = await req(ui, 'POST', '/api/workspace/run', { role: 'analyst' });
    assert.equal(wait.status, 400, wait.text);
    assert.match(wait.body.error, /decide the test strategy first/);
    assert.equal(stub.calls().length, n);

    // the owner edits: a bad type is refused with the problem, a good edit is stored
    const badEdit = await req(ui, 'PUT', '/api/workspace/strategy', { groups: [group({ test_types: ['security'] })] });
    assert.equal(badEdit.status, 400, badEdit.text);
    assert.ok(badEdit.body.problems.some((p: string) => /security/.test(p)), JSON.stringify(badEdit.body));
    assert.equal((await req(ui, 'GET', '/api/workspace/strategy')).body.state, 'proposed');
    const edited = g2.body.proposal.groups.map((g: any, i: number) => (i === 0 ? { ...g, test_types: ['smoke'] } : g));
    const good = await req(ui, 'PUT', '/api/workspace/strategy', { groups: edited });
    assert.equal(good.status, 200, good.text);
    assert.equal(good.body.state, 'edited');
    assert.deepEqual(good.body.decision.groups[0].test_types, ['smoke']);
    assert.equal(good.body.decision.stale, false);
    const acc = await req(ui, 'PUT', '/api/workspace/strategy', { accept: true });
    assert.equal(acc.status, 200, acc.text);
    assert.equal(acc.body.state, 'accepted');

    // now the analyst starts
    const an = await req(ui, 'POST', '/api/workspace/run', { role: 'analyst' });
    assert.equal(an.status, 202, an.text);
    assert.equal((await waitRole(ui, an.body.id)).status, 'done');

    // the strategy brief is editable through the brief route
    const put1 = await req(ui, 'PUT', '/api/workspace/brief/qa-lead-strategy', { text: 'a different brief' });
    assert.equal(put1.status, 200, put1.text);
    assert.equal((await req(ui, 'GET', '/api/workspace/strategy')).body.brief.edited, true);
    assert.equal((await req(ui, 'DELETE', '/api/workspace/brief/qa-lead-strategy')).status, 200);
    assert.equal((await req(ui, 'PUT', '/api/workspace/brief/qa-lead-nonsense', { text: 'x' })).status, 404);
    // the locked team never sent a key
    assert.ok(stub.calls().every((c) => c.key === 'no'));
  } finally { stub.set('slow', false); await ui.stop(); }
});

// ---- 7. the page, the docs, the own tests ----
test('the page has the strategy panel', () => {
  const all = ['index.html', 'app.js'].map((f) => read(ROOT, 'control/ui', f)).join('\n');
  for (const id of ['ui-ws-strategy', 'ui-ws-strategy-state', 'ui-ws-strategy-group-', 'ui-ws-strategy-type-', 'ui-ws-strategy-accept', 'ui-ws-strategy-save', 'ui-ws-run-strategy', 'ui-ws-stop-strategy', 'ui-ws-brief-qa-lead-strategy', 'ui-ws-brief-save-qa-lead-strategy', 'ui-ws-brief-reset-qa-lead-strategy']) {
    assert.ok(all.includes(id), `test id ${id} missing`);
  }
  assert.ok(/\/api\/workspace\/strategy/.test(all));
  for (const t of ['smoke', 'regression', 'api']) assert.ok(all.includes(t));
});

test('docs and own tests', () => {
  const guide = read(ROOT, 'docs/mock-project-guide.md');
  for (const s of ['strategy-decide', 'qa-lead --step strategy', 'strategy-decision.json', 'decide the test strategy first']) assert.ok(guide.includes(s), `the guide must mention ${s}`);
  assert.ok(/Phase 7B-2/.test(read(ROOT, 'docs/mock-project-decisions.md')));
  const api = read(ROOT, 'control/README.md');
  assert.ok(/\/api\/workspace\/strategy/.test(api));
  assert.ok(fs.existsSync(path.join(ROOT, 'docs/mock-project-reports/phase-7b2.md')), 'the report');
  const dirs = ['control/test', 'scripts/test'];
  const files = dirs.flatMap((d) => fs.readdirSync(path.join(ROOT, d)).filter((f) => /workspace.*strategy|strategy.*workspace/i.test(f)).map((f) => path.join(d, f)));
  assert.ok(files.length >= 1, 'own test files with workspace and strategy in the name');
  const n = files.reduce((s, f) => s + [...read(ROOT, f).matchAll(/^\s*test\(/gm)].length, 0);
  assert.ok(n >= 8, `at least 8 own tests, found ${n}`);
  assert.ok(files.some((f) => /playwright/i.test(read(ROOT, f))), 'one own test drives the strategy panel with Playwright');
});
