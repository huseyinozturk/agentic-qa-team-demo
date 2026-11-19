// Tests for the ios/android runner surfaces: flow header parsing, every lint
// rule, list output, recorded replay, missing recording entry, lock refusal.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadMobileFlows } from '../src/mobileflows.ts';
import { mobileAppTestIds, lintMobile, idMatches } from '../src/mobilelint.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-runner-test-'));
tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const cli = (args: string[], env: Record<string, string> = {}) =>
  spawnSync('node', ['runner/src/cli.ts', ...args], { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 60000 });

const GOOD_HEADER = ['# case: fake-001', '# tickets: [TM-104]', 'appId: com.example.tokenmart', 'name: A fake flow', 'tags:', '  - regression', '---', '- tapOn:', '    id: "cart-badge"'].join('\n');

function withDir(dir: string, fn: () => void): void {
  const old = process.env.E2E_MOBILE_DIR;
  process.env.E2E_MOBILE_DIR = dir;
  try {
    fn();
  } finally {
    if (old === undefined) delete process.env.E2E_MOBILE_DIR;
    else process.env.E2E_MOBILE_DIR = old;
  }
}

test('header parsing: the real six mobile flows parse with case ids and tickets', () => {
  const flows = loadMobileFlows();
  const ids = flows.map((f) => f.caseId);
  for (const need of ['signin-001', 'catalog-001', 'cart-001', 'cart-002', 'checkout-001', 'checkout-002'])
    assert.ok(ids.includes(need), `missing flow ${need}`);
  assert.ok(flows.every((f) => f.name.length > 0));
  assert.ok(flows.every((f) => f.tickets.every((t) => /^TM-\d+$/.test(t))));
  assert.ok(flows.every((f) => f.tags.includes('regression') && !f.tags.includes('smoke') && !f.tags.includes('critical')));
});

test('lint: a clean flow passes, a bad one is rejected with every problem named', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'a'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'a', 'fake-001-clean.yaml'), `${GOOD_HEADER}\n`);
  withDir(dir, () => {
    const ok = lintMobile();
    assert.deepEqual(ok.errors, []);
    assert.equal(ok.checked, 1);
    assert.ok(ok.ids > 0);
  });

  const bad = [
    'appId: com.example.tokenmart',
    'name: A bad flow',
    'tags:',
    '  - smoke',
    '---',
    '- tapOn:',
    '    id: "does-not-exist-button"',
    '    optional: true',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'a', 'bad-001.yaml'), bad);
  withDir(dir, () => {
    const r = lintMobile();
    const all = r.errors.join('\n');
    assert.ok(r.errors.some((e) => /header "case"/.test(e)), all);
    assert.ok(r.errors.some((e) => /header "tickets"/.test(e)), all);
    assert.ok(r.errors.some((e) => /tag "smoke" needs the owner/.test(e)), all);
    assert.ok(r.errors.some((e) => /optional\/retryTapIfNoChange\/skip/.test(e)), all);
    assert.ok(r.errors.some((e) => /selector id "does-not-exist-button" is not a testID in the app/.test(e)), all);
  });
});

test('lint: dynamic testIDs (chips, cards, cart lines) match their template prefixes', () => {
  const ids = mobileAppTestIds();
  assert.ok(idMatches('category-chip-outdoor', ids), 'category-chip-outdoor matches category-chip-<id>');
  assert.ok(idMatches('product-card-p-1003', ids));
  assert.ok(idMatches('cart-line-remove-p-1003', ids));
  assert.ok(!idMatches('tab-does-not-exist', ids));
});

test('list --surface ios prints the six cases', () => {
  const r = cli(['list', '--surface', 'ios']);
  assert.equal(r.status, 0, r.stderr);
  for (const id of ['signin-001', 'catalog-001', 'cart-001', 'cart-002', 'checkout-001', 'checkout-002'])
    assert.ok(r.stdout.includes(id), `list lacks ${id}`);
});

test('recorded replay for ios and android writes records with the right surface and platform', () => {
  for (const surface of ['ios', 'android']) {
    const results = tmp();
    const r = cli(
      ['run', '--surface', surface, '--mode', 'recorded', '--suite', 'regression', '--recording', path.join(ROOT, `gates/fixtures/mobile-recording-11-${surface}.json`), '--platform', surface],
      { MOCK_RESULTS_DIR: results, MOCK_LOCK_FILE: path.join(results, 'run.lock') },
    );
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const runs = fs.readFileSync(path.join(results, 'runs.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(runs.length, 11);
    for (const x of runs) {
      assert.equal(x.surface, surface);
      assert.equal(x.platform, surface);
      assert.equal(x.mode, 'recorded');
      assert.ok(x.build, 'records need a build field');
    }
    // the recordings show a platform difference: iOS fails the two iOS bugs, Android the two Android bugs
    const failures = runs.filter((x: any) => !x.ok).map((x: any) => `${x.caseId}:${x.failureClass}`).sort();
    assert.deepEqual(
      failures,
      surface === 'ios' ? ['catalog-002:app', 'signin-001:app'] : ['cart-001:selector', 'checkout-003:app'],
      `surface ${surface}`,
    );
  }
});

test('a recording without an entry for a selected case is refused with exit 2', () => {
  const results = tmp();
  const rec = path.join(results, 'partial.json');
  fs.writeFileSync(rec, JSON.stringify({ startedAt: '2026-03-05T08:00:00Z', platform: 'ios', flows: { 'signin-001': { ok: true, durationMs: 1000 } } }));
  const r = cli(
    ['run', '--surface', 'ios', '--mode', 'recorded', '--suite', 'regression', '--recording', rec],
    { MOCK_RESULTS_DIR: results, MOCK_LOCK_FILE: path.join(results, 'run.lock') },
  );
  assert.equal(r.status, 2, 'a recording that lacks a case is an error');
  assert.match(r.stderr, /recording has no entry for/);
});

test('the run lock covers the devices: a held lock refuses with the owner name', () => {
  const results = tmp();
  const lockFile = path.join(results, 'run.lock');
  fs.writeFileSync(lockFile, JSON.stringify({ owner: 'automation-engineer', startedAt: new Date().toISOString(), pid: process.pid }));
  const r = cli(
    ['run', '--surface', 'ios', '--mode', 'recorded', '--suite', 'regression', '--recording', path.join(ROOT, 'gates/fixtures/mobile-recording.json')],
    { MOCK_RESULTS_DIR: path.join(results, 'res'), MOCK_LOCK_FILE: lockFile },
  );
  assert.equal(r.status, 3);
  assert.match(r.stderr, /automation-engineer/);
});

test('the old surfaces are untouched: lint (old demo) and lint --surface web still pass', () => {
  assert.equal(cli(['lint']).status, 0);
  assert.equal(cli(['lint', '--surface', 'web']).status, 0);
});
