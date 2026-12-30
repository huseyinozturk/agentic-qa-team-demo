// Drift guard of the test tiers (scripts/test-tiers.ts): the repository itself
// agrees with its manifest and catalog, and every kind of drift or unsafe entry
// is refused in a temporary repository that breaks it on purpose. $0: no model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CATALOG_DIR, MANIFEST_PATH, checkDrift, discoverTestFiles, loadManifest, runTier, tierFiles, writeCatalog, type Manifest } from '../test-tiers.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PASS = "import { test } from 'node:test';\ntest('ok', () => {});\n";
const NPM_TEST = 'node --test "scripts/test/*.test.ts" "v2/test/*.test.ts"';

const read = (root: string, file: string): string => fs.readFileSync(path.join(root, file), 'utf8');

function put(root: string, file: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content);
}

const entry = (id: string, tier: 'smoke' | 'critical' | 'regression', files: string[]) =>
  ({ id, tier, label: 'real', title: 't', verifies: 'v', breaks: 'b', why: 'w', files });

/** A small repository that passes; `change` breaks its manifest before it is written. */
function fixture(t: { after: (fn: () => void) => void }, change?: (manifest: Manifest) => void): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'test-tiers-fixture-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const real = JSON.parse(read(ROOT, MANIFEST_PATH)) as Manifest;
  const manifest: Manifest = {
    ...real,
    retired: [],
    cases: [
      entry('TC-CORE-SMK-01', 'smoke', ['v2/test/a.test.ts']),
      entry('TC-CORE-CRT-01', 'critical', ['v2/test/b.test.ts']),
      entry('TC-CORE-REG-01', 'regression', ['scripts/test/c.test.ts', 'demo-app/test/d.test.ts']),
    ],
  };
  for (const file of manifest.cases.flatMap((item) => item.files)) put(root, file, PASS);
  put(root, 'package.json', JSON.stringify({ type: 'module', scripts: { test: NPM_TEST } }));
  put(root, MANIFEST_PATH, JSON.stringify(manifest));
  assert.deepEqual(writeCatalog(root), []);
  if (change) {
    change(manifest);
    put(root, MANIFEST_PATH, JSON.stringify(manifest));
  }
  return root;
}

function refuses(root: string, expected: RegExp): void {
  const problems = checkDrift(root);
  assert.ok(problems.some((problem) => expected.test(problem)), `no problem matched ${expected}: ${JSON.stringify(problems)}`);
}

test('this repository: manifest, test files, npm test and catalog agree', () => {
  assert.deepEqual(checkDrift(ROOT), []);
  const { manifest } = loadManifest(ROOT);
  assert.ok(manifest);
  const all = tierFiles(manifest, 'regression');
  assert.deepEqual([...all].sort(), discoverTestFiles(ROOT));
  assert.equal(new Set(all).size, all.length);
  assert.ok(tierFiles(manifest, 'smoke').includes('scripts/test/test-tiers.test.ts'));
  assert.ok(!tierFiles(manifest, 'critical').includes('control/test/stack.test.ts'), 'smoke and critical start no TokenMart stack');
});

test('a sound fixture passes and the tiers are cumulative', (t) => {
  const root = fixture(t);
  assert.deepEqual(checkDrift(root), []);
  const { manifest } = loadManifest(root);
  assert.ok(manifest);
  assert.deepEqual(tierFiles(manifest, 'smoke'), ['v2/test/a.test.ts']);
  assert.deepEqual(tierFiles(manifest, 'critical'), ['v2/test/a.test.ts', 'v2/test/b.test.ts']);
  assert.equal(tierFiles(manifest, 'regression').length, 4);
});

test('drift: a test file in no tier, also in a folder nobody knows', (t) => {
  const root = fixture(t);
  put(root, 'v2/test/new.test.ts', PASS);
  refuses(root, /in no tier: v2\/test\/new\.test\.ts/);
  fs.rmSync(path.join(root, 'v2/test/new.test.ts'));
  put(root, 'elsewhere/deep/new.test.ts', PASS);
  refuses(root, /in no tier: elsewhere\/deep\/new\.test\.ts/);
});

test('drift: a listed file that is not on disk', (t) => {
  const root = fixture(t);
  fs.rmSync(path.join(root, 'v2/test/b.test.ts'));
  refuses(root, /TC-CORE-CRT-01: listed file does not exist: v2\/test\/b\.test\.ts/);
});

test('drift: one file in two tiers', (t) => {
  refuses(fixture(t, (manifest) => manifest.cases[1].files.push('v2/test/a.test.ts')), /v2\/test\/a\.test\.ts is listed twice/);
});

test('drift: a duplicate ID, an empty tier, a reused retired ID and an ID of another tier', (t) => {
  refuses(fixture(t, (manifest) => { manifest.cases.push({ ...manifest.cases[0] }); }), /duplicate ID: TC-CORE-SMK-01/);
  refuses(fixture(t, (manifest) => { manifest.cases.splice(1, 1); }), /tier "critical" is empty/);
  refuses(fixture(t, (manifest) => { manifest.retired.push('TC-CORE-CRT-01'); }), /TC-CORE-CRT-01: this ID is retired/);
  refuses(fixture(t, (manifest) => { manifest.cases[1].id = 'TC-CORE-SMK-09'; }), /a critical ID must look like/);
});

test('drift: a stale, hand-edited, missing or foreign catalog', (t) => {
  refuses(fixture(t, (manifest) => { manifest.cases[0].title = 'changed'; }), /stale catalog: docs\/test-cases\/smoke\.md/);
  const root = fixture(t);
  fs.appendFileSync(path.join(root, CATALOG_DIR, 'README.md'), 'TC-CORE-REG-99\n');
  refuses(root, /ID that the manifest does not have: TC-CORE-REG-99/);
  fs.rmSync(path.join(root, CATALOG_DIR, 'README.md'));
  refuses(root, /stale catalog: docs\/test-cases\/README\.md/);
  assert.deepEqual(writeCatalog(root), []);
  put(root, `${CATALOG_DIR}/extra.md`, 'x\n');
  refuses(root, /unexpected entry in the catalog folder: docs\/test-cases\/extra\.md/);
});

test('drift: the npm test globs and the manifest disagree', (t) => {
  const root = fixture(t);
  const script = (test: string) => put(root, 'package.json', JSON.stringify({ scripts: { test } }));
  script('node --test "v2/test/*.test.ts"');
  refuses(root, /npm test does not run a file of the manifest: scripts\/test\/c\.test\.ts/);
  script(`${NPM_TEST} "gone/*.test.ts"`);
  refuses(root, /glob matches no file: gone/);
  script(`${NPM_TEST} --test-skip-pattern=ok`);
  refuses(root, /cannot be compared/);
});

test('fail closed: unknown fields, unknown tier, empty text and unsafe paths', (t) => {
  const cases: [(manifest: any) => void, RegExp][] = [
    [(m) => { m.cases[0].extra = 'x'; }, /TC-CORE-SMK-01: unknown field "extra"/],
    [(m) => { m.extra = 1; }, /manifest: unknown field "extra"/],
    [(m) => { m.cases[0].tier = 'nightly'; }, /unknown tier "nightly"/],
    [(m) => { m.cases[0].why = '  '; }, /field "why" must be one non-empty line/],
    [(m) => { delete m.cases[0].verifies; }, /missing field "verifies"/],
    [(m) => { m.cases[0].label = 'other'; }, /label must be real or bench-only/],
    [(m) => { m.cases[0].files = []; }, /"files" must be a non-empty list/],
    [(m) => { m.cases[0].files = ['/tmp/x.test.ts']; }, /absolute path is refused/],
    [(m) => { m.cases[0].files = ['v2/test/../test/a.test.ts']; }, /is refused: v2\/test\/\.\./],
    [(m) => { m.cases[0].files = ['v2/test/*.test.ts']; }, /glob or unsafe character is refused/],
    [(m) => { m.cases[0].files = ['answer-key/x.test.ts']; }, /skipped or forbidden folder/],
  ];
  for (const [change, expected] of cases) refuses(fixture(t, change), expected);
});

test('fail closed: a symlinked test file or folder', (t) => {
  const root = fixture(t);
  fs.rmSync(path.join(root, 'v2/test/a.test.ts'));
  fs.symlinkSync(path.join(root, 'v2/test/b.test.ts'), path.join(root, 'v2/test/a.test.ts'));
  refuses(root, /symlink is refused: v2\/test\/a\.test\.ts/);
  const other = fixture(t);
  fs.renameSync(path.join(other, 'demo-app'), path.join(other, 'real-demo'));
  fs.symlinkSync(path.join(other, 'real-demo'), path.join(other, 'demo-app'));
  refuses(other, /symlink is refused: demo-app\/test\/d\.test\.ts/);
});

test('run: an unknown tier and a drifted repository run nothing', (t) => {
  const root = fixture(t);
  assert.equal(runTier(root, 'nightly', 'pipe').status, 2);
  put(root, 'v2/test/new.test.ts', PASS);
  const result = runTier(root, 'smoke', 'pipe');
  assert.equal(result.status, 1);
  assert.match(result.summary, /refused, nothing was run/);
});

test('run: a failing test gives the exit code of node --test', (t) => {
  const root = fixture(t);
  put(root, 'v2/test/b.test.ts', "import { test } from 'node:test';\ntest('broken', () => { throw new Error('x'); });\n");
  assert.equal(runTier(root, 'smoke', 'pipe').status, 0);
  const result = runTier(root, 'critical', 'pipe');
  assert.equal(result.status, 1);
  assert.match(result.summary, /passed: 1\n {2}failed: 1\n/);
  assert.match(result.summary, /v2\/test\/b\.test\.ts: broken/);
});

test('run: skipped tests are listed with their reason and never counted as passed', (t) => {
  const root = fixture(t);
  put(root, 'v2/test/b.test.ts', "import { describe, test } from 'node:test';\ntest('later', { skip: 'needs a tool' }, () => {});\ndescribe('group', { skip: true }, () => { test('inside', () => {}); });\n");
  put(root, 'scripts/test/c.test.ts', 'export {};\n');
  const result = runTier(root, 'regression', 'pipe');
  assert.equal(result.status, 0);
  assert.match(result.summary, /passed: 2\n {2}failed: 0\n {2}skipped: 2\n/);
  assert.match(result.summary, /later — needs a tool/);
  assert.match(result.summary, /NOT VERIFIED \(doğrulanmadı\)[^]*v2\/test\/b\.test\.ts/);
  assert.match(result.summary, /NOT VERIFIED \(doğrulanmadı\)[^]*scripts\/test\/c\.test\.ts/);
});

test('run: a selection that passes nothing is not a success', (t) => {
  const root = fixture(t);
  put(root, 'v2/test/a.test.ts', "import { test } from 'node:test';\ntest('off', { skip: true }, () => {});\n");
  const result = runTier(root, 'smoke', 'pipe');
  assert.equal(result.status, 1);
  assert.match(result.summary, /no test passed/);
});
