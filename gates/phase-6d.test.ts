// Gate for phase 6D: team settings (model per role, login-only lock), and manual access to the apps. OWNER-ONLY: do not edit.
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
const ROLES = ['watcher', 'analyst', 'automation-engineer', 'runner', 'qa-lead'];
const roster = () => (JSON.parse(read(ROOT, 'docs/qa-team/roster.json')) as { roles: Record<string, { model: string; budgetUsd: number }> }).roles;
const KEY = 'sk-fake-for-gate-6d';
const EMAIL = 'someone@example.test';

// ---- the fake claude ----
function makeStub(loggedIn: boolean) {
  const dir = tmpdir('d6-stub-');
  const script = `#!/usr/bin/env bash
D='${dir}'
if [ "$1" = auth ] && [ "$2" = status ]; then
  if [ -f "$D/loggedin" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai","email":"${EMAIL}","orgId":"org-FAKE","orgName":"Fake Org"}'; exit 0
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
  return {
    dir,
    calls: () => (fs.existsSync(path.join(dir, 'calls.log')) ? read(dir, 'calls.log').split('\n').filter(Boolean).map((l) => { const [role, key, args] = l.split('\t'); return { role, key, args }; }) : []),
  };
}
type Env = Record<string, string | undefined>;
function envFor(stub: { dir: string }, extra: Env = {}): Record<string, string> {
  const e: Env = { ...process.env, PATH: `${stub.dir}:${process.env.PATH}`, ANTHROPIC_API_KEY: undefined, QA_AUTH: undefined, QA_API_LOCK: undefined, TEAM_CONFIG: undefined, ...extra };
  return Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined)) as Record<string, string>;
}
const sh = (file: string, args: string[], env: Record<string, string>, cwd = ROOT, timeout = 300000) => {
  const r = spawnSync(file, args, { cwd, env, encoding: 'utf8', timeout });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};
const cfgFile = () => path.join(tmpdir('d6-cfg-'), 'team.json');
const team = (file: string, args: string[]) => node(['scripts/team-config.ts', ...args], { TEAM_CONFIG: file });
const show = (file: string) => JSON.parse(team(file, ['show', '--json']).stdout);

test('team-config: defaults, set, validation, the login lock', () => {
  const f = cfgFile();
  const d = team(f, ['show', '--json']);
  assert.equal(d.status, 0, out(d));
  const j = JSON.parse(d.stdout);
  assert.equal(j.exists, false);
  assert.equal(j.auth, 'api');
  assert.equal(j.lockApi, false);
  assert.equal(j.effectiveAuth, 'api');
  assert.deepEqual(Object.keys(j.roles).sort(), [...ROLES].sort());
  for (const r of ROLES) assert.deepEqual(j.roles[r], { model: roster()[r].model, default: roster()[r].model, budgetUsd: roster()[r].budgetUsd });
  for (const m of ['opus', 'sonnet', 'haiku']) assert.ok(j.models.includes(m), `${m} is selectable`);
  assert.ok(!fs.existsSync(f), 'showing never writes');
  assert.match(team(f, ['show']).stdout, /watcher/);

  // set a model per role: aliases and full ids
  assert.equal(team(f, ['set-model', 'watcher', 'haiku']).status, 0);
  assert.equal(team(f, ['set-model', 'qa-lead', 'claude-opus-5-5']).status, 0);
  const a = show(f);
  assert.equal(a.exists, true);
  assert.equal(a.roles.watcher.model, 'haiku');
  assert.equal(a.roles.watcher.default, roster().watcher.model, 'the roster default is still reported');
  assert.equal(a.roles['qa-lead'].model, 'claude-opus-5-5');
  assert.equal(a.roles.analyst.model, roster().analyst.model, 'untouched roles keep the roster model');
  // the roster itself is never edited
  assert.equal(roster().watcher.model, 'sonnet');

  // refusals leave the file as it was
  const before = read(f);
  for (const bad of [['set-model', 'nobody', 'haiku'], ['set-model', 'watcher', 'gpt-4'], ['set-model', 'watcher', 'opus; echo hi'], ['set-model', 'watcher', ''], ['set-auth', 'bogus'], ['lock-api', 'maybe'], ['frobnicate']]) {
    const r = team(f, bad);
    assert.equal(r.status, 2, `${bad.join(' ')}: ${out(r)}`);
  }
  assert.equal(read(f), before);

  // the lock: login only, api refused
  assert.equal(team(f, ['effective-auth']).stdout.trim(), 'api');
  assert.equal(team(f, ['locked']).stdout.trim(), 'false');
  assert.equal(team(f, ['lock-api', 'on']).status, 0);
  const l = show(f);
  assert.equal(l.lockApi, true);
  assert.equal(l.auth, 'subscription', 'locking switches the stored mode to the login');
  assert.equal(l.effectiveAuth, 'subscription');
  assert.equal(team(f, ['effective-auth']).stdout.trim(), 'subscription');
  assert.equal(team(f, ['locked']).stdout.trim(), 'true');
  const refused = team(f, ['set-auth', 'api']);
  assert.equal(refused.status, 2, out(refused));
  assert.match(out(refused), /locked/i);
  assert.equal(show(f).auth, 'subscription');
  assert.equal(team(f, ['lock-api', 'off']).status, 0);
  assert.equal(team(f, ['set-auth', 'api']).status, 0);
  assert.equal(show(f).effectiveAuth, 'api');
  assert.equal(team(f, ['set-auth', 'subscription']).status, 0);
  assert.equal(team(f, ['effective-auth']).stdout.trim(), 'subscription');

  // reset removes the file
  assert.equal(team(f, ['reset']).status, 0);
  assert.ok(!fs.existsSync(f));
  assert.equal(show(f).effectiveAuth, 'api');
  // a hand-broken file is refused, not silently ignored
  fs.writeFileSync(f, '{ not json');
  assert.equal(team(f, ['show', '--json']).status, 2);
  fs.writeFileSync(f, JSON.stringify({ models: { watcher: 'gpt-4' } }));
  assert.equal(team(f, ['show', '--json']).status, 2);
  fs.writeFileSync(f, JSON.stringify({ lockApi: true, auth: 'api' }));
  assert.equal(team(f, ['show', '--json']).status, 2, 'a file that says "lock" and "api" is refused');
});

test('the arena carries the effective models, the repository files stay as they are', () => {
  const f = cfgFile();
  assert.equal(team(f, ['set-model', 'watcher', 'haiku']).status, 0);
  assert.equal(team(f, ['set-model', 'analyst', 'claude-sonnet-5-5']).status, 0);
  const rosterBefore = read(ROOT, 'docs/qa-team/roster.json');
  const watcherBefore = read(ROOT, '.claude/agents/watcher.md');
  const arena = path.join(tmpdir('d6-arena-'), 'a');
  const b = node(['scripts/arena.ts', 'build', '--scenario', 'baseline-clean', '--out', arena], { TEAM_CONFIG: f, MOCK_STATE_DIR: tmpdir('d6-state-') });
  assert.equal(b.status, 0, out(b));
  const ar = JSON.parse(read(arena, 'docs/qa-team/roster.json')).roles;
  assert.equal(ar.watcher.model, 'haiku');
  assert.equal(ar.analyst.model, 'claude-sonnet-5-5');
  assert.equal(ar.runner.model, roster().runner.model);
  assert.equal(ar['qa-lead'].budgetUsd, roster()['qa-lead'].budgetUsd, 'budgets are not touched');
  assert.match(read(arena, '.claude/agents/watcher.md'), /^model: haiku$/m);
  assert.match(read(arena, '.claude/agents/analyst.md'), /^model: claude-sonnet-5-5$/m);
  assert.match(read(arena, '.claude/agents/qa-lead.md'), new RegExp(`^model: ${roster()['qa-lead'].model}$`, 'm'));
  assert.equal(read(ROOT, 'docs/qa-team/roster.json'), rosterBefore);
  assert.equal(read(ROOT, '.claude/agents/watcher.md'), watcherBefore);
  // without a config (no TEAM_CONFIG) the arena is exactly as before
  const plain = path.join(tmpdir('d6-arena-'), 'p');
  const p = node(['scripts/arena.ts', 'build', '--scenario', 'baseline-clean', '--out', plain], { MOCK_STATE_DIR: tmpdir('d6-state-'), TEAM_CONFIG: '' });
  assert.equal(p.status, 0, out(p));
  assert.equal(read(plain, 'docs/qa-team/roster.json'), rosterBefore);
});

// a throwaway project folder with a copy of run-agent.sh, so cost.tsv never lands in the owner's repository
function proj(models: Record<string, string> = {}) {
  const d = tmpdir('d6-proj-');
  fs.mkdirSync(path.join(d, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(d, 'docs/qa-team'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'scripts/run-agent.sh'), path.join(d, 'scripts/run-agent.sh'));
  fs.chmodSync(path.join(d, 'scripts/run-agent.sh'), 0o755);
  const r = JSON.parse(read(ROOT, 'docs/qa-team/roster.json'));
  for (const [role, m] of Object.entries(models)) r.roles[role].model = m;
  fs.writeFileSync(path.join(d, 'docs/qa-team/roster.json'), JSON.stringify(r, null, 2));
  fs.cpSync(path.join(ROOT, 'docs/qa-team/settings'), path.join(d, 'docs/qa-team/settings'), { recursive: true });
  return d;
}
const runAgent = (d: string, env: Record<string, string>, role = 'watcher') => sh('scripts/run-agent.sh', [role, 'task-1', 'Do the task.'], env, d);

test('run-agent passes the role model with --model, and honours the login lock', () => {
  const stub = makeStub(true);
  const d = proj({ watcher: 'haiku' });
  const w = runAgent(d, envFor(stub, { QA_AUTH: 'subscription' }), 'watcher');
  assert.equal(w.status, 0, out(w));
  assert.match(stub.calls()[0].args, /--model haiku(\s|$)/);
  const l = runAgent(d, envFor(stub, { QA_AUTH: 'subscription' }), 'qa-lead');
  assert.equal(l.status, 0, out(l));
  assert.ok(new RegExp(`--model ${roster()['qa-lead'].model}(\\s|$)`).test(stub.calls()[1].args), 'the roster model of the role');
  const rows = read(d, 'docs/qa-team/cost.tsv').trim().split('\n').map((x) => x.split('\t'));
  const mi = rows[0].indexOf('model');
  assert.equal(rows[1][mi], 'haiku');
  assert.equal(rows[2][mi], roster()['qa-lead'].model);
  // api mode passes it too
  const a = runAgent(d, envFor(stub, { ANTHROPIC_API_KEY: KEY }), 'watcher');
  assert.equal(a.status, 0, out(a));
  assert.match(stub.calls()[2].args, /--model haiku(\s|$)/);
  assert.ok(!out(a).includes(KEY));
  // the lock: api refused even with a key and an explicit QA_AUTH=api, nothing is called
  const n = stub.calls().length;
  for (const e of [{ QA_API_LOCK: '1', ANTHROPIC_API_KEY: KEY }, { QA_API_LOCK: '1', ANTHROPIC_API_KEY: KEY, QA_AUTH: 'api' }]) {
    const r = runAgent(d, envFor(stub, e));
    assert.equal(r.status, 2, out(r));
    assert.match(out(r), /api is locked/i);
    assert.ok(!out(r).includes(KEY));
  }
  assert.equal(stub.calls().length, n);
  // locked + subscription works, and still carries no key
  const ok = runAgent(d, envFor(stub, { QA_API_LOCK: '1', QA_AUTH: 'subscription', ANTHROPIC_API_KEY: KEY }));
  assert.equal(ok.status, 0, out(ok));
  assert.equal(stub.calls()[n].key, 'no');
});

test('cost-report lists the models used per role', () => {
  const d = tmpdir('d6-cost-');
  const H = 'date\trole\tmodel\tmode\tinput_tokens\toutput_tokens\tusd\ttask\tcache_read_tokens\tcache_creation_tokens\tduration_ms\tturns\tauth';
  const row = (role: string, model: string) => ['2026-03-16', role, model, 'live', 1000, 100, '0.1000', 't', 5000, 300, 4000, 2, 'subscription'].join('\t');
  const f = path.join(d, 'c.tsv');
  fs.writeFileSync(f, [H, row('watcher', 'sonnet'), row('watcher', 'haiku'), row('qa-lead', 'claude-opus-5-5')].join('\n') + '\n');
  const j = JSON.parse(node(['scripts/cost-report.ts', '--tsv', f, '--json']).stdout);
  assert.deepEqual(j.models, { 'qa-lead': ['claude-opus-5-5'], watcher: ['haiku', 'sonnet'] });
  assert.equal(j.roles.watcher.runs, 2, 'the per-role fields are unchanged');
  assert.deepEqual(Object.keys(j.roles.watcher).sort(), ['cache_creation_tokens', 'cache_read_tokens', 'duration_ms', 'input_tokens', 'output_tokens', 'runs', 'turns', 'usd']);
  const t = node(['scripts/cost-report.ts', '--tsv', f]);
  assert.equal(t.status, 0, out(t));
  assert.match(t.stdout, /haiku/);
  assert.match(t.stdout, /claude-opus-5-5/);
});

test('the bench follows the team config: login by default, models per role, the lock', () => {
  const stub = makeStub(true);
  const fresh = () => ({ MOCK_STATE_DIR: tmpdir('d6-state-'), BUNDLE_DIR: path.join(tmpdir('d6-bundle-'), 'b'), ARENA_DIR: path.join(tmpdir('d6-arena-'), 'a') });
  const f = cfgFile();
  assert.equal(team(f, ['set-auth', 'subscription']).status, 0);
  assert.equal(team(f, ['set-model', 'watcher', 'haiku']).status, 0);
  assert.equal(team(f, ['set-model', 'qa-lead', 'claude-opus-5-5']).status, 0);
  // no --auth, a key in the environment: the config says login, so no key reaches any role
  const env = fresh();
  const r = sh('./scripts/demo-bench.sh', ['--scenario', 'baseline-clean', '--agents', '--yes'], envFor(stub, { ...env, TEAM_CONFIG: f, ANTHROPIC_API_KEY: KEY }));
  assert.equal(r.status, 0, out(r));
  const lines = r.stdout.split('\n').filter(Boolean);
  assert.equal(lines[0], 'MODE bench scenario=baseline-clean team=agents runs=recorded');
  assert.ok(lines.includes('AUTH subscription'));
  assert.ok(lines.includes('COST total_usd=1.50 basis=api-equivalent roles=5'));
  assert.equal(lines[lines.length - 1], 'Demo complete.');
  const calls = stub.calls();
  assert.deepEqual(calls.map((c) => c.role), ROLES);
  assert.ok(calls.every((c) => c.key === 'no'));
  assert.ok(!out(r).includes(KEY));
  const model = (role: string) => /--model (\S+)/.exec(calls.find((c) => c.role === role)!.args)?.[1];
  assert.equal(model('watcher'), 'haiku');
  assert.equal(model('qa-lead'), 'claude-opus-5-5');
  assert.equal(model('analyst'), roster().analyst.model);
  const cj = JSON.parse(read(env.BUNDLE_DIR, 'cost.json'));
  assert.deepEqual(cj.models.watcher, ['haiku']);
  assert.deepEqual(cj.models['qa-lead'], ['claude-opus-5-5']);
  // the owner's roster and agent files are untouched
  assert.equal(roster().watcher.model, 'sonnet');

  // the lock: api refused in every spelling, before the money gate and before any call
  assert.equal(team(f, ['lock-api', 'on']).status, 0);
  const n = stub.calls().length;
  for (const args of [['--auth', 'api'], []]) {
    const e = fresh();
    const x = sh('./scripts/demo-bench.sh', ['--scenario', 'baseline-clean', '--agents', '--yes', ...args], envFor(stub, { ...e, TEAM_CONFIG: f, ANTHROPIC_API_KEY: KEY, QA_AUTH: args.length ? undefined : 'api' }));
    assert.equal(x.status, 2, out(x));
    assert.match(out(x), /api is locked/i);
    assert.ok(!out(x).includes(KEY));
  }
  assert.equal(stub.calls().length, n, 'no model call on a refusal');
  // locked, no flag: the login
  const e2 = fresh();
  const ok = sh('./scripts/demo-bench.sh', ['--scenario', 'baseline-clean', '--agents', '--yes'], envFor(stub, { ...e2, TEAM_CONFIG: f, ANTHROPIC_API_KEY: KEY }));
  assert.equal(ok.status, 0, out(ok));
  assert.ok(stub.calls().slice(n).every((c) => c.key === 'no'));
});

// ---- the UI ----
type Ui = { port: number; env: Record<string, string>; stop: () => Promise<void> };
async function startUi(stub: { dir: string }, extra: Env = {}): Promise<Ui> {
  const root = tmpdir('d6ui-');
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
  return { port: Number(m![1]), env, stop: () => new Promise<void>((res) => { if (child.exitCode !== null) return res(); child.once('exit', () => res()); child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 4000); }) };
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
  name, description: 'team scenario', clock: '2026-03-16T08:00:00Z', bugs: { backend: [], web: [], mobile: [] }, modes: [],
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

test('GET/PUT/DELETE /api/team', async () => {
  const stub = makeStub(true);
  const f = cfgFile();
  const ui = await startUi(stub, { TEAM_CONFIG: f });
  try {
    const g = await req(ui, 'GET', '/api/team');
    assert.equal(g.status, 200, g.text);
    assert.equal(g.body.exists, false);
    assert.equal(g.body.effectiveAuth, 'api');
    assert.deepEqual(Object.keys(g.body.roles).sort(), [...ROLES].sort());
    assert.equal(g.body.roles.watcher.default, roster().watcher.model);
    for (const m of ['opus', 'sonnet', 'haiku']) assert.ok(g.body.models.includes(m));
    // non-GET needs the UI header
    const noHeader = await new Promise<number>((resolve) => {
      const r = http.request({ host: '127.0.0.1', port: ui.port, method: 'PUT', path: '/api/team', headers: { 'content-type': 'application/json' } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      r.end(JSON.stringify({ auth: 'subscription' }));
    });
    assert.equal(noHeader, 403);

    const p = await req(ui, 'PUT', '/api/team', { models: { watcher: 'haiku', 'qa-lead': 'claude-opus-5-5' }, auth: 'subscription' });
    assert.equal(p.status, 200, p.text);
    assert.equal(p.body.exists, true);
    assert.equal(p.body.roles.watcher.model, 'haiku');
    assert.equal(p.body.roles['qa-lead'].model, 'claude-opus-5-5');
    assert.equal(p.body.effectiveAuth, 'subscription');
    // the same file the command line reads
    assert.equal(show(f).roles.watcher.model, 'haiku');
    assert.equal((await req(ui, 'GET', '/api/team')).body.roles.watcher.model, 'haiku');
    // /api/auth follows the settings (the shape of 6C is unchanged)
    const au = await req(ui, 'GET', '/api/auth');
    assert.equal(au.body.mode, 'subscription');
    assert.deepEqual(Object.keys(au.body).sort(), ['apiKeyPresent', 'authMethod', 'loggedIn', 'mode']);

    // refusals: 400 with { error, problems }, and nothing changes
    const before = read(f);
    for (const bad of [{ models: { nobody: 'haiku' } }, { models: { watcher: 'gpt-4' } }, { models: { watcher: 'opus; echo hi' } }, { models: { watcher: 5 } }, { auth: 'bogus' }, { lockApi: 'yes' }, { surprise: 1 }, { lockApi: true, auth: 'api' }]) {
      const r = await req(ui, 'PUT', '/api/team', bad);
      assert.equal(r.status, 400, JSON.stringify(bad) + ' ' + r.text);
      assert.ok(typeof r.body.error === 'string' && Array.isArray(r.body.problems));
    }
    assert.equal(read(f), before);

    // the lock
    const l = await req(ui, 'PUT', '/api/team', { lockApi: true });
    assert.equal(l.status, 200, l.text);
    assert.equal(l.body.lockApi, true);
    assert.equal(l.body.auth, 'subscription');
    const la = await req(ui, 'PUT', '/api/team', { auth: 'api' });
    assert.equal(la.status, 400);
    assert.match(la.text, /locked/i);

    // reset
    const d = await req(ui, 'DELETE', '/api/team');
    assert.equal(d.status, 200, d.text);
    assert.equal(d.body.exists, false);
    assert.equal(d.body.roles.watcher.model, roster().watcher.model);
    assert.ok(!fs.existsSync(f));
    assert.equal((await req(ui, 'GET', '/api/auth')).body.mode, 'api');
    assert.ok(!g.text.includes(f), 'the file path is not served');
  } finally { await ui.stop(); }
});

test('a UI run uses the settings: login by default, the models, the lock', async () => {
  const stub = makeStub(true);
  const f = cfgFile();
  const ui = await startUi(stub, { TEAM_CONFIG: f, ANTHROPIC_API_KEY: KEY });
  try {
    await keyed(ui, 'teamrun');
    assert.equal((await req(ui, 'PUT', '/api/team', { auth: 'subscription', models: { watcher: 'haiku' } })).status, 200);
    // no auth in the request: the settings decide (the login), and the key of the server environment is not used
    const s = await req(ui, 'POST', '/api/run', { scenario: 'teamrun', team: 'agents', runs: 'recorded', yes: true });
    assert.equal(s.status, 202, s.text);
    const done = await waitRun(ui, s.body.id);
    assert.equal(done.status, 'done', done.log);
    assert.equal(done.cost.basis, 'api-equivalent');
    assert.deepEqual(done.cost.models.watcher, ['haiku']);
    assert.match(done.log, /AUTH subscription/);
    const calls = stub.calls();
    assert.equal(calls.length, 5);
    assert.ok(calls.every((c) => c.key === 'no'));
    assert.match(calls.find((c) => c.role === 'watcher')!.args, /--model haiku(\s|$)/);
    assert.ok(!done.log.includes(KEY));
    // lock: an explicit api request is refused with 400, no run is created, nothing is called
    assert.equal((await req(ui, 'PUT', '/api/team', { lockApi: true })).status, 200);
    const runsBefore = (await req(ui, 'GET', '/api/runs')).body.length;
    const refused = await req(ui, 'POST', '/api/run', { scenario: 'teamrun', team: 'agents', runs: 'recorded', yes: true, auth: 'api' });
    assert.equal(refused.status, 400, refused.text);
    assert.match(refused.text, /locked/i);
    assert.equal((await req(ui, 'GET', '/api/runs')).body.length, runsBefore);
    assert.equal(stub.calls().length, 5);
    // a recorded-team run is not affected by the lock
    const rec = await req(ui, 'POST', '/api/run', { scenario: 'teamrun', team: 'recorded' });
    assert.equal(rec.status, 202, rec.text);
    assert.equal((await waitRun(ui, rec.body.id)).status, 'done');
  } finally { await ui.stop(); }
});

function fakeBin() {
  const bin = tmpdir('d6-bin-');
  const devices = { devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-26-0': [
    { name: 'iPhone 17 Pro', udid: 'U-AAAA', state: 'Shutdown', isAvailable: true },
    { name: 'iPhone 17', udid: 'U-BBBB', state: 'Booted', isAvailable: true },
  ] } };
  fs.writeFileSync(path.join(bin, 'xcrun'), `#!/usr/bin/env bash\nif [ "$1" = simctl ]; then cat <<'EOF'\n${JSON.stringify(devices)}\nEOF\nexit 0; fi\nexit 1\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'adb'), '#!/usr/bin/env bash\necho "Android Debug Bridge version fake"\n', { mode: 0o755 });
  return bin;
}
const minimalPath = (first: string) => `${first}:${path.dirname(process.execPath)}:/usr/bin:/bin`;

test('GET /api/apps: addresses, what is up, simulators, Android tools', async () => {
  const stub = makeStub(true);
  const ports = { web: await freePort(), be: await freePort(), payment: await freePort(), sellers: await freePort(), shipping: await freePort() };
  const listener = http.createServer((_q, s) => { s.writeHead(200); s.end('ok'); });
  await new Promise<void>((r) => listener.listen(ports.web, '127.0.0.1', () => r()));
  listener.unref(); // a failing assertion must not keep the gate process alive
  const sdk = tmpdir('d6-sdk-');
  fs.mkdirSync(path.join(sdk, 'emulator'));
  fs.writeFileSync(path.join(sdk, 'emulator', 'emulator'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  const base: Env = { WEB_PORT: String(ports.web), BE_PORT: String(ports.be), PAYMENT_PORT: String(ports.payment), SELLERS_PORT: String(ports.sellers), SHIPPING_PORT: String(ports.shipping), HOME: tmpdir('d6-home-'), TEAM_CONFIG: cfgFile() };
  const ui = await startUi(stub, { ...base, PATH: minimalPath(fakeBin()), ANDROID_HOME: sdk });
  try {
    const a = await req(ui, 'GET', '/api/apps');
    assert.equal(a.status, 200, a.text);
    const svc = (n: string) => a.body.services.find((s: any) => s.name === n);
    assert.deepEqual(a.body.services.map((s: any) => s.name).sort(), ['backend', 'payment', 'sellers', 'shipping', 'web']);
    assert.equal(svc('web').url, `http://127.0.0.1:${ports.web}`);
    assert.equal(svc('backend').url, `http://127.0.0.1:${ports.be}`);
    assert.equal(svc('payment').url, `http://127.0.0.1:${ports.payment}`);
    assert.equal(svc('web').up, true, 'something answers on the web port');
    for (const n of ['backend', 'payment', 'sellers', 'shipping']) assert.equal(svc(n).up, false, `${n} is down`);
    assert.equal(a.body.stack.running, false);
    assert.equal(a.body.signIn.mailbox, `http://127.0.0.1:${ports.be}/admin/mailbox`);
    assert.match(a.body.stackCommand, /control\/cli\.ts stack start/);
    // iOS: the simulators the machine reports, and the command
    assert.deepEqual(a.body.ios.simulators.map((s: any) => [s.name, s.udid, s.state]), [['iPhone 17 Pro', 'U-AAAA', 'Shutdown'], ['iPhone 17', 'U-BBBB', 'Booted']]);
    assert.ok(a.body.ios.commands.some((c: string) => /expo run:ios/.test(c)));
    // Android: tools found
    assert.equal(a.body.android.adb, true);
    assert.equal(a.body.android.emulator, true);
    assert.equal(a.body.android.sdk, true);
    assert.ok(a.body.android.commands.some((c: string) => /expo prebuild/.test(c)));
    assert.ok(a.body.android.commands.some((c: string) => /expo run:android/.test(c)));
    // it starts nothing and changes nothing
    assert.equal((await req(ui, 'GET', '/api/stack')).body.running, false);
  } finally { await ui.stop(); }
  // a machine without the Android tools
  const empty = tmpdir('d6-empty-');
  const ui2 = await startUi(stub, { ...base, PATH: minimalPath(empty), ANDROID_HOME: undefined, ANDROID_SDK_ROOT: undefined });
  try {
    const a = await req(ui2, 'GET', '/api/apps');
    assert.equal(a.status, 200, a.text);
    assert.deepEqual([a.body.android.adb, a.body.android.emulator, a.body.android.sdk], [false, false, false]);
    assert.ok(Array.isArray(a.body.android.commands) && a.body.android.commands.length > 0, 'the commands are still shown');
    assert.equal(a.body.services.find((s: any) => s.name === 'web').up, true);
  } finally { await ui2.stop(); listener.close(); }
});

test('the page has the Team and Apps panels', () => {
  const all = ['index.html', 'app.js'].map((f) => read(ROOT, 'control/ui', f)).join('\n');
  for (const id of ['ui-tab-team', 'ui-team', 'ui-team-auth', 'ui-team-lock-api', 'ui-team-save', 'ui-team-reset', 'ui-team-status', 'ui-team-model-', 'ui-tab-apps', 'ui-apps', 'ui-apps-web', 'ui-apps-services', 'ui-apps-ios', 'ui-apps-android', 'ui-apps-status']) {
    assert.ok(all.includes(id), `test id ${id} missing`);
  }
  assert.ok(/\/api\/team/.test(all) && /\/api\/apps/.test(all));
  assert.ok(!/https?:\/\/(?!127\.0\.0\.1|localhost)/.test(read(ROOT, 'control/ui/index.html')), 'no network resources in the page');
});

test('docs and own tests', () => {
  const guide = read(ROOT, 'docs/mock-project-guide.md');
  assert.ok(/Choosing the models and the billing/.test(guide) && /Opening the apps yourself/.test(guide));
  for (const s of ['team.json', 'TEAM_CONFIG', 'extra usage', '--model', '127.0.0.1:5173', 'admin/mailbox', 'expo run:ios', 'expo prebuild', 'Android Studio', 'adb']) assert.ok(guide.includes(s), `the guide must mention ${s}`);
  assert.ok(/Phase 6D/.test(read(ROOT, 'docs/mock-project-decisions.md')));
  const cr = read(ROOT, 'control/README.md');
  assert.ok(/\/api\/team/.test(cr) && /\/api\/apps/.test(cr));
  assert.ok(fs.existsSync(path.join(ROOT, 'scripts/team-config.ts')));
  const dirs = ['control/test', 'scripts/test'];
  const files = dirs.flatMap((d) => fs.readdirSync(path.join(ROOT, d)).filter((f) => /(team|apps)/i.test(f)).map((f) => path.join(d, f)));
  assert.ok(files.length >= 1, 'own test files with team/apps in the name');
  const n = files.reduce((s, f) => s + [...read(ROOT, f).matchAll(/^\s*test\(/gm)].length, 0);
  assert.ok(n >= 8, `at least 8 own tests, found ${n}`);
});
