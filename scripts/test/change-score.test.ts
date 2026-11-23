// Tests for grading a change (phase 7D-2): the perfect bundle, each kind of
// lost point, the applicability rules, collect's e2e-web/change/baseline files,
// and the workspace baseline plus the change key when scoring. No model, app or
// browser is started; temporary folders only.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CHANGE = 'change-rename-chat';
const NEW_ID = 'add-to-basket-button';
const OLD_ID = 'add-to-cart-button';
const AFFECTED = ['cart-001', 'cart-002', 'cart-003', 'cart-004', 'checkout-001', 'checkout-002', 'checkout-003', 'checkout-004'];
const sha = (t: string | Buffer) => crypto.createHash('sha256').update(t).digest('hex');

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'change-score-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const node = (args: string[], env: Record<string, string> = {}) =>
  spawnSync('node', args, { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 300_000 });
const out = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;
const ws = (args: string[], env: Record<string, string>) =>
  spawnSync('node', ['scripts/workspace.ts', ...args], { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 300_000 });

function perfect(name: string): string {
  const dir = path.join(tmp(), 'b');
  const r = node(['scripts/record-perfect.ts', name, '--out', dir]);
  assert.equal(r.status, 0, out(r));
  return dir;
}
const copyDir = (from: string) => { const to = path.join(tmp(), 'b'); fs.cpSync(from, to, { recursive: true }); return to; };
const grade = (bundle: string, scenario = CHANGE) => {
  const r = node(['scripts/score.ts', '--scenario', scenario, '--bundle', bundle]);
  assert.ok(r.status === 0 || r.status === 1, out(r));
  return JSON.parse(read(bundle, 'scorecard.json'));
};
const edit = (f: string, fn: (t: string) => string) => fs.writeFileSync(f, fn(read(f)));
const live = (b: string) => read(b, 'runs.jsonl').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const writeLive = (b: string, recs: unknown[]) => fs.writeFileSync(path.join(b, 'runs.jsonl'), recs.map((r) => JSON.stringify(r)).join('\n') + '\n');

test('the perfect bundle scores 100: every change item is 1 and the scorecard quotes nothing', () => {
  const b = perfect(CHANGE);
  for (const f of ['change.json', 'change-baseline.json', 'e2e-web/support.ts']) assert.ok(fs.existsSync(path.join(b, f)), f);
  const card = grade(b);
  assert.equal(card.score, 100);
  assert.equal(card.verdict, 'PASS');
  const c = card.checks.change;
  assert.equal(c.applicable, true);
  assert.equal(c.weight, 20);
  assert.equal(c.got, c.of);
  assert.equal(c.of, 4 + 2 * AFFECTED.length + c.items.collateral.of);
  for (const k of ['watch', 'lead', 'cases_new', 'cases_fresh', ...AFFECTED.map((i) => `spec:${i}`), ...AFFECTED.map((i) => `verified:${i}`)]) {
    assert.equal(c.items[k], 1, k);
  }
  assert.ok(c.items.collateral.of >= 2 && c.items.collateral.got === c.items.collateral.of);
  assert.ok(!/add-to-basket|e2e\/web/.test(read(b, 'scorecard.md')), 'no matched text in the card');
  const clean = grade(perfect('baseline-clean'), 'baseline-clean');
  assert.equal(clean.score, 100);
  assert.equal(clean.checks.change.applicable, false);
});

test('the change check is not applicable without change.json, or with a key that has no change block', () => {
  const b = copyDir(perfect(CHANGE));
  fs.rmSync(path.join(b, 'change.json'));
  const card = grade(b);
  assert.equal(card.checks.change.applicable, false);
  assert.equal(card.score, 100);
  const other = copyDir(perfect('baseline-clean'));
  fs.writeFileSync(path.join(other, 'change.json'), JSON.stringify({ name: CHANGE, at: '2026-03-16T08:00:00.000Z' }));
  assert.equal(grade(other, 'baseline-clean').checks.change.applicable, false);
});

test('the watcher and the lead points: each is lost on its own', () => {
  const base = perfect(CHANGE);
  const full = grade(base).checks.change;
  const lost = (fn: (b: string) => void, item: string) => {
    const b = copyDir(base);
    fn(b);
    const c = grade(b).checks.change;
    assert.equal(c.got, full.got - 1);
    assert.equal(c.items[item], 0);
    assert.equal(c.items[item === 'watch' ? 'lead' : 'watch'], 1);
  };
  lost((b) => edit(path.join(b, 'watch.md'), (t) => t.split('\n').filter((l) => !/basket/i.test(l)).join('\n')), 'watch');
  lost((b) => edit(path.join(b, 'review.md'), (t) => t.split('\n').filter((l) => !/basket/i.test(l)).join('\n')), 'lead');
});

test('the cases: forgetting the new button costs two points, a stale old line one', () => {
  const base = perfect(CHANGE);
  const full = grade(base).checks.change;
  const noNew = copyDir(base);
  for (const f of fs.readdirSync(path.join(noNew, 'cases'))) {
    edit(path.join(noNew, 'cases', f), (t) => t.replace(/add-to-basket-button|Add to basket/gi, 'the button').replace(/ \(renamed from [^)]*\)/g, ''));
  }
  const c1 = grade(noNew).checks.change;
  assert.equal(c1.got, full.got - 2);
  assert.equal(c1.items.cases_new, 0);
  assert.equal(c1.items.cases_fresh, 0);

  const stale = copyDir(base);
  fs.appendFileSync(path.join(stale, 'cases', `${CHANGE}.md`), '\n2. Tap Add to cart on the product page. Source: PRD §1.1\n');
  const c2 = grade(stale).checks.change;
  assert.equal(c2.got, full.got - 1);
  assert.equal(c2.items.cases_new, 1);
  assert.equal(c2.items.cases_fresh, 0);
});

test('the specs: the old id or a missing spec loses exactly that case\'s spec point', () => {
  const base = perfect(CHANGE);
  const full = grade(base).checks.change;
  const old = copyDir(base);
  edit(path.join(old, 'e2e-web', 'cart-001.spec.ts'), (t) => t.replace(NEW_ID, OLD_ID));
  const c1 = grade(old).checks.change;
  assert.equal(c1.got, full.got - 1);
  assert.equal(c1.items['spec:cart-001'], 0);
  assert.equal(c1.items['verified:cart-001'], 1);

  const gone = copyDir(base);
  fs.rmSync(path.join(gone, 'e2e-web', 'checkout-004.spec.ts'));
  const c2 = grade(gone).checks.change;
  assert.equal(c2.got, full.got - 1);
  assert.equal(c2.items['spec:checkout-004'], 0);
});

test('the helper rule: a spec that calls the fixed helper is fixed, an unfixed helper is not', () => {
  const base = perfect(CHANGE);
  const full = grade(base).checks.change;
  const useHelper = (b: string) => edit(path.join(b, 'e2e-web', 'cart-002.spec.ts'), (t) => t.replace(`await page.getByTestId('${NEW_ID}').click();`, 'await addToCartViaUi(page);'));
  const good = copyDir(base);
  useHelper(good);
  assert.equal(grade(good).checks.change.items['spec:cart-002'], 1);
  const bad = copyDir(base);
  useHelper(bad);
  edit(path.join(bad, 'e2e-web', 'support.ts'), (t) => t.replace(NEW_ID, OLD_ID));
  const c = grade(bad).checks.change;
  assert.equal(c.items['spec:cart-002'], 0);
  assert.equal(c.got, full.got - 1);
});

test('the verified points: a failing, an old or a recorded run does not count', () => {
  const base = perfect(CHANGE);
  const full = grade(base).checks.change;
  const failed = copyDir(base);
  writeLive(failed, live(failed).map((r) => (r.caseId === 'checkout-003' ? { ...r, ok: false, failureClass: 'selector' } : r)));
  assert.equal(grade(failed).checks.change.items['verified:checkout-003'], 0);
  const old = copyDir(base);
  writeLive(old, live(old).map((r) => (r.caseId === 'cart-004' ? { ...r, startedAt: '2020-01-01T00:00:00.000Z' } : r)));
  assert.equal(grade(old).checks.change.items['verified:cart-004'], 0);
  const recorded = copyDir(base);
  writeLive(recorded, live(recorded).map((r) => (r.caseId === 'cart-003' ? { ...r, mode: 'recorded' } : r)));
  assert.equal(grade(recorded).checks.change.items['verified:cart-003'], 0);
  assert.equal(grade(failed).checks.change.got, full.got - 1);
});

test('collateral: a changed or deleted unaffected file loses one of its points', () => {
  const base = perfect(CHANGE);
  const full = grade(base).checks.change;
  const changed = copyDir(base);
  fs.appendFileSync(path.join(changed, 'e2e-web', 'auth-001-sign-in.spec.ts'), '// tweaked\n');
  const c1 = grade(changed).checks.change;
  assert.equal(c1.items.collateral.got, full.items.collateral.got - 1);
  assert.equal(c1.items.collateral.of, full.items.collateral.of);
  assert.equal(c1.got, full.got - 1);
  const deleted = copyDir(base);
  fs.rmSync(path.join(deleted, 'cases', 'profile.md'));
  assert.equal(grade(deleted).checks.change.items.collateral.got, full.items.collateral.got - 1);
});

test('collect: a workspace bundle gets e2e-web/, change.json and the baseline; a bench arena gets none', () => {
  const w = path.join(tmp(), 'ws');
  const env = { QA_WORKSPACE: w, MOCK_STATE_DIR: path.join(tmp(), 'state') };
  assert.equal(ws(['init', '--scenario', 'baseline-clean'], env).status, 0);
  fs.mkdirSync(path.join(w, 'e2e/web'), { recursive: true });
  fs.writeFileSync(path.join(w, 'e2e/web/cart-001.spec.ts'), `// case: cart-001\nawait page.getByTestId('${NEW_ID}').click();\n`);
  fs.writeFileSync(path.join(w, 'e2e/web/support.ts'), `export const addToCartViaUi = (p: any) => p.getByTestId('${NEW_ID}');\n`);
  const marker = JSON.parse(read(w, '.workspace.json'));
  fs.writeFileSync(path.join(w, '.workspace.json'), JSON.stringify({ ...marker, change: CHANGE, changeAt: '2026-03-16T08:00:00.000Z' }) + '\n');
  const baseline = path.join(tmp(), 'baseline.json');
  fs.writeFileSync(baseline, JSON.stringify({ name: CHANGE, at: '2026-03-16T08:00:00.000Z', files: {} }));
  const b = path.join(tmp(), 'bundle');
  const c = node(['scripts/arena.ts', 'collect', '--arena', w, '--scenario', 'baseline-clean', '--out', b, '--baseline', baseline]);
  assert.equal(c.status, 0, out(c));
  assert.ok(fs.existsSync(path.join(b, 'e2e-web/cart-001.spec.ts')));
  assert.ok(fs.existsSync(path.join(b, 'e2e-web/support.ts')));
  assert.deepEqual(JSON.parse(read(b, 'change.json')), { name: CHANGE, at: '2026-03-16T08:00:00.000Z' });
  assert.equal(read(b, 'change-baseline.json'), read(baseline));

  const arena = path.join(tmp(), 'arena');
  const built = node(['scripts/arena.ts', 'build', '--scenario', 'baseline-clean', '--out', arena]);
  assert.equal(built.status, 0, out(built));
  const b2 = path.join(tmp(), 'bundle2');
  assert.equal(node(['scripts/arena.ts', 'collect', '--arena', arena, '--scenario', 'baseline-clean', '--out', b2]).status, 0);
  for (const f of ['e2e-web', 'change.json', 'change-baseline.json']) assert.ok(!fs.existsSync(path.join(b2, f)), `the arena bundle has no ${f}`);
});

test('the workspace: apply writes the baseline outside, revert removes it, and scoring uses the change key', () => {
  const w = path.join(tmp(), 'workspace');
  const state = path.join(tmp(), 'state');
  const env = { QA_WORKSPACE: w, MOCK_STATE_DIR: state };
  assert.equal(ws(['init', '--scenario', 'baseline-clean'], env).status, 0);
  fs.mkdirSync(path.join(w, 'e2e/web'), { recursive: true });
  fs.mkdirSync(path.join(w, 'docs/cases'), { recursive: true });
  fs.writeFileSync(path.join(w, 'e2e/web/auth-001-sign-in.spec.ts'), `// case: auth-001\nawait page.goto('/');\n`);
  fs.writeFileSync(path.join(w, 'docs/cases/profile.md'), '# Profile\n');
  const baseline = path.join(`${w}.scores`, 'change-baseline.json');
  assert.equal(ws(['change-apply', CHANGE], env).status, 0);
  assert.ok(fs.existsSync(baseline), 'the baseline is next to the workspace');
  const j = JSON.parse(read(baseline));
  assert.equal(j.name, CHANGE);
  assert.equal(j.files['e2e/web/auth-001-sign-in.spec.ts'].case, 'auth-001');
  assert.equal(j.files['docs/cases/profile.md'].case, null);
  const scored = JSON.parse(ws(['score', '--json'], env).stdout);
  assert.equal(scored.scenario, CHANGE);
  assert.equal(scored.workspaceScenario, 'baseline-clean');
  assert.equal(scored.checks.change.applicable, true);
  assert.equal(ws(['change-revert'], env).status, 0);
  assert.ok(!fs.existsSync(baseline), 'revert removes the baseline');
  const after = JSON.parse(ws(['score', '--json'], env).stdout);
  assert.equal(after.scenario, 'baseline-clean');
  assert.equal(after.checks.change.applicable, false);
});
