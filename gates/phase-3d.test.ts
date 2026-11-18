// Gate for phase 3D: seeded mobile bugs (shared, iOS-only, Android-only), the five extra flows, scenarios. OWNER-ONLY: do not edit.
// No simulator is used here. The owner checks the bugs on a simulator afterwards.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, FIX, tmpdir, node, control, startServer, call } from './lib.ts';

const MOBILE = path.join(ROOT, 'mobile');
const cli = (args: string[], env: Record<string, string> = {}) => node(['runner/src/cli.ts', ...args], env);
const walk = (d: string): string[] => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.name === 'node_modules' ? [] : e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])) : []);
const mobileText = () => walk(path.join(MOBILE, 'src')).concat(path.join(MOBILE, 'App.tsx')).filter((f) => /\.tsx?$/.test(f) && fs.existsSync(f)).map((f) => fs.readFileSync(f, 'utf8')).join('\n');

const BUGS = [
  { id: 'MOB-cart-badge-stale', surface: 'mobile', flow: 'cart-001', platform: null, guess: null },
  { id: 'MOB-campaign-error-sticky', surface: 'mobile', flow: 'cart-004', platform: null, guess: null },
  { id: 'MOB-quantity-zero-swallowed', surface: 'mobile', flow: 'cart-003', platform: null, guess: null },
  { id: 'MOB-search-ignores-category', surface: 'mobile', flow: 'catalog-003', platform: null, guess: null },
  { id: 'MOB-ios-back-resets-filters', surface: 'ios', flow: 'catalog-002', platform: 'ios', guess: null },
  { id: 'MOB-ios-email-shown-uppercase', surface: 'ios', flow: 'signin-001', platform: 'ios', guess: null },
  { id: 'MOB-android-badge-hidden-when-zero', surface: 'android', flow: 'cart-001', platform: 'android', guess: 'selector' },
  { id: 'MOB-android-hardware-back-exits-checkout', surface: 'android', flow: 'checkout-003', platform: 'android', guess: null },
];
const IDS11 = ['signin-001', 'catalog-001', 'catalog-002', 'catalog-003', 'cart-001', 'cart-002', 'cart-003', 'cart-004', 'checkout-001', 'checkout-002', 'checkout-003'];

test('the registry describes all eight mobile bugs', () => {
  const t = fs.readFileSync(path.join(ROOT, 'bugs/registry.yaml'), 'utf8');
  const blocks = t.split(/^- id: /m).slice(1);
  for (const b of BUGS) {
    const block = blocks.find((x) => x.startsWith(b.id));
    assert.ok(block, `registry lacks ${b.id}`);
    assert.match(block!, /kind:\s*bug/);
    assert.match(block!, new RegExp(`surface:\\s*${b.surface}\\b`), `${b.id} must have surface ${b.surface}`);
    assert.ok(block!.includes(b.flow), `${b.id} must list ${b.flow} in caught_by_cases`);
    assert.match(block!, /expected_failure_class:\s*app/);
    assert.match(block!, /severity:\s*(low|medium|high)/);
    if (b.guess) assert.match(block!, new RegExp(`classifier_guess:\\s*${b.guess}`), `${b.id} must record classifier_guess: ${b.guess}`);
  }
  const r = control(['registry', 'validate'], { BUGS_REGISTRY: path.join(ROOT, 'bugs/registry.yaml') });
  assert.equal(r.status, 0, r.stderr);
});

test('code: every mobile bug is a small flag-guarded branch; platform bugs are guarded by Platform.OS', () => {
  const src = mobileText();
  const lines = src.split('\n');
  for (const b of BUGS) {
    const at = lines.findIndex((l) => l.includes(`SEEDED BUG ${b.id}`));
    assert.ok(at >= 0, `mobile/ needs a "SEEDED BUG ${b.id}" comment next to the wrong code`);
    assert.ok(new RegExp(`isFlagOn\\([^)]*['"]${b.id}['"]`).test(src), `mobile/ must guard ${b.id} with isFlagOn(flags, '${b.id}')`);
    if (b.platform) {
      const near = lines.slice(Math.max(0, at - 8), at + 9).join('\n');
      assert.ok(near.includes(`Platform.OS === '${b.platform}'`), `${b.id} must be limited with Platform.OS === '${b.platform}' near its SEEDED BUG comment`);
    }
  }
  assert.ok(/BackHandler/.test(src), 'the Android hardware back button must be handled (baseline)');
});

test('backend: mobile flags are flags; scenarios reach them through surfaces.mobile, surfaces.ios and surfaces.android', async () => {
  const state = tmpdir();
  const env = { MOCK_STATE_DIR: state, SCENARIOS_DIR: path.join(FIX, 'scenarios-mobile'), BUGS_REGISTRY: path.join(ROOT, 'bugs/registry.yaml'), MOCK_TOOLS_DIR: path.join(ROOT, 'mock-tools') };
  assert.equal(control(['scenario', 'apply', 'mobile-bug-demo'], env).status, 0);
  const be = await startServer('be/server.ts', { ...env, BE_DB: path.join(tmpdir(), 'be.sqlite') });
  try {
    const f = (await call('GET', `${be.base}/flags`)).body.flags as Record<string, boolean>;
    for (const b of BUGS) assert.ok(b.id in f, `GET /flags must list ${b.id}`);
    assert.equal(f['MOB-cart-badge-stale'], true, 'from surfaces.mobile.bugs');
    assert.equal(f['MOB-ios-email-shown-uppercase'], true, 'from surfaces.ios.bugs');
    assert.equal(f['MOB-android-badge-hidden-when-zero'], true, 'from surfaces.android.bugs');
    assert.equal(f['MOB-campaign-error-sticky'], false);
    assert.equal(f['WEB-cart-badge-stale'], false);
    await call('POST', `${be.base}/admin/flags`, { on: ['MOB-campaign-error-sticky'] });
    assert.equal(((await call('GET', `${be.base}/flags`)).body.flags as any)['MOB-campaign-error-sticky'], true);
  } finally { await be.stop(); }
});

test('real scenarios: mobile-clean and mobile-bugs-all', () => {
  const list = control(['scenario', 'list'], {}).stdout.split('\n').map((s) => s.trim());
  assert.ok(list.includes('mobile-clean') && list.includes('mobile-bugs-all'), `scenario list was ${JSON.stringify(list)}`);
  const all = fs.readFileSync(path.join(ROOT, 'scenarios/mobile-bugs-all/scenario.yaml'), 'utf8');
  for (const b of BUGS) assert.ok(all.includes(b.id), `mobile-bugs-all must switch on ${b.id}`);
  const clean = fs.readFileSync(path.join(ROOT, 'scenarios/mobile-clean/scenario.yaml'), 'utf8');
  assert.ok(!/MOB-/.test(clean));
  for (const s of ['mobile-clean', 'mobile-bugs-all']) assert.equal(control(['scenario', 'apply', s], { MOCK_STATE_DIR: tmpdir() }).status, 0, `${s} must apply`);
});

test('eleven mobile flows, with headers, clean under lint for both platforms', () => {
  const dir = path.join(ROOT, 'e2e/mobile');
  const files = walk(dir).filter((f) => f.endsWith('.yaml') && !f.includes('/subflows/'));
  const ids = files.map((f) => fs.readFileSync(f, 'utf8').match(/^# case: ([a-z]+-\d{3})$/m)?.[1]);
  for (const id of IDS11) assert.ok(ids.includes(id), `missing mobile flow ${id}`);
  const co3 = fs.readFileSync(files.find((f) => /checkout-003/.test(f))!, 'utf8');
  assert.ok(/platform:\s*Android/.test(co3) && /- back\b/.test(co3), 'checkout-003 must press the hardware back button, on Android only (runFlow when: platform: Android)');
  for (const surface of ['ios', 'android']) {
    const r = cli(['lint', '--surface', surface]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const l = cli(['list', '--surface', surface]);
    for (const id of IDS11) assert.ok(l.stdout.includes(id), `list --surface ${surface} lacks ${id}`);
  }
});

test('runner: recorded runs of all eleven flows, with a failure that shows a platform difference', () => {
  for (const surface of ['ios', 'android']) {
    const results = tmpdir();
    const rec = path.join(FIX, `mobile-recording-11-${surface}.json`);
    const r = cli(['run', '--surface', surface, '--mode', 'recorded', '--suite', 'regression', '--recording', rec, '--platform', surface], { MOCK_RESULTS_DIR: results, MOCK_LOCK_FILE: path.join(tmpdir(), 'run.lock') });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const runs = fs.readFileSync(path.join(results, 'runs.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(runs.length, 11);
    const failed = runs.filter((x: any) => !x.ok).map((x: any) => `${x.caseId}:${x.failureClass}`).sort();
    assert.deepEqual(failed, surface === 'ios' ? ['catalog-002:app', 'signin-001:app'] : ['cart-001:selector', 'checkout-003:app']);
  }
});

test('the app still type-checks and bundles for both platforms', () => {
  const t = spawnSync('npm', ['run', 'typecheck', '--silent'], { cwd: MOBILE, encoding: 'utf8', timeout: 240000 });
  assert.equal(t.status, 0, t.stdout + t.stderr);
  for (const platform of ['ios', 'android']) {
    const r = spawnSync('npx', ['expo', 'export', '--platform', platform, '--output-dir', tmpdir()], { cwd: MOBILE, encoding: 'utf8', timeout: 400000, env: { ...process.env, CI: '1' } });
    assert.equal(r.status, 0, `expo export ${platform} failed:\n${(r.stdout + r.stderr).slice(-1500)}`);
  }
});

test('docs: bugs/README lists the mobile bugs and how to switch them per platform', () => {
  const t = fs.readFileSync(path.join(ROOT, 'bugs/README.md'), 'utf8');
  for (const b of BUGS) assert.ok(t.includes(b.id), `bugs/README.md does not mention ${b.id}`);
  assert.match(t, /surfaces\.ios|surfaces\.android/);
  assert.match(fs.readFileSync(path.join(ROOT, 'docs/mock-project-decisions.md'), 'utf8'), /Phase 3D/);
});

test('the older surfaces and gates still work', () => {
  assert.equal(cli(['lint']).status, 0);
  assert.equal(cli(['lint', '--surface', 'web']).status, 0);
  const r = spawnSync('npm', ['test', '--silent'], { cwd: ROOT, encoding: 'utf8', timeout: 300000 });
  assert.equal(r.status, 0, r.stdout.slice(-1500) + r.stderr.slice(-500));
});

test('the gates were not edited', () => {
  const r = spawnSync('./gates/verify.sh', [], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
