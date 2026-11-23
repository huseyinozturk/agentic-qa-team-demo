// Tests for the ticket-driven change (phase 7D-3): the scenario and its key,
// the watch window, the order point (perfect, every way to lose it), collect's
// role-runs.json and a workspace run through the tracker flow. No model, app or
// browser is started; temporary folders only.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TICKET = 'change-rename-ticket';
const CHAT = 'change-rename-chat';
const AFFECTED = ['cart-001', 'cart-002', 'cart-003', 'cart-004', 'checkout-001', 'checkout-002', 'checkout-003', 'checkout-004'];
const DIR = path.join(ROOT, 'scenarios', TICKET);

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'change-ticket-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const node = (args: string[], env: Record<string, string> = {}) =>
  spawnSync('node', args, { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 300_000 });
const out = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;
const ws = (args: string[], env: Record<string, string>) =>
  spawnSync('node', ['scripts/workspace.ts', ...args], { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 300_000 });
const perfect = (name: string) => {
  const dir = path.join(tmp(), 'b');
  const r = node(['scripts/record-perfect.ts', name, '--out', dir]);
  assert.equal(r.status, 0, out(r));
  return dir;
};
const copyDir = (from: string) => { const to = path.join(tmp(), 'b'); fs.cpSync(from, to, { recursive: true }); return to; };
const grade = (bundle: string, scenario = TICKET) => {
  const r = node(['scripts/score.ts', '--scenario', scenario, '--bundle', bundle]);
  assert.ok(r.status === 0 || r.status === 1, out(r));
  return JSON.parse(read(bundle, 'scorecard.json'));
};
const roleRuns = (b: string) => JSON.parse(read(b, 'role-runs.json')) as { role: string; step: string | null; startedAt: string }[];
const writeRuns = (b: string, r: unknown[]) => fs.writeFileSync(path.join(b, 'role-runs.json'), JSON.stringify(r));

test('the scenario files, the key checks and the named problems for a bad order or a ticket without the text', () => {
  for (const f of ['scenario.yaml', 'expected.yaml', 'overlays/tracker.yaml']) assert.ok(fs.existsSync(path.join(DIR, f)), f);
  assert.ok(!fs.existsSync(path.join(DIR, 'overlays/chat.yaml')), 'no chat overlay');
  assert.ok(!/^chat:/m.test(read(DIR, 'scenario.yaml')));
  assert.equal(node(['control/cli.ts', 'expected', 'check', TICKET]).status, 0);
  assert.equal(node(['scripts/strategy.ts', 'check-key', TICKET]).status, 0);
  const tr = read(DIR, 'overlays/tracker.yaml');
  const t240 = tr.slice(tr.indexOf('key: TM-240'), tr.indexOf('key: TM-241'));
  for (const s of ['Add to cart', 'Add to basket', 'add-to-basket-button', 'AC1', 'AC2', 'ready for test', 'created_at: 2026-03-15T14:00:00Z']) assert.ok(t240.includes(s), s);
  assert.ok(!/\b(please|should|must|update the tests?|re-?run|retest)\b/i.test(t240));
  const exp = read(DIR, 'expected.yaml');
  for (const s of ['must_report: [TM-240]', 'must_not_report: [TM-241]', 'announced_in: ticket', 'order: sdlc', 'matches: ["TM-240"]']) assert.ok(exp.includes(s), s);
  assert.ok(AFFECTED.every((c) => exp.includes(c)));

  const bad = (name: string, f: (t: string) => string, trackerEdit?: (t: string) => string) => {
    const local = tmp();
    const d = path.join(local, name);
    fs.cpSync(DIR, d, { recursive: true });
    fs.writeFileSync(path.join(d, 'scenario.yaml'), read(d, 'scenario.yaml').replace(`name: ${TICKET}`, `name: ${name}`));
    fs.writeFileSync(path.join(d, 'expected.yaml'), f(read(d, 'expected.yaml').replace(`scenario: ${TICKET}`, `scenario: ${name}`)));
    if (trackerEdit) fs.writeFileSync(path.join(d, 'overlays/tracker.yaml'), trackerEdit(read(d, 'overlays/tracker.yaml')));
    return node(['control/cli.ts', 'expected', 'check', name], { SCENARIOS_LOCAL_DIR: local });
  };
  assert.equal(bad('tkt-copy', (t) => t).status, 0, 'an unchanged copy passes');
  const order = bad('tkt-order', (t) => t.replace('order: sdlc', 'order: random'));
  assert.notEqual(order.status, 0);
  assert.match(out(order), /order/);
  const noText = bad('tkt-notext', (t) => t, (t) => t.replace(/add-to-basket-button/g, 'the new id'));
  assert.notEqual(noText.status, 0);
  assert.match(out(noText), /ticket/);
});

test('the watch window: TM-240 is visible at the clock, TM-241 is not', () => {
  const state = path.join(tmp(), 'state');
  assert.equal(node(['control/cli.ts', 'scenario', 'apply', TICKET], { MOCK_STATE_DIR: state }).status, 0);
  const tr = JSON.parse(node(['control/cli.ts', 'tracker', 'effective', '--json'], { MOCK_STATE_DIR: state }).stdout) as { tickets: { key: string }[] };
  const keys = tr.tickets.map((t) => t.key);
  assert.ok(keys.includes('TM-240'), 'the announcing ticket');
  assert.ok(!keys.includes('TM-241'), 'the ticket created after the clock stays hidden');
});

test('the perfect ticket bundle scores 100 with order; the chat twin has no order point and no role-runs.json', () => {
  const b = perfect(TICKET);
  assert.ok(fs.existsSync(path.join(b, 'role-runs.json')));
  assert.deepEqual(roleRuns(b).map((r) => r.role), ['watcher', 'qa-lead', 'analyst', 'automation-engineer', 'runner']);
  const card = grade(b);
  assert.equal(card.score, 100);
  const c = card.checks.change;
  assert.equal(c.items.order, 1);
  assert.equal(c.got, c.of);
  assert.equal(c.of, 5 + 2 * AFFECTED.length + c.items.collateral.of);
  assert.equal(card.checks.watch.got, card.checks.watch.of);

  const chat = perfect(CHAT);
  assert.ok(!fs.existsSync(path.join(chat, 'role-runs.json')));
  const cc = grade(chat, CHAT).checks.change;
  assert.ok(!('order' in cc.items));
  assert.equal(cc.of, 4 + 2 * AFFECTED.length + cc.items.collateral.of);
});

test('the order point is lost for a wrong order, a missing role, a run before the change or no role-runs.json', () => {
  const base = perfect(TICKET);
  const full = grade(base).checks.change;
  const lose = (fn: (r: ReturnType<typeof roleRuns>) => unknown[], rmFile = false) => {
    const b = copyDir(base);
    if (rmFile) fs.rmSync(path.join(b, 'role-runs.json'));
    else writeRuns(b, fn(roleRuns(b)));
    const c = grade(b).checks.change;
    assert.equal(c.items.order, 0);
    assert.equal(full.got - c.got, 1);
  };
  const swap = (r: ReturnType<typeof roleRuns>, a: string, b: string) => {
    const ta = r.find((x) => x.role === a)!.startedAt;
    const tb = r.find((x) => x.role === b)!.startedAt;
    return r.map((x) => (x.role === a ? { ...x, startedAt: tb } : x.role === b ? { ...x, startedAt: ta } : x));
  };
  lose((r) => swap(r, 'analyst', 'automation-engineer'));
  lose((r) => swap(r, 'automation-engineer', 'runner'));
  lose((r) => r.filter((x) => x.role !== 'runner'));
  lose((r) => r.filter((x) => x.role !== 'analyst'));
  lose((r) => r.map((x) => (x.role === 'analyst' ? { ...x, startedAt: '2020-01-01T00:00:00.000Z' } : x)));
  lose(() => [], true);
  // an early run before the change does not hurt; a later extra one does not help
  const ok = copyDir(base);
  writeRuns(ok, [{ role: 'analyst', step: null, startedAt: '2020-01-01T00:00:00.000Z' }, ...roleRuns(ok), { role: 'analyst', step: null, startedAt: '2030-01-01T00:00:00.000Z' }]);
  assert.equal(grade(ok).checks.change.items.order, 1);
});

test('collect writes role-runs.json only from real run records, sorted and with nothing else', () => {
  const w = path.join(tmp(), 'ws');
  const env = { QA_WORKSPACE: w, MOCK_STATE_DIR: path.join(tmp(), 'state') };
  assert.equal(ws(['init', '--scenario', 'baseline-clean'], env).status, 0);
  fs.mkdirSync(path.join(w, '.runs'), { recursive: true });
  const at = (n: number) => new Date(Date.parse('2026-03-16T09:00:00Z') + n * 60_000).toISOString();
  fs.writeFileSync(path.join(w, '.runs', 'b.json'), JSON.stringify({ id: 'b', role: 'runner', status: 'done', startedAt: at(2), finishedAt: at(3), auth: 'subscription', model: 'x', usd: 0, turns: 1, durationMs: 1, exitCode: 0 }));
  fs.writeFileSync(path.join(w, '.runs', 'a.json'), JSON.stringify({ id: 'a', role: 'analyst', step: 'strategy', status: 'done', startedAt: at(1), finishedAt: at(1), auth: 'subscription', model: 'x', usd: 0, turns: 1, durationMs: 1, exitCode: 0 }));
  const b = path.join(tmp(), 'bundle');
  assert.equal(node(['scripts/arena.ts', 'collect', '--arena', w, '--scenario', 'baseline-clean', '--out', b]).status, 0);
  const runs = roleRuns(b);
  assert.deepEqual(runs.map((r) => r.role), ['analyst', 'runner'], 'sorted by start time');
  assert.deepEqual(Object.keys(runs[0]).sort(), ['role', 'startedAt', 'step']);
  assert.equal(runs[0].step, 'strategy');
  assert.equal(runs[1].step, null);

  const w2 = path.join(tmp(), 'ws');
  const env2 = { QA_WORKSPACE: w2, MOCK_STATE_DIR: path.join(tmp(), 'state') };
  assert.equal(ws(['init', '--scenario', 'baseline-clean'], env2).status, 0);
  const b2 = path.join(tmp(), 'bundle2');
  assert.equal(node(['scripts/arena.ts', 'collect', '--arena', w2, '--scenario', 'baseline-clean', '--out', b2]).status, 0);
  assert.ok(!fs.existsSync(path.join(b2, 'role-runs.json')), 'no runs, no file');
  const arena = path.join(tmp(), 'arena');
  assert.equal(node(['scripts/arena.ts', 'build', '--scenario', 'baseline-clean', '--out', arena]).status, 0);
  const b3 = path.join(tmp(), 'bundle3');
  assert.equal(node(['scripts/arena.ts', 'collect', '--arena', arena, '--scenario', 'baseline-clean', '--out', b3]).status, 0);
  assert.ok(!fs.existsSync(path.join(b3, 'role-runs.json')), 'the bench arena has no role runs');
});

test('a workspace through the ticket flow scores the order; the wrong order loses exactly it; chat and ticket switch through a revert', () => {
  const b = perfect(TICKET);
  const w = path.join(tmp(), 'workspace');
  const env = { QA_WORKSPACE: w, MOCK_STATE_DIR: path.join(tmp(), 'state') };
  assert.equal(ws(['init', '--scenario', 'baseline-clean'], env).status, 0);
  const listed = JSON.parse(ws(['changes', '--json'], env).stdout).changes.map((c: any) => c.name);
  assert.ok(listed.includes(TICKET) && listed.includes(CHAT));
  assert.equal(ws(['change-apply', CHAT], env).status, 0);
  const second = ws(['change-apply', TICKET], env);
  assert.equal(second.status, 2);
  assert.match(out(second), /already applied/);
  assert.equal(ws(['change-revert'], env).status, 0);
  assert.equal(ws(['change-apply', TICKET], env).status, 0);
  assert.ok(read(w, 'inputs/tracker/all-tickets.json').includes('TM-240'));
  assert.ok(!read(w, 'inputs/tracker/all-tickets.json').includes('TM-241'));
  const at = JSON.parse(read(w, '.workspace.json')).changeAt as string;
  const put = (from: string, to: string) => {
    fs.mkdirSync(path.dirname(path.join(w, to)), { recursive: true });
    fs.copyFileSync(path.join(b, from), path.join(w, to));
  };
  const fill = (order: string[]) => {
    put('watch.md', 'docs/qa-team/watch/2026-11-23.md');
    put('review.md', 'docs/qa-team/lead/reviews/2026-11-23-review.md');
    put(`cases/${TICKET}.md`, `docs/cases/${TICKET}.md`);
    for (const f of fs.readdirSync(path.join(b, 'e2e-web')).filter((f) => !/auth-001/.test(f))) put(`e2e-web/${f}`, `e2e/web/${f}`);
    const rec = (n: number) => new Date(Date.parse(at) + n * 60_000).toISOString();
    fs.mkdirSync(path.join(w, 'results'), { recursive: true });
    fs.writeFileSync(path.join(w, 'results/runs.jsonl'), read(b, 'runs.jsonl').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.mode === 'live').map((r) => JSON.stringify({ ...r, startedAt: rec(30) })).join('\n') + '\n');
    fs.rmSync(path.join(w, '.runs'), { recursive: true, force: true });
    fs.mkdirSync(path.join(w, '.runs'), { recursive: true });
    order.forEach((role, i) => fs.writeFileSync(path.join(w, '.runs', `run-${i}-${role}.json`), JSON.stringify({ id: `run-${i}`, role, startedAt: rec(i + 1), status: 'done', model: 'x', auth: 'subscription', usd: 0, turns: 1, durationMs: 1, exitCode: 0 })));
  };
  fill(['watcher', 'qa-lead', 'analyst', 'automation-engineer', 'runner']);
  const good = JSON.parse(ws(['score', '--json'], env).stdout);
  assert.equal(good.scenario, TICKET);
  assert.equal(good.checks.change.items.order, 1);
  assert.equal(good.checks.change.items.watch, 1);
  fill(['watcher', 'qa-lead', 'automation-engineer', 'analyst', 'runner']);
  const bad = JSON.parse(ws(['score', '--json'], env).stdout);
  assert.equal(bad.checks.change.items.order, 0);
  assert.equal(good.checks.change.got - bad.checks.change.got, 1);
  assert.ok(bad.score <= good.score);
});

test('a bundle collected from the workspace lists the runs in start order', () => {
  const w = path.join(tmp(), 'workspace');
  const env = { QA_WORKSPACE: w, MOCK_STATE_DIR: path.join(tmp(), 'state') };
  assert.equal(ws(['init', '--scenario', 'baseline-clean'], env).status, 0);
  fs.mkdirSync(path.join(w, '.runs'), { recursive: true });
  const rec = (role: string, n: number) => fs.writeFileSync(path.join(w, '.runs', `${role}.json`), JSON.stringify({ id: role, role, startedAt: new Date(Date.parse('2026-03-16T09:00:00Z') + n * 60_000).toISOString(), status: 'done' }));
  rec('runner', 3);
  rec('analyst', 1);
  rec('automation-engineer', 2);
  const b = path.join(tmp(), 'bundle');
  assert.equal(node(['scripts/arena.ts', 'collect', '--arena', w, '--scenario', 'baseline-clean', '--out', b]).status, 0);
  assert.deepEqual(roleRuns(b).map((r) => r.role), ['analyst', 'automation-engineer', 'runner']);
  assert.deepEqual(Object.keys(roleRuns(b)[0]).sort(), ['role', 'startedAt', 'step']);
});
