// Gate for phase 7A: a persistent workspace and single-role runs. OWNER-ONLY: do not edit.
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
const ROLES = ['watcher', 'analyst', 'automation-engineer', 'runner', 'qa-lead'];
const roster = () => (JSON.parse(read(ROOT, 'docs/qa-team/roster.json')) as { roles: Record<string, { model: string; budgetUsd: number }> }).roles;
const KEY = 'sk-fake-for-gate-7a';
const DATE = '2026-03-16';
type Env = Record<string, string | undefined>;

// ---- the fake claude: logs role, key presence, args and the sha of the role's brief; options by marker files ----
function makeStub(loggedIn = true) {
  const dir = tmpdir('d7-stub-');
  const script = `#!/usr/bin/env bash
D='${dir}'
if [ "$1" = "--version" ]; then echo "2.1.330 (Claude Code)"; exit 0; fi
if [ "$1" = auth ] && [ "$2" = status ]; then
  if [ -f "$D/loggedin" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0
  else echo '{"loggedIn":false}'; exit 1; fi
fi
role="\${QA_ROLE:-unknown}"
key=no; [ -n "\${ANTHROPIC_API_KEY+x}" ] && key=yes
sha=none; f=$(ls docs/qa-team/lead/tasks/*-bench-$role.md 2>/dev/null | tail -1); [ -n "$f" ] && sha=$(shasum "$f" | cut -d' ' -f1)
printf '%s\\t%s\\t%s\\t%s\\n' "$role" "$key" "$sha" "$*" >> "$D/calls.log"
[ -f "$D/slow" ] && sleep 30
[ -f "$D/fail" ] && exit 3
case "$role" in watcher) n=1;; analyst) n=2;; automation-engineer) n=3;; runner) n=4;; qa-lead) n=5;; *) n=9;; esac
printf '{"type":"result","result":"ok","total_cost_usd":%s,"usage":{"input_tokens":%d,"output_tokens":%d,"cache_read_input_tokens":%d,"cache_creation_input_tokens":%d},"duration_ms":%d,"num_turns":%d}\\n' "0.$n" $((n*1000)) $((n*100)) $((n*5000)) $((n*300)) $((n*4000)) $((n*2))
`;
  fs.writeFileSync(path.join(dir, 'claude'), script, { mode: 0o755 });
  if (loggedIn) fs.writeFileSync(path.join(dir, 'loggedin'), '1');
  return {
    dir,
    set: (name: string, on: boolean) => { const f = path.join(dir, name); if (on) fs.writeFileSync(f, '1'); else fs.rmSync(f, { force: true }); },
    calls: () => (fs.existsSync(path.join(dir, 'calls.log')) ? read(dir, 'calls.log').split('\n').filter(Boolean).map((l) => { const [role, key, sha, args] = l.split('\t'); return { role, key, sha, args }; }) : []),
  };
}
const sha1 = (s: string) => crypto.createHash('sha1').update(s).digest('hex');

// ---- the commands ----
const wsPath = () => path.join(tmpdir('d7-ws-'), 'workspace');
function envFor(stub: { dir: string } | null, extra: Env = {}): Record<string, string> {
  const e: Env = { ...process.env, ANTHROPIC_API_KEY: undefined, QA_AUTH: undefined, QA_API_LOCK: undefined, TEAM_CONFIG: undefined, QA_WORKSPACE: undefined, ...extra };
  if (stub) e.PATH = `${stub.dir}:${process.env.PATH}`;
  return Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined)) as Record<string, string>;
}
function ws(args: string[], stub: { dir: string } | null, extra: Env = {}, timeout = 300000) {
  const r = spawnSync('node', ['scripts/workspace.ts', ...args], { cwd: ROOT, env: envFor(stub, extra), encoding: 'utf8', timeout });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}
const cfgFile = (content?: object) => { const f = path.join(tmpdir('d7-cfg-'), 'team.json'); if (content) fs.writeFileSync(f, JSON.stringify(content)); return f; };
const walk = (dir: string, base = dir): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(path.join(dir, d.name), base) : [path.relative(base, path.join(dir, d.name))]));
const snapshot = (dir: string, skip: (rel: string) => boolean = () => false): Record<string, string> =>
  Object.fromEntries(walk(dir).filter((r) => !skip(r)).sort().map((r) => [r, sha1(fs.readFileSync(path.join(dir, r), 'utf8'))]));
const put = (root: string, rel: string, text: string) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; };
const briefFile = (root: string, role: string) => path.join(root, 'docs/qa-team/lead/tasks', `${DATE}-bench-${role}.md`);
const status = (stub: { dir: string } | null, env: Env) => JSON.parse(ws(['status', '--json'], stub, env).stdout);
function freshArena(scenario: string) {
  const dir = path.join(tmpdir('d7-fresh-'), 'a');
  const r = spawnSync('node', ['scripts/arena.ts', 'build', '--scenario', scenario, '--out', dir], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return dir;
}

// ---- 1. init ----
test('init: the location rules, the refusals, the layout, no answer key', () => {
  const stub = makeStub();
  // inside the repository: refused, nothing created
  const inside = path.join(ROOT, 'gate-7a-inside');
  const bad = ws(['init', '--scenario', 'baseline-clean'], stub, { QA_WORKSPACE: inside });
  assert.equal(bad.status, 2, out(bad));
  assert.match(out(bad), /outside the repository/);
  assert.ok(!fs.existsSync(inside), 'nothing was created inside the repository');
  // the default location
  const home = tmpdir('d7-home-');
  const env = envFor(null, {});
  env.HOME = home;
  const pth = spawnSync('node', ['scripts/workspace.ts', 'path'], { cwd: ROOT, env, encoding: 'utf8' });
  assert.equal(pth.status, 0, pth.stdout + pth.stderr);
  const def = pth.stdout.trim();
  assert.ok(def.startsWith(home) || def.startsWith(fs.realpathSync(home)), `the default is under the home folder: ${def}`);
  assert.match(def, /qa-workspace\/tokenmart$/);
  // an unknown scenario
  const w = wsPath();
  const unk = ws(['init', '--scenario', 'no-such-scenario'], stub, { QA_WORKSPACE: w });
  assert.equal(unk.status, 2, out(unk));
  assert.ok(!fs.existsSync(path.join(w, '.workspace.json')));
  // a folder that is not a workspace and not empty: never touched
  put(w, 'precious.txt', 'mine');
  const foreign = ws(['init', '--scenario', 'baseline-clean'], stub, { QA_WORKSPACE: w });
  assert.equal(foreign.status, 2, out(foreign));
  assert.match(out(foreign), /already exists/);
  assert.equal(read(w, 'precious.txt'), 'mine');
  assert.ok(!fs.existsSync(path.join(w, '.workspace.json')), 'no marker in a foreign folder');
  fs.rmSync(path.join(w, 'precious.txt'));
  // a good init
  const ok = ws(['init', '--scenario', 'baseline-clean'], stub, { QA_WORKSPACE: w });
  assert.equal(ok.status, 0, out(ok));
  const marker = JSON.parse(read(w, '.workspace.json'));
  assert.equal(marker.project, 'tokenmart');
  assert.equal(marker.scenario, 'baseline-clean');
  assert.ok(!Number.isNaN(Date.parse(marker.createdAt)) && !Number.isNaN(Date.parse(marker.refreshedAt)));
  for (const p of ['inputs', '.claude/agents/watcher.md', '.claude/hooks/pretool-guard.mjs', 'docs/qa-team/roster.json', 'docs/qa-team/settings/runner.json', 'scripts/run-agent.sh', '.arena']) assert.ok(fs.existsSync(path.join(w, p)), `${p} is in the workspace`);
  for (const r of ROLES) assert.ok(fs.existsSync(briefFile(w, r)), `the brief of ${r}`);
  const files = walk(w);
  assert.ok(!files.some((f) => /expected\.ya?ml$|registry/.test(f)), 'no answer key and no registry in the workspace');
  // again: refused
  const again = ws(['init', '--scenario', 'baseline-clean'], stub, { QA_WORKSPACE: w });
  assert.equal(again.status, 2, out(again));
  assert.match(out(again), /already exists/);
});

// ---- 2. refresh keeps what the roles made ----
test('refresh brings new inputs in and keeps every output byte for byte', () => {
  const stub = makeStub();
  const w = wsPath();
  const E = { QA_WORKSPACE: w };
  assert.equal(ws(['init', '--scenario', 'baseline-clean'], stub, E).status, 0);
  const keep: Record<string, string> = {
    'docs/cases/mine.md': 'case one',
    'docs/qa-team/watch/2026-03-16.md': 'watch note',
    'docs/qa-team/runs/2026-03-16-nightly.md': 'nightly',
    'docs/qa-team/testid-requests.md': 'ids',
    'docs/qa-team/cost.tsv': 'date\trole\n1\twatcher\n',
    'e2e/flows/web/a.yaml': 'flow',
    'docs/qa-team/lead/reviews/r.md': 'review',
    'docs/qa-team/lead/tasks/notes.md': 'a task note that is not a brief',
    'results/artifacts/log.txt': 'artifact',
    '.runs/20260101-000000-abcd.json': '{}',
  };
  for (const [rel, text] of Object.entries(keep)) put(w, rel, text);
  put(w, 'inputs/junk.txt', 'stale input');
  fs.appendFileSync(path.join(w, 'scripts/run-agent.sh'), '\n# tampered\n');
  put(w, 'results/runs.jsonl', '{"stale":true}\n');
  const markerBefore = JSON.parse(read(w, '.workspace.json'));
  const conflicting = freshArena('conflicting-specs');
  const insBase = snapshot(freshArena('baseline-clean'), (r) => !r.startsWith('inputs/'));
  const insConf = snapshot(conflicting, (r) => !r.startsWith('inputs/'));
  assert.notDeepEqual(insBase, insConf, 'the two scenarios have different inputs (the test is meaningful)');

  const before = snapshot(w, (r) => r.startsWith('inputs/') || r.startsWith('.claude/') || r.startsWith('scripts/') || r === '.workspace.json' || r === 'results/runs.jsonl' || /^docs\/qa-team\/(roster\.json|source-hierarchy\.md)$/.test(r) || r.startsWith('docs/qa-team/settings/') || /-bench-[a-z-]+\.md$/.test(r));
  const r = ws(['refresh', '--scenario', 'conflicting-specs'], stub, E);
  assert.equal(r.status, 0, out(r));
  // the inputs side is the fresh arena of the new scenario
  const fresh = snapshot(conflicting);
  const now = snapshot(w);
  for (const rel of Object.keys(fresh)) {
    if (rel.startsWith('inputs/') || rel.startsWith('.claude/') || rel.startsWith('scripts/') || rel === 'docs/qa-team/roster.json' || rel === 'docs/qa-team/source-hierarchy.md' || rel.startsWith('docs/qa-team/settings/') || /^docs\/qa-team\/lead\/tasks\/.*-bench-[a-z-]+\.md$/.test(rel) || rel === 'results/runs.jsonl') {
      assert.equal(now[rel], fresh[rel], `${rel} is the fresh one`);
    }
  }
  assert.ok(!fs.existsSync(path.join(w, 'inputs/junk.txt')), 'the inputs folder is replaced as a whole');
  // everything the roles made is untouched
  for (const [rel, text] of Object.entries(keep)) assert.equal(read(w, rel), text, `${rel} must be kept`);
  const after = snapshot(w, (r) => r.startsWith('inputs/') || r.startsWith('.claude/') || r.startsWith('scripts/') || r === '.workspace.json' || r === 'results/runs.jsonl' || /^docs\/qa-team\/(roster\.json|source-hierarchy\.md)$/.test(r) || r.startsWith('docs/qa-team/settings/') || /-bench-[a-z-]+\.md$/.test(r));
  assert.deepEqual(after, before, 'nothing else changed');
  const marker = JSON.parse(read(w, '.workspace.json'));
  assert.equal(marker.scenario, 'conflicting-specs');
  assert.equal(marker.createdAt, markerBefore.createdAt);
  assert.ok(Date.parse(marker.refreshedAt) >= Date.parse(markerBefore.refreshedAt));
  // no scenario given: the current one stays
  assert.equal(ws(['refresh'], stub, E).status, 0);
  assert.equal(JSON.parse(read(w, '.workspace.json')).scenario, 'conflicting-specs');
  // an unknown scenario changes nothing
  const snap = snapshot(w);
  const unk = ws(['refresh', '--scenario', 'no-such-scenario'], stub, E);
  assert.equal(unk.status, 2, out(unk));
  assert.deepEqual(snapshot(w), snap);
  // no workspace at all
  const none = ws(['refresh'], stub, { QA_WORKSPACE: wsPath() });
  assert.equal(none.status, 2, out(none));
  // an edited brief is reset by a refresh, and the output says so
  assert.equal(ws(['brief-set', 'watcher', '--file', put(tmpdir('d7-b-'), 'b.md', 'my brief')], stub, E).status, 0);
  const rr = ws(['refresh'], stub, E);
  assert.equal(rr.status, 0, out(rr));
  assert.match(out(rr), /brief/i);
  assert.equal(status(stub, E).roles[0].brief.edited, false);
  assert.ok(!fs.existsSync(briefFile(w, 'watcher') + '.orig'));
});

// ---- 3. status ----
test('status: the shape, the outputs of each role, no workspace', () => {
  const stub = makeStub();
  const w = wsPath();
  const E = { QA_WORKSPACE: w };
  const none = ws(['status', '--json'], stub, E);
  assert.equal(none.status, 0, out(none));
  const n = JSON.parse(none.stdout);
  assert.equal(n.exists, false);
  assert.deepEqual(n.roles, []);
  assert.equal(n.running, null);
  assert.equal(ws(['init', '--scenario', 'baseline-clean'], stub, E).status, 0);
  put(w, 'docs/qa-team/watch/2026-03-16.md', 'w');
  put(w, 'docs/cases/signin.md', 'c');
  put(w, 'docs/qa-team/testid-requests.md', 't');
  put(w, 'e2e/flows/web/x.yaml', 'f');
  put(w, 'docs/qa-team/runs/n.md', 'r');
  put(w, 'docs/qa-team/lead/reviews/2026-03-16-review.md', 'v');
  put(w, 'docs/qa-team/lead/tickets-to-file.json', '[]');
  const s = status(stub, E);
  assert.equal(s.exists, true);
  assert.equal(fs.realpathSync(s.path), fs.realpathSync(w));
  assert.equal(s.scenario, 'baseline-clean');
  assert.ok(s.createdAt && s.refreshedAt);
  assert.equal(s.running, null);
  assert.deepEqual(s.roles.map((r: any) => r.role), ROLES, 'the roles in their order');
  for (const r of s.roles) {
    assert.equal(r.model, roster()[r.role].model);
    assert.equal(r.brief.file, `docs/qa-team/lead/tasks/${DATE}-bench-${r.role}.md`);
    assert.equal(r.brief.text, read(briefFile(w, r.role)));
    assert.equal(r.brief.edited, false);
    assert.equal(r.lastRun, null);
  }
  const outs = (role: string) => s.roles.find((r: any) => r.role === role).outputs.sort();
  assert.deepEqual(outs('watcher'), ['docs/qa-team/watch/2026-03-16.md']);
  assert.deepEqual(outs('analyst'), ['docs/cases/signin.md']);
  assert.deepEqual(outs('automation-engineer'), ['docs/qa-team/testid-requests.md', 'e2e/flows/web/x.yaml']);
  assert.deepEqual(outs('runner'), ['docs/qa-team/runs/n.md']);
  assert.deepEqual(outs('qa-lead'), ['docs/qa-team/lead/reviews/2026-03-16-review.md', 'docs/qa-team/lead/tickets-to-file.json']);
  assert.match(ws(['status'], stub, E).stdout, /watcher/);
  // a team setting shows as the effective model
  const cfg = cfgFile({ models: { watcher: 'haiku' } });
  assert.equal(status(stub, { ...E, TEAM_CONFIG: cfg }).roles[0].model, 'haiku');
});

// ---- 4. run-role ----
test('run-role: refusals, the model of the team, the login, records, failures', () => {
  const stub = makeStub();
  const w = wsPath();
  const E: Env = { QA_WORKSPACE: w };
  // no workspace, unknown role
  assert.equal(ws(['run-role', 'watcher'], stub, E).status, 2);
  assert.equal(ws(['init', '--scenario', 'baseline-clean'], stub, E).status, 0);
  assert.equal(ws(['run-role', 'nobody', '--auth', 'subscription'], stub, E).status, 2);
  assert.equal(stub.calls().length, 0);

  // the login, the team's model
  const f = cfgFile({ auth: 'subscription', models: { watcher: 'haiku', 'qa-lead': 'claude-opus-5-5' } });
  const T: Env = { ...E, TEAM_CONFIG: f, ANTHROPIC_API_KEY: KEY };
  const r = ws(['run-role', 'watcher'], stub, T);
  assert.equal(r.status, 0, out(r));
  let calls = stub.calls();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].role, 'watcher');
  assert.equal(calls[0].key, 'no', 'the login run never carries the key of the environment');
  assert.match(calls[0].args, /--model haiku(\s|$)/);
  assert.ok(calls[0].args.includes(`Work your brief: docs/qa-team/lead/tasks/${DATE}-bench-watcher.md.`), calls[0].args);
  assert.match(read(w, 'docs/qa-team/roster.json'), /"model":\s*"haiku"/);
  assert.match(read(w, '.claude/agents/watcher.md'), /^model:\s*haiku\s*$/m);
  const runs = fs.readdirSync(path.join(w, '.runs')).filter((x) => x.endsWith('.json'));
  assert.equal(runs.length, 1);
  const rec = JSON.parse(read(w, '.runs', runs[0]));
  assert.match(rec.id, /^\d{8}-\d{6}-[0-9a-f]{4}$/);
  assert.equal(rec.role, 'watcher');
  assert.equal(rec.status, 'done');
  assert.equal(rec.auth, 'subscription');
  assert.equal(rec.model, 'haiku');
  assert.equal(rec.usd, 0.1);
  assert.equal(rec.turns, 2);
  assert.equal(rec.durationMs, 4000);
  assert.equal(rec.exitCode, 0);
  assert.ok(rec.startedAt && rec.finishedAt);
  assert.ok(fs.existsSync(path.join(w, '.runs', runs[0].replace(/\.json$/, '.log'))));
  assert.match(read(w, 'docs/qa-team/cost.tsv'), /watcher\thaiku/);
  const s = status(stub, T);
  assert.equal(s.roles[0].lastRun.id, rec.id);
  assert.equal(s.roles[0].lastRun.status, 'done');
  assert.equal(s.roles[0].lastRun.usd, 0.1);
  assert.equal(s.roles[1].lastRun, null);

  // a model changed in the team applies to the next run without a refresh
  assert.equal(spawnSync('node', ['scripts/team-config.ts', 'set-model', 'watcher', 'sonnet'], { cwd: ROOT, env: envFor(null, { TEAM_CONFIG: f }), encoding: 'utf8' }).status, 0);
  assert.equal(ws(['run-role', 'watcher'], stub, T).status, 0);
  calls = stub.calls();
  assert.match(calls[1].args, /--model sonnet(\s|$)/);
  assert.equal(status(stub, T).roles[0].model, 'sonnet');
  // the lead gets its own model
  assert.equal(ws(['run-role', 'qa-lead'], stub, T).status, 0);
  assert.match(stub.calls()[2].args, /--model claude-opus-5-5(\s|$)/);

  // the lock: api refused before any call, the login still works
  assert.equal(spawnSync('node', ['scripts/team-config.ts', 'lock-api', 'on'], { cwd: ROOT, env: envFor(null, { TEAM_CONFIG: f }), encoding: 'utf8' }).status, 0);
  const n = stub.calls().length;
  const locked = ws(['run-role', 'analyst', '--auth', 'api', '--yes'], stub, T);
  assert.equal(locked.status, 2, out(locked));
  assert.match(out(locked), /api is locked/);
  const lockedEnv = ws(['run-role', 'analyst'], stub, { ...T, QA_AUTH: 'api' });
  assert.equal(lockedEnv.status, 2, out(lockedEnv));
  assert.match(out(lockedEnv), /api is locked/);
  assert.equal(stub.calls().length, n, 'no call was made');
  assert.equal(ws(['run-role', 'analyst'], stub, T).status, 0);
  assert.equal(stub.calls().at(-1)!.key, 'no');
  assert.equal(spawnSync('node', ['scripts/team-config.ts', 'lock-api', 'off'], { cwd: ROOT, env: envFor(null, { TEAM_CONFIG: f }), encoding: 'utf8' }).status, 0);

  // the default without any settings is the API: it needs --yes and the key
  const m = stub.calls().length;
  const noYes = ws(['run-role', 'runner'], stub, E);
  assert.equal(noYes.status, 2, out(noYes));
  assert.match(out(noYes), /--yes/);
  assert.equal(stub.calls().length, m);
  const viaEnv = ws(['run-role', 'runner'], stub, { ...E, QA_AUTH: 'subscription' });
  assert.equal(viaEnv.status, 0, out(viaEnv));
  assert.equal(stub.calls().at(-1)!.key, 'no');
  const api = ws(['run-role', 'runner', '--yes'], stub, { ...E, ANTHROPIC_API_KEY: KEY });
  assert.equal(api.status, 0, out(api));
  assert.equal(stub.calls().at(-1)!.key, 'yes', 'in api mode the key is passed');
  assert.ok(!out(api).includes(KEY), 'the key is never printed');

  // a given run id, a bad one, a failing role
  const id = '20260102-030405-abcd';
  assert.equal(ws(['run-role', 'watcher', '--auth', 'subscription', '--run-id', id], stub, E).status, 0);
  assert.ok(fs.existsSync(path.join(w, '.runs', `${id}.json`)));
  assert.equal(ws(['run-role', 'watcher', '--auth', 'subscription', '--run-id', '../x'], stub, E).status, 2);
  stub.set('fail', true);
  const failed = ws(['run-role', 'analyst', '--auth', 'subscription', '--run-id', '20260102-030406-abcd'], stub, E);
  assert.equal(failed.status, 1, out(failed));
  assert.equal(JSON.parse(read(w, '.runs/20260102-030406-abcd.json')).status, 'failed');
  stub.set('fail', false);
});

// ---- 5. the briefs ----
test('briefs: edit keeps the original once, the run uses the edit, reset restores', () => {
  const stub = makeStub();
  const w = wsPath();
  const E: Env = { QA_WORKSPACE: w };
  assert.equal(ws(['init', '--scenario', 'baseline-clean'], stub, E).status, 0);
  const orig = read(briefFile(w, 'watcher'));
  const tmp = tmpdir('d7-edit-');
  const one = put(tmp, 'one.md', 'First edit of the brief.\n');
  const two = put(tmp, 'two.md', 'Second edit.\n');
  assert.equal(ws(['brief-set', 'watcher', '--file', one], stub, E).status, 0);
  assert.equal(read(briefFile(w, 'watcher')), 'First edit of the brief.\n');
  assert.equal(read(briefFile(w, 'watcher') + '.orig'), orig, 'the original is kept');
  assert.equal(ws(['brief-set', 'watcher', '--file', two], stub, E).status, 0);
  assert.equal(read(briefFile(w, 'watcher') + '.orig'), orig, 'a second edit never overwrites the original');
  const s = status(stub, E).roles[0].brief;
  assert.equal(s.edited, true);
  assert.equal(s.text, 'Second edit.\n');
  // the run uses the edited brief
  assert.equal(ws(['run-role', 'watcher', '--auth', 'subscription'], stub, E).status, 0);
  assert.equal(stub.calls()[0].sha, sha1('Second edit.\n'));
  // refusals
  assert.equal(ws(['brief-set', 'watcher', '--file', put(tmp, 'empty.md', '')], stub, E).status, 2);
  assert.equal(ws(['brief-set', 'watcher', '--file', put(tmp, 'big.md', 'x'.repeat(20001))], stub, E).status, 2);
  assert.equal(ws(['brief-set', 'nobody', '--file', one], stub, E).status, 2);
  assert.equal(ws(['brief-set', 'watcher', '--file', path.join(tmp, 'missing.md')], stub, E).status, 2);
  assert.equal(ws(['brief-set', 'analyst', '--file', put(tmp, 'ok.md', 'x'.repeat(20000))], stub, E).status, 0, '20000 characters are allowed');
  assert.equal(ws(['brief-reset', 'analyst'], stub, E).status, 0);
  // reset
  assert.equal(ws(['brief-reset', 'watcher'], stub, E).status, 0);
  assert.equal(read(briefFile(w, 'watcher')), orig);
  assert.ok(!fs.existsSync(briefFile(w, 'watcher') + '.orig'));
  assert.equal(status(stub, E).roles[0].brief.edited, false);
  const again = ws(['brief-reset', 'watcher'], stub, E);
  assert.equal(again.status, 2, out(again));
});

// ---- 6. reset ----
test('reset deletes only a real workspace, and only with --yes', () => {
  const stub = makeStub();
  const w = wsPath();
  const E: Env = { QA_WORKSPACE: w };
  assert.equal(ws(['reset', '--yes'], stub, E).status, 2, 'no workspace');
  assert.equal(ws(['init', '--scenario', 'baseline-clean'], stub, E).status, 0);
  const no = ws(['reset'], stub, E);
  assert.equal(no.status, 2, out(no));
  assert.ok(fs.existsSync(path.join(w, '.workspace.json')));
  assert.equal(ws(['reset', '--yes'], stub, E).status, 0);
  assert.ok(!fs.existsSync(w), 'the workspace folder is gone');
  assert.equal(status(stub, E).exists, false);
  // a folder without the marker is never deleted
  const f = wsPath();
  put(f, 'keep.txt', 'mine');
  const foreign = ws(['reset', '--yes'], stub, { QA_WORKSPACE: f });
  assert.equal(foreign.status, 2, out(foreign));
  assert.equal(read(f, 'keep.txt'), 'mine');
  // a marker that does not parse is not a workspace either
  put(f, '.workspace.json', '{ nope');
  assert.equal(ws(['reset', '--yes'], stub, { QA_WORKSPACE: f }).status, 2);
  assert.equal(read(f, 'keep.txt'), 'mine');
});

// ---- 7. the HTTP side ----
type Ui = { port: number; env: Record<string, string>; stop: () => Promise<void> };
type R = { status: number; body: any; text: string };
async function startUi(stub: { dir: string }, extra: Env = {}): Promise<Ui> {
  const root = tmpdir('d7ui-');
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

test('HTTP: the workspace routes, the briefs, role runs, the lock, one run at a time, stop', async () => {
  const stub = makeStub();
  const w = wsPath();
  const cfg = cfgFile();
  const ui = await startUi(stub, { QA_WORKSPACE: w, TEAM_CONFIG: cfg, ANTHROPIC_API_KEY: KEY });
  try {
    // nothing yet
    const g0 = await req(ui, 'GET', '/api/workspace');
    assert.equal(g0.status, 200, g0.text);
    assert.equal(g0.body.exists, false);
    assert.deepEqual(g0.body.roles, []);
    assert.equal(g0.body.locked, false);
    assert.equal(g0.body.effectiveAuth, 'api');
    // changing routes need the UI header
    assert.equal((await req(ui, 'POST', '/api/workspace/init', { scenario: 'baseline-clean' }, false)).status, 403);
    assert.ok(!fs.existsSync(w));
    // init
    assert.equal((await req(ui, 'POST', '/api/workspace/init', { scenario: 'no-such-scenario' })).status, 400);
    assert.equal((await req(ui, 'POST', '/api/workspace/init', {})).status, 400);
    const init = await req(ui, 'POST', '/api/workspace/init', { scenario: 'baseline-clean' });
    assert.equal(init.status, 201, init.text);
    assert.equal(init.body.scenario, 'baseline-clean');
    assert.equal((await req(ui, 'POST', '/api/workspace/init', { scenario: 'baseline-clean' })).status, 409);
    const g1 = await req(ui, 'GET', '/api/workspace');
    assert.equal(g1.body.exists, true);
    assert.deepEqual(g1.body.roles.map((r: any) => r.role), ROLES);
    assert.equal(g1.body.running, null);
    assert.ok(!g1.text.includes(KEY));
    // the briefs
    const bad = (body: unknown) => req(ui, 'PUT', '/api/workspace/brief/watcher', body);
    assert.equal((await bad({ text: '' })).status, 400);
    assert.equal((await bad({ text: 'x'.repeat(20001) })).status, 400);
    assert.equal((await bad({ text: 42 })).status, 400);
    assert.equal((await bad({})).status, 400);
    assert.equal((await req(ui, 'PUT', '/api/workspace/brief/nobody', { text: 'x' })).status, 404);
    assert.equal((await req(ui, 'DELETE', '/api/workspace/brief/watcher')).status, 400, 'not edited yet');
    const orig = read(briefFile(w, 'watcher'));
    assert.equal((await bad({ text: 'Edited through the page.\n' })).status, 200);
    assert.equal(read(briefFile(w, 'watcher')), 'Edited through the page.\n');
    const g2 = await req(ui, 'GET', '/api/workspace');
    assert.equal(g2.body.roles[0].brief.edited, true);
    assert.equal(g2.body.roles[0].brief.text, 'Edited through the page.\n');
    // the settings decide the auth; the key of the server environment is not used
    assert.equal((await req(ui, 'PUT', '/api/team', { auth: 'subscription', models: { watcher: 'haiku' } })).status, 200);
    assert.equal((await req(ui, 'GET', '/api/workspace')).body.effectiveAuth, 'subscription');
    // refusals
    assert.equal((await req(ui, 'POST', '/api/workspace/run', { role: 'nobody' })).status, 400);
    assert.equal((await req(ui, 'POST', '/api/workspace/run', {})).status, 400);
    // a role run: 202, then done, with the cost and the log
    const s = await req(ui, 'POST', '/api/workspace/run', { role: 'watcher' });
    assert.equal(s.status, 202, s.text);
    assert.equal(s.body.role, 'watcher');
    assert.equal(s.body.auth, 'subscription');
    const done = await waitRole(ui, s.body.id);
    assert.equal(done.status, 'done', done.log);
    assert.equal(done.role, 'watcher');
    assert.equal(done.usd, 0.1);
    assert.equal(done.model, 'haiku');
    assert.equal(typeof done.log, 'string');
    assert.match(String(done.costRow), /watcher/);
    const calls = stub.calls();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].key, 'no');
    assert.match(calls[0].args, /--model haiku(\s|$)/);
    assert.equal(calls[0].sha, sha1('Edited through the page.\n'), 'the edited brief was used');
    assert.ok(!JSON.stringify(done).includes(KEY));
    const list = (await req(ui, 'GET', '/api/workspace/runs')).body;
    assert.equal(list.length, 1);
    assert.equal(list[0].id, s.body.id);
    assert.equal((await req(ui, 'GET', '/api/workspace')).body.roles[0].lastRun.usd, 0.1);
    assert.equal((await req(ui, 'GET', '/api/workspace/run/20260101-000000-abcd')).status, 404);
    assert.equal((await req(ui, 'GET', '/api/workspace/run/..%2F..%2Fetc')).status, 404);
    // restore the brief
    assert.equal((await req(ui, 'DELETE', '/api/workspace/brief/watcher')).status, 200);
    assert.equal(read(briefFile(w, 'watcher')), orig);

    // the lock: api is refused with 400, no run is created, nothing is called
    assert.equal((await req(ui, 'PUT', '/api/team', { lockApi: true })).status, 200);
    assert.equal((await req(ui, 'GET', '/api/workspace')).body.locked, true);
    const refused = await req(ui, 'POST', '/api/workspace/run', { role: 'analyst', auth: 'api', yes: true });
    assert.equal(refused.status, 400, refused.text);
    assert.match(refused.text, /locked/i);
    assert.equal((await req(ui, 'GET', '/api/workspace/runs')).body.length, 1);
    assert.equal(stub.calls().length, 1);
    assert.equal((await req(ui, 'PUT', '/api/team', { lockApi: false })).status, 200);
    assert.equal((await req(ui, 'PUT', '/api/team', { auth: 'api' })).status, 200);
    const needYes = await req(ui, 'POST', '/api/workspace/run', { role: 'analyst' });
    assert.equal(needYes.status, 400, needYes.text);
    assert.equal((await req(ui, 'GET', '/api/workspace/runs')).body.length, 1);
    assert.equal((await req(ui, 'PUT', '/api/team', { auth: 'subscription' })).status, 200);

    // one run at a time; a bench run is refused meanwhile; refresh and reset too; stop ends it
    stub.set('slow', true);
    const slow = await req(ui, 'POST', '/api/workspace/run', { role: 'analyst' });
    assert.equal(slow.status, 202, slow.text);
    for (let i = 0; i < 40 && stub.calls().length < 2; i++) await sleep(250);
    assert.equal(stub.calls().length, 2, 'the slow role started');
    assert.equal((await req(ui, 'GET', '/api/workspace')).body.running.role, 'analyst');
    const busy = await req(ui, 'POST', '/api/workspace/run', { role: 'runner' });
    assert.equal(busy.status, 409, busy.text);
    assert.match(busy.text, /already going/);
    const bench = await req(ui, 'POST', '/api/run', { scenario: 'baseline-clean', team: 'recorded' });
    assert.equal(bench.status, 409, bench.text);
    assert.equal((await req(ui, 'POST', '/api/workspace/refresh', {})).status, 409);
    assert.equal((await req(ui, 'POST', '/api/workspace/reset', { confirm: true })).status, 409);
    assert.equal((await req(ui, 'POST', `/api/workspace/run/20260101-000000-abcd/stop`, {})).status, 404);
    const stop = await req(ui, 'POST', `/api/workspace/run/${slow.body.id}/stop`, {});
    assert.equal(stop.status, 200, stop.text);
    const stopped = await waitRole(ui, slow.body.id);
    assert.equal(stopped.status, 'stopped');
    assert.equal((await req(ui, 'POST', `/api/workspace/run/${slow.body.id}/stop`, {})).status, 400, 'already ended');
    stub.set('slow', false);
    assert.equal((await req(ui, 'GET', '/api/workspace')).body.running, null);

    // refresh and reset when idle
    const rf = await req(ui, 'POST', '/api/workspace/refresh', { scenario: 'conflicting-specs' });
    assert.equal(rf.status, 200, rf.text);
    assert.equal((await req(ui, 'GET', '/api/workspace')).body.scenario, 'conflicting-specs');
    assert.equal((await req(ui, 'POST', '/api/workspace/refresh', { scenario: 'no-such-scenario' })).status, 400);
    assert.equal((await req(ui, 'POST', '/api/workspace/reset', {})).status, 400);
    assert.equal((await req(ui, 'POST', '/api/workspace/reset', { confirm: false })).status, 400);
    assert.ok(fs.existsSync(w));
    assert.equal((await req(ui, 'POST', '/api/workspace/reset', { confirm: true })).status, 200);
    assert.ok(!fs.existsSync(w));
    assert.equal((await req(ui, 'GET', '/api/workspace')).body.exists, false);
    assert.equal((await req(ui, 'POST', '/api/workspace/refresh', {})).status, 400, 'no workspace to refresh');
    assert.equal((await req(ui, 'POST', '/api/workspace/run', { role: 'watcher' })).status, 400, 'no workspace to run in');
  } finally { stub.set('slow', false); await ui.stop(); }
});

// ---- 8. the page, the docs, the own tests ----
test('the page has the Workspace tab', () => {
  const all = ['index.html', 'app.js'].map((f) => read(ROOT, 'control/ui', f)).join('\n');
  for (const id of ['ui-tab-workspace', 'ui-workspace', 'ui-ws-status', 'ui-ws-scenario', 'ui-ws-init', 'ui-ws-refresh', 'ui-ws-reset', 'ui-ws-auth-note', 'ui-ws-role-', 'ui-ws-model-', 'ui-ws-brief-', 'ui-ws-brief-save-', 'ui-ws-brief-reset-', 'ui-ws-run-', 'ui-ws-stop-', 'ui-ws-output-', 'ui-ws-cost-']) {
    assert.ok(all.includes(id), `test id ${id} missing`);
  }
  assert.ok(/\/api\/workspace/.test(all));
  assert.ok(!/https?:\/\/(?!127\.0\.0\.1|localhost)/.test(read(ROOT, 'control/ui/index.html')), 'no network resources in the page');
});

test('docs and own tests', () => {
  const guide = read(ROOT, 'docs/mock-project-guide.md');
  assert.ok(/Working in the workspace/.test(guide));
  for (const s of ['QA_WORKSPACE', 'qa-workspace', 'workspace.ts refresh', 'extra usage', 'run-role', '.workspace.json']) assert.ok(guide.includes(s), `the guide must mention ${s}`);
  assert.ok(/Phase 7A/.test(read(ROOT, 'docs/mock-project-decisions.md')));
  assert.ok(/\/api\/workspace/.test(read(ROOT, 'control/README.md')));
  assert.ok(/workspace/i.test(read(ROOT, 'README.md')));
  assert.ok(fs.existsSync(path.join(ROOT, 'scripts/workspace.ts')));
  assert.ok(fs.existsSync(path.join(ROOT, 'docs/mock-project-reports/phase-7a.md')), 'the report');
  const dirs = ['control/test', 'scripts/test'];
  const files = dirs.flatMap((d) => fs.readdirSync(path.join(ROOT, d)).filter((f) => /workspace/i.test(f)).map((f) => path.join(d, f)));
  assert.ok(files.length >= 1, 'own test files with workspace in the name');
  const n = files.reduce((s, f) => s + [...read(ROOT, f).matchAll(/^\s*test\(/gm)].length, 0);
  assert.ok(n >= 8, `at least 8 own tests, found ${n}`);
  assert.ok(files.some((f) => /playwright/i.test(read(ROOT, f))), 'one own test drives the page with Playwright');
});
