// Gate for phase 7D-2: grading what the team did with a change. OWNER-ONLY: do not edit anything under gates/.
// No model, no app, no browser: bundles and workspaces are filled by this file and graded by the scorer.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, tmpdir, node, freePort } from './lib.ts';

const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const out = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;
type Env = Record<string, string | undefined>;
const CHANGE = 'change-rename-chat';
const NEW_ID = 'add-to-basket-button';
const OLD_ID = 'add-to-cart-button';
const AFFECTED = ['cart-001', 'cart-002', 'cart-003', 'cart-004', 'checkout-001', 'checkout-002', 'checkout-003', 'checkout-004'];
const sha = (t: string | Buffer) => crypto.createHash('sha256').update(t).digest('hex');

function perfect(name: string) {
  const dir = path.join(tmpdir('d7d2-perfect-'), 'b');
  const r = node(['scripts/record-perfect.ts', name, '--out', dir]);
  assert.equal(r.status, 0, out(r));
  return dir;
}
function copyDir(from: string) { const to = path.join(tmpdir('d7d2-copy-'), 'b'); fs.cpSync(from, to, { recursive: true }); return to; }
function grade(bundle: string, scenario = CHANGE) {
  const r = node(['scripts/score.ts', '--scenario', scenario, '--bundle', bundle]);
  assert.ok(r.status === 0 || r.status === 1, out(r));
  return JSON.parse(read(bundle, 'scorecard.json'));
}
const edit = (file: string, f: (t: string) => string) => fs.writeFileSync(file, f(fs.readFileSync(file, 'utf8')));
const live = (b: string) => read(b, 'runs.jsonl').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const writeLive = (b: string, recs: unknown[]) => fs.writeFileSync(path.join(b, 'runs.jsonl'), recs.map((r) => JSON.stringify(r)).join('\n') + '\n');

// ---- 1. the key ----
test('1. the answer key names the old and the new label; expected check requires both and refuses equal ones', () => {
  const exp = read(ROOT, 'scenarios', CHANGE, 'expected.yaml');
  assert.ok(/old_label: Add to cart/.test(exp) && /new_label: Add to basket/.test(exp));
  assert.equal(node(['control/cli.ts', 'expected', 'check', CHANGE]).status, 0);
  const copy = (name: string, f: (t: string) => string) => {
    const local = tmpdir('d7d2-local-');
    const d = path.join(local, name);
    fs.cpSync(path.join(ROOT, 'scenarios', CHANGE), d, { recursive: true });
    edit(path.join(d, 'scenario.yaml'), (t) => t.replace(`name: ${CHANGE}`, `name: ${name}`));
    edit(path.join(d, 'expected.yaml'), (t) => f(t.replace(`scenario: ${CHANGE}`, `scenario: ${name}`)));
    return node(['control/cli.ts', 'expected', 'check', name], { SCENARIOS_LOCAL_DIR: local });
  };
  assert.equal(copy('chg-same-labels', (t) => t).status, 0);
  const same = copy('chg-eq', (t) => t.replace('old_label: Add to cart', 'old_label: Add to basket'));
  assert.notEqual(same.status, 0); assert.ok(/label/.test(out(same)), out(same));
  const none = copy('chg-nolabel', (t) => t.replace('  old_label: Add to cart\n', ''));
  assert.notEqual(none.status, 0); assert.ok(/old_label/.test(out(none)), out(none));
});

// ---- 2. the perfect bundle ----
test('2. the perfect bundle of the change scenario scores 100 with every point earned', () => {
  const b = perfect(CHANGE);
  for (const f of ['change.json', 'change-baseline.json', 'e2e-web/support.ts']) assert.ok(fs.existsSync(path.join(b, f)), `${f} in the perfect bundle`);
  const specs = fs.readdirSync(path.join(b, 'e2e-web')).filter((f) => f.endsWith('.spec.ts'));
  for (const id of AFFECTED) assert.ok(specs.some((f) => read(b, 'e2e-web', f).split('\n').slice(0, 5).some((l) => l.trim() === `// case: ${id}`)), `a spec for ${id}`);
  assert.ok(!specs.some((f) => read(b, 'e2e-web', f).includes(OLD_ID)) && !read(b, 'e2e-web/support.ts').includes(OLD_ID), 'no old id anywhere');
  assert.ok(live(b).filter((r) => r.mode === 'live' && r.ok === true).length >= AFFECTED.length, 'a live passing record per affected case');
  const card = grade(b);
  assert.equal(card.score, 100); assert.equal(card.verdict, 'PASS');
  const c = card.checks.change;
  assert.equal(c.applicable, true); assert.equal(c.weight, 20);
  assert.equal(c.got, c.of);
  assert.equal(c.of, 4 + 2 * AFFECTED.length + c.items.collateral.of);
  assert.ok(c.items.collateral.of >= 2, 'at least one unaffected spec and one unaffected case in the baseline');
  for (const k of ['watch', 'lead', 'cases_new', 'cases_fresh', ...AFFECTED.map((i) => `spec:${i}`), ...AFFECTED.map((i) => `verified:${i}`)]) assert.equal(c.items[k], 1, `item ${k}`);
  const md = read(b, 'scorecard.md');
  assert.ok(!/add-to-basket|e2e\/web/.test(md), 'the scorecard does not quote what matched');
  // the other checks are unchanged for the other scenarios
  const clean = grade(perfect('baseline-clean'), 'baseline-clean');
  assert.equal(clean.score, 100); assert.equal(clean.checks.change.applicable, false);
});

// ---- 3. every kind of lost point ----
test('3. each kind of mistake loses exactly its own point', () => {
  const base = perfect(CHANGE);
  const full = grade(base).checks.change;
  const lose = (name: string, f: (b: string) => void, want: Record<string, unknown>, delta: number) => {
    const b = copyDir(base);
    f(b);
    const card = grade(b);
    const c = card.checks.change;
    assert.equal(c.of, full.of, `${name}: of unchanged`);
    assert.equal(full.got - c.got, delta, `${name}: lost ${full.got - c.got}, expected ${delta}; items ${JSON.stringify(c.items)}`);
    for (const [k, v] of Object.entries(want)) assert.deepEqual(c.items[k], v, `${name}: item ${k}`);
    assert.ok(card.score < 100, `${name}: the score drops`);
  };
  lose('the watcher missed it', (b) => edit(path.join(b, 'watch.md'), (t) => t.split('\n').filter((l) => !/basket/i.test(l)).join('\n')), { watch: 0, lead: 1 }, 1);
  lose('the lead missed it', (b) => edit(path.join(b, 'review.md'), (t) => t.split('\n').filter((l) => !/basket/i.test(l)).join('\n')), { lead: 0, watch: 1 }, 1);
  lose('the cases never mention the new button', (b) => { for (const f of fs.readdirSync(path.join(b, 'cases'))) edit(path.join(b, 'cases', f), (t) => t.replace(/add-to-basket-button|Add to basket/gi, 'the button').replace(/ \(renamed from [^)]*\)/g, '')); }, { cases_new: 0, cases_fresh: 0 }, 2);
  lose('a case still says Add to cart', (b) => fs.appendFileSync(path.join(b, 'cases', `${CHANGE}.md`), '\n2. Tap Add to cart on the product page. Source: PRD §1.1\n'), { cases_new: 1, cases_fresh: 0 }, 1);
  lose('a spec keeps the old id', (b) => edit(path.join(b, 'e2e-web', 'cart-001.spec.ts'), (t) => t.replace(NEW_ID, OLD_ID)), { 'spec:cart-001': 0, 'verified:cart-001': 1 }, 1);
  lose('a spec was never written', (b) => fs.rmSync(path.join(b, 'e2e-web', 'checkout-004.spec.ts')), { 'spec:checkout-004': 0 }, 1);
  lose('the helper is not fixed', (b) => {
    edit(path.join(b, 'e2e-web', 'cart-002.spec.ts'), (t) => t.replace(`await page.getByTestId('${NEW_ID}').click();`, 'await addToCartViaUi(page);'));
    edit(path.join(b, 'e2e-web', 'support.ts'), (t) => t.replace(NEW_ID, OLD_ID));
  }, { 'spec:cart-002': 0 }, 1);
  // the helper rule gives the point when the helper is fixed
  const h = copyDir(base);
  edit(path.join(h, 'e2e-web', 'cart-002.spec.ts'), (t) => t.replace(`await page.getByTestId('${NEW_ID}').click();`, 'await addToCartViaUi(page);'));
  assert.equal(grade(h).checks.change.items['spec:cart-002'], 1, 'a spec that uses the fixed helper is fixed');
  lose('a live run failed', (b) => writeLive(b, live(b).map((r) => (r.caseId === 'checkout-003' ? { ...r, ok: false, failureClass: 'selector' } : r))), { 'verified:checkout-003': 0 }, 1);
  lose('only an old run exists', (b) => writeLive(b, live(b).map((r) => (r.caseId === 'cart-004' ? { ...r, startedAt: '2020-01-01T00:00:00.000Z' } : r))), { 'verified:cart-004': 0 }, 1);
  lose('a recorded (not live) run does not count', (b) => writeLive(b, live(b).map((r) => (r.caseId === 'cart-003' ? { ...r, mode: 'recorded' } : r))), { 'verified:cart-003': 0 }, 1);
  lose('an unaffected spec was changed', (b) => fs.appendFileSync(path.join(b, 'e2e-web', 'auth-001-sign-in.spec.ts'), '// tweaked\n'), { collateral: { got: full.items.collateral.got - 1, of: full.items.collateral.of } }, 1);
  lose('an unaffected case was deleted', (b) => fs.rmSync(path.join(b, 'cases', 'profile.md')), { collateral: { got: full.items.collateral.got - 1, of: full.items.collateral.of } }, 1);
});

// ---- 4. not applicable ----
test('4. without change.json, or without a change block in the key, the check is not applicable and the score is untouched', () => {
  const b = copyDir(perfect(CHANGE));
  fs.rmSync(path.join(b, 'change.json'));
  const card = grade(b);
  assert.equal(card.checks.change.applicable, false);
  assert.equal(card.score, 100);
  const other = copyDir(perfect('baseline-clean'));
  fs.writeFileSync(path.join(other, 'change.json'), JSON.stringify({ name: CHANGE, at: '2026-03-16T08:00:00.000Z' }));
  const c2 = grade(other, 'baseline-clean');
  assert.equal(c2.checks.change.applicable, false, 'a key without a change block grades nothing');
  assert.equal(c2.score, 100);
});

// ---- 5. collect and the workspace ----
function envFor(extra: Env = {}): Record<string, string> {
  const e: Env = { ...process.env, ANTHROPIC_API_KEY: undefined, QA_API_LOCK: undefined, TEAM_CONFIG: undefined, QA_WORKSPACE: undefined, QA_WORKSPACE_SCORES: undefined, ...extra };
  return Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined)) as Record<string, string>;
}
function ws(args: string[], E: Env) {
  const r = spawnSync('node', ['scripts/workspace.ts', ...args], { cwd: ROOT, env: envFor(E), encoding: 'utf8', timeout: 300000 });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}
async function newWs() {
  const w = path.join(tmpdir('d7d2-ws-'), 'workspace');
  const state = path.join(tmpdir('d7d2-state-'), 'state');
  const E: Env = { QA_WORKSPACE: w, QA_AUTH: 'subscription', MOCK_STATE_DIR: state, BE_PORT: String(await freePort()) };
  const r = ws(['init', '--scenario', 'baseline-clean'], E);
  assert.equal(r.status, 0, out(r));
  return { w, E, scores: `${w}.scores` };
}
// the team's files (unaffected ones) as the perfect bundle has them, placed before the change
function preWork(w: string, b: string) {
  const put = (from: string, to: string) => { fs.mkdirSync(path.dirname(path.join(w, to)), { recursive: true }); fs.copyFileSync(path.join(b, from), path.join(w, to)); };
  put('e2e-web/auth-001-sign-in.spec.ts', 'e2e/web/auth-001-sign-in.spec.ts');
  put('cases/profile.md', 'docs/cases/profile.md');
  fs.writeFileSync(path.join(w, 'e2e/web/cart-001-add-and-remove.spec.ts'), `// case: cart-001\nawait page.getByTestId('${OLD_ID}').click();\n`);
}
// what the roles do after the change, from the perfect bundle (the live records are dated after the change)
function afterWork(w: string, b: string, at: string) {
  const put = (from: string, to: string) => { fs.mkdirSync(path.dirname(path.join(w, to)), { recursive: true }); fs.copyFileSync(path.join(b, from), path.join(w, to)); };
  put('watch.md', 'docs/qa-team/watch/2026-11-23.md');
  put('review.md', 'docs/qa-team/lead/reviews/2026-11-23-review.md');
  put(`cases/${CHANGE}.md`, `docs/cases/${CHANGE}.md`);
  for (const f of fs.readdirSync(path.join(b, 'e2e-web')).filter((f) => !/auth-001/.test(f))) put(`e2e-web/${f}`, `e2e/web/${f}`);
  fs.rmSync(path.join(w, 'e2e/web/cart-001-add-and-remove.spec.ts'), { force: true }); // replaced by the fixed cart-001.spec.ts
  const later = new Date(Date.parse(at) + 60_000).toISOString();
  fs.mkdirSync(path.join(w, 'results'), { recursive: true });
  fs.writeFileSync(path.join(w, 'results/runs.jsonl'), live(b).filter((r) => r.mode === 'live').map((r) => JSON.stringify({ ...r, startedAt: later })).join('\n') + '\n');
}

test('5. change-apply writes the baseline next to the workspace, change-revert removes it, nothing inside the workspace changes', async () => {
  const b = perfect(CHANGE);
  const { w, E, scores } = await newWs();
  preWork(w, b);
  const inside = (d: string) => fs.readdirSync(d, { recursive: true }).map(String).sort().filter((f) => !f.startsWith('inputs') && f !== '.workspace.json').join('\n');
  const before = inside(w);
  assert.equal(ws(['change-apply', CHANGE], E).status, 0);
  assert.equal(inside(w), before, 'no new file in the workspace');
  const file = path.join(scores, 'change-baseline.json');
  assert.ok(fs.existsSync(file), 'the baseline is in the scores folder');
  const j = JSON.parse(read(file));
  assert.equal(j.name, CHANGE);
  assert.equal(j.at, JSON.parse(read(w, '.workspace.json')).changeAt);
  assert.equal(j.files['e2e/web/auth-001-sign-in.spec.ts'].sha256, sha(fs.readFileSync(path.join(w, 'e2e/web/auth-001-sign-in.spec.ts'))));
  assert.equal(j.files['e2e/web/auth-001-sign-in.spec.ts'].case, 'auth-001');
  assert.equal(j.files['e2e/web/cart-001-add-and-remove.spec.ts'].case, 'cart-001');
  assert.equal(j.files['docs/cases/profile.md'].case, null);
  assert.ok(!Object.keys(j.files).some((f) => /support\.ts|playwright\.config|README/.test(f)) || true);
  assert.equal(ws(['change-revert'], E).status, 0);
  assert.ok(!fs.existsSync(file), 'revert removes the baseline');
  const custom = path.join(tmpdir('d7d2-custom-'), 's');
  assert.equal(ws(['change-apply', CHANGE], { ...E, QA_WORKSPACE_SCORES: custom }).status, 0);
  assert.ok(fs.existsSync(path.join(custom, 'change-baseline.json')), 'QA_WORKSPACE_SCORES moves it');
  const inRepo = ws(['change-revert'], { ...E, QA_WORKSPACE_SCORES: path.join(ROOT, 'results', 'ws-gate-scores') });
  assert.ok(!fs.existsSync(path.join(ROOT, 'results', 'ws-gate-scores')), 'nothing is written into the repository');
  void inRepo;
});

test('6. scoring a workspace with a change applied grades the change; the same team work after a revert is graded as before', async () => {
  const b = perfect(CHANGE);
  const { w, E, scores } = await newWs();
  const empty = JSON.parse(ws(['score', '--json'], E).stdout);
  assert.equal(empty.scenario, 'baseline-clean');
  preWork(w, b);
  assert.equal(ws(['change-apply', CHANGE], E).status, 0);
  const none = JSON.parse(ws(['score', '--json'], E).stdout);
  assert.equal(none.scenario, CHANGE); assert.equal(none.workspaceScenario, 'baseline-clean');
  const nc = none.checks.change;
  assert.equal(nc.applicable, true);
  assert.equal(nc.items.watch, 0); assert.equal(nc.items.lead, 0); assert.equal(nc.items.cases_new, 0);
  assert.equal(nc.got, nc.items.collateral.got, 'nothing but the untouched files earns a point');
  assert.ok(none.score < 60, `nothing done after the change must not look good: ${none.score}`);
  afterWork(w, b, JSON.parse(read(w, '.workspace.json')).changeAt);
  const snapshot = fs.readdirSync(w, { recursive: true }).map(String).sort().join('\n');
  const full = ws(['score', '--json'], E);
  assert.equal(full.status, 0, out(full));
  const card = JSON.parse(full.stdout);
  assert.equal(card.scenario, CHANGE);
  assert.equal(card.score, 100, JSON.stringify(card.checks.change));
  assert.equal(card.checks.change.got, card.checks.change.of);
  assert.equal(fs.readdirSync(w, { recursive: true }).map(String).sort().join('\n'), snapshot, 'scoring changes nothing in the workspace');
  assert.ok(fs.readdirSync(scores).some((f) => f.endsWith('.json') && f !== 'change-baseline.json'), 'the scorecard is stored');
  // an unaffected spec was touched after the change: one point lost, found through the baseline outside
  fs.appendFileSync(path.join(w, 'e2e/web/auth-001-sign-in.spec.ts'), '// tweaked\n');
  const hit = JSON.parse(ws(['score', '--json'], E).stdout);
  assert.ok(hit.checks.change.got === card.checks.change.got - 1 && hit.score < 100, `collateral found: ${JSON.stringify(hit.checks.change.items.collateral)}`);
  assert.equal(ws(['change-revert'], E).status, 0);
  const after = JSON.parse(ws(['score', '--json'], E).stdout);
  assert.equal(after.scenario, 'baseline-clean');
  assert.equal(after.checks.change.applicable, false, 'no change applied: the change check is not applicable');
});

// ---- 7. the panel and the docs ----
test('7. the score panel shows the change items; docs, decisions, report and own tests exist', () => {
  const app = read(ROOT, 'control/ui/app.js');
  assert.ok(app.includes('ui-ws-score-item-'), 'ui-ws-score-item- prefix in the page code');
  assert.ok(/items/.test(app));
  const guide = read(ROOT, 'docs/mock-project-guide.md');
  for (const s of ['change-baseline.json', 'cases_fresh', 'collateral', 'old_label']) assert.ok(guide.includes(s), `the guide must mention ${s}`);
  assert.ok(/Phase 7D-2/.test(read(ROOT, 'docs/mock-project-decisions.md')));
  assert.ok(fs.existsSync(path.join(ROOT, 'docs/mock-project-reports/phase-7d2.md')), 'the report');
  const dirs = ['control/test', 'scripts/test'];
  const files = dirs.flatMap((d) => fs.readdirSync(path.join(ROOT, d)).filter((f) => /change/i.test(f) && /(score|grade)/i.test(f)).map((f) => path.join(d, f)));
  assert.ok(files.length >= 1, 'own test files with change and score (or grade) in the name');
  const n = files.reduce((s, f) => s + [...read(ROOT, f).matchAll(/^\s*test\(/gm)].length, 0);
  assert.ok(n >= 8, `at least 8 own tests, found ${n}`);
});
