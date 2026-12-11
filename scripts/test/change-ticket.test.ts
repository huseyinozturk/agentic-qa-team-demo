// Tests for the ticket-driven change: the scenario and its key, the watch
// window and the order point (perfect, every way to lose it). No model, app or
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
