// Tests for the web surface support: header parsing, every lint rule, list
// output, recorded replay, lock refusal. Lint fixtures are small temp folders.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseSpecHeader, loadWebFlows } from '../src/webflows.ts';
import { lintWeb } from '../src/weblint.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'web-runner-test-'));
tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const writeSpec = (dir: string, name: string, header: string, body: string): string => {
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, name);
  fs.writeFileSync(p, `${header}\n${body}\n`);
  return p;
};
const GOOD_HEADER = [
  '// case: fake-001',
  '// tickets: [TM-104]',
  '// name: A fake spec for lint tests',
  '// tags: [regression]',
].join('\n');
const GOOD_BODY = "import { test, expect } from '@playwright/test';\n\ntest('cart badge', async ({ page }) => {\n  await expect(page.getByTestId('cart-badge')).toHaveText('0');\n});";

function withWebDir(dir: string, fn: () => void): void {
  const old = process.env.E2E_WEB_DIR;
  process.env.E2E_WEB_DIR = dir;
  try {
    fn();
  } finally {
    if (old === undefined) delete process.env.E2E_WEB_DIR;
    else process.env.E2E_WEB_DIR = old;
  }
}

test('parseSpecHeader reads the four header lines', () => {
  const h = parseSpecHeader(['// case: cart-002', '// tickets: [TM-104, TM-105]', '// name: Cart totals', '// tags: [regression]', ''].join('\n'));
  assert.equal(h.caseId, 'cart-002');
  assert.deepEqual(h.tickets, ['TM-104', 'TM-105']);
  assert.equal(h.name, 'Cart totals');
  assert.deepEqual(h.tags, ['regression']);
});

test('parseSpecHeader on a file without a header returns empties', () => {
  const h = parseSpecHeader("import { test } from '@playwright/test';\ntest('x', () => {});\n");
  assert.equal(h.caseId, '');
  assert.deepEqual(h.tickets, []);
  assert.equal(h.name, '');
  assert.deepEqual(h.tags, []);
});

test('lint: a valid spec is clean', () => {
  const dir = tmp();
  writeSpec(dir, 'fake-001-clean.spec.ts', GOOD_HEADER, GOOD_BODY);
  withWebDir(dir, () => {
    const r = lintWeb();
    assert.deepEqual(r.errors, []);
    assert.equal(r.specs, 1);
    assert.ok(r.ids >= 1);
  });
});

test('lint: header problems are named (case, tickets, tags, file name, duplicates)', () => {
  const dir = tmp();
  const badHeader = ['// case: NOT-VALID', '// tickets: [XX-1]', '// name: Bad spec', '// tags: []'].join('\n');
  writeSpec(dir, 'wrong-name.spec.ts', badHeader, GOOD_BODY);
  writeSpec(dir, 'fake-001-dup.spec.ts', GOOD_HEADER, GOOD_BODY);
  writeSpec(dir, 'fake-001-dup2.spec.ts', GOOD_HEADER, GOOD_BODY); // duplicate case id
  withWebDir(dir, () => {
    const r = lintWeb();
    const all = r.errors.join('\n');
    assert.match(all, /header "case"/);
    assert.match(all, /header "tickets"/);
    assert.match(all, /header "tags"/);
    assert.match(all, /file name should start with the case id/);
    assert.match(all, /duplicate case id/);
    assert.notEqual(r.errors.length, 0);
  });
});

test('lint: a selector that is not a data-testid in web/src is named', () => {
  const dir = tmp();
  writeSpec(
    dir,
    'fake-001-selector.spec.ts',
    GOOD_HEADER,
    "import { test, expect } from '@playwright/test';\ntest('x', async ({ page }) => {\n  await page.getByTestId('does-not-exist-button').click();\n});",
  );
  withWebDir(dir, () => {
    const r = lintWeb();
    assert.match(r.errors.join('\n'), /selector "does-not-exist-button" is not a data-testid in web\/src/);
  });
});

test('lint: dynamic selectors match the dynamic prefixes in web/src', () => {
  const dir = tmp();
  writeSpec(
    dir,
    'fake-001-dynamic.spec.ts',
    GOOD_HEADER,
    "import { test, expect } from '@playwright/test';\ntest('x', async ({ page }) => {\n  await expect(page.getByTestId('product-card-p-1003')).toBeVisible();\n  await expect(page.getByTestId('cart-line-remove-p-1003')).toBeVisible();\n});",
  );
  withWebDir(dir, () => {
    assert.deepEqual(lintWeb().errors, []);
  });
});

test('lint: forbidden words are named (skip, fixme, only, waitForTimeout, pause)', () => {
  const dir = tmp();
  const words: [string, string][] = [
    ['skip', "test.skip('a', async ({ page }) => {});"],
    ['fixme', "test.fixme('b', async ({ page }) => {});"],
    ['only', "test.only('c', async ({ page }) => {});"],
    ['sleep', 'await page.waitForTimeout(3000);'],
    ['pause', 'await page.pause();'],
  ];
  let i = 0;
  for (const [, snippet] of words) {
    i += 1;
    writeSpec(dir, `fake-00${i}-word.spec.ts`, GOOD_HEADER.replace('fake-001', `fake-00${i}`), `import { test } from '@playwright/test';\n${snippet}`);
  }
  withWebDir(dir, () => {
    const all = lintWeb().errors.join('\n');
    assert.match(all, /test\.skip hides a failure/);
    assert.match(all, /test\.fixme hides a failure/);
    assert.match(all, /\.only\(\) runs just one test/);
    assert.match(all, /waitForTimeout hides flakiness/);
    assert.match(all, /page\.pause is not allowed/);
  });
});

test('lint: a direct setPaymentMode call is refused and points to withPaymentMode', () => {
  const dir = tmp();
  writeSpec(
    dir,
    'fake-001-mode.spec.ts',
    GOOD_HEADER,
    "import { setPaymentMode } from './support.ts';\n\ntest('x', async () => {\n  await setPaymentMode('decline');\n});",
  );
  withWebDir(dir, () => {
    assert.match(lintWeb().errors.join('\n'), /setPaymentMode\(\) changes shared payment state - use withPaymentMode/);
  });
});

test('lint: an unknown payment mode literal is named, a known one is clean', () => {
  const dir = tmp();
  const body = (mode: string) =>
    `import { withPaymentMode } from './support.ts';\n\ntest('x', async () => {\n  await withPaymentMode('${mode}', async () => {});\n});`;
  writeSpec(dir, 'fake-001-mode.spec.ts', GOOD_HEADER, body('approved'));
  writeSpec(dir, 'fake-002-mode.spec.ts', GOOD_HEADER.replace('fake-001', 'fake-002'), body('decline'));
  withWebDir(dir, () => {
    const errors = lintWeb().errors;
    assert.equal(errors.length, 1, errors.join('\n'));
    assert.match(errors[0], /payment mode "approved" is not valid/);
    assert.match(errors[0], /valid modes: none, decline, timeout/);
  });
});

test('lint: smoke or critical tags need the owner allowlist', () => {
  const dir = tmp();
  writeSpec(dir, 'fake-001-smoke.spec.ts', GOOD_HEADER.replace('[regression]', '[smoke]'), GOOD_BODY);
  withWebDir(dir, () => {
    const all = lintWeb().errors.join('\n');
    assert.match(all, /tag "smoke" needs the owner to list fake-001 in e2e\/smoke-allowlist\.json/);
  });
});

test('loadWebFlows: the real specs parse with the required case ids', () => {
  const flows = loadWebFlows();
  const ids = flows.map((f) => f.caseId);
  for (const need of ['signin-001', 'catalog-001', 'cart-001', 'cart-002', 'checkout-001', 'checkout-002'])
    assert.ok(ids.includes(need), `missing ${need}`);
  assert.ok(flows.every((f) => f.framework === 'playwright'));
  assert.ok(flows.every((f) => f.tickets.every((t) => /^TM-\d+$/.test(t))));
  assert.ok(flows.every((f) => f.tags.includes('regression')));
});

test('recorded replay of a web recording writes web records and exits 0', () => {
  const dir = tmp();
  const rec = path.join(ROOT, 'gates/fixtures/web-recording-min.json');
  const r = spawnSync(
    'node',
    ['runner/src/cli.ts', 'run', '--surface', 'web', '--mode', 'recorded', '--flow', 'signin-001', '--recording', rec],
    { cwd: ROOT, env: { ...process.env, MOCK_RESULTS_DIR: dir, MOCK_LOCK_FILE: path.join(dir, 'run.lock') }, encoding: 'utf8', timeout: 60000 },
  );
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const runs = fs.readFileSync(path.join(dir, 'runs.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(runs.length, 1);
  assert.equal(runs[0].caseId, 'signin-001');
  assert.equal(runs[0].surface, 'web');
  assert.equal(runs[0].platform, 'web-chromium');
  assert.equal(runs[0].mode, 'recorded');
  assert.equal(runs[0].ok, true);
  assert.ok(runs[0].build, 'records need a build field');
  assert.ok(runs[0].logPath.endsWith('playwright.log'));
});

test('the run lock covers the browser: a held lock refuses with the owner name', () => {
  const dir = tmp();
  const lockFile = path.join(dir, 'run.lock');
  fs.writeFileSync(lockFile, JSON.stringify({ owner: 'automation-engineer', startedAt: new Date().toISOString(), pid: process.pid }));
  const r = spawnSync(
    'node',
    ['runner/src/cli.ts', 'run', '--surface', 'web', '--mode', 'recorded', '--flow', 'signin-001', '--recording', path.join(ROOT, 'gates/fixtures/web-recording-min.json')],
    { cwd: ROOT, env: { ...process.env, MOCK_RESULTS_DIR: path.join(dir, 'results'), MOCK_LOCK_FILE: lockFile }, encoding: 'utf8', timeout: 60000 },
  );
  assert.equal(r.status, 3);
  assert.match(r.stderr, /automation-engineer/);
});
