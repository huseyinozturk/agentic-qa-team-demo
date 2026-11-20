// Gate for phase 6C: agents on the owner's Claude login, and the per-role cost report. OWNER-ONLY: do not edit.
// A FAKE `claude` (written by this gate) is first on the PATH of every call; no model is ever called.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { ROOT, tmpdir, node, freePort } from './lib.ts';

const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const out = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const budgetSum = () => Object.values((JSON.parse(read(ROOT, 'docs/qa-team/roster.json')) as { roles: Record<string, { budgetUsd: number }> }).roles).reduce((a, r) => a + r.budgetUsd, 0);
const ROLES = ['watcher', 'analyst', 'automation-engineer', 'runner', 'qa-lead'];
const EMAIL = 'someone@example.test';

// ---- the fake claude ----
function makeStub(loggedIn: boolean) {
  const dir = tmpdir('c6-stub-');
  const script = `#!/usr/bin/env bash
D='${dir}'
if [ "$1" = auth ] && [ "$2" = status ]; then
  if [ -f "$D/loggedin" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","email":"${EMAIL}","orgId":"org-FAKE","orgName":"Fake Org","subscriptionType":"max"}'; exit 0
  else echo '{"loggedIn":false}'; exit 1; fi
fi
role="\${QA_ROLE:-unknown}"
key=no; [ -n "\${ANTHROPIC_API_KEY+x}" ] && key=yes
printf '%s\\t%s\\t%s\\n' "$role" "$key" "$*" >> "$D/calls.log"
case "$role" in watcher) n=1;; analyst) n=2;; automation-engineer) n=3;; runner) n=4;; qa-lead) n=5;; *) n=9;; esac
printf '{"type":"result","result":"ok","total_cost_usd":%s,"usage":{"input_tokens":%d,"output_tokens":%d,"cache_read_input_tokens":%d,"cache_creation_input_tokens":%d},"duration_ms":%d,"num_turns":%d}\\n' "0.$n" $((n*1000)) $((n*100)) $((n*5000)) $((n*300)) $((n*4000)) $((n*2))
`;
  fs.writeFileSync(path.join(dir, 'claude'), script, { mode: 0o755 });
  if (loggedIn) fs.writeFileSync(path.join(dir, 'loggedin'), '1');
  return { dir, calls: () => (fs.existsSync(path.join(dir, 'calls.log')) ? read(dir, 'calls.log').split('\n').filter(Boolean).map((l) => { const [role, key, args] = l.split('\t'); return { role, key, args }; }) : []) };
}
type Env = Record<string, string | undefined>;
function envFor(stub: { dir: string }, extra: Env = {}): Record<string, string> {
  const e: Env = { ...process.env, PATH: `${stub.dir}:${process.env.PATH}`, ANTHROPIC_API_KEY: undefined, QA_AUTH: undefined, ...extra };
  return Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined)) as Record<string, string>;
}
const sh = (file: string, args: string[], env: Record<string, string>, cwd = ROOT, timeout = 300000) => {
  const r = spawnSync(file, args, { cwd, env, encoding: 'utf8', timeout });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};
// a throwaway project folder with a copy of run-agent.sh, so cost.tsv never lands in the owner's repository
function proj() {
  const d = tmpdir('c6-proj-');
  fs.mkdirSync(path.join(d, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(d, 'docs/qa-team'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'scripts/run-agent.sh'), path.join(d, 'scripts/run-agent.sh'));
  fs.chmodSync(path.join(d, 'scripts/run-agent.sh'), 0o755);
  fs.copyFileSync(path.join(ROOT, 'docs/qa-team/roster.json'), path.join(d, 'docs/qa-team/roster.json'));
  fs.cpSync(path.join(ROOT, 'docs/qa-team/settings'), path.join(d, 'docs/qa-team/settings'), { recursive: true });
  return d;
}
const runAgent = (d: string, env: Record<string, string>, role = 'watcher') => sh('scripts/run-agent.sh', [role, 'task-1', 'Do the task.'], env, d);
const tsv = (d: string) => read(d, 'docs/qa-team/cost.tsv').trim().split('\n').map((l) => l.split('\t'));

test('auth selection: opt-in only, the default is unchanged', () => {
  const stub = makeStub(true);
  const d = proj();
  // default: no key, even though logged in -> still exit 2 about the key, no model call
  const none = runAgent(d, envFor(stub));
  assert.equal(none.status, 2, out(none));
  assert.match(out(none), /ANTHROPIC_API_KEY/);
  assert.equal(stub.calls().length, 0, 'no call without a key in the default mode');
  // explicit api without a key
  assert.equal(runAgent(d, envFor(stub, { QA_AUTH: 'api' })).status, 2);
  // a bad value
  const bad = runAgent(d, envFor(stub, { QA_AUTH: 'bogus' }));
  assert.equal(bad.status, 2, out(bad));
  // api with a key: unchanged
  const api = runAgent(d, envFor(stub, { ANTHROPIC_API_KEY: 'sk-fake-for-gate' }));
  assert.equal(api.status, 0, out(api));
  assert.match(out(api), /auth=api \(billed\)/);
  assert.equal(stub.calls()[0].key, 'yes');
  assert.ok(!out(api).includes('sk-fake-for-gate'), 'the key is never printed');
  // subscription: no key anywhere in the child, even if the parent has one
  const sub = runAgent(d, envFor(stub, { QA_AUTH: 'subscription' }));
  assert.equal(sub.status, 0, out(sub));
  assert.match(out(sub), /auth=subscription \(api-equivalent\)/);
  assert.equal(stub.calls()[1].key, 'no');
  const sub2 = runAgent(d, envFor(stub, { QA_AUTH: 'subscription', ANTHROPIC_API_KEY: 'sk-fake-for-gate' }));
  assert.equal(sub2.status, 0, out(sub2));
  assert.equal(stub.calls()[2].key, 'no', 'a key in the parent must not reach a subscription run');
  assert.ok(!out(sub2).includes('sk-fake-for-gate'));
  // never the account details
  for (const r of [api, sub, sub2]) assert.ok(!out(r).includes(EMAIL) && !out(r).includes('org-FAKE') && !out(r).includes('Fake Org'), 'no account details in the output');
  assert.ok(!read(d, 'docs/qa-team/cost.tsv').includes(EMAIL));
});

test('subscription needs a login, and says how to get one', () => {
  const stub = makeStub(false);
  const d = proj();
  const r = runAgent(d, envFor(stub, { QA_AUTH: 'subscription' }));
  assert.equal(r.status, 2, out(r));
  assert.match(out(r), /claude auth login/);
  assert.equal(stub.calls().length, 0);
  assert.ok(!fs.existsSync(path.join(d, 'docs/qa-team/cost.tsv')));
});

test('every call is isolated from the owner\'s own setup (both modes)', () => {
  const stub = makeStub(true);
  const d = proj();
  assert.equal(runAgent(d, envFor(stub, { ANTHROPIC_API_KEY: 'sk-fake-for-gate' })).status, 0);
  assert.equal(runAgent(d, envFor(stub, { QA_AUTH: 'subscription' })).status, 0);
  const calls = stub.calls();
  assert.equal(calls.length, 2);
  for (const c of calls) {
    assert.match(c.args, /--setting-sources project,local/);
    for (const f of ['--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence', '--agent watcher', '--max-budget-usd 1', '--output-format json']) assert.ok(c.args.includes(f), `missing ${f} in: ${c.args}`);
    assert.ok(!c.args.includes('--bare'), '--bare skips the login and must not be used');
  }
});

test('cost.tsv: five new columns at the end, an old file is migrated without losing rows', () => {
  const stub = makeStub(true);
  const d = proj();
  const OLD = 'date\trole\tmodel\tmode\tinput_tokens\toutput_tokens\tusd\ttask';
  fs.writeFileSync(path.join(d, 'docs/qa-team/cost.tsv'), OLD + '\n2026-01-01\tanalyst\topus\tlive\t10\t20\t0.0100\told-task\n');
  const r = runAgent(d, envFor(stub, { QA_AUTH: 'subscription' }), 'qa-lead');
  assert.equal(r.status, 0, out(r));
  const rows = tsv(d);
  assert.equal(rows[0].join('\t'), OLD + '\tcache_read_tokens\tcache_creation_tokens\tduration_ms\tturns\tauth');
  assert.equal(rows.length, 3);
  assert.equal(rows[1].length, 13, 'the old row is padded');
  assert.deepEqual(rows[1].slice(0, 8), ['2026-01-01', 'analyst', 'opus', 'live', '10', '20', '0.0100', 'old-task']);
  const h = rows[0];
  const v = (n: string) => rows[2][h.indexOf(n)];
  assert.equal(v('role'), 'qa-lead');
  assert.equal(v('input_tokens'), '5000');
  assert.equal(v('output_tokens'), '500');
  assert.equal(v('cache_read_tokens'), '25000');
  assert.equal(v('cache_creation_tokens'), '1500');
  assert.equal(v('duration_ms'), '20000');
  assert.equal(v('turns'), '10');
  assert.equal(v('auth'), 'subscription');
  assert.equal(Number(v('usd')), 0.5);
  assert.equal(v('mode'), 'live');
});

test('cost-report: exact sums per role and the basis', () => {
  const d = tmpdir('c6-rep-');
  const H = 'date\trole\tmodel\tmode\tinput_tokens\toutput_tokens\tusd\ttask\tcache_read_tokens\tcache_creation_tokens\tduration_ms\tturns\tauth';
  const row = (role: string, i: number, auth: string) => ['2026-03-16', role, 'sonnet', 'live', i * 1000, i * 100, (i / 10).toFixed(4), 't', i * 5000, i * 300, i * 4000, i * 2, auth].join('\t');
  const run = (file: string) => node(['scripts/cost-report.ts', '--tsv', file, '--json']);
  const sub = path.join(d, 'sub.tsv');
  fs.writeFileSync(sub, H + '\n' + ROLES.map((r, i) => row(r, i + 1, 'subscription')).join('\n') + '\n');
  const j = JSON.parse(run(sub).stdout);
  assert.equal(j.basis, 'api-equivalent');
  assert.deepEqual(Object.keys(j.roles).sort(), [...ROLES].sort());
  assert.deepEqual(j.roles.runner, { runs: 1, input_tokens: 4000, output_tokens: 400, cache_read_tokens: 20000, cache_creation_tokens: 1200, usd: 0.4, duration_ms: 16000, turns: 8 });
  assert.equal(j.total.runs, 5);
  assert.equal(j.total.input_tokens, 15000);
  assert.equal(j.total.output_tokens, 1500);
  assert.equal(j.total.cache_read_tokens, 75000);
  assert.equal(j.total.cache_creation_tokens, 4500);
  assert.equal(j.total.duration_ms, 60000);
  assert.equal(j.total.turns, 30);
  assert.ok(Math.abs(j.total.usd - 1.5) < 1e-9);
  const table = node(['scripts/cost-report.ts', '--tsv', sub]);
  assert.equal(table.status, 0, out(table));
  for (const r of ROLES) assert.ok(table.stdout.includes(r), `table lists ${r}`);
  assert.match(table.stdout, /api-equivalent/);
  // two runs of one role add up
  const two = path.join(d, 'two.tsv');
  fs.writeFileSync(two, H + '\n' + row('watcher', 1, 'api') + '\n' + row('watcher', 2, 'api') + '\n');
  const t = JSON.parse(run(two).stdout);
  assert.equal(t.basis, 'billed');
  assert.equal(t.roles.watcher.runs, 2);
  assert.equal(t.roles.watcher.input_tokens, 3000);
  // an old-format file (8 columns) is read, with zeros for what it does not have, basis billed
  const old = path.join(d, 'old.tsv');
  fs.writeFileSync(old, 'date\trole\tmodel\tmode\tinput_tokens\toutput_tokens\tusd\ttask\n2026-01-01\tanalyst\topus\tlive\t10\t20\t0.0100\tx\n');
  const o = JSON.parse(run(old).stdout);
  assert.equal(o.basis, 'billed');
  assert.equal(o.roles.analyst.input_tokens, 10);
  assert.equal(o.roles.analyst.cache_read_tokens, 0);
  // mixed
  const mixed = path.join(d, 'mixed.tsv');
  fs.writeFileSync(mixed, H + '\n' + row('watcher', 1, 'api') + '\n' + row('runner', 1, 'subscription') + '\n');
  assert.equal(JSON.parse(run(mixed).stdout).basis, 'mixed');
  assert.equal(node(['scripts/cost-report.ts', '--tsv', path.join(d, 'none.tsv')]).status, 1);
});

test('the bench: AUTH and COST lines, cost.json in the bundle, the money gate, defaults unchanged', () => {
  const stub = makeStub(true);
  const fresh = () => ({ MOCK_STATE_DIR: tmpdir('c6-state-'), BUNDLE_DIR: path.join(tmpdir('c6-bundle-'), 'b'), ARENA_DIR: path.join(tmpdir('c6-arena-'), 'a') });
  // the money gate in subscription mode
  const gate = sh('./scripts/demo-bench.sh', ['--scenario', 'baseline-clean', '--agents', '--auth', 'subscription'], envFor(stub, fresh()));
  assert.equal(gate.status, 2, out(gate));
  assert.ok(out(gate).includes(`worst case $${budgetSum().toFixed(2)}`));
  assert.match(out(gate), /--classic/);
  assert.match(out(gate), /api-equivalent/i);
  assert.match(out(gate), /plan/i);
  assert.equal(stub.calls().length, 0);
  // default (no --auth, no key, logged in): still refused
  const def = sh('./scripts/demo-bench.sh', ['--scenario', 'baseline-clean', '--agents', '--yes'], envFor(stub, fresh()));
  assert.equal(def.status, 2, out(def));
  assert.match(out(def), /ANTHROPIC_API_KEY/);
  assert.equal(stub.calls().length, 0);
  // logged out
  const off = makeStub(false);
  const lo = sh('./scripts/demo-bench.sh', ['--scenario', 'baseline-clean', '--agents', '--yes', '--auth', 'subscription'], envFor(off, fresh()));
  assert.equal(lo.status, 2, out(lo));
  assert.match(out(lo), /claude auth login/);
  assert.equal(off.calls().length, 0);
  // the run
  const env = fresh();
  const r = sh('./scripts/demo-bench.sh', ['--scenario', 'baseline-clean', '--agents', '--yes', '--auth', 'subscription'], envFor(stub, env));
  assert.equal(r.status, 0, out(r));
  const lines = r.stdout.split('\n').filter(Boolean);
  assert.equal(lines[0], 'MODE bench scenario=baseline-clean team=agents runs=recorded');
  assert.ok(lines.includes('AUTH subscription'), 'AUTH line');
  const cost = lines.find((l) => l.startsWith('COST '));
  assert.equal(cost, 'COST total_usd=1.50 basis=api-equivalent roles=5');
  assert.equal(lines[lines.length - 1], 'Demo complete.');
  const calls = stub.calls();
  assert.deepEqual(calls.map((c) => c.role), ROLES, 'five roles, in order');
  assert.ok(calls.every((c) => c.key === 'no'), 'no key in any role');
  const cj = JSON.parse(read(env.BUNDLE_DIR, 'cost.json'));
  assert.equal(cj.basis, 'api-equivalent');
  assert.deepEqual(Object.keys(cj.roles).sort(), [...ROLES].sort());
  const rows = read(env.BUNDLE_DIR, 'cost.tsv').trim().split('\n').map((l) => l.split('\t'));
  assert.equal(rows.length, 6);
  assert.ok(rows.slice(1).every((x) => x[rows[0].indexOf('auth')] === 'subscription'));
  assert.ok(!r.stdout.includes(EMAIL));
  // the owner's own cost log is untouched by a bench run
  assert.ok(!fs.existsSync(path.join(env.ARENA_DIR, '..', 'x')));
});

// ---- the UI ----
type Ui = { port: number; env: Record<string, string>; runs: string; local: string; stop: () => Promise<void> };
async function startUi(stub: { dir: string }, extra: Env = {}): Promise<Ui> {
  const root = tmpdir('c6ui-');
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
  return { port: Number(m![1]), env, runs: path.join(root, 'runs'), local: path.join(root, 'local'), stop: () => new Promise<void>((res) => { if (child.exitCode !== null) return res(); child.once('exit', () => res()); child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 4000); }) };
}
type R = { status: number; body: any; text: string };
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
const custom = (name: string) => ({
  name, description: 'cost scenario', clock: '2026-03-16T08:00:00Z', bugs: { backend: [], web: [], mobile: [] }, modes: [],
  integrations: { payment: 'none', sellers: 'none', shipping: 'none' }, tickets: [{ key: 'TM-900', summary: 'Owner-made ticket', status: 'to-do' }], chat: null, docs: {}, designs: {},
});
async function keyed(ui: Ui, name: string) {
  assert.equal((await req(ui, 'POST', '/api/custom', custom(name))).status, 200);
  const d = await req(ui, 'POST', `/api/custom/${name}/expected/draft`, {});
  assert.equal(d.status, 200, d.text);
  assert.equal((await req(ui, 'PUT', `/api/custom/${name}/expected`, { expected: d.body.expected })).status, 200);
}
async function waitRun(ui: Ui, id: string) {
  const end = Date.now() + 240000;
  for (;;) { const r = await req(ui, 'GET', `/api/run/${id}`); if (r.body.status && r.body.status !== 'running') return r.body; assert.ok(Date.now() < end, 'run did not finish'); await sleep(1000); }
}

test('the page has the auth selector, status and cost table', () => {
  const all = ['index.html', 'app.js'].map((f) => read(ROOT, 'control/ui', f)).join('\n');
  for (const id of ['ui-run-auth', 'ui-auth-status', 'ui-run-cost-table', 'ui-run-cost']) assert.ok(all.includes(id), `test id ${id} missing`);
  assert.ok(/api-equivalent/i.test(all), 'the page must say which kind of cost it shows');
});

test('GET /api/auth tells the state and never leaks', async () => {
  const stub = makeStub(true);
  const ui = await startUi(stub);
  try {
    const a = await req(ui, 'GET', '/api/auth');
    assert.equal(a.status, 200, a.text);
    assert.deepEqual(a.body, { mode: 'api', apiKeyPresent: false, loggedIn: true, authMethod: 'claude.ai' });
    for (const s of [EMAIL, 'org-FAKE', 'Fake Org', 'firstParty']) assert.ok(!a.text.includes(s), `must not leak ${s}`);
  } finally { await ui.stop(); }
  const ui2 = await startUi(stub, { ANTHROPIC_API_KEY: 'sk-fake-secret-123', QA_AUTH: 'subscription' });
  try {
    const a = await req(ui2, 'GET', '/api/auth');
    assert.equal(a.body.mode, 'subscription');
    assert.equal(a.body.apiKeyPresent, true);
    assert.ok(!a.text.includes('sk-fake-secret-123'), 'the key is never returned');
  } finally { await ui2.stop(); }
  const off = makeStub(false);
  const ui3 = await startUi(off);
  try { assert.equal((await req(ui3, 'GET', '/api/auth')).body.loggedIn, false); } finally { await ui3.stop(); }
});

test('a UI run on the login returns the per-role cost; refusals', async () => {
  const stub = makeStub(true);
  const ui = await startUi(stub);
  try {
    await keyed(ui, 'costme');
    assert.equal((await req(ui, 'POST', '/api/run', { scenario: 'costme', team: 'agents', yes: true, auth: 'bogus' })).status, 400);
    const money = await req(ui, 'POST', '/api/run', { scenario: 'costme', team: 'agents', auth: 'subscription' });
    assert.equal(money.status, 400);
    assert.equal(money.body.worstCase, budgetSum().toFixed(2));
    const s = await req(ui, 'POST', '/api/run', { scenario: 'costme', team: 'agents', runs: 'recorded', yes: true, auth: 'subscription' });
    assert.equal(s.status, 202, s.text);
    const done = await waitRun(ui, s.body.id);
    assert.equal(done.status, 'done', done.log);
    assert.equal(done.cost.basis, 'api-equivalent');
    assert.deepEqual(Object.keys(done.cost.roles).sort(), [...ROLES].sort());
    assert.ok(Math.abs(done.cost.total.usd - 1.5) < 1e-9);
    assert.match(done.log, /COST total_usd=1\.50 basis=api-equivalent roles=5/);
    assert.ok(stub.calls().every((c) => c.key === 'no'));
    // a recorded-team run has no cost
    const rec = await req(ui, 'POST', '/api/run', { scenario: 'costme', team: 'recorded' });
    const rd = await waitRun(ui, rec.body.id);
    assert.equal(rd.cost, null);
  } finally { await ui.stop(); }
  const off = makeStub(false);
  const ui2 = await startUi(off);
  try {
    await keyed(ui2, 'costme2');
    const s = await req(ui2, 'POST', '/api/run', { scenario: 'costme2', team: 'agents', runs: 'recorded', yes: true, auth: 'subscription' });
    assert.equal(s.status, 202, s.text);
    const f = await waitRun(ui2, s.body.id);
    assert.equal(f.status, 'failed');
    assert.match(f.log, /claude auth login/);
  } finally { await ui2.stop(); }
});

test('docs and own tests', () => {
  const guide = read(ROOT, 'docs/mock-project-guide.md');
  assert.ok(/Running the agents on your Claude login/.test(guide) && /Reading the cost report/.test(guide));
  assert.ok(/claude auth login/.test(guide) && /api-equivalent/i.test(guide) && /--auth subscription/.test(guide));
  const dec = read(ROOT, 'docs/mock-project-decisions.md');
  assert.ok(/Phase 6C/.test(dec));
  assert.ok(/\/api\/auth/.test(read(ROOT, 'control/README.md')));
  const dirs = ['control/test', 'scripts/test'];
  const files = dirs.flatMap((d) => fs.readdirSync(path.join(ROOT, d)).filter((f) => /(cost|auth|subscription)/i.test(f)).map((f) => path.join(d, f)));
  assert.ok(files.length >= 1, 'own test files with cost/auth/subscription in the name');
  const n = files.reduce((s, f) => s + [...read(ROOT, f).matchAll(/^\s*test\(/gm)].length, 0);
  assert.ok(n >= 8, `at least 8 own tests, found ${n}`);
  assert.ok(fs.existsSync(path.join(ROOT, 'scripts/cost-report.ts')));
});
