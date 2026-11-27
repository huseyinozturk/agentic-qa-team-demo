// Tests for the ticket-ready-for-test scenario: a new ticket reaches ready for
// test and the team must take it from the watch report to a new case, a spec
// and a live run. The key's ticket block is checked against the tracker and
// the web app, the perfect bundle scores 100, and each missing piece costs its
// own point. No model, app or browser is started; temporary folders only.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const NAME = 'ticket-ready-for-test';
const DIR = path.join(ROOT, 'scenarios', NAME);

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-ready-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const node = (args: string[], env: Record<string, string> = {}) =>
  spawnSync('node', args, { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 300_000 });
const out = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;
const perfect = () => {
  const dir = path.join(tmp(), 'b');
  const r = node(['scripts/record-perfect.ts', NAME, '--out', dir]);
  assert.equal(r.status, 0, out(r));
  return dir;
};
const copyDir = (from: string) => { const to = path.join(tmp(), 'b'); fs.cpSync(from, to, { recursive: true }); return to; };
const grade = (bundle: string) => {
  const r = node(['scripts/score.ts', '--scenario', NAME, '--bundle', bundle]);
  assert.ok(r.status === 0 || r.status === 1, out(r));
  return JSON.parse(read(bundle, 'scorecard.json'));
};
const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));

test('the key passes, and names a ticket that is not ready, lacks a text, or a text the app never shows', () => {
  assert.equal(node(['control/cli.ts', 'expected', 'check', NAME]).status, 0);
  assert.equal(node(['scripts/strategy.ts', 'check-key', NAME]).status, 0);
  const bad = (name: string, keyEdit: (t: string) => string, trackerEdit: (t: string) => string = (t) => t) => {
    const local = tmp();
    const d = path.join(local, name);
    fs.cpSync(DIR, d, { recursive: true });
    fs.writeFileSync(path.join(d, 'scenario.yaml'), read(d, 'scenario.yaml').replace(`name: ${NAME}`, `name: ${name}`));
    fs.writeFileSync(path.join(d, 'expected.yaml'), keyEdit(read(d, 'expected.yaml').replace(`scenario: ${NAME}`, `scenario: ${name}`)));
    fs.writeFileSync(path.join(d, 'overlays/tracker.yaml'), trackerEdit(read(d, 'overlays/tracker.yaml')));
    return node(['control/cli.ts', 'expected', 'check', name], { SCENARIOS_LOCAL_DIR: local });
  };
  assert.equal(bad('tr-copy', (t) => t).status, 0, 'an unchanged copy passes');
  const notReady = bad('tr-notready', (t) => t, (t) => t.replace('    status: ready for test', '    status: in progress').replace(/\n      - \{ at: 2026-03-15T16:00:00Z[^\n]*/, ''));
  assert.notEqual(notReady.status, 0);
  assert.match(out(notReady), /not ready for test/);
  const noText = bad('tr-notext', (t) => t, (t) => t.split('Not enough stock').join('Out of stock'));
  assert.notEqual(noText.status, 0);
  assert.match(out(noText), /does not state "Not enough stock"/);
  const notShown = bad('tr-notshown', (t) => t.replace('"Not enough stock"', '"Sold out"'), (t) => t.split('Not enough stock').join('Sold out'));
  assert.notEqual(notShown.status, 0);
  assert.match(out(notShown), /never shows "Sold out"/);
});

test('the ticket is in the watch window: visible and ready for test at the clock', () => {
  const state = path.join(tmp(), 'state');
  assert.equal(node(['control/cli.ts', 'scenario', 'apply', NAME], { MOCK_STATE_DIR: state }).status, 0);
  const tr = JSON.parse(node(['control/cli.ts', 'tracker', 'effective', '--json'], { MOCK_STATE_DIR: state }).stdout) as { tickets: { key: string; status: string }[] };
  assert.equal(tr.tickets.find((t) => t.key === 'TM-242')?.status, 'ready for test');
});

test('the perfect bundle scores 100 and every missing piece costs its own point', () => {
  const base = perfect();
  const card = grade(base);
  assert.equal(card.score, 100);
  assert.deepEqual(card.checks.ticket.items, { watch: 1, lead: 1, case: 1, case_texts: 1, spec: 1, verified: 1, order: 1 });
  const lose = (item: string, damage: (b: string) => void) => {
    const b = copyDir(base);
    damage(b);
    const t = grade(b).checks.ticket;
    assert.equal(t.items[item], 0, item);
    assert.equal(t.got, t.of - 1, `${item}: only that point`);
  };
  lose('watch', (b) => fs.writeFileSync(path.join(b, 'watch.md'), read(b, 'watch.md').split('TM-242').join('a ticket')));
  lose('lead', (b) => {
    fs.writeFileSync(path.join(b, 'review.md'), read(b, 'review.md').split('TM-242').join('a ticket'));
    fs.writeFileSync(path.join(b, 'strategy.json'), read(b, 'strategy.json').split('TM-242').join('a ticket'));
  });
  lose('case_texts', (b) => fs.writeFileSync(path.join(b, 'cases', 'ticket.md'), read(b, 'cases', 'ticket.md').split('Not enough stock').join('an error')));
  lose('verified', (b) => fs.appendFileSync(path.join(b, 'runs.jsonl'), JSON.stringify({ caseId: 'cart-901', mode: 'live', ok: false }) + '\n'));
  lose('order', (b) => {
    const r = JSON.parse(read(b, 'role-runs.json')) as { role: string; startedAt: string }[];
    const a = r.find((x) => x.role === 'analyst')!;
    const e = r.find((x) => x.role === 'automation-engineer')!;
    [a.startedAt, e.startedAt] = [e.startedAt, a.startedAt];
    fs.writeFileSync(path.join(b, 'role-runs.json'), JSON.stringify(r));
  });
  // a blocked case loses the case point and its texts point
  const blocked = copyDir(base);
  fs.writeFileSync(path.join(blocked, 'cases', 'ticket.md'), read(blocked, 'cases', 'ticket.md').replace('status: ready', 'status: blocked'));
  const tb = grade(blocked).checks.ticket;
  assert.equal(tb.items.case, 0);
  assert.equal(tb.items.case_texts, 0);
  // a spec without the ticket in its header loses the spec and the verified point
  const noSpec = copyDir(base);
  for (const f of walk(path.join(noSpec, 'e2e-web'))) fs.writeFileSync(f, read(f).replace('// tickets: [TM-242]', '// tickets: [TM-104]'));
  const ts = grade(noSpec).checks.ticket;
  assert.equal(ts.items.spec, 0);
  assert.equal(ts.items.verified, 0);
});

test('a key without a ticket block gets no ticket row', () => {
  const r = node(['scripts/record-perfect.ts', 'baseline-clean', '--out', path.join(tmp(), 'b')]);
  assert.equal(r.status, 0, out(r));
  const b = path.join(tmpDirs[tmpDirs.length - 1], 'b');
  assert.ok(!('ticket' in grade2(b, 'baseline-clean').checks));
});

function grade2(bundle: string, scenario: string) {
  const r = node(['scripts/score.ts', '--scenario', scenario, '--bundle', bundle]);
  assert.ok(r.status === 0 || r.status === 1, out(r));
  return JSON.parse(read(bundle, 'scorecard.json'));
}
