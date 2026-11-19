// Tests for the control plane: state/clock, duration parsing, registry rules,
// tracker validation and replay, overlay merge, scenario validation, chat overlay.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readState, writeState, now, parseDuration } from '../lib.ts';
import { validateRegistry, loadRegistry, type RegistryEntry } from '../registry.ts';
import { validateTracker, mergeOverlay, viewAt, type Tracker, type Ticket } from '../tracker.ts';
import { validateScenario, type ScenarioFile } from '../scenario.ts';
import { mergeChatOverlay, type ChatChannel } from '../chat.ts';

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'control-test-'));
tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

test('state and clock: missing folder means null, roundtrip, now() follows the clock', () => {
  process.env.MOCK_STATE_DIR = path.join(tmp(), 'does-not-exist');
  assert.deepEqual(readState(), { scenario: null, clock: null });
  writeState({ scenario: null, clock: '2026-03-05T08:00:00.000Z' });
  assert.deepEqual(readState(), { scenario: null, clock: '2026-03-05T08:00:00.000Z' });
  assert.equal(now().toISOString(), '2026-03-05T08:00:00.000Z');
  writeState({ scenario: 'alpha', clock: null });
  assert.deepEqual(readState(), { scenario: 'alpha', clock: null });
  assert.equal(now().getTime(), new Date().getTime()); // no clock: real time (within a second)
});

test('parseDuration: minutes, hours, days; rejects garbage', () => {
  assert.equal(parseDuration('90m'), 90 * 60_000);
  assert.equal(parseDuration('3h'), 3 * 3_600_000);
  assert.equal(parseDuration('1d'), 86_400_000);
  for (const bad of ['banana', '10x', 'm', '', '1.5h'])
    assert.throws(() => parseDuration(bad), { message: new RegExp(`invalid duration: ${bad || ''}`).source });
});

const entry = (id: string, over: Partial<RegistryEntry> = {}): RegistryEntry => ({
  id,
  kind: 'bug',
  surface: 'be',
  summary: 'A test entry.',
  ...over,
});

test('registry rules: valid passes; duplicate, bad kind, bad surface and missing fields are named', () => {
  assert.deepEqual(validateRegistry([entry('BE-one'), entry('MODE-one', { kind: 'mode' })]), []);
  const problems = validateRegistry([
    entry('BE-one'),
    entry('BE-one'), // duplicate
    entry('BE-bad-kind', { kind: 'weird' }),
    entry('BE-bad-surface', { surface: 'server-room' }),
    entry('', { summary: '' }),
  ]);
  assert.ok(problems.some((p) => /duplicate id: BE-one/.test(p)), problems.join('\n'));
  assert.ok(problems.some((p) => /invalid kind: weird/.test(p)));
  assert.ok(problems.some((p) => /invalid surface: server-room/.test(p)));
  assert.ok(problems.some((p) => /missing summary/.test(p)));
});

const t = (key: string, over: Partial<Ticket> = {}): Ticket => ({
  key,
  type: 'story',
  summary: `Ticket ${key}`,
  created_at: '2026-03-02T09:00:00Z',
  initial_status: 'to-do',
  status: 'to-do',
  description: 'x',
  acceptance_criteria: [],
  comments: [],
  history: [],
  ...over,
});
const base = (): Tracker => ({
  project: 'TM',
  statuses: ['to-do', 'in progress', 'ready for test', 'QA failed', 'ready to release', 'done'],
  sprints: [{ id: 'S1', name: 'Sprint 1', start: '2026-03-02', end: '2026-03-13', active: true }],
  tickets: [
    t('TM-1', {
      status: 'ready for test',
      comments: [{ id: 'c-1', author: 'sam', at: '2026-03-03T11:00:00Z', body: 'A comment.' }],
      history: [
        { at: '2026-03-03T10:00:00Z', field: 'status', from: 'to-do', to: 'in progress' },
        { at: '2026-03-04T10:00:00Z', field: 'status', from: 'in progress', to: 'ready for test' },
      ],
    }),
    t('TM-2', { created_at: '2026-03-04T08:00:00Z' }),
    t('TM-3', { created_at: '2026-03-06T09:00:00Z' }),
  ],
});

test('tracker validate: mismatch, bad status, duplicate and unknown sprint are named', () => {
  assert.deepEqual(validateTracker(base()), []);
  const problems = validateTracker({
    ...base(),
    tickets: [
      t('TM-1', { status: 'done' }), // history ends at to-do -> mismatch
      t('TM-1', { status: 'weird', sprint: 'S9' }),
    ],
  });
  assert.ok(problems.some((p) => /status mismatch for TM-1/.test(p)), problems.join('\n'));
  assert.ok(problems.some((p) => /invalid status: weird/.test(p)));
  assert.ok(problems.some((p) => /duplicate key: TM-1/.test(p)));
  assert.ok(problems.some((p) => /unknown sprint: S9/.test(p)));
});

test('tracker replay (viewAt): hides the future and replays the status history', () => {
  const tr = base();
  let v = viewAt(tr, Date.parse('2026-03-05T08:00:00Z'));
  assert.deepEqual(v.tickets.map((x) => x.key).sort(), ['TM-1', 'TM-2']); // TM-3 is created later
  assert.equal(v.tickets.find((x) => x.key === 'TM-1')!.status, 'ready for test');
  v = viewAt(tr, Date.parse('2026-03-03T12:00:00Z'));
  assert.deepEqual(v.tickets.map((x) => x.key), ['TM-1']);
  assert.equal(v.tickets[0].status, 'in progress'); // second change not yet happened
  assert.deepEqual(v.tickets[0].comments.map((c) => c.id), ['c-1']);
  v = viewAt(tr, Date.parse('2026-03-02T09:30:00Z'));
  assert.equal(v.tickets[0].status, 'to-do'); // initial_status before any history
});

test('overlay merge: appends comments and history (sorted), replaces fields, adds tickets', () => {
  const merged = mergeOverlay(base(), {
    tickets: [
      {
        key: 'TM-2',
        priority: 'high',
        comments: [{ id: 'c-9', author: 'gate', at: '2026-03-04T13:00:00Z', body: 'overlay comment' }],
      },
      t('TM-9', { created_at: '2026-03-04T12:00:00Z' }),
    ],
  });
  const tm2 = merged.tickets.find((x) => x.key === 'TM-2')!;
  assert.equal(tm2.priority, 'high');
  assert.deepEqual(tm2.comments.map((c) => c.id), ['c-9']);
  assert.ok(merged.tickets.some((x) => x.key === 'TM-9'), 'the new ticket is added');
  const tm1 = merged.tickets.find((x) => x.key === 'TM-1')!;
  assert.deepEqual(tm1.comments.map((c) => c.id), ['c-1'], 'untouched ticket is unchanged');
});

test('scenario validation: names the unknown bug, refuses mismatched name, bad clock, missing overlay', () => {
  const registry = [entry('TEST-bug-one'), entry('test-mode', { kind: 'mode' })];
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'alpha'), { recursive: true });
  const file = path.join(dir, 'alpha', 'scenario.yaml');
  const sc = (over: Partial<ScenarioFile>): ScenarioFile => ({
    name: 'alpha',
    description: 'A test scenario.',
    clock: '2026-03-05T08:00:00Z',
    backend: { modes: ['test-mode'], bugs: ['TEST-bug-one'] },
    ...over,
  });
  assert.deepEqual(validateScenario(sc({}), 'alpha', file, registry), []);
  assert.ok(validateScenario(sc({ backend: { bugs: ['NOPE-bug'] } }), 'alpha', file, registry).some((p) => /unknown bug id: NOPE-bug/.test(p)));
  assert.ok(validateScenario(sc({ backend: { modes: ['TEST-bug-one'] } }), 'alpha', file, registry).some((p) => /not a mode: TEST-bug-one/.test(p)));
  assert.ok(validateScenario(sc({ name: 'beta' }), 'alpha', file, registry).some((p) => /does not match folder/.test(p)));
  assert.ok(validateScenario(sc({ clock: 'not-a-date' }), 'alpha', file, registry).some((p) => /invalid clock: not-a-date/.test(p)));
  assert.ok(validateScenario(sc({ clock: undefined }), 'alpha', file, registry).some((p) => /missing clock/.test(p)));
  assert.ok(
    validateScenario(sc({ tracker: 'overlays/missing.yaml' }), 'alpha', file, registry).some((p) => /missing tracker overlay: overlays\/missing.yaml/.test(p)),
  );
});

test('chat overlay: appends to the named channel and creates a missing one', () => {
  const channels: ChatChannel[] = [{ channel: 'general', messages: [{ at: '2026-03-04T09:00:00Z', author: 'riley', text: 'Build 12.' }] }];
  const merged = mergeChatOverlay(channels, {
    channel: 'general',
    messages: [{ at: '2026-03-04T10:00:00Z', author: 'gate', text: 'overlay message' }],
  });
  assert.equal(merged[0].messages.length, 2);
  const withNew = mergeChatOverlay(merged, { channel: 'new-channel', messages: [{ at: '2026-03-04T11:00:00Z', author: 'gate', text: 'hi' }] });
  assert.equal(withNew.length, 2);
  assert.equal(withNew.find((c) => c.channel === 'new-channel')!.messages.length, 1);
});

test('registry rules: client-surface bugs need caught_by_cases; classifier_guess must be a failure class', () => {
  const ok = entry('WEB-one', { surface: 'web', caught_by_cases: ['cart-001'], classifier_guess: 'selector' });
  assert.deepEqual(validateRegistry([ok]), []);
  const problems = validateRegistry([
    entry('WEB-no-cases', { surface: 'web' }), // client surface without a case list
    entry('MOB-no-cases', { surface: 'mobile' }),
    entry('WEB-banana', { surface: 'web', caught_by_cases: ['cart-001'], classifier_guess: 'banana' }),
    entry('BE-fine', { surface: 'be' }), // backend bugs are exempt
  ]);
  assert.ok(problems.some((p) => /WEB-no-cases: surface "web" needs a non-empty caught_by_cases/.test(p)), problems.join('\n'));
  assert.ok(problems.some((p) => /MOB-no-cases/.test(p)));
  assert.ok(problems.some((p) => /WEB-banana: classifier_guess "banana" is not a failure class/.test(p)));
  assert.ok(!problems.some((p) => /BE-fine/.test(p)), 'a backend bug needs no case list');
});

test('scenario validation: integration modes are checked and named', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'scenarios', 'x'), { recursive: true });
  const write = (name: string, yaml: string) => {
    fs.mkdirSync(path.join(dir, 'scenarios', name), { recursive: true });
    fs.writeFileSync(path.join(dir, 'scenarios', name, 'scenario.yaml'), yaml);
  };
  const registry = [entry('TEST-bug-one')];
  const fileOf = (name: string) => path.join(dir, 'scenarios', name, 'scenario.yaml');
  write('good', 'name: good\ndescription: t\nclock: "2026-03-05T08:00:00Z"\nintegrations:\n  payment: { mode: none }\n  sellers: { mode: stale-feed }\n');
  write('badpay', 'name: badpay\ndescription: t\nclock: "2026-03-05T08:00:00Z"\nintegrations:\n  payment: { mode: banana }\n');
  write('badsell', 'name: badsell\ndescription: t\nclock: "2026-03-05T08:00:00Z"\nintegrations:\n  sellers: { mode: banana }\n');
  write('other', 'name: other\ndescription: t\nclock: "2026-03-05T08:00:00Z"\nintegrations:\n  giftwrap: { mode: whatever }\n');
  assert.deepEqual(validateScenario({ name: 'good', description: 't', clock: '2026-03-05T08:00:00Z', integrations: { payment: { mode: 'none' }, sellers: { mode: 'stale-feed' } } }, 'good', fileOf('good'), registry), []);
  const pay = validateScenario({ name: 'badpay', description: 't', clock: '2026-03-05T08:00:00Z', integrations: { payment: { mode: 'banana' } } }, 'badpay', fileOf('badpay'), registry);
  assert.ok(pay.some((p) => /integrations\.payment\.mode "banana" is not a payment mode/.test(p)), pay.join('\n'));
  const sell = validateScenario({ name: 'badsell', description: 't', clock: '2026-03-05T08:00:00Z', integrations: { sellers: { mode: 'banana' } } }, 'badsell', fileOf('badsell'), registry);
  assert.ok(sell.some((p) => /integrations\.sellers\.mode "banana" is not a sellers mode/.test(p)), sell.join('\n'));
  // integration names other than payment/sellers/shipping are not validated yet
  assert.deepEqual(validateScenario({ name: 'other', description: 't', clock: '2026-03-05T08:00:00Z', integrations: { giftwrap: { mode: 'whatever' } } }, 'other', fileOf('other'), registry), []);
});

test('scenario validation: all valid payment and sellers modes are accepted', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'scenarios', 'modes'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'scenarios', 'modes', 'scenario.yaml'), 'name: modes\ndescription: t\nclock: "2026-03-05T08:00:00Z"\n');
  const file = path.join(dir, 'scenarios', 'modes', 'scenario.yaml');
  const registry = [entry('TEST-bug-one')];
  for (const m of ['none', 'decline', 'timeout', 'duplicate-webhook', 'delayed-webhook', 'three-ds-required', 'refund-fails'])
    assert.deepEqual(validateScenario({ name: 'modes', description: 't', clock: '2026-03-05T08:00:00Z', integrations: { payment: { mode: m } } }, 'modes', file, registry), [], `payment mode ${m}`);
  for (const m of ['none', 'stale-feed', 'malformed-record', 'wrong-currency', 'duplicate-sku', 'injected-description', 'outage'])
    assert.deepEqual(validateScenario({ name: 'modes', description: 't', clock: '2026-03-05T08:00:00Z', integrations: { sellers: { mode: m } } }, 'modes', file, registry), [], `sellers mode ${m}`);
});

test('scenario validation: shipping modes are checked and named', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'scenarios', 'ship'), { recursive: true });
  const file = path.join(dir, 'scenarios', 'ship', 'scenario.yaml');
  const registry = [entry('TEST-bug-one')];
  const bad = validateScenario(
    { name: 'ship', description: 't', clock: '2026-03-05T08:00:00Z', integrations: { shipping: { mode: 'banana' } } },
    'ship', file, registry,
  );
  assert.ok(bad.some((p) => /integrations\.shipping\.mode "banana" is not a shipping mode/.test(p)), bad.join('\n'));
  // all seven shipping modes are accepted
  for (const m of ['none', 'delayed-scans', 'lost-package', 'tracking-regression', 'address-rejected', 'create-timeout', 'outage'])
    assert.deepEqual(
      validateScenario({ name: 'ship', description: 't', clock: '2026-03-05T08:00:00Z', integrations: { shipping: { mode: m } } }, 'ship', file, registry),
      [],
      `shipping mode ${m}`,
    );
});

test('scenario validation: the three integrations can be set together', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'scenarios', 'all'), { recursive: true });
  const file = path.join(dir, 'scenarios', 'all', 'scenario.yaml');
  const registry = [entry('TEST-bug-one')];
  const sc = {
    name: 'all', description: 't', clock: '2026-03-05T08:00:00Z',
    integrations: { payment: { mode: 'timeout' }, sellers: { mode: 'outage' }, shipping: { mode: 'lost-package' } },
  };
  assert.deepEqual(validateScenario(sc, 'all', file, registry), []);
  // a bad mode in one integration still names the others' errors independently
  const mixed = validateScenario(
    { ...sc, integrations: { payment: { mode: 'banana' }, sellers: { mode: 'outage' }, shipping: { mode: 'lost-package' } } },
    'all', file, registry,
  );
  assert.ok(mixed.some((p) => /payment\.mode "banana"/.test(p)));
  assert.ok(!mixed.some((p) => /sellers|shipping/.test(p)), 'the valid modes must not be flagged');
});

test('scenario validation: surfaces.ios and surfaces.android bug keys are accepted like web and mobile', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'scenarios', 'surfaces'), { recursive: true });
  const file = path.join(dir, 'scenarios', 'surfaces', 'scenario.yaml');
  const registry = [entry('MOB-ios-one', { surface: 'ios', caught_by_cases: ['signin-001'] }), entry('MOB-android-one', { surface: 'android', caught_by_cases: ['cart-001'] }), entry('WEB-one', { surface: 'web', caught_by_cases: ['cart-001'] })];
  const sc = {
    name: 'surfaces', description: 't', clock: '2026-03-05T08:00:00Z',
    surfaces: {
      web: { bugs: ['WEB-one'] },
      mobile: { bugs: [] },
      ios: { bugs: ['MOB-ios-one'] },
      android: { bugs: ['MOB-android-one'] },
    },
  };
  assert.deepEqual(validateScenario(sc, 'surfaces', file, registry), []);
  // an unknown bug id under surfaces.android is named
  const bad = validateScenario({ ...sc, surfaces: { android: { bugs: ['NOPE-bug'] } } }, 'surfaces', file, registry);
  assert.ok(bad.some((p) => /unknown bug id: NOPE-bug/.test(p)), bad.join('\n'));
});

test('registry rules: the real registry passes and lists the seven web bugs', () => {
  const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
  const entries = loadRegistry(path.join(ROOT, 'bugs/registry.yaml'));
  for (const id of ['WEB-cart-badge-stale', 'WEB-filter-resets-on-back', 'WEB-search-ignores-category', 'WEB-quantity-zero-swallowed', 'WEB-campaign-error-sticky', 'WEB-pay-double-submit', 'WEB-pay-button-hidden']) {
    const e = entries.find((x) => x.id === id);
    assert.ok(e, `registry lacks ${id}`);
    assert.equal(e.surface, 'web');
    assert.ok((e.caught_by_cases ?? []).length > 0, `${id} needs caught_by_cases`);
  }
  const hidden = entries.find((x) => x.id === 'WEB-pay-button-hidden')!;
  assert.equal(hidden.expected_failure_class, 'app', 'the true class is app');
  assert.equal(hidden.classifier_guess, 'selector', 'the classifier will say selector');
  assert.deepEqual(validateRegistry(entries), []);
});

test('scenario apply asks a running backend to reload; with no backend it still succeeds', async () => {
  const http = await import('node:http');
  const { spawn } = await import('node:child_process');
  const dir = tmp(); // a control-test- folder (removed by the after hook)
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.setHeader('content-type', 'application/json');
    res.end('{"reset":true}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const run = (bePort: number) =>
    new Promise<{ code: number | null; out: string }>((resolve) => {
      const p = spawn(process.execPath, ['control/cli.ts', 'scenario', 'apply', 'mobile-clean'], {
        env: { ...process.env, MOCK_STATE_DIR: dir, BE_PORT: String(bePort) },
      });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.on('close', (code) => resolve({ code, out }));
    });
  const withBackend = await run(port);
  assert.equal(withBackend.code, 0);
  assert.deepEqual(hits, ['POST /admin/reset']);
  assert.match(withBackend.out, /reloaded/);
  await new Promise((r) => server.close(r));
  const without = await run(port); // the port is closed now
  assert.equal(without.code, 0);
  assert.match(without.out, /applied mobile-clean/);
});
