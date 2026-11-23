// Gate for phase 7D-3: the same change through the tracker, in the normal order. OWNER-ONLY: do not edit anything under gates/.
// No model, no app, no browser: bundles and workspaces are filled by this file and graded by the scorer.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, tmpdir, node, freePort } from './lib.ts';

const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const out = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;
type Env = Record<string, string | undefined>;
const TICKET = 'change-rename-ticket';
const CHAT = 'change-rename-chat';
const AFFECTED = ['cart-001', 'cart-002', 'cart-003', 'cart-004', 'checkout-001', 'checkout-002', 'checkout-003', 'checkout-004'];
const edit = (file: string, f: (t: string) => string) => fs.writeFileSync(file, f(fs.readFileSync(file, 'utf8')));

function perfect(name: string) {
  const dir = path.join(tmpdir('d7d3-perfect-'), 'b');
  const r = node(['scripts/record-perfect.ts', name, '--out', dir]);
  assert.equal(r.status, 0, out(r));
  return dir;
}
function copyDir(from: string) { const to = path.join(tmpdir('d7d3-copy-'), 'b'); fs.cpSync(from, to, { recursive: true }); return to; }
function grade(bundle: string, scenario = TICKET) {
  const r = node(['scripts/score.ts', '--scenario', scenario, '--bundle', bundle]);
  assert.ok(r.status === 0 || r.status === 1, out(r));
  return JSON.parse(read(bundle, 'scorecard.json'));
}
const runs = (b: string) => JSON.parse(read(b, 'role-runs.json')) as { role: string; step: string | null; startedAt: string }[];
const writeRuns = (b: string, r: unknown[]) => fs.writeFileSync(path.join(b, 'role-runs.json'), JSON.stringify(r));

// ---- 1. the scenario ----
test('1. the scenario change-rename-ticket: two tickets, no chat, a checked key', () => {
  const dir = path.join(ROOT, 'scenarios', TICKET);
  for (const f of ['scenario.yaml', 'expected.yaml', 'overlays/tracker.yaml']) assert.ok(fs.existsSync(path.join(dir, f)), f);
  assert.ok(!fs.existsSync(path.join(dir, 'overlays/chat.yaml')), 'no chat overlay');
  assert.ok(!/^chat:/m.test(read(dir, 'scenario.yaml')), 'the scenario names no chat overlay');
  assert.ok(/surfaces:[\s\S]*changes: \[CHG-add-to-basket\]/.test(read(dir, 'scenario.yaml')));
  for (const c of [['control/cli.ts', 'expected', 'check', TICKET], ['scripts/strategy.ts', 'check-key', TICKET]]) { const r = node(c); assert.equal(r.status, 0, out(r)); }
  const tr = read(dir, 'overlays/tracker.yaml');
  assert.ok(/key: TM-240/.test(tr) && /key: TM-241/.test(tr));
  const t240 = tr.slice(tr.indexOf('key: TM-240'), tr.indexOf('key: TM-241'));
  for (const s of ['Add to cart', 'Add to basket', 'add-to-basket-button', 'AC1', 'AC2', 'ready for test', 'created_at: 2026-03-15T14:00:00Z']) assert.ok(t240.includes(s), `TM-240 must contain ${s}`);
  assert.ok(!/\b(please|should|must|update the tests?|re-?run|retest)\b/i.test(t240), 'the ticket does not tell anyone what to do about the tests');
  const t241 = tr.slice(tr.indexOf('key: TM-241'));
  assert.ok(/created_at: 2026-03-16T12:00:00Z/.test(t241), 'TM-241 appears after the clock');
  const exp = read(dir, 'expected.yaml');
  for (const s of ['must_report: [TM-240]', 'must_not_report: [TM-241]', 'announced_in: ticket', 'order: sdlc', 'old_label: Add to cart', 'new_label: Add to basket', 'matches: ["TM-240"]']) assert.ok(exp.includes(s), `expected.yaml: ${s}`);
  assert.ok(AFFECTED.every((c) => exp.includes(c)));
  const bad = (name: string, f: (t: string) => string, trackerEdit?: (t: string) => string) => {
    const local = tmpdir('d7d3-local-');
    const d = path.join(local, name);
    fs.cpSync(dir, d, { recursive: true });
    edit(path.join(d, 'scenario.yaml'), (t) => t.replace(`name: ${TICKET}`, `name: ${name}`));
    edit(path.join(d, 'expected.yaml'), (t) => f(t.replace(`scenario: ${TICKET}`, `scenario: ${name}`)));
    if (trackerEdit) edit(path.join(d, 'overlays/tracker.yaml'), trackerEdit);
    return node(['control/cli.ts', 'expected', 'check', name], { SCENARIOS_LOCAL_DIR: local });
  };
  assert.equal(bad('tkt-copy', (t) => t).status, 0, 'an unchanged copy passes');
  const order = bad('tkt-order', (t) => t.replace('order: sdlc', 'order: random'));
  assert.notEqual(order.status, 0); assert.ok(/order/.test(out(order)), out(order));
  const noTicket = bad('tkt-notext', (t) => t, (t) => t.replace(/add-to-basket-button/g, 'the new id'));
  assert.notEqual(noTicket.status, 0); assert.ok(/ticket/.test(out(noTicket)), out(noTicket));
  const visible = bad('tkt-visible', (t) => t, (t) => t.replace('created_at: 2026-03-16T12:00:00Z', 'created_at: 2026-03-15T12:00:00Z'));
  assert.notEqual(visible.status, 0, 'a hidden ticket that is visible is refused by the existing watch check');
});

// ---- 2. the perfect bundle and the order point ----
test('2. the perfect bundle scores 100 with the order point earned; the chat scenario has no order point', () => {
  const b = perfect(TICKET);
  assert.ok(fs.existsSync(path.join(b, 'role-runs.json')), 'role-runs.json');
  assert.deepEqual(runs(b).map((r) => r.role), ['watcher', 'qa-lead', 'analyst', 'automation-engineer', 'runner']);
  const card = grade(b);
  assert.equal(card.score, 100); assert.equal(card.verdict, 'PASS');
  const c = card.checks.change;
  assert.equal(c.got, c.of);
  assert.equal(c.items.order, 1);
  assert.equal(c.of, 5 + 2 * AFFECTED.length + c.items.collateral.of, 'order adds exactly one point');
  assert.equal(card.checks.watch.applicable, true); assert.equal(card.checks.watch.got, card.checks.watch.of);
  const chat = perfect(CHAT);
  assert.equal(fs.existsSync(path.join(chat, 'role-runs.json')), false, 'the chat bundle has no role-runs.json');
  const cc = grade(chat, CHAT).checks.change;
  assert.ok(!('order' in cc.items), 'no order item for the chat scenario');
  assert.equal(cc.of, 4 + 2 * AFFECTED.length + cc.items.collateral.of, 'the chat scenario scores as in 7D-2');
});

test('3. the order point is lost for a wrong order, a missing role and a run before the change', () => {
  const base = perfect(TICKET);
  const full = grade(base).checks.change;
  const lose = (name: string, f: (r: ReturnType<typeof runs>) => unknown[]) => {
    const b = copyDir(base);
    writeRuns(b, f(runs(b)));
    const card = grade(b);
    const c = card.checks.change;
    assert.equal(c.items.order, 0, `${name}: order item`);
    assert.equal(full.got - c.got, 1, `${name}: only the order point is lost`);
    assert.ok(card.score < 100);
  };
  const swap = (r: ReturnType<typeof runs>, a: string, b: string) => { const ta = r.find((x) => x.role === a)!.startedAt; const tb = r.find((x) => x.role === b)!.startedAt; return r.map((x) => (x.role === a ? { ...x, startedAt: tb } : x.role === b ? { ...x, startedAt: ta } : x)); };
  lose('engineer before analyst', (r) => swap(r, 'analyst', 'automation-engineer'));
  lose('runner before engineer', (r) => swap(r, 'automation-engineer', 'runner'));
  lose('no runner', (r) => r.filter((x) => x.role !== 'runner'));
  lose('no analyst', (r) => r.filter((x) => x.role !== 'analyst'));
  lose('the analyst only ran before the change', (r) => r.map((x) => (x.role === 'analyst' ? { ...x, startedAt: '2020-01-01T00:00:00.000Z' } : x)));
  // a second, earlier-than-the-change analyst run does not hurt; a later extra run does not help
  const ok = copyDir(base);
  writeRuns(ok, [{ role: 'analyst', step: null, startedAt: '2020-01-01T00:00:00.000Z' }, ...runs(ok), { role: 'analyst', step: null, startedAt: '2030-01-01T00:00:00.000Z' }]);
  assert.equal(grade(ok).checks.change.items.order, 1, 'only the first run after the change counts');
  // a bundle without role-runs.json cannot earn it
  const none = copyDir(base);
  fs.rmSync(path.join(none, 'role-runs.json'));
  assert.equal(grade(none).checks.change.items.order, 0);
});

// ---- 4. collect and the workspace ----
function envFor(extra: Env = {}): Record<string, string> {
  const e: Env = { ...process.env, ANTHROPIC_API_KEY: undefined, QA_API_LOCK: undefined, TEAM_CONFIG: undefined, QA_WORKSPACE: undefined, QA_WORKSPACE_SCORES: undefined, ...extra };
  return Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined)) as Record<string, string>;
}
function ws(args: string[], E: Env) {
  const r = spawnSync('node', ['scripts/workspace.ts', ...args], { cwd: ROOT, env: envFor(E), encoding: 'utf8', timeout: 300000 });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}
async function newWs() {
  const w = path.join(tmpdir('d7d3-ws-'), 'workspace');
  const E: Env = { QA_WORKSPACE: w, QA_AUTH: 'subscription', MOCK_STATE_DIR: path.join(tmpdir('d7d3-state-'), 'state'), BE_PORT: String(await freePort()) };
  const r = ws(['init', '--scenario', 'baseline-clean'], E);
  assert.equal(r.status, 0, out(r));
  return { w, E };
}
const put = (w: string, b: string, from: string, to: string) => { fs.mkdirSync(path.dirname(path.join(w, to)), { recursive: true }); fs.copyFileSync(path.join(b, from), path.join(w, to)); };
function fillAfter(w: string, b: string, at: string, order: string[]) {
  put(w, b, 'watch.md', 'docs/qa-team/watch/2026-11-23.md');
  put(w, b, 'review.md', 'docs/qa-team/lead/reviews/2026-11-23-review.md');
  put(w, b, `cases/${TICKET}.md`, `docs/cases/${TICKET}.md`);
  for (const f of fs.readdirSync(path.join(b, 'e2e-web')).filter((f) => !/auth-001/.test(f))) put(w, b, `e2e-web/${f}`, `e2e/web/${f}`);
  const rec = (n: number) => new Date(Date.parse(at) + n * 60_000).toISOString();
  fs.mkdirSync(path.join(w, 'results'), { recursive: true });
  fs.writeFileSync(path.join(w, 'results/runs.jsonl'), read(b, 'runs.jsonl').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.mode === 'live').map((r) => JSON.stringify({ ...r, startedAt: rec(30) })).join('\n') + '\n');
  fs.mkdirSync(path.join(w, '.runs'), { recursive: true });
  order.forEach((role, i) => fs.writeFileSync(path.join(w, '.runs', `run-${i}-${role}.json`), JSON.stringify({ id: `run-${i}`, role, status: 'finished', startedAt: rec(i + 1), finishedAt: rec(i + 1), auth: 'subscription', model: 'x', usd: 0, turns: 1, durationMs: 1, exitCode: 0 })));
}

test('4. a workspace run through the tracker flow is graded with the order; the wrong order loses one point; chat and ticket changes switch through a revert', async () => {
  const b = perfect(TICKET);
  const { w, E } = await newWs();
  const list = JSON.parse(ws(['changes', '--json'], E).stdout).changes.map((c: any) => c.name);
  assert.ok(list.includes(TICKET) && list.includes(CHAT), `both change scenarios are listed: ${list}`);
  assert.equal(ws(['change-apply', CHAT], E).status, 0);
  const second = ws(['change-apply', TICKET], E);
  assert.equal(second.status, 2, 'one change at a time'); assert.ok(/already applied/.test(out(second)));
  assert.equal(ws(['change-revert'], E).status, 0);
  const ap = ws(['change-apply', TICKET], E);
  assert.equal(ap.status, 0, out(ap));
  const tracker = read(w, 'inputs/tracker/all-tickets.json');
  assert.ok(tracker.includes('TM-240') && tracker.includes('add-to-basket-button'), 'the ticket is in the workspace tracker');
  assert.ok(!tracker.includes('TM-241'), 'the hidden ticket stays hidden at the clock');
  assert.ok(!fs.existsSync(path.join(w, 'inputs/chat/general.json')) || !read(w, 'inputs/chat/general.json').includes('add-to-basket-button'), 'no chat announcement');
  const at = JSON.parse(read(w, '.workspace.json')).changeAt as string;
  fillAfter(w, b, at, ['watcher', 'qa-lead', 'analyst', 'automation-engineer', 'runner']);
  const good = ws(['score', '--json'], E);
  assert.equal(good.status, 0, out(good));
  const card = JSON.parse(good.stdout);
  assert.equal(card.scenario, TICKET);
  assert.equal(card.checks.change.items.order, 1);
  assert.equal(card.checks.change.items.watch, 1);
  assert.ok(card.checks.change.items['spec:cart-001'] === 1 && card.checks.change.items['verified:cart-001'] === 1);
  // the same work in the wrong order
  fs.rmSync(path.join(w, '.runs'), { recursive: true });
  fillAfter(w, b, at, ['watcher', 'qa-lead', 'automation-engineer', 'analyst', 'runner']);
  const bad = JSON.parse(ws(['score', '--json'], E).stdout);
  assert.equal(bad.checks.change.items.order, 0);
  assert.equal(card.checks.change.got - bad.checks.change.got, 1, 'only the order point is lost');
  assert.ok(bad.score <= card.score);
  // a bundle collected from the workspace lists the runs
  const bundle = path.join(tmpdir('d7d3-collect-'), 'b');
  const col = node(['scripts/arena.ts', 'collect', '--arena', w, '--scenario', TICKET, '--out', bundle]);
  assert.equal(col.status, 0, out(col));
  assert.deepEqual(runs(bundle).map((r) => r.role), ['watcher', 'qa-lead', 'automation-engineer', 'analyst', 'runner'], 'sorted by start time, nothing but role, step and time');
  assert.deepEqual(Object.keys(runs(bundle)[0]).sort(), ['role', 'startedAt', 'step']);
});

// ---- 5. docs ----
test('5. docs, decisions, report and own tests exist', () => {
  const guide = read(ROOT, 'docs/mock-project-guide.md');
  for (const s of ['change-rename-ticket', 'TM-240', 'role-runs.json', 'order: sdlc']) assert.ok(guide.includes(s), `the guide must mention ${s}`);
  assert.ok(/change-rename-ticket/.test(read(ROOT, 'scenarios/README.md')), 'scenarios/README.md lists the scenario');
  assert.ok(/Phase 7D-3/.test(read(ROOT, 'docs/mock-project-decisions.md')));
  assert.ok(fs.existsSync(path.join(ROOT, 'docs/mock-project-reports/phase-7d3.md')), 'the report');
  const dirs = ['control/test', 'scripts/test'];
  const files = dirs.flatMap((d) => fs.readdirSync(path.join(ROOT, d)).filter((f) => /change/i.test(f) && /(ticket|order)/i.test(f)).map((f) => path.join(d, f)));
  assert.ok(files.length >= 1, 'own test files with change and ticket (or order) in the name');
  const n = files.reduce((s, f) => s + [...read(ROOT, f).matchAll(/^\s*test\(/gm)].length, 0);
  assert.ok(n >= 6, `at least 6 own tests, found ${n}`);
});
