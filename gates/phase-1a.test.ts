// Gate for phase 1A: control plane, simulated clock, tracker/chat data, fetch from YAML. OWNER-ONLY: do not edit.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, FIX, tmpdir, control, node } from './lib.ts';

const env = (state: string, tools = path.join(FIX, 'tools')) => ({
  MOCK_STATE_DIR: state,
  MOCK_TOOLS_DIR: tools,
  SCENARIOS_DIR: path.join(FIX, 'scenarios'),
  BUGS_REGISTRY: path.join(FIX, 'bugs/registry.yaml'),
});
const effective = (e: Record<string, string>) => {
  const r = control(['tracker', 'effective', '--json'], e);
  assert.equal(r.status, 0, `tracker effective failed: ${r.stderr}`);
  return JSON.parse(r.stdout).tickets as { key: string; status: string; comments: { id: string }[] }[];
};

test('clock: set, now, advance', () => {
  const e = env(tmpdir());
  assert.equal(control(['clock', 'set', '2026-03-05T08:00:00Z'], e).status, 0);
  assert.equal(control(['clock', 'now'], e).stdout.trim(), '2026-03-05T08:00:00.000Z');
  assert.equal(control(['clock', 'advance', '1d'], e).status, 0);
  assert.equal(control(['clock', 'now'], e).stdout.trim(), '2026-03-06T08:00:00.000Z');
  control(['clock', 'advance', '90m'], e);
  assert.equal(control(['clock', 'now'], e).stdout.trim(), '2026-03-06T09:30:00.000Z');
  control(['clock', 'advance', '3h'], e);
  assert.equal(control(['clock', 'now'], e).stdout.trim(), '2026-03-06T12:30:00.000Z');
});

test('clock: a bad duration or date fails with a message', () => {
  const e = env(tmpdir());
  assert.notEqual(control(['clock', 'advance', 'banana'], e).status, 0);
  assert.notEqual(control(['clock', 'set', 'not-a-date'], e).status, 0);
});

test('tracker validate: accepts the fixture and rejects a broken one', () => {
  const ok = control(['tracker', 'validate'], env(tmpdir()));
  assert.equal(ok.status, 0, ok.stderr);
  const bad = control(['tracker', 'validate'], env(tmpdir(), path.join(FIX, 'tools-invalid')));
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /duplicate/i);
  assert.match(bad.stderr, /weird/);
});

test('tracker effective: the view at the clock hides the future and replays history', () => {
  const e = env(tmpdir());
  control(['clock', 'set', '2026-03-05T08:00:00Z'], e);
  let t = effective(e);
  assert.deepEqual(t.map((x) => x.key).sort(), ['TM-1', 'TM-2']);                  // TM-3 is created later
  assert.equal(t.find((x) => x.key === 'TM-1')!.status, 'ready for test');
  assert.equal(t.find((x) => x.key === 'TM-1')!.comments.length, 2);
  control(['clock', 'set', '2026-03-03T12:00:00Z'], e);                             // earlier in time
  t = effective(e);
  assert.deepEqual(t.map((x) => x.key), ['TM-1']);                                  // TM-2 does not exist yet
  assert.equal(t[0].status, 'in progress');                                         // second status change not yet happened
  assert.deepEqual(t[0].comments.map((c) => c.id), ['c-1']);
  control(['clock', 'set', '2026-03-02T09:30:00Z'], e);
  assert.equal(effective(e)[0].status, 'to-do');                                    // initial_status before any history
});

test('scenario: list, apply, status, reset', () => {
  const e = env(tmpdir());
  const list = control(['scenario', 'list'], e).stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  assert.ok(list.includes('alpha') && list.includes('bad-bug'), `list was ${JSON.stringify(list)}`);
  const ap = control(['scenario', 'apply', 'alpha'], e);
  assert.equal(ap.status, 0, ap.stderr);
  const st = JSON.parse(control(['scenario', 'status'], e).stdout);
  assert.equal(st.scenario, 'alpha');
  assert.equal(st.clock, '2026-03-05T08:00:00.000Z');                               // the scenario sets the clock
  assert.equal(control(['clock', 'now'], e).stdout.trim(), '2026-03-05T08:00:00.000Z');
  assert.equal(control(['scenario', 'reset'], e).status, 0);
  assert.equal(JSON.parse(control(['scenario', 'status'], e).stdout).scenario, null);
});

test('scenario: a bug id that is not in the registry is refused and named', () => {
  const r = control(['scenario', 'apply', 'bad-bug'], env(tmpdir()));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /NOPE-bug/);
});

test('scenario: an unknown scenario name is refused', () => {
  assert.notEqual(control(['scenario', 'apply', 'does-not-exist'], env(tmpdir())).status, 0);
});

test('scenario overlay: merges over the base tracker (append comments, add tickets)', () => {
  const e = env(tmpdir());
  control(['scenario', 'apply', 'alpha'], e);
  const t = effective(e);
  assert.ok(t.find((x) => x.key === 'TM-9'), 'overlay ticket TM-9 should exist');
  assert.deepEqual(t.find((x) => x.key === 'TM-2')!.comments.map((c) => c.id), ['c-9']);
  control(['scenario', 'reset'], e);
  control(['clock', 'set', '2026-03-05T08:00:00Z'], e);
  assert.ok(!effective(e).find((x) => x.key === 'TM-9'), 'after reset the overlay must be gone');
});

test('fetch --source yaml: window follows the clock, redacts, flags instructions', () => {
  const e = env(tmpdir());
  control(['clock', 'set', '2026-03-05T08:00:00Z'], e);
  const out = path.join(tmpdir(), 'data.json');
  const r = node(['scripts/fetch.ts', '--source', 'yaml', '--out', out], e);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const raw = fs.readFileSync(out, 'utf8');
  const d = JSON.parse(raw);
  assert.deepEqual(d.tickets.map((t: any) => t.key).sort(), ['TM-1', 'TM-2']);      // window = clock-24h .. clock; TM-3 excluded
  const tm1 = d.tickets.find((t: any) => t.key === 'TM-1');
  assert.equal(tm1.status, 'ready for test');
  assert.equal(tm1.changes.length, 1);                                              // only the status change inside the window
  assert.deepEqual(tm1.comments.map((c: any) => c.id), ['c-2']);                    // c-1 is older than the window
  assert.ok(Array.isArray(tm1.acceptanceCriteria));
  const msgs = d.chat.flatMap((c: any) => c.messages);
  assert.equal(msgs.length, 2);                                                     // the future message stays hidden
  assert.ok(!raw.includes('abc123SECRETVALUE'), 'the secret must be redacted');
  assert.ok(Object.keys(d.redaction.hits).length >= 1);
  assert.ok(d.injectionSuspects.some((s: any) => /TM-1/.test(s.source)), 'the planted instruction should be flagged');
  assert.ok(d.casesByTicket && typeof d.casesByTicket === 'object');
});

test('fetch --source yaml: --since and --until override the clock window', () => {
  const e = env(tmpdir());
  control(['clock', 'set', '2026-03-05T08:00:00Z'], e);
  const out = path.join(tmpdir(), 'data.json');
  const r = node(['scripts/fetch.ts', '--source', 'yaml', '--since', '2026-03-03T00:00:00Z', '--until', '2026-03-03T23:59:00Z', '--out', out], e);
  assert.equal(r.status, 0, r.stderr);
  const d = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.deepEqual(d.tickets.map((t: any) => t.key), ['TM-1']);
  assert.deepEqual(d.tickets[0].comments.map((c: any) => c.id), ['c-1']);
});

test('the default fetch (without --source) still reads the old fixtures, so demo.sh keeps working', () => {
  const out = path.join(tmpdir(), 'old.json');
  const r = node(['scripts/fetch.ts', '--out', out], {});
  assert.equal(r.status, 0, r.stderr);
  assert.ok(JSON.parse(fs.readFileSync(out, 'utf8')).tickets.length >= 1);
});

test('the real mock data: tracker', () => {
  const e = { MOCK_STATE_DIR: tmpdir() };
  assert.equal(control(['tracker', 'validate'], e).status, 0);
  const text = fs.readFileSync(path.join(ROOT, 'mock-tools/tracker/project.yaml'), 'utf8');
  const keys = [...text.matchAll(/^\s*-?\s*key:\s*(TM-\d+)/gm)].map((m) => m[1]);
  assert.ok(new Set(keys).size >= 12, `need at least 12 distinct tickets, found ${new Set(keys).size}`);
  for (const s of ['to-do', 'in progress', 'ready for test', 'QA failed', 'ready to release', 'done'])
    assert.ok(new RegExp(`^\\s*status:\\s*${s}\\s*$`, 'm').test(text), `no ticket with status "${s}"`);
  for (const ty of ['story', 'bug', 'task', 'chore']) assert.ok(new RegExp(`type:\\s*${ty}\\b`).test(text), `no ticket of type ${ty}`);
  assert.ok((text.match(/^\s*-\s*\{?\s*id:\s*S\d+/gm) ?? []).length >= 2, 'need at least 2 sprints');
});

test('the real mock data: chat and source documents', () => {
  const chatDir = path.join(ROOT, 'mock-tools/chat');
  const files = fs.readdirSync(chatDir).filter((f) => f.endsWith('.yaml'));
  assert.ok(files.length >= 2, 'need at least 2 chat channels');
  const lines = files.map((f) => fs.readFileSync(path.join(chatDir, f), 'utf8')).join('\n');
  assert.ok((lines.match(/^\s*-\s*\{?\s*at:/gm) ?? []).length >= 15, 'need at least 15 chat messages');
  const count = (f: string) => (fs.readFileSync(path.join(ROOT, 'mock-tools/docs', f), 'utf8').match(/^§\d+\.\d+ /gm) ?? []).length;
  assert.ok(count('prd.md') >= 15, 'prd.md needs at least 15 numbered statements (§1.1 style)');
  assert.ok(count('api-spec.md') >= 8, 'api-spec.md needs at least 8 numbered statements');
  assert.ok(count('design-notes.md') >= 5, 'design-notes.md needs at least 5 numbered statements');
});

test('the real bug registry is valid', () => {
  const t = fs.readFileSync(path.join(ROOT, 'bugs/registry.yaml'), 'utf8');
  assert.ok(/id:\s*BE-pagination-off-by-one/.test(t) || t.length > 0, 'registry exists');
  const r = control(['registry', 'validate'], { BUGS_REGISTRY: path.join(ROOT, 'bugs/registry.yaml') });
  assert.equal(r.status, 0, r.stderr);
});

test('the gates were not edited', () => {
  const r = spawnSync('./gates/verify.sh', [], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
