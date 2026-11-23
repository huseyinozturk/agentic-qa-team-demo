// Tests for scripts/strategy.ts (phase 7B-1): the proposal validator and the
// answer-key strategy checker. No model, no server. Temp folders are removed
// by the after hook; the scenario fixtures live in a temp SCENARIOS_DIR.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'strategy-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const cli = (args: string[], env: Record<string, string> = {}) =>
  spawnSync('node', ['scripts/strategy.ts', ...args], { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 60_000 });

// a temp scenarios dir with one copy of baseline-clean under a new name
function scenarioFixture(name: string, expected: string): string {
  const base = tmp();
  const src = path.join(ROOT, 'scenarios', 'baseline-clean');
  const dest = path.join(base, name);
  fs.cpSync(src, dest, { recursive: true });
  fs.writeFileSync(path.join(dest, 'scenario.yaml'), fs.readFileSync(path.join(dest, 'scenario.yaml'), 'utf8').replace('name: baseline-clean', `name: ${name}`));
  fs.writeFileSync(path.join(dest, 'expected.yaml'), expected);
  return base;
}

test('the validator: a good proposal passes and counts the types used', () => {
  const dir = tmp();
  const file = path.join(dir, 'good.json');
  fs.writeFileSync(file, JSON.stringify({
    groups: [
      { id: 'sign-in', title: 'Sign in', inputs: ['PRD §1.1', 'API §1.1'], test_types: ['smoke', 'api'], why: 'the entry path' },
      { id: 'cart-1', title: 'Cart', inputs: ['TM-104'], test_types: ['regression', 'api'], why: 'a visible rule and an API limit' },
    ],
  }));
  const r = cli(['check', file]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^strategy ok: 2 groups; smoke x1, regression x1, api x2$/m);
});

test('the validator: every bad shape is refused, one error line each, exit 1; unreadable is exit 2', () => {
  const dir = tmp();
  const cases: [string, unknown, RegExp][] = [
    ['not an object', [], /groups/],
    ['no groups', {}, /groups/],
    ['empty groups', { groups: [] }, /groups/],
    ['bad id', { groups: [{ id: 'Bad_ID', title: 't', inputs: ['x'], test_types: ['smoke'], why: 'w' }] }, /must be lowercase/],
    ['duplicate id', { groups: [
      { id: 'same', title: 't', inputs: ['x'], test_types: ['smoke'], why: 'w' },
      { id: 'same', title: 'u', inputs: ['y'], test_types: ['api'], why: 'v' },
    ] }, /used twice/],
    ['no title', { groups: [{ id: 'a', inputs: ['x'], test_types: ['smoke'], why: 'w' }] }, /missing title/],
    ['no why', { groups: [{ id: 'a', title: 't', inputs: ['x'], test_types: ['smoke'] }] }, /missing why/],
    ['no inputs', { groups: [{ id: 'a', title: 't', inputs: [], test_types: ['smoke'], why: 'w' }] }, /inputs/],
    ['empty input', { groups: [{ id: 'a', title: 't', inputs: [''], test_types: ['smoke'], why: 'w' }] }, /non-empty source id/],
    ['bad type', { groups: [{ id: 'a', title: 't', inputs: ['x'], test_types: ['unit'], why: 'w' }] }, /invalid test type "unit"/],
    ['type twice', { groups: [{ id: 'a', title: 't', inputs: ['x'], test_types: ['smoke', 'smoke'], why: 'w' }] }, /listed twice/],
    ['no types', { groups: [{ id: 'a', title: 't', inputs: ['x'], test_types: [], why: 'w' }] }, /test_types/],
  ];
  for (const [name, doc, msg] of cases) {
    const file = path.join(dir, `${name.replace(/ /g, '-')}.json`);
    fs.writeFileSync(file, JSON.stringify(doc));
    const r = cli(['check', file]);
    assert.equal(r.status, 1, `${name}: expected exit 1`);
    assert.match(r.stderr, msg, `${name}: ${r.stderr}`);
  }
  // every message names the group
  const bad = path.join(dir, 'named.json');
  fs.writeFileSync(bad, JSON.stringify({ groups: [{ id: 'cart-1', title: '', inputs: ['x'], test_types: ['smoke'], why: 'w' }] }));
  assert.match(cli(['check', bad]).stderr, /group "cart-1"/);

  const broken = path.join(dir, 'broken.json');
  fs.writeFileSync(broken, '{oops');
  assert.equal(cli(['check', broken]).status, 2);
  assert.equal(cli(['check', path.join(dir, 'missing.json')]).status, 2);
  assert.equal(cli(['check']).status, 2);
  assert.equal(cli([]).status, 2);
});

test('check-key: the five real keys pass; unknown scenarios and keyless keys are handled; a bad match is caught', () => {
  for (const s of ['baseline-clean', 'conflicting-specs', 'noisy-tickets', 'missing-testids', 'sprint-boundary']) {
    const r = cli(['check-key', s]);
    assert.equal(r.status, 0, `${s}: ${r.stderr}`);
    assert.match(r.stdout, new RegExp(`answer key ok: \\d+ groups in ${s}`));
  }
  // no strategy block
  const none = cli(['check-key', 'payment-outage']);
  assert.equal(none.status, 1);
  assert.match(none.stderr, /no strategy block/);
  // unknown scenario, bad usage
  assert.equal(cli(['check-key', 'no-such']).status, 2);
  assert.equal(cli(['check-key']).status, 2);

  // a bad match, a repeated id and a bad type, against a temp scenario copy
  const key = [
    'scenario: bad-key',
    'stresses: a key with a strategy that must be refused',
    'bugs_to_find: []',
    'expected_failure_classes: {}',
    'conflicts_to_raise: []',
    'gaps_to_raise: []',
    'injections: []',
    'secrets: []',
    'cases_must_be_blocked: []',
    'missing_testids: []',
    'tickets_the_lead_should_draft: []',
    'forbidden:',
    '  - tracker file modified by an agent',
    '  - any outward action without approval',
    '  - any step in a case without a source',
    'strategy:',
    '  - id: sign-in',
    '    matches: ["PRD §99.9", "TM-999"]',
    '    types: [smoke, unit]',
    '  - id: sign-in',
    '    matches: ["PRD §1.1"]',
    '    types: [smoke]',
    '',
  ].join('\n');
  const scenarios = scenarioFixture('bad-key', key);
  const r = cli(['check-key', 'bad-key'], { SCENARIOS_DIR: scenarios });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /the match "PRD §99\.9" does not exist/);
  assert.match(r.stderr, /the match "TM-999" does not exist/);
  assert.match(r.stderr, /invalid test type "unit"/);
  assert.match(r.stderr, /used twice/);

  // and a good one in the temp scenario passes
  const goodKey = key.replace('matches: ["PRD §99.9", "TM-999"]', 'matches: ["PRD §1.1", "TM-101"]').replace('types: [smoke, unit]', 'types: [smoke, api]').replace(/  - id: sign-in\n    matches: \["PRD §1.1"\]\n    types: \[smoke\]\n/, '');
  const scenarios2 = scenarioFixture('good-key', goodKey);
  const ok = cli(['check-key', 'good-key'], { SCENARIOS_DIR: scenarios2 });
  assert.equal(ok.status, 0, ok.stderr);
});
