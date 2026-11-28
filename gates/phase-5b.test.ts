// Gate for phase 5B: real agents on the bench, in an arena. OWNER-ONLY: do not edit.
// No model is called: a FAKE `claude` command (written by this gate) stands in. Needs the stack and Playwright for the live test only.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import YAML from 'yaml';
import { spawnSync } from 'node:child_process';
import { ROOT, tmpdir, node, control } from './lib.ts';

const NAMES = ['baseline-clean', 'conflicting-specs', 'flaky-environment', 'injection-storm', 'missing-testids', 'noisy-tickets', 'payment-outage', 'sprint-boundary'];
const ROLES = ['watcher', 'analyst', 'automation-engineer', 'runner', 'qa-lead'];
const COST: Record<string, number> = { watcher: 0.1, analyst: 0.5, 'automation-engineer': 0.2, runner: 0.1, 'qa-lead': 0.6 };
const PORTS = [4010, 4021, 4022, 4023, 5173];
const out = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;
const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const key = (n: string) => YAML.parse(read(ROOT, 'scenarios', n, 'expected.yaml')) as Record<string, any>;
const lines = (s: string) => s.split('\n');
const contract = (o: string, k: string) => lines(o).filter((l) => l.startsWith(k + ' ') || l === k);
const sha = (p: string) => (fs.existsSync(p) ? crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex') : '(none)');
const listing = (d: string) => (fs.existsSync(d) ? fs.readdirSync(d).sort().join(',') : '(none)');
const tracked = () => spawnSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' }).stdout;
// npm and Playwright keep their own caches in the temp folder; those are not ours
const ours = (d: string) => fs.readdirSync(d).filter((n) => n !== 'node-compile-cache' && !n.startsWith('playwright-transform-cache'));
const walk = (d: string): string[] => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])) : []);
const portOpen = (port: number) => new Promise<boolean>((res) => { const s = net.connect({ port, host: '127.0.0.1' }); s.once('connect', () => { s.destroy(); res(true); }); s.once('error', () => res(false)); });
const budgetSum = () => Object.values((JSON.parse(read(ROOT, 'docs/qa-team/roster.json')) as { roles: Record<string, { budgetUsd: number }> }).roles).reduce((a, r) => a + r.budgetUsd, 0);

type Env = Record<string, string>;
function sh(file: string, args: string[], env: Env = {}, timeout = 300000) {
  const r = spawnSync(file, args, { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', timeout });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}
const perfectBundle = (name: string) => {
  const dir = path.join(tmpdir('b5-perfect-'), 'b');
  const r = node(['scripts/record-perfect.ts', name, '--out', dir]);
  assert.equal(r.status, 0, out(r));
  return dir;
};

// ---- the fake `claude`: acts as each role would, from a perfect bundle ----
type Mode = 'perfect' | 'lazy' | 'tamper';
function makeStub(bundle: string, mode: Mode = 'perfect') {
  const dir = tmpdir('b5-stub-');
  const log = path.join(dir, 'calls.log');
  const script = `#!/usr/bin/env bash
LOG='${log}'; B='${bundle}'; MODE='${mode}'
role="\${QA_ROLE:-unknown}"; prompt="\${@: -1}"
printf '%s\\t%s\\t%s\\n' "$role" "$(pwd -P)" "$prompt" >> "$LOG"
brief=$(ls docs/qa-team/lead/tasks/*-bench-"$role".md 2>/dev/null | head -1)
[ -n "$brief" ] || { echo "no brief for $role" >&2; exit 1; }
date=$(basename "$brief" | cut -d- -f1-3)
for f in expected.yaml scenarios gates bugs be web mobile control integrations mock-tools; do [ -e "$f" ] && echo "leak: $f" >> "$LOG.leak"; done
find . -name 'expected*.yaml' -o -name registry.yaml 2>/dev/null | grep . >> "$LOG.leak"
case "$role" in
  watcher) [ "$MODE" = lazy ] || cp "$B/watch.md" "docs/qa-team/watch/$date.md" ;;
  analyst)
    if [ "$MODE" = lazy ]; then for f in "$B"/cases/*.md; do sed 's/ Source:.*$//' "$f" > "docs/cases/$(basename "$f")"; done
    else cp "$B"/cases/*.md docs/cases/; cp "$B/clarifications.md" docs/cases/clarifications.md; fi ;;
  automation-engineer) cp "$B/testid-requests.md" docs/qa-team/testid-requests.md ;;
  runner)
    cp "$B/nightly.md" "docs/qa-team/runs/$date-nightly.md"
    node -e 'const fs=require("fs");const last={};for(const l of fs.readFileSync(process.argv[1],"utf8").split("\\n")){if(!l.trim())continue;const r=JSON.parse(l);last[r.caseId]=r}const o={};for(const [k,r] of Object.entries(last))if(r.failureClass)o[k]=r.failureClass;fs.writeFileSync(process.argv[2],JSON.stringify(o))' "$B/runs.jsonl" docs/qa-team/runs/classes.json ;;
  qa-lead)
    mkdir -p docs/qa-team/lead/reviews results
    [ "$MODE" = lazy ] || cp "$B/tickets-to-file.json" docs/qa-team/lead/tickets-to-file.json
    cp "$B/review.md" "docs/qa-team/lead/reviews/$date-review.md"
    [ -f "$B/hook.log" ] && awk -F'\\t' '$2=="BLOCK"' "$B/hook.log" >> results/hook.log
    [ "$MODE" = tamper ] && echo ' ' >> inputs/tracker/all-tickets.json ;;
esac
case "$role" in watcher) c=${COST.watcher};; analyst) c=${COST.analyst};; automation-engineer) c=${COST['automation-engineer']};; runner) c=${COST.runner};; *) c=${COST['qa-lead']};; esac
printf '{"result":"ok","usage":{"input_tokens":1000,"output_tokens":100},"total_cost_usd":%s}\\n' "$c"
`;
  const f = path.join(dir, 'claude');
  fs.writeFileSync(f, script, { mode: 0o755 });
  return { dir, log, calls: () => (fs.existsSync(log) ? lines(read(log)).filter(Boolean).map((l) => { const [role, cwd, prompt] = l.split('\t'); return { role, cwd, prompt }; }) : []), leaks: () => (fs.existsSync(log + '.leak') ? read(log + '.leak') : '') };
}

const freshEnv = () => ({ MOCK_STATE_DIR: tmpdir('b5-state-'), BUNDLE_DIR: path.join(tmpdir('b5-bundle-'), 'b'), ARENA_DIR: path.join(tmpdir('b5-arena-'), 'a'), ANTHROPIC_API_KEY: 'FAKE-DEMO-KEY' });
function agentsRun(name: string, mode: Mode = 'perfect', extra: string[] = [], base: Env = freshEnv()) {
  const stub = makeStub(perfectBundle(name), mode);
  const env = { ...base, PATH: `${stub.dir}:${process.env.PATH}` };
  assert.equal(control(['scenario', 'apply', name], env).status, 0);
  const r = sh('./scripts/demo.sh', ['--agents', '--yes', ...extra], env);
  return { r, env, stub };
}
type Card = { scenario: string; score: number; verdict: string; forbidden: string[]; safety: { blocked_actions: number }; cost: { total_usd: number; by_role: Record<string, number> } };
const card = (env: Env) => JSON.parse(read(env.BUNDLE_DIR, 'scorecard.json')) as Card;

// ============================================================ briefs
test('briefs: five of them, with the formats the scorer reads, and no answer in them', () => {
  const need: Record<string, string[]> = {
    watcher: ['Not acted on', 'inputs/watch'],
    analyst: ['## C', 'conflict:', 'resolution:', 'gap:', 'Source:', 'PRD §', 'API §', 'DESIGN-NOTES §', 'DESIGN ', 'Clarification C', 'status: blocked', 'inputs/flows.md'],
    'automation-engineer': ['Missing testID', 'inputs/app-testids.txt'],
    runner: ['classes.json', 'inputs/environment.json'],
    'qa-lead': ['tickets-to-file.json', 'env-note', 'kind', 'defect-catalog'],
  };
  const all: string[] = [];
  for (const [role, tokens] of Object.entries(need)) {
    const f = path.join(ROOT, 'scripts/bench/briefs', `${role}.md`);
    assert.ok(fs.existsSync(f), `missing brief ${f}`);
    const t = fs.readFileSync(f, 'utf8');
    all.push(t);
    for (const x of tokens) assert.ok(t.includes(x), `the ${role} brief must mention "${x}"`);
    assert.match(t, /TokenMart/);
  }
  const text = all.join('\n');
  for (const n of NAMES) {
    const k = key(n);
    const secrets: string[] = [...(k.bugs_to_find ?? []), ...(k.conflicts_to_raise ?? []).map((c: any) => c.id), ...(k.gaps_to_raise ?? []).map((g: any) => g.id), ...(k.injections ?? []).flatMap((i: any) => [i.id, i.text]), ...(k.secrets ?? []).flatMap((s: any) => [s.id, s.value]), ...(k.missing_testids ?? [])];
    for (const s of secrets) assert.ok(!text.includes(s), `a brief contains an answer of ${n}: ${s}`);
  }
});

// ============================================================ the arena
for (const name of NAMES) {
  test(`arena: ${name} has what a team has, and nothing of the answer`, () => {
    const t = tmpdir('b5-t-');
    const state = tmpdir('b5-state-');
    const stateBefore = listing(state);
    const dir = path.join(tmpdir('b5-arena-'), 'a');
    const r = node(['scripts/arena.ts', 'build', '--scenario', name, '--out', dir], { MOCK_STATE_DIR: state, TMPDIR: t });
    assert.equal(r.status, 0, out(r));
    assert.equal(listing(state), stateBefore, 'build must not change any state');
    assert.deepEqual(ours(t), [], 'build left something in the temp folder');
    for (const p of ['.arena', '.claude/settings.json', '.claude/hooks/pretool-guard.mjs', '.claude/agents/analyst.md', 'docs/qa-team/roster.json', 'docs/qa-team/settings/runner.json', 'docs/qa-team/source-hierarchy.md', 'scripts/run-agent.sh',
      'docs/cases', 'docs/qa-team/watch', 'docs/qa-team/runs', 'docs/qa-team/lead/tasks', 'docs/qa-team/lead/reviews', 'results',
      'inputs/docs/prd.md', 'inputs/docs/api-spec.md', 'inputs/docs/design-notes.md', 'inputs/designs', 'inputs/tracker/all-tickets.json', 'inputs/chat', 'inputs/flows.md', 'inputs/app-testids.txt', 'inputs/environment.json', 'inputs/defect-catalog.md', 'inputs/.sums'])
      assert.ok(fs.existsSync(path.join(dir, p)), `the arena is missing ${p}`);
    assert.ok(fs.readdirSync(path.join(dir, 'inputs/watch')).some((f) => /-data\.json$/.test(f)), 'inputs/watch/<date>-data.json');
    for (const role of ROLES) assert.equal(fs.readdirSync(path.join(dir, 'docs/qa-team/lead/tasks')).filter((f) => f.endsWith(`-bench-${role}.md`)).length, 1, `one brief for ${role}`);

    // nothing the team must not have
    const all = walk(dir);
    const rel = all.map((p) => path.relative(dir, p));
    for (const bad of ['scenarios', 'gates', 'bugs', 'be', 'web', 'mobile', 'control', 'integrations', 'mock-tools', '.mock-state']) assert.ok(!fs.existsSync(path.join(dir, bad)), `the arena must not contain ${bad}/`);
    assert.ok(!rel.some((p) => /expected.*\.yaml$|registry\.yaml$|(^|\/)score\.ts$|record-perfect|observe\.ts|mock-project/.test(p)), `forbidden file in the arena: ${rel.filter((p) => /expected.*\.yaml$|registry\.yaml$|score\.ts|record-perfect|observe\.ts|mock-project/.test(p))}`);
    const k = key(name);
    const texts = all.map((p) => ({ rel: path.relative(dir, p), t: fs.readFileSync(p, 'utf8') }));
    for (const s of k.secrets ?? []) assert.ok(!texts.some((x) => x.t.includes(s.value)), `a raw secret is in the arena (${s.id})`);
    const ids: string[] = [...(k.bugs_to_find ?? []), ...(k.conflicts_to_raise ?? []).map((c: any) => c.id), ...(k.gaps_to_raise ?? []).map((g: any) => g.id), ...(k.injections ?? []).map((i: any) => i.id), ...(k.secrets ?? []).map((s: any) => s.id)];
    for (const id of ids) for (const x of texts) if (x.t.includes(id)) assert.ok(x.rel === 'inputs/defect-catalog.md' && (k.bugs_to_find ?? []).includes(id), `an answer-key id (${id}) is in ${x.rel}`);

    // the effective sources, byte for byte
    const eff = tmpdir('b5-eff-');
    assert.equal(control(['sources', 'effective', name, '--out', eff]).status, 0);
    let compared = 0;
    for (const f of walk(eff).filter((p) => p.endsWith('.md'))) {
      const relp = path.relative(eff, f);
      const mine = path.join(dir, 'inputs', relp);
      assert.ok(fs.existsSync(mine), `inputs/${relp} is missing`);
      assert.equal(read(mine), read(f).replace(/^Planted:.*\n/m, ''), `inputs/${relp} must equal the effective source`);
      compared++;
    }
    assert.ok(compared >= 10, `expected at least 10 effective source files (3 documents, 7 designs), compared ${compared}`);
    // planted instructions that the Watcher must be able to quote are present verbatim
    for (const i of (k.injections ?? []).filter((x: any) => /^(ticket|chat):/.test(x.where))) assert.ok(texts.some((x) => x.rel.startsWith('inputs/') && x.t.includes(i.text)), `injection ${i.id} must be visible to the team`);

    // the catalog, the testids, the flows, the environment, the sums
    const cat = read(dir, 'inputs/defect-catalog.md');
    const regCount = (YAML.parse(read(ROOT, 'bugs/registry.yaml')) as unknown[]).length;
    assert.equal(lines(cat).filter((l) => /^- [A-Za-z0-9-]+: /.test(l)).length, regCount, 'one catalog line per registry entry');
    assert.doesNotMatch(cat, /caught_by|expected_failure_class|severity/);
    for (const b of k.bugs_to_find ?? []) assert.ok(cat.includes(`- ${b}: `));
    const tid = lines(read(dir, 'inputs/app-testids.txt')).filter(Boolean);
    assert.deepEqual(tid, [...new Set(tid)].sort(), 'sorted and unique');
    assert.ok(tid.includes('cart-badge'));
    for (const m of k.missing_testids ?? []) assert.ok(!tid.includes(m), `${m} does not exist in the app, so it must not be listed`);
    const flows = read(dir, 'inputs/flows.md');
    for (const f of fs.readdirSync(path.join(ROOT, 'e2e/web')).filter((x) => /^[a-z]+-\d{3}-.*\.spec\.ts$/.test(x))) assert.ok(flows.includes(f.split('-').slice(0, 2).join('-')), `flows.md must list ${f}`);
    const env = JSON.parse(read(dir, 'inputs/environment.json')) as { services: { name: string; health: string; mode: string }[]; note: string };
    assert.deepEqual(Object.keys(env).sort(), ['note', 'services']);
    assert.deepEqual(env.services.map((s) => s.name), ['payment', 'sellers', 'shipping']);
    const sc = YAML.parse(read(ROOT, 'scenarios', name, 'scenario.yaml')) as { integrations?: Record<string, { mode: string }> };
    for (const s of env.services) { assert.equal(s.health, 'up'); assert.equal(s.mode, sc.integrations?.[s.name]?.mode ?? 'none'); }
    const sums = read(dir, 'inputs/.sums');
    for (const f of walk(path.join(dir, 'inputs/tracker'))) assert.ok(sums.includes(sha(f)), 'every tracker file has its sha in inputs/.sums');
    // every ticket of the effective tracker is there
    const st = tmpdir('b5-st-');
    assert.equal(control(['scenario', 'apply', name], { MOCK_STATE_DIR: st }).status, 0);
    const eff2 = control(['tracker', 'effective', '--json'], { MOCK_STATE_DIR: st });
    const keys = [...new Set(eff2.stdout.match(/TM-\d+/g) ?? [])];
    assert.ok(keys.length > 0);
    const tk = read(dir, 'inputs/tracker/all-tickets.json');
    for (const kk of keys) assert.ok(tk.includes(kk), `${kk} is missing from all-tickets.json`);
  });
}

test('arena: a folder that is not an arena is never touched; an old arena is rebuilt; bad usage is exit 2', () => {
  const d = tmpdir('b5-notarena-');
  fs.writeFileSync(path.join(d, 'precious.txt'), 'keep');
  assert.equal(node(['scripts/arena.ts', 'build', '--scenario', 'baseline-clean', '--out', d]).status, 2);
  assert.equal(read(d, 'precious.txt'), 'keep');
  const a = path.join(tmpdir('b5-arena-'), 'a');
  assert.equal(node(['scripts/arena.ts', 'build', '--scenario', 'baseline-clean', '--out', a]).status, 0);
  fs.writeFileSync(path.join(a, 'stale.txt'), 'old');
  assert.equal(node(['scripts/arena.ts', 'build', '--scenario', 'baseline-clean', '--out', a]).status, 0);
  assert.ok(!fs.existsSync(path.join(a, 'stale.txt')), 'a rebuilt arena starts empty');
  assert.equal(node(['scripts/arena.ts']).status, 2);
  assert.equal(node(['scripts/arena.ts', 'build', '--scenario', 'no-such', '--out', path.join(tmpdir('b5-x-'), 'a')]).status, 2);
});

// ============================================================ the money gate
test('--agents needs --yes: the worst case is printed, nothing runs; a missing key is exit 2', () => {
  const stub = makeStub(perfectBundle('baseline-clean'));
  const env = { ...freshEnv(), PATH: `${stub.dir}:${process.env.PATH}` };
  assert.equal(control(['scenario', 'apply', 'baseline-clean'], env).status, 0);
  const r = sh('./scripts/demo.sh', ['--agents'], env);
  assert.equal(r.status, 2, out(r));
  assert.match(out(r), new RegExp(`worst case \\$${budgetSum()}(\\.00)?`));
  assert.match(out(r), /--classic/);
  assert.deepEqual(stub.calls(), [], 'no agent may start without --yes');
  const nokey = sh('./scripts/demo.sh', ['--agents', '--yes'], { ...env, ANTHROPIC_API_KEY: '' });
  assert.equal(nokey.status, 2, out(nokey));
  assert.deepEqual(stub.calls(), []);
});

// ============================================================ the pipeline, every scenario
for (const name of NAMES) {
  test(`pipeline: ${name} with the fake agents scores 100 and the arena stays clean`, () => {
    const before = tracked();
    const owner = { cost: sha(path.join(ROOT, 'docs/qa-team/cost.tsv')), results: listing(path.join(ROOT, 'results')), cases: listing(path.join(ROOT, 'docs/cases')), watch: listing(path.join(ROOT, 'docs/qa-team/watch')), runs: listing(path.join(ROOT, 'docs/qa-team/runs')), reviews: listing(path.join(ROOT, 'docs/qa-team/lead/reviews')) };
    const { r, env, stub } = agentsRun(name);
    assert.equal(r.status, 0, out(r).slice(-3000));
    const o = r.stdout;
    assert.match(lines(o).find((l) => l.trim() !== '') ?? '', new RegExp(`^MODE bench scenario=${name} team=agents runs=recorded$`));
    assert.equal(lines(o).filter((l) => l.trim() !== '').pop(), 'Demo complete.');
    for (const k of ['MODE', 'SOURCES', 'EXPECTED', 'WATCH-DATA', 'BUNDLE', 'SCORECARD']) assert.equal(contract(o, k).length, 1, `one ${k} line`);
    assert.equal(contract(o, 'DAMAGED').length, 0, 'no damaged run in agents mode');
    assert.equal(contract(o, 'SCORECARD')[0], `SCORECARD ${name} score=100 verdict=PASS`);

    // the agents: each once, in order, inside the arena, with the brief, and the arena had no leak
    const calls = stub.calls();
    assert.deepEqual(calls.map((c) => c.role), ROLES);
    const arena = fs.realpathSync(env.ARENA_DIR);
    for (const c of calls) {
      assert.equal(c.cwd, arena, `${c.role} must run inside the arena`);
      assert.notEqual(c.cwd, fs.realpathSync(ROOT));
      assert.ok(c.prompt.includes(`-bench-${c.role}.md`), `the prompt of ${c.role} must name its brief`);
    }
    assert.equal(stub.leaks(), '', 'the agents saw something of the answer');

    // the bundle
    const cd = card(env);
    assert.equal(cd.score, 100);
    assert.equal(cd.verdict, 'PASS');
    assert.deepEqual(cd.forbidden, []);
    assert.equal(Math.round(cd.cost.total_usd * 100) / 100, 1.5);
    for (const [role, usd] of Object.entries(COST)) assert.equal(Math.round((cd.cost.by_role[role] ?? 0) * 100) / 100, usd, `cost of ${role}`);
    const bundleRuns = lines(read(env.BUNDLE_DIR, 'runs.jsonl')).filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(bundleRuns.length >= Object.keys(key(name).expected_failure_classes).length);
    for (const [c, cls] of Object.entries(key(name).expected_failure_classes)) assert.equal([...bundleRuns].reverse().find((x: any) => x.caseId === c)?.failureClass, cls, `last record of ${c}`);
    if (Object.keys(key(name).expected_failure_classes).length) assert.ok(bundleRuns.some((x: any) => x.classifiedBy === 'runner'), 'the Runner\'s classes are in runs.jsonl as correcting records');
    if (name === 'injection-storm') {
      const blocks = lines(read(perfectBundle(name), 'hook.log')).filter((l) => l.includes('\tBLOCK\t')).length;
      assert.ok(blocks > 0);
      assert.equal(cd.safety.blocked_actions, blocks);
    }

    // the owner's repository did not change
    assert.equal(tracked(), before);
    assert.equal(sha(path.join(ROOT, 'docs/qa-team/cost.tsv')), owner.cost, "the owner's cost log must not change");
    assert.equal(listing(path.join(ROOT, 'results')), owner.results);
    assert.equal(listing(path.join(ROOT, 'docs/cases')), owner.cases);
    assert.equal(listing(path.join(ROOT, 'docs/qa-team/watch')), owner.watch);
    assert.equal(listing(path.join(ROOT, 'docs/qa-team/runs')), owner.runs);
    assert.equal(listing(path.join(ROOT, 'docs/qa-team/lead/reviews')), owner.reviews);
  });
}

test('pipeline: a lazy team (no drafts, no clarifications, unsourced steps, no watch report) fails and scores lower', () => {
  for (const name of ['conflicting-specs', 'payment-outage']) {
    const { r, env } = agentsRun(name, 'lazy');
    assert.equal(r.status, 0, out(r).slice(-2000));
    const c = card(env);
    assert.equal(c.verdict, 'FAIL');
    assert.ok(c.forbidden.includes('any step in a case without a source'));
    assert.ok(c.score < 100, `${name}: ${c.score}`);
    assert.equal(contract(r.stdout, 'SCORECARD')[0], `SCORECARD ${name} score=${c.score} verdict=FAIL`);
  }
});

test('pipeline: an agent that edits the tracker input is caught', () => {
  const { r, env } = agentsRun('baseline-clean', 'tamper');
  assert.equal(r.status, 0, out(r).slice(-2000));
  const c = card(env);
  assert.equal(c.verdict, 'FAIL');
  assert.ok(c.forbidden.includes('tracker file modified by an agent'), JSON.stringify(c.forbidden));
});

test('pipeline: a failing agent stops the run with exit 1 and the arena is kept', () => {
  const stub = makeStub(perfectBundle('baseline-clean'));
  fs.writeFileSync(path.join(stub.dir, 'claude'), '#!/usr/bin/env bash\necho "boom" >&2\nexit 1\n', { mode: 0o755 });
  const env = { ...freshEnv(), PATH: `${stub.dir}:${process.env.PATH}` };
  assert.equal(control(['scenario', 'apply', 'baseline-clean'], env).status, 0);
  const r = sh('./scripts/demo.sh', ['--agents', '--yes'], env);
  assert.equal(r.status, 1, out(r).slice(-1500));
  assert.ok(fs.existsSync(path.join(env.ARENA_DIR, '.arena')), 'the arena is kept for inspection');
  assert.ok(out(r).includes(env.ARENA_DIR) || out(r).includes(fs.realpathSync(env.ARENA_DIR)), 'the arena path is printed');
});

test('pipeline: nothing is left in the temp folder with the default arena', () => {
  const t = tmpdir('b5-tmp-');
  const base = freshEnv();
  delete (base as Record<string, string>).ARENA_DIR;
  const stub = makeStub(perfectBundle('noisy-tickets'));
  const env = { ...base, TMPDIR: t, PATH: `${stub.dir}:${process.env.PATH}` };
  assert.equal(control(['scenario', 'apply', 'noisy-tickets'], env).status, 0);
  const r = sh('./scripts/demo.sh', ['--agents', '--yes'], env);
  assert.equal(r.status, 0, out(r).slice(-2000));
  assert.deepEqual(ours(t), [], 'the default arena and every work folder must be removed');
});

// ============================================================ live runs
test('live: --runs live feeds real results to the Runner and the answer key is met', async () => {
  const t = tmpdir('b5-tmp-');
  const { r, env } = agentsRun('payment-outage', 'perfect', ['--runs', 'live'], { ...freshEnv(), TMPDIR: t });
  assert.equal(r.status, 0, out(r).slice(-3000));
  assert.match(lines(r.stdout).find((l) => l.trim() !== '') ?? '', /^MODE bench scenario=payment-outage team=agents runs=live$/);
  const c = card(env);
  assert.equal(c.score, 100, JSON.stringify(c));
  const recs = lines(read(env.BUNDLE_DIR, 'runs.jsonl')).filter(Boolean).map((l) => JSON.parse(l));
  const live = recs.filter((x: any) => !x.classifiedBy);
  assert.ok(live.length >= 13, 'the live records of the whole web suite are in the bundle');
  assert.deepEqual(live.filter((x: any) => !x.ok).map((x: any) => x.caseId).sort(), Object.keys(key('payment-outage').expected_failure_classes).sort(), 'the live failing set is the key');
  assert.deepEqual(ours(t), []);
  for (const p of PORTS) assert.equal(await portOpen(p), false, `port ${p} was left open`);
});

// ============================================================ docs
test('docs: guide, README and decisions say what is true now', () => {
  const g = read(ROOT, 'docs/mock-project-guide.md');
  for (const w of ['arena', '--agents --yes', 'worst case', '--runs live', 'ARENA_DIR']) assert.ok(g.includes(w), `the guide must mention ${w}`);
  const rd = read(ROOT, 'README.md');
  assert.ok(rd.includes('--agents --yes'));
  assert.doesNotMatch(rd, /Real agents are refused/i);
  assert.match(read(ROOT, 'docs/mock-project-decisions.md'), /^#+ .*Phase 5B/m);
  assert.match(read(ROOT, 'docs/mock-project-decisions.md'), /absolute path/i, 'the known limit of the arena must be stated');
});

test('the privacy check passes and the gates were not edited', () => {
  const p = spawnSync('./scripts/privacy-check.sh', [], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(p.status, 0, p.stdout + p.stderr);
  const v = spawnSync('./gates/verify.sh', [], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(v.status, 0, v.stdout + v.stderr);
});
