// Gate for phase 3C: the mobile app (Expo / React Native), its flows, runner support for ios and android. OWNER-ONLY: do not edit.
// No simulator is used here. Real simulator runs are done by the owner after this gate.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, FIX, tmpdir, node } from './lib.ts';

const MOBILE = path.join(ROOT, 'mobile');
const cli = (args: string[], env: Record<string, string> = {}) => node(['runner/src/cli.ts', ...args], env);
const walk = (d: string): string[] => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.name === 'node_modules' ? [] : e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])) : []);
const sources = () => walk(path.join(MOBILE, 'src')).concat(path.join(MOBILE, 'App.tsx')).filter((f) => /\.tsx?$/.test(f) && fs.existsSync(f)).map((f) => ({ file: path.relative(ROOT, f), text: fs.readFileSync(f, 'utf8') }));
const allText = () => sources().map((s) => s.text).join('\n');
const IDS = ['signin-001', 'catalog-001', 'cart-001', 'cart-002', 'checkout-001', 'checkout-002'];

test('mobile/package.json: Expo app with the right ids', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(MOBILE, 'package.json'), 'utf8'));
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  for (const d of ['expo', 'react', 'react-native', 'typescript', '@types/react']) assert.ok(deps[d], `mobile/package.json lacks ${d}`);
  for (const s of ['start', 'typecheck']) assert.ok(pkg.scripts?.[s], `missing the "${s}" script`);
  assert.ok(fs.existsSync(path.join(MOBILE, 'node_modules/expo')), 'run npm install inside mobile/');
  const app = JSON.parse(fs.readFileSync(path.join(MOBILE, 'app.json'), 'utf8')).expo;
  assert.equal(app.name, 'TokenMart');
  assert.equal(app.ios.bundleIdentifier, 'com.example.tokenmart');
  assert.equal(app.android.package, 'com.example.tokenmart');
});

test('typecheck passes', () => {
  const r = spawnSync('npm', ['run', 'typecheck', '--silent'], { cwd: MOBILE, encoding: 'utf8', timeout: 240000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('the JavaScript bundles for ios and android (Metro)', () => {
  for (const platform of ['ios', 'android']) {
    const out = tmpdir();
    const r = spawnSync('npx', ['expo', 'export', '--platform', platform, '--output-dir', out], { cwd: MOBILE, encoding: 'utf8', timeout: 400000, env: { ...process.env, CI: '1' } });
    assert.equal(r.status, 0, `expo export --platform ${platform} failed:\n${(r.stdout + r.stderr).slice(-1500)}`);
  }
});

test('shared code is a byte-identical copy of the web code', () => {
  for (const f of ['api.ts', 'format.ts', 'flags.ts']) {
    assert.ok(fs.existsSync(path.join(MOBILE, 'src', f)), `mobile/src/${f} is missing`);
    assert.equal(fs.readFileSync(path.join(MOBILE, 'src', f), 'utf8'), fs.readFileSync(path.join(ROOT, 'web/src', f), 'utf8'), `mobile/src/${f} must be an exact copy of web/src/${f}`);
  }
});

const REQUIRED = [
  'nav-home-link', 'nav-cart-link', 'cart-badge', 'nav-signin-link', 'signed-in-email-text', 'build-id-text',
  'email-input', 'send-code-button', 'code-input', 'verify-code-button', 'signin-error-text',
  'search-input', 'category-chip-all', 'in-stock-switch', 'min-price-input', 'max-price-input', 'product-list', 'page-prev-button', 'page-next-button', 'page-indicator-text', 'list-error-text', 'list-empty-text',
  'product-name-text', 'product-price-text', 'product-stock-text', 'product-seller-text', 'quantity-input', 'add-to-cart-button', 'add-to-cart-error-text', 'back-to-list-link',
  'cart-subtotal-text', 'cart-discount-text', 'cart-tax-text', 'cart-total-text', 'campaign-input', 'apply-campaign-button', 'campaign-error-text', 'go-to-checkout-button', 'cart-empty-text',
  'payment-method-card', 'pay-button', 'checkout-total-text', 'checkout-error-text', 'order-status-text', 'order-total-text', 'order-paid-text', 'order-tracking-text', 'continue-shopping-link',
];
const DYNAMIC = ['category-chip-', 'product-card-', 'cart-line-', 'cart-line-qty-', 'cart-line-remove-'];

test('test id contract: every required testID exists in the source', () => {
  const text = allText();
  for (const id of REQUIRED) assert.ok(text.includes(`testID="${id}"`) || text.includes(`'${id}'`), `missing testID "${id}"`);
  for (const p of DYNAMIC) assert.ok(new RegExp('testID=\\{`' + p + '\\$\\{').test(text), `missing dynamic testID with prefix "${p}"`);
});

test('testIDs are kebab-case', () => {
  for (const { file, text } of sources()) {
    for (const m of text.matchAll(/testID="([^"]+)"/g)) assert.match(m[1], /^[a-z0-9]+(-[a-z0-9]+)*$/, `${file}: "${m[1]}" is not kebab-case`);
    for (const m of text.matchAll(/testID=\{`([^`]+)`\}/g)) assert.match(m[1].replace(/\$\{[^}]*\}/g, 'x'), /^[a-z0-9]+(-[a-z0-9]+)*$/, `${file}: "${m[1]}" is not kebab-case`);
  }
});

test('every interactive element has testID as its FIRST prop', () => {
  let count = 0;
  for (const { file, text } of sources().filter((s) => s.file.endsWith('.tsx'))) {
    for (const m of text.matchAll(/<(TouchableOpacity|Pressable|TextInput|Switch|TouchableHighlight)\b(\s+)(\S*)/g)) {
      count++;
      assert.ok(m[3].startsWith('testID'), `${file}: <${m[1]}> must start with testID (found "${m[3].slice(0, 30)}")`);
    }
  }
  assert.ok(count >= 25, `expected at least 25 interactive elements, found ${count}`);
});

test('the app reads its flags at start and picks the API address by platform', () => {
  const text = allText();
  assert.ok(/loadFlags\(/.test(text), 'the app must call loadFlags at start');
  assert.ok(text.includes('http://127.0.0.1:4010') && text.includes('http://10.0.2.2:4010'), 'default API address: 127.0.0.1:4010 on iOS, 10.0.2.2:4010 on Android');
  assert.ok(/EXPO_PUBLIC_API_URL/.test(text));
  const hard = sources().filter((s) => s.file.includes('/screens/') && /127\.0\.0\.1|10\.0\.2\.2/.test(s.text));
  assert.equal(hard.length, 0, 'addresses belong in one config place, not in screens');
});

test('every seeded bug in the mobile app sits behind a flag (no unconditional bug); phase 3D adds the bugs', () => {
  const src = allText();
  for (const m of src.matchAll(/SEEDED BUG ([A-Za-z0-9-]+)/g)) {
    assert.ok(new RegExp(`isFlagOn\\([^)]*['"]${m[1]}['"]`).test(src), `SEEDED BUG ${m[1]} has no isFlagOn guard`);
  }
});

test('mobile flows: six, with headers, clean under lint for ios and android', () => {
  const dir = path.join(ROOT, 'e2e/mobile');
  const files = walk(dir).filter((f) => f.endsWith('.yaml') && !f.includes('/subflows/'));
  const ids = files.map((f) => fs.readFileSync(f, 'utf8').match(/^# case: ([a-z]+-\d{3})$/m)?.[1]);
  for (const id of IDS) assert.ok(ids.includes(id), `missing mobile flow for case ${id}`);
  for (const f of files) assert.ok(fs.readFileSync(f, 'utf8').includes('appId: com.example.tokenmart'), `${path.relative(ROOT, f)} must use appId com.example.tokenmart`);
  for (const surface of ['ios', 'android']) {
    const r = cli(['lint', '--surface', surface]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /lint/);
    const l = cli(['list', '--surface', surface]);
    assert.equal(l.status, 0, l.stderr);
    for (const id of IDS) assert.ok(l.stdout.includes(id), `list --surface ${surface} lacks ${id}`);
  }
});

test('mobile lint rejects a bad flow with every problem named', () => {
  const r = cli(['lint', '--surface', 'ios'], { E2E_MOBILE_DIR: path.join(FIX, 'mobile-bad') });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /does-not-exist-button/);
  assert.match(r.stderr, /optional|hides/i);
  assert.match(r.stderr, /header|case/i);
});

test('runner: recorded runs for ios and android (each flow of the six-entry recording)', () => {
  for (const surface of ['ios', 'android']) {
    const results = tmpdir();
    for (const id of IDS) {
      const r = cli(['run', '--surface', surface, '--mode', 'recorded', '--flow', id, '--recording', path.join(FIX, 'mobile-recording.json'), '--platform', surface], { MOCK_RESULTS_DIR: results, MOCK_LOCK_FILE: path.join(tmpdir(), 'run.lock') });
      assert.equal(r.status, 0, r.stdout + r.stderr);
    }
    const runs = fs.readFileSync(path.join(results, 'runs.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(runs.length, IDS.length);
    for (const x of runs) {
      assert.equal(x.surface, surface);
      assert.equal(x.platform, surface);
      assert.equal(x.mode, 'recorded');
      assert.ok(IDS.includes(x.caseId));
    }
    const failed = runs.find((x: any) => x.caseId === 'cart-002');
    assert.equal(failed.ok, false);
    assert.equal(failed.failureClass, 'app', 'the fixture error is an assertion mismatch');
  }
});

test('runner: a missing recording entry and a held lock are refused', () => {
  const lock = path.join(tmpdir(), 'run.lock');
  fs.writeFileSync(lock, JSON.stringify({ owner: 'automation-engineer', startedAt: new Date().toISOString(), pid: process.pid }));
  const r = cli(['run', '--surface', 'ios', '--mode', 'recorded', '--suite', 'regression', '--recording', path.join(FIX, 'mobile-recording.json')], { MOCK_RESULTS_DIR: tmpdir(), MOCK_LOCK_FILE: lock });
  assert.equal(r.status, 3);
  assert.match(r.stderr, /automation-engineer/);
  const rec = path.join(tmpdir(), 'partial.json');
  fs.writeFileSync(rec, JSON.stringify({ startedAt: '2026-03-05T08:00:00Z', platform: 'ios', flows: { 'signin-001': { ok: true, durationMs: 1000 } } }));
  const r2 = cli(['run', '--surface', 'ios', '--mode', 'recorded', '--suite', 'regression', '--recording', rec], { MOCK_RESULTS_DIR: tmpdir(), MOCK_LOCK_FILE: path.join(tmpdir(), 'run.lock') });
  assert.equal(r2.status, 2, 'a recording that lacks a case is an error');
});

test('the older surfaces still work (Maestro demo surface, web, all unit tests)', () => {
  assert.equal(cli(['lint']).status, 0);
  assert.equal(cli(['lint', '--surface', 'web']).status, 0);
  const r = spawnSync('npm', ['test', '--silent'], { cwd: ROOT, encoding: 'utf8', timeout: 300000 });
  assert.equal(r.status, 0, r.stdout.slice(-1500) + r.stderr.slice(-500));
});

test('docs: mobile README and decisions', () => {
  const t = fs.readFileSync(path.join(MOBILE, 'README.md'), 'utf8');
  assert.ok(t.length > 400 && /Maestro/.test(t) && /simulator/i.test(t), 'mobile/README.md must say how to run the app and the flows on a simulator');
  assert.ok(/Phase 3C/.test(fs.readFileSync(path.join(ROOT, 'docs/mock-project-decisions.md'), 'utf8')));
});

test('the gates were not edited', () => {
  const r = spawnSync('./gates/verify.sh', [], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
