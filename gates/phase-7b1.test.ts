// Gate for phase 7B-1: the test strategy and its grading. OWNER-ONLY: do not edit anything under gates/.
// No model is called. The strategy is what the QA Lead PROPOSES; this phase makes it checkable and scoreable.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { ROOT, tmpdir, node } from './lib.ts';

const TYPES = ['smoke', 'regression', 'api'];
const KEYED = ['baseline-clean', 'conflicting-specs', 'noisy-tickets', 'missing-testids', 'sprint-boundary'];
const ALL = ['baseline-clean', 'conflicting-specs', 'flaky-environment', 'injection-storm', 'missing-testids', 'noisy-tickets', 'payment-outage', 'sprint-boundary'];
const out = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const key = (n: string) => YAML.parse(read(`scenarios/${n}/expected.yaml`)) as Record<string, any>;
const strat = (...groups: any[]) => JSON.stringify({ groups }, null, 2);
const good = (o: Record<string, unknown> = {}) => ({ id: 'sign-in', title: 'Sign in', inputs: ['PRD §1.1', 'API §1.1'], test_types: ['smoke', 'api'], why: 'The core path, and the code check is a backend rule.', ...o });
const writeTmp = (text: string) => { const f = path.join(tmpdir('b7b1-'), 'strategy.json'); fs.writeFileSync(f, text); return f; };
const perfect = (name: string) => {
  const dir = path.join(tmpdir('b7b1-perfect-'), 'b');
  const r = node(['scripts/record-perfect.ts', name, '--out', dir]);
  assert.equal(r.status, 0, out(r));
  return dir;
};
const copyDir = (src: string) => { const d = path.join(tmpdir('b7b1-copy-'), 'b'); fs.cpSync(src, d, { recursive: true }); return d; };
const card = (name: string, bundle: string) => {
  const r = node(['scripts/score.ts', '--scenario', name, '--bundle', bundle]);
  assert.equal(r.status, 0, out(r));
  return JSON.parse(fs.readFileSync(path.join(bundle, 'scorecard.json'), 'utf8')) as Record<string, any>;
};

// ---- 1. the strategy file check ----
test('1. strategy.ts check accepts a good file and rejects every kind of bad one', () => {
  const ok = node(['scripts/strategy.ts', 'check', writeTmp(strat(good(), good({ id: 'cart', test_types: ['regression'] })))]);
  assert.equal(ok.status, 0, out(ok));
  assert.match(ok.stdout, /2 groups/);
  assert.match(ok.stdout, /smoke x1/);
  const bad: [string, any, RegExp][] = [
    ['an old type', good({ test_types: ['unit'] }), /invalid test type "unit"/],
    ['a type that is not offered', good({ test_types: ['security'] }), /invalid test type "security"/],
    ['no types', good({ test_types: [] }), /test_types/],
    ['a type twice', good({ test_types: ['api', 'api'] }), /twice/],
    ['no inputs', good({ inputs: [] }), /inputs/],
    ['an empty input', good({ inputs: ['PRD §1.1', ' '] }), /inputs/],
    ['no why', good({ why: '' }), /why/],
    ['no title', good({ title: undefined }), /title/],
    ['a bad id', good({ id: 'Sign In' }), /id/],
  ];
  for (const [what, g, re] of bad) {
    const r = node(['scripts/strategy.ts', 'check', writeTmp(strat(g))]);
    assert.equal(r.status, 1, `${what}: ${out(r)}`);
    assert.match(r.stderr, re, what);
  }
  const twice = node(['scripts/strategy.ts', 'check', writeTmp(strat(good(), good()))]);
  assert.equal(twice.status, 1, out(twice));
  assert.match(twice.stderr, /used twice/);
  const empty = node(['scripts/strategy.ts', 'check', writeTmp(strat())]);
  assert.equal(empty.status, 1, out(empty));
  assert.equal(node(['scripts/strategy.ts', 'check', writeTmp('{ not json')]).status, 2);
  assert.equal(node(['scripts/strategy.ts', 'check', path.join(tmpdir(), 'missing.json')]).status, 2);
  assert.equal(node(['scripts/strategy.ts']).status, 2);
  assert.equal(node(['scripts/strategy.ts', 'nonsense']).status, 2);
});

// ---- 2. the answer keys ----
test('2. five scenarios carry a strategy answer key with valid types that resolve in their sources', () => {
  const seen = new Set<string>();
  for (const n of KEYED) {
    const k = key(n).strategy;
    assert.ok(Array.isArray(k) && k.length >= 3, `${n}: a strategy block with at least 3 groups`);
    const ids = new Set<string>();
    for (const g of k) {
      assert.ok(typeof g.id === 'string' && !ids.has(g.id), `${n}: group ids are unique`);
      ids.add(g.id);
      assert.ok(Array.isArray(g.matches) && g.matches.length >= 1, `${n}/${g.id}: matches`);
      assert.ok(Array.isArray(g.types) && g.types.length >= 1 && g.types.every((t: string) => TYPES.includes(t)), `${n}/${g.id}: types`);
      g.types.forEach((t: string) => seen.add(t));
    }
    const r = node(['scripts/strategy.ts', 'check-key', n]);
    assert.equal(r.status, 0, `${n}: ${out(r)}`);
  }
  for (const t of TYPES) assert.ok(seen.has(t), `the answer keys use "${t}" somewhere`);
  assert.ok(key('baseline-clean').strategy.some((g: any) => g.types.includes('smoke')), 'baseline-clean expects a smoke group');
  // the other scenarios are untouched by this phase
  for (const n of ALL.filter((x) => !KEYED.includes(x))) assert.equal(key(n).strategy, undefined, `${n} has no strategy block`);
});

test('3. check-key refuses what it cannot trust', () => {
  assert.equal(node(['scripts/strategy.ts', 'check-key', 'no-such-scenario']).status, 2);
  const other = node(['scripts/strategy.ts', 'check-key', 'payment-outage']);
  assert.equal(other.status, 1, out(other));
  assert.match(other.stderr, /no strategy block/);
  assert.equal(node(['scripts/strategy.ts', 'check-key']).status, 2);
});

// ---- 3. the perfect bundle ----
test('4. the perfect bundle carries a strategy that mirrors the key, deterministically', () => {
  for (const n of KEYED) {
    const a = perfect(n);
    const f = path.join(a, 'strategy.json');
    assert.ok(fs.existsSync(f), `${n}: strategy.json in the perfect bundle`);
    const r = node(['scripts/strategy.ts', 'check', f]);
    assert.equal(r.status, 0, `${n}: ${out(r)}`);
    const groups = JSON.parse(fs.readFileSync(f, 'utf8')).groups as any[];
    const k = key(n).strategy as any[];
    assert.equal(groups.length, k.length, `${n}: one group per key group`);
    for (const g of k) {
      const mine = groups.find((x) => g.matches.every((m: string) => x.inputs.includes(m)));
      assert.ok(mine, `${n}/${g.id}: a proposed group cites all its inputs`);
      assert.deepEqual([...mine.test_types].sort(), [...g.types].sort(), `${n}/${g.id}: its types`);
    }
    const b = perfect(n);
    assert.equal(fs.readFileSync(f, 'utf8'), fs.readFileSync(path.join(b, 'strategy.json'), 'utf8'), `${n}: byte-identical`);
  }
  for (const n of ALL.filter((x) => !KEYED.includes(x))) assert.ok(!fs.existsSync(path.join(perfect(n), 'strategy.json')), `${n}: no strategy.json without a key`);
});

// ---- 4. the scorer ----
test('5. a perfect bundle still scores 100 and the strategy check is full', () => {
  for (const n of ALL) {
    const c = card(n, perfect(n));
    assert.equal(c.score, 100, `${n}: score`);
    assert.equal(c.verdict, 'PASS', `${n}: verdict`);
    if (KEYED.includes(n)) {
      assert.equal(c.checks.strategy.applicable, true, `${n}: strategy applicable`);
      assert.equal(c.checks.strategy.ratio, 1, `${n}: strategy ratio`);
      assert.equal(c.checks.strategy.of, 2 * key(n).strategy.length, `${n}: two points per group`);
      assert.equal(c.checks.strategy.weight, 10);
    } else {
      assert.equal(c.checks.strategy.applicable, false, `${n}: strategy not applicable`);
    }
  }
});

test('6. the scorer grades coverage and types: missing, wrong, partial, extra', () => {
  const n = 'baseline-clean';
  const k = key(n).strategy as any[];
  const fileOf = (b: string) => path.join(b, 'strategy.json');
  const groupsOf = (b: string) => JSON.parse(fs.readFileSync(fileOf(b), 'utf8')).groups as any[];
  const put = (b: string, groups: any[]) => fs.writeFileSync(fileOf(b), JSON.stringify({ groups }));

  // no strategy.json in the bundle: nobody asked the lead for one (the bench pipeline does not), so the check is not applicable and the score is untouched
  const none = copyDir(perfect(n)); fs.rmSync(fileOf(none));
  const cn = card(n, none);
  assert.equal(cn.checks.strategy.applicable, false);
  assert.equal(cn.score, 100);
  // a strategy.json that cannot be read, or has no groups, counts as a proposal that earned nothing
  const junk = copyDir(perfect(n)); fs.writeFileSync(fileOf(junk), '{ not json');
  const cj = card(n, junk).checks.strategy;
  assert.equal(cj.applicable, true); assert.equal(cj.got, 0); assert.equal(cj.ratio, 0);
  const noGroups = copyDir(perfect(n)); put(noGroups, []);
  assert.equal(card(n, noGroups).checks.strategy.got, 0);
  // every group present but one with the wrong type: one point lost
  const wrong = copyDir(perfect(n));
  const g1 = groupsOf(wrong); g1[0].test_types = TYPES.filter((t) => !k[0].types.includes(t)).slice(0, 1); put(wrong, g1);
  const cw = card(n, wrong).checks.strategy;
  assert.equal(cw.got, 2 * k.length - 1, 'a wrong type loses one point');
  // one expected type missing from a multi-type group: also one point lost
  const multi = k.findIndex((g) => g.types.length > 1);
  assert.ok(multi >= 0, 'the key has a group with two types');
  const part = copyDir(perfect(n));
  const g2 = groupsOf(part); g2[multi].test_types = [k[multi].types[0]]; put(part, g2);
  assert.equal(card(n, part).checks.strategy.got, 2 * k.length - 1);
  // one group left out: two points lost
  const gone = copyDir(perfect(n)); put(gone, groupsOf(gone).slice(1));
  assert.equal(card(n, gone).checks.strategy.got, 2 * k.length - 2);
  // an extra group, and a type split over two groups citing the same input, are fine
  const extra = copyDir(perfect(n));
  put(extra, [...groupsOf(extra), { id: 'extra', title: 'Extra', inputs: ['PRD §2.1'], test_types: ['regression'], why: 'Browsing.' }]);
  assert.equal(card(n, extra).checks.strategy.ratio, 1, 'an extra group costs nothing');
  const split = copyDir(perfect(n));
  const gs = groupsOf(split); const m = gs[multi];
  put(split, [...gs.filter((_, i) => i !== multi), { ...m, id: 'split-a', test_types: [m.test_types[0]] }, { ...m, id: 'split-b', test_types: m.test_types.slice(1) }]);
  assert.equal(card(n, split).checks.strategy.ratio, 1, 'the types of all groups citing an input add up');
  // a group citing an input that is not in the key matches nothing
  const lost = copyDir(perfect(n)); put(lost, groupsOf(lost).map((g) => ({ ...g, inputs: ['PRD §9.9'] })));
  assert.equal(card(n, lost).checks.strategy.got, 0);
  // the score moves with the check: only the strategy check is wrong here
  assert.ok(card(n, junk).score < 100 && card(n, junk).verdict === 'PASS');
});

test('7. the strategy never changes what the other scorecards say', () => {
  // a scenario without a key: the same score with or without a stray strategy.json
  const n = 'payment-outage';
  const a = perfect(n);
  const base = card(n, a);
  const b = copyDir(a);
  fs.writeFileSync(path.join(b, 'strategy.json'), strat(good()));
  const withFile = card(n, b);
  assert.equal(withFile.score, base.score);
  assert.equal(withFile.checks.strategy.applicable, false);
  assert.deepEqual(Object.keys(withFile.checks).filter((x) => x !== 'strategy'), Object.keys(base.checks).filter((x) => x !== 'strategy'));
});

// ---- 5. the arena ----
test('8. the arena collects the lead strategy and the owner decision, and builds no strategy brief', () => {
  const dir = path.join(tmpdir('b7b1-arena-'), 'a');
  const b = node(['scripts/arena.ts', 'build', '--scenario', 'baseline-clean', '--out', dir]);
  assert.equal(b.status, 0, out(b));
  const tasks = fs.readdirSync(path.join(dir, 'docs/qa-team/lead/tasks')).sort();
  assert.equal(tasks.length, 5, `exactly the five role briefs: ${tasks}`);
  assert.ok(!tasks.some((t) => /strategy/.test(t)), 'the strategy brief is not part of a bench arena');
  const collect = (to: string) => node(['scripts/arena.ts', 'collect', '--arena', dir, '--scenario', 'baseline-clean', '--out', to]);
  const c0 = path.join(tmpdir('b7b1-bundle-'), 'b');
  assert.equal(collect(c0).status, 0);
  assert.ok(!fs.existsSync(path.join(c0, 'strategy.json')) && !fs.existsSync(path.join(c0, 'strategy-decision.json')));
  const lead = path.join(dir, 'docs/qa-team/lead');
  fs.writeFileSync(path.join(lead, 'strategy.json'), strat(good()));
  fs.writeFileSync(path.join(lead, 'strategy-decision.json'), JSON.stringify({ status: 'accepted', groups: [good()] }));
  const c1 = path.join(tmpdir('b7b1-bundle-'), 'b');
  const r = collect(c1);
  assert.equal(r.status, 0, out(r));
  assert.equal(fs.readFileSync(path.join(c1, 'strategy.json'), 'utf8'), strat(good()));
  assert.ok(fs.existsSync(path.join(c1, 'strategy-decision.json')));
  // the score reads the proposal, so a collected arena is gradeable
  const s = card('baseline-clean', c1);
  assert.equal(s.checks.strategy.applicable, true);
  assert.ok(s.checks.strategy.got >= 1);
});

// ---- 6. the brief and the docs ----
test('9. the lead strategy brief, the docs and the decisions', () => {
  const brief = read('scripts/bench/briefs/qa-lead-strategy.md');
  assert.match(brief, /<date>-bench-qa-lead-strategy/);
  for (const t of TYPES) assert.match(brief, new RegExp('`' + t + '`'));
  assert.match(brief, /docs\/qa-team\/lead\/strategy\.json/);
  assert.match(brief, /test_types/);
  assert.match(brief, /proposal/i);
  assert.ok(!/\b(unit|e2e-fe|security|accessibility|performance)\b/i.test(brief.replace(/^---[\s\S]*?---/, '')), 'only the three types are offered');
  for (const f of ['scenarios/README.md', 'docs/mock-project-guide.md']) assert.match(read(f), /strategy/i, `${f} explains the strategy`);
  assert.match(read('docs/mock-project-decisions.md'), /Phase 7B-1/);
  assert.ok(fs.existsSync(path.join(ROOT, 'docs/mock-project-reports/phase-7b1.md')), 'the report');
  const own = fs.readdirSync(path.join(ROOT, 'scripts/test')).filter((f) => /strategy/.test(f));
  assert.ok(own.length >= 1, 'an own test file with "strategy" in its name under scripts/test/');
  let tests = 0;
  for (const f of own) tests += (read(`scripts/test/${f}`).match(/\btest\(/g) ?? []).length;
  assert.ok(tests >= 6, `at least 6 own tests, found ${tests}`);
});
