import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { analyzeSpecFile, compareAstAndRegexScan } from '../orchestrator/mapping-ast.ts';
import { checkAutomationAreaGate } from '../orchestrator/gates.ts';
import { checkAndBuildAreaMapping } from '../orchestrator/mapping.ts';
import { lintSpecFile } from '../broker/tools.ts';
import type { CaseCheckItem, TestCase } from '../schemas.ts';

const repo = path.resolve('.');

function tempWorkspace(): string {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'day7-ast-'));
  fs.mkdirSync(path.join(workspace, 'e2e', 'web'), { recursive: true });
  fs.mkdirSync(path.join(workspace, 'app-facts'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'app-facts', 'testids.json'), JSON.stringify({ static: ['x', 'y'], dynamic: [] }));
  return workspace;
}

function item(id = 'c-001.1.a', extra: Partial<CaseCheckItem> = {}): CaseCheckItem {
  return { id, kind: 'expectation', text: 'check', source: 'fixture', ...extra };
}

function fixtureCase(items: CaseCheckItem[]): TestCase {
  return {
    id: 'c-001',
    title: 'AST fixture',
    type: 'regression',
    suite: 'regression',
    group: 'fixture',
    tickets: [],
    status: 'ready',
    covers_rules: ['R1'],
    can_fail_rationale: 'the assertion can fail',
    steps: [{ kind: 'check', action: 'check', sources: ['fixture'], items }],
  };
}

function writeFixture(workspace: string, text: string, name = 'c-001-fixture.spec.ts'): string {
  const relative = `e2e/web/${name}`;
  fs.writeFileSync(
    path.join(workspace, relative),
    [
      '// case: c-001',
      '// tickets: [none]',
      '// name: AST fixture',
      '// tags: [regression]',
      "import { expect, test } from '@playwright/test';",
      text,
      '',
    ].join('\n'),
  );
  return relative;
}

function runGate(workspace: string, relative: string, items: CaseCheckItem[]) {
  const cases = [fixtureCase(items)];
  const out = {
    kind: 'web' as const,
    area: 'fixture',
    specs: [{ case_id: 'c-001', spec_path: relative, state: 'verified' as const, evidence: 'fixture', checked_rules: ['R1'] }],
  };
  return { gate: checkAutomationAreaGate(out, cases, workspace), mapping: checkAndBuildAreaMapping(out, cases, workspace), cases };
}

test('AST and legacy scanners agree on every repository web spec and the repository has no AST findings', () => {
  const files = fs.readdirSync(path.join(repo, 'e2e', 'web')).filter((name) => name.endsWith('.spec.ts')).sort();
  assert.equal(files.length, 15);
  for (const name of files) {
    const abs = path.join(repo, 'e2e', 'web', name);
    const caseId = name.slice(0, name.indexOf('-', name.indexOf('-') + 1));
    const analysis = analyzeSpecFile(abs, repo, [], caseId);
    assert.deepEqual(analysis.findings, [], name);
    const parity = compareAstAndRegexScan(abs, repo, caseId);
    assert.equal(parity.agree, true, `${name}: ${parity.differences.join('; ')}`);
  }
});

test('missing expected values reject the wrong literal, accept the right literal, and ignore derived/v1 items', () => {
  const workspace = tempWorkspace();
  try {
    const wrong = writeFixture(workspace, `test('wrong', async () => { await expect(n, 'c-001.1.a').toBe(15); });`);
    const wrongResult = runGate(workspace, wrong, [item('c-001.1.a', { expected_kind: 'literal', expected_value: 10 })]);
    assert.equal(wrongResult.gate.ok, false);
    assert.equal(wrongResult.mapping.rows[0].expected_value_found, false);

    const right = writeFixture(workspace, `test('right', async () => { await expect(n, 'c-001.1.a').toBe(10); });`, 'c-001-right.spec.ts');
    const rightResult = runGate(workspace, right, [item('c-001.1.a', { expected_kind: 'literal', expected_value: 10 })]);
    assert.equal(rightResult.gate.ok, true, rightResult.gate.errors.join('; '));
    assert.equal(rightResult.mapping.rows[0].expected_value_found, true);

    const derived = writeFixture(workspace, `test('derived', async () => { await expect(n, 'c-001.1.a').toBe(other); });`, 'c-001-derived.spec.ts');
    const derivedResult = runGate(workspace, derived, [item('c-001.1.a', { expected_kind: 'derived', derived_from: 'other' })]);
    assert.equal(derivedResult.gate.ok, true, derivedResult.gate.errors.join('; '));
    assert.equal(derivedResult.mapping.rows[0].expected_value_found, null);

    fs.writeFileSync(
      path.join(workspace, 'e2e', 'web', 'helpers.ts'),
      `export function check(value: number, expected: number, id: string) { expect(value, id).toBe(expected); }\nexport const checkArrow = (value: number, id: string) => { expect(value, id).toBe(10); };\n`,
    );
    const helper = writeFixture(workspace, `import { check } from './helpers.ts'; test('helper', async () => { check(n, 10, 'c-001.1.a'); });`, 'c-001-helper.spec.ts');
    const helperAnalysis = analyzeSpecFile(workspace + '/' + helper, workspace, [
      item('c-001.1.a', { expected_kind: 'literal', expected_value: 10 }),
    ], 'c-001');
    assert.equal(helperAnalysis.expectedValueFound.get('c-001.1.a'), true);
    assert.equal(compareAstAndRegexScan(workspace + '/' + helper, workspace, 'c-001').agree, true);
    const arrow = writeFixture(workspace, `import { checkArrow } from './helpers.ts'; test('arrow', async () => { checkArrow(n, 'c-001.1.b'); });`, 'c-001-arrow.spec.ts');
    assert.equal(analyzeSpecFile(workspace + '/' + arrow, workspace, [item('c-001.1.b', { expected_kind: 'literal', expected_value: 10 })], 'c-001').expectedValueFound.get('c-001.1.b'), true);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('AST rejects unawaited async matchers and accepts awaited, returned, and Promise.all forms', () => {
  const workspace = tempWorkspace();
  try {
    const bad = writeFixture(workspace, `test('bad', async ({ page }) => { expect(page.getByTestId('x'), 'c-001.1.a').toBeVisible(); expect.poll(() => 1).toBe(1); });`);
    const badResult = runGate(workspace, bad, [item()]);
    assert.equal(badResult.gate.ok, false);
    assert.ok(badResult.gate.errors.filter((error) => error.includes('unawaited-async-matcher')).length >= 2);

    const good = writeFixture(workspace, `test('good', async ({ page }) => { await expect(page.getByTestId('x'), 'c-001.1.a').toBeVisible(); await expect.poll(() => 1).toBe(1); });`, 'c-001-good.spec.ts');
    const goodResult = runGate(workspace, good, [item()]);
    assert.equal(goodResult.gate.ok, true, goodResult.gate.errors.join('; '));
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('conditional, catch, switch, and unreachable assertions reject without flagging an assertion after a callback with a guarded return', () => {
  const workspace = tempWorkspace();
  try {
    const text = `
test('bad', async ({ page }) => {
  page.on('response', async (response) => { if (!response.ok()) return; });
  expect(actualStatus, 'c-001.1.f').toBe(200);
  if (ready) expect(1, 'c-001.1.a').toBe(2);
  const value = ready ? 1 : expect(2, 'c-001.1.b').toBe(3);
  try { throw new Error('x'); } catch { expect(4, 'c-001.1.c').toBe(5); }
  switch (value) { case 1: expect(6, 'c-001.1.d').toBe(7); break; }
  return;
  expect(8, 'c-001.1.e').toBe(9);
});`;
    const relative = writeFixture(workspace, text);
    const result = runGate(workspace, relative, ['a', 'b', 'c', 'd', 'e', 'f'].map((letter) => item(`c-001.1.${letter}`)));
    assert.equal(result.gate.ok, false);
    assert.equal(result.gate.errors.filter((error) => error.includes('conditional-or-unreachable-assertion')).length, 5);
    assert.equal(result.gate.errors.some((error) => error.includes('c-001.1.f')), false);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('collection loops require a prior non-empty guard', () => {
  const workspace = tempWorkspace();
  try {
    const bad = writeFixture(workspace, `test('bad', async () => { for (const row of rows) { await expect(row, 'c-001.1.a').toBeVisible(); } rows.forEach(async (row) => { await expect(row, 'c-001.1.b').toBeVisible(); }); });`);
    const badResult = runGate(workspace, bad, [item('c-001.1.a'), item('c-001.1.b')]);
    assert.equal(badResult.gate.ok, false);
    assert.ok(badResult.gate.errors.filter((error) => error.includes('unguarded-collection-loop')).length >= 2);

    const negatedGuard = writeFixture(workspace, `test('neg', async () => { await expect(rows).not.toHaveCount(2); for (const row of rows) { await expect(row, 'c-001.1.a').toBeVisible(); } });`, 'c-001-neg-guard.spec.ts');
    const negResult = runGate(workspace, negatedGuard, [item('c-001.1.a')]);
    assert.equal(negResult.gate.ok, false);
    assert.ok(negResult.gate.errors.some((error) => error.includes('unguarded-collection-loop')));

    const countGuard = writeFixture(workspace, `test('count', async () => { await expect(rows).toHaveCount(2); for (const row of rows) { await expect(row, 'c-001.1.a').toBeVisible(); } });`, 'c-001-count-guard.spec.ts');
    assert.equal(runGate(workspace, countGuard, [item('c-001.1.a')]).gate.ok, true);

    const lengthGuard = writeFixture(workspace, `test('len', async () => { expect(rows.length).toBeGreaterThan(0); await Promise.all(rows.map(async (row) => { await expect(row, 'c-001.1.a').toBeVisible(); })); });`, 'c-001-len-guard.spec.ts');
    const lenResult = runGate(workspace, lengthGuard, [item('c-001.1.a')]);
    assert.equal(lenResult.gate.ok, true, lenResult.gate.errors.join('; '));
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('forbidden modifiers are AST-only and comments containing their names are ignored', () => {
  const workspace = tempWorkspace();
  try {
    for (const [name, modifier] of [['skip', 'skip'], ['fixme', 'fixme'], ['only', 'only']] as const) {
      const relative = writeFixture(workspace, `test.${modifier}('bad', async () => { await expect(value, 'c-001.1.a').toBe(1); });`, `c-001-${name}.spec.ts`);
      const result = runGate(workspace, relative, [item()]);
      assert.equal(result.gate.ok, false);
      assert.ok(result.gate.errors.some((error) => error.includes('forbidden-test-modifier')));
    }
    const relative = writeFixture(workspace, `// do not use test.skip or test.fixme\ntest('good', async () => { await expect(value, 'c-001.1.a').toBe(1); });`, 'c-001-comment.spec.ts');
    const result = runGate(workspace, relative, [item()]);
    assert.equal(result.gate.ok, true, result.gate.errors.join('; '));
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('negative page assertions need a load, a loading helper, or a prior positive UI assertion', () => {
  const workspace = tempWorkspace();
  try {
    const bad = writeFixture(workspace, `test('bad', async ({ page }) => { await expect(page.getByTestId('x'), 'c-001.1.a').not.toBeVisible(); });`);
    const badResult = runGate(workspace, bad, [item()]);
    assert.equal(badResult.gate.ok, false);
    assert.ok(badResult.gate.errors.some((error) => error.includes('empty-page-assertion')));

    const good = writeFixture(workspace, `test('good', async ({ page }) => { await page.goto('/'); await expect(page.getByTestId('x'), 'c-001.1.a').not.toBeVisible(); });`, 'c-001-loaded.spec.ts');
    const goodResult = runGate(workspace, good, [item()]);
    assert.equal(goodResult.gate.ok, true, goodResult.gate.errors.join('; '));

    fs.writeFileSync(path.join(workspace, 'e2e', 'web', 'support.ts'), 'export async function signIn(page: any) { await page.goto("/"); }\n');
    const helper = writeFixture(workspace, `import { signIn } from './support.ts'; test('helper', async ({ page }) => { await signIn(page); await expect(page.getByTestId('x'), 'c-001.1.a').toHaveCount(0); });`, 'c-001-helper.spec.ts');
    const helperResult = runGate(workspace, helper, [item()]);
    assert.equal(helperResult.gate.ok, true, helperResult.gate.errors.join('; '));
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('ambiguous short substrings reject while descriptive pagination text passes', () => {
  const workspace = tempWorkspace();
  try {
    const bad = writeFixture(workspace, `test('bad', async () => { await expect(text, 'c-001.1.a').toContainText('0'); });`);
    const badResult = runGate(workspace, bad, [item()]);
    assert.equal(badResult.gate.ok, false);
    assert.ok(badResult.gate.errors.some((error) => error.includes('ambiguous-substring')));
    const good = writeFixture(workspace, `test('good', async () => { await expect(text, 'c-001.1.a').toContainText('Page 2 of'); });`, 'c-001-good.spec.ts');
    const goodResult = runGate(workspace, good, [item()]);
    assert.equal(goodResult.gate.ok, true, goodResult.gate.errors.join('; '));
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('tautologies and values rebuilt from actual expressions reject, while distinct indexed values pass', () => {
  const workspace = tempWorkspace();
  try {
    const bad = writeFixture(workspace, `test('bad', async () => { expect(x, 'c-001.1.a').toBe(x); const first = list[0]; expect(list, 'c-001.1.b').toContain(first); const v = await loc.textContent(); expect(loc, 'c-001.1.c').toHaveText(v); });`);
    const badResult = runGate(workspace, bad, [item('c-001.1.a'), item('c-001.1.b'), item('c-001.1.c')]);
    assert.equal(badResult.gate.ok, false);
    assert.ok(badResult.gate.errors.filter((error) => error.includes('tautology-assertion')).length >= 3);
    const good = writeFixture(workspace, `test('good', async () => { expect(orders[1].order, 'c-001.1.a').toBe(orders[0].order); });`, 'c-001-good.spec.ts');
    const goodResult = runGate(workspace, good, [item()]);
    assert.equal(goodResult.gate.ok, true, goodResult.gate.errors.join('; '));
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('soft assertions are flags, not gate or lint failures, and are included in mapping rows', () => {
  const workspace = tempWorkspace();
  try {
    const relative = writeFixture(workspace, `test('soft', async () => { await expect.soft(value, 'c-001.1.a').toBe(10); });`);
    const items = [item('c-001.1.a', { expected_kind: 'literal', expected_value: 10 })];
    const result = runGate(workspace, relative, items);
    assert.equal(result.gate.ok, true, result.gate.errors.join('; '));
    assert.equal(result.mapping.errors.length, 0);
    assert.ok(result.mapping.rows[0].ast_flags.some((flag) => flag.includes('soft-assertion')));
    const lint = lintSpecFile(workspace, relative, result.cases);
    assert.equal(lint.ok, true, lint.problems.map((problem) => problem.message).join('; '));
    assert.equal(lint.problems.some((problem) => problem.rule === 'soft-assertion'), false);

    const badRelative = writeFixture(workspace, `test('bad', async () => { await expect(text, 'c-001.1.a').toContainText('0'); });`, 'c-001-lint-error.spec.ts');
    const badLint = lintSpecFile(workspace, badRelative, result.cases);
    assert.equal(badLint.ok, false);
    assert.ok(badLint.problems.some((problem) => problem.rule === 'ambiguous-substring'));

    const wrongExpectedRel = writeFixture(workspace, `test('wrong', async () => { expect(value, 'c-001.1.a').toBe(99); });`, 'c-001-lint-expected.spec.ts');
    const wrongExpectedLint = lintSpecFile(workspace, wrongExpectedRel, result.cases);
    assert.equal(wrongExpectedLint.ok, false);
    assert.ok(wrongExpectedLint.problems.some((problem) => problem.rule === 'missing-expected-value'));
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('AST catches toBeHidden, consecutive negative empty-page checks, unawaited Promise.all, direct list[0] tautology, no-import tautology, and non-assertion helpers', () => {
  const workspace = tempWorkspace();
  try {
    const emptyHidden = writeFixture(
      workspace,
      `test('hidden', async ({ page }) => { const loc = page.getByTestId('x'); await expect(loc, 'c-001.1.a').not.toBeVisible(); await expect(page.getByTestId('y'), 'c-001.1.b').toBeHidden(); });`,
      'c-001-empty-hidden.spec.ts',
    );
    const hiddenResult = runGate(workspace, emptyHidden, [item('c-001.1.a'), item('c-001.1.b')]);
    assert.equal(hiddenResult.gate.ok, false);
    assert.equal(hiddenResult.gate.errors.filter((error) => error.includes('empty-page-assertion')).length, 2);

    const unawaitedAll = writeFixture(
      workspace,
      `test('all', async ({ page }) => { Promise.all([expect(page.getByTestId('x'), 'c-001.1.a').toBeVisible()]); });`,
      'c-001-unawaited-all.spec.ts',
    );
    assert.ok(runGate(workspace, unawaitedAll, [item()]).gate.errors.some((error) => error.includes('unawaited-async-matcher')));

    const awaitedAll = writeFixture(
      workspace,
      `test('all-ok', async ({ page }) => { await Promise.all([expect(page.getByTestId('x'), 'c-001.1.a').toBeVisible()]); });`,
      'c-001-awaited-all.spec.ts',
    );
    assert.equal(runGate(workspace, awaitedAll, [item()]).gate.ok, true);

    const directIndex = writeFixture(
      workspace,
      `test('direct', async () => { expect(list, 'c-001.1.a').toContain(list[0]); });`,
      'c-001-direct-index.spec.ts',
    );
    assert.ok(runGate(workspace, directIndex, [item()]).gate.errors.some((error) => error.includes('tautology-assertion')));

    const noImportRel = 'e2e/web/c-001-no-import.spec.ts';
    fs.writeFileSync(
      path.join(workspace, noImportRel),
      `// case: c-001\n// tickets: [none]\n// name: no import\n// tags: [regression]\ntest('taut', async () => { expect(true, 'c-001.1.a').toBe(true); });\n`,
    );
    assert.ok(runGate(workspace, noImportRel, [item()]).gate.errors.some((error) => error.includes('tautology-assertion')));

    const truthyRel = writeFixture(workspace, `test('truthy', async () => { expect(flag, 'c-001.1.a').toBeTruthy(); });`, 'c-001-truthy.spec.ts');
    const truthyResult = runGate(workspace, truthyRel, [item('c-001.1.a', { expected_kind: 'literal', expected_value: true })]);
    assert.equal(truthyResult.gate.ok, true, truthyResult.gate.errors.join('; '));
    assert.equal(truthyResult.mapping.rows[0].expected_value_found, true);

    fs.writeFileSync(path.join(workspace, 'e2e', 'web', 'noop.ts'), `export function formatId(id: string) { return id; }\n`);
    const noopRel = writeFixture(workspace, `import { formatId } from './noop.ts'; test('noop', async () => { formatId('c-001.1.a'); });`, 'c-001-noop.spec.ts');
    const noopAnalysis = analyzeSpecFile(path.join(workspace, noopRel), workspace, [item()], 'c-001');
    assert.equal(noopAnalysis.byItemId.get('c-001.1.a'), undefined);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

function analyzeBody(body: string, items: CaseCheckItem[] = []) {
  const workspace = tempWorkspace();
  try {
    const relative = writeFixture(workspace, body);
    return analyzeSpecFile(path.join(workspace, relative), workspace, items, 'c-001');
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}

function errorRules(body: string, items: CaseCheckItem[] = []): string[] {
  return analyzeBody(body, items).findings.filter((finding) => finding.severity === 'error').map((finding) => finding.rule);
}

const loaded = `await page.goto('/');`;

test('review: swallowed, short-circuit, early-return and dropped assertions reject; awaited and guarded forms pass', () => {
  const swallowed = analyzeBody(`test('t', async ({ page }) => { ${loaded} await expect(page.getByTestId('x'), 'c-001.1.a').toBeVisible().catch(() => {}); });`);
  const swallowedFinding = swallowed.findings.find((finding) => finding.rule === 'unawaited-async-matcher');
  assert.ok(swallowedFinding?.message.includes('toBeVisible') && swallowedFinding.message.includes('.catch'), JSON.stringify(swallowed.findings));

  assert.deepEqual(errorRules(`test('t', async () => { ready && expect(v, 'c-001.1.a').toBe(1); });`), ['conditional-or-unreachable-assertion']);
  assert.deepEqual(errorRules(`test('t', async () => { if (!ready) return; expect(v, 'c-001.1.a').toBe(1); });`), ['conditional-or-unreachable-assertion']);
  assert.deepEqual(errorRules(`test('t', async () => { if (!ready) throw new Error('not ready'); expect(v, 'c-001.1.a').toBe(1); });`), []);
  assert.deepEqual(errorRules(`test('t', async () => { try { expect(v, 'c-001.1.a').toBe(1); } catch {} });`), ['conditional-or-unreachable-assertion']);
  assert.deepEqual(errorRules(`test('t', async () => { try { expect(v, 'c-001.1.a').toBe(1); } catch (e) { throw e; } });`), []);

  assert.deepEqual(errorRules(`test('t', async ({ page }) => { ${loaded} await expect(rows).toHaveCount(2); rows.forEach(async (row) => { await expect(row, 'c-001.1.a').toBeVisible(); }); });`), ['unawaited-async-matcher']);
  assert.deepEqual(errorRules(`test('t', async ({ page }) => { ${loaded} test.step('s', async () => { await expect(page.getByTestId('x'), 'c-001.1.a').toBeVisible(); }); });`), ['unawaited-async-matcher']);
  assert.deepEqual(errorRules(`test('t', async ({ page }) => { ${loaded} await test.step('s', async () => { await expect(page.getByTestId('x'), 'c-001.1.a').toBeVisible(); }); });`), []);

  const helper = `async function seeIt(page: any, id: string) { await expect(page.getByTestId('x'), id).toBeVisible(); }\nfunction check(value: any, id: string) { expect(value, id).toBe(1); }\n`;
  assert.deepEqual(errorRules(`${helper}test('t', async ({ page }) => { ${loaded} seeIt(page, 'c-001.1.a'); });`), ['unawaited-async-matcher']);
  assert.deepEqual(errorRules(`${helper}test('t', async ({ page }) => { ${loaded} await seeIt(page, 'c-001.1.a'); });`), []);
  assert.deepEqual(errorRules(`${helper}test('t', async () => { for (const row of rows) check(row, 'c-001.1.a'); });`), ['unguarded-collection-loop']);
  assert.deepEqual(errorRules(`${helper}test('t', async () => { ready && check(row, 'c-001.1.a'); });`), ['conditional-or-unreachable-assertion']);
});

test('review: loops, jumps, catch and finally blocks that can skip or swallow an assertion reject; those that cannot pass', () => {
  const check = `expect(v, 'c-001.1.a').toBe(1);`;
  const verdict = (body: string): string[] => errorRules(`test('t', async () => { ${body} });`);
  for (const body of [
    `while (false) { ${check} }`, `while (more()) ${check}`, `do { ${check} } while (false);`,
    `for (let i = 0; i < 0; i++) { ${check} }`, `for (let i = 3; i < 3; i++) { ${check} }`, `for (let i = 1; i > 1; i--) { ${check} }`,
    `const N = 0; for (let i = 0; i < N; i += 1) { ${check} }`, `for (let i = rows.length; i > 0; i--) { ${check} }`, `for (; ready();) { ${check} }`,
    `expect(rows.length).toBeGreaterThan(0); for (let i = 0; i < 0 && rows.length; i++) { ${check} }`,
    `expect(rows.length).toBeGreaterThan(0); for (let i = 5; i < rows.length; i++) { ${check} }`,
    `out: { break out; ${check} }`, `out: { if (ready) break out; ${check} }`, `out: { { break out; } ${check} }`,
    `for (const x of [1]) { continue; ${check} }`, `for (const x of [1]) { if (x) break; ${check} }`,
    `try { ${check} } catch (e) { if (false) throw e; }`, `try { ${check} } catch (e) { return; throw e; }`, `out: { try { ${check} } catch (e) { if (e) break out; throw e; } }`,
    `try { ${check} } finally { return; }`, `try { ${check} } finally { throw new Error('x'); }`,
    `out: { try { ${check} } finally { break out; } }`, `for (const x of [1]) { try { ${check} } finally { continue; } }`,
  ]) assert.ok(verdict(body).some((rule) => rule === 'conditional-or-unreachable-assertion' || rule === 'unguarded-collection-loop'), body);
  for (const body of [
    `for (let i = 0; i < 3; i++) { ${check} }`, `for (let i = 2; i >= 0; i--) { ${check} }`, `const N = 2; const M = 1; for (let i = M; i <= 2; i++) { ${check} }`,
    `expect(rows.length).toBeGreaterThan(0); for (let i = 0; i < rows.length; i++) { ${check} }`,
    `for (const x of [1, 2]) { if (x) break; } ${check}`, `out: { break out; } ${check}`, `while (more()) { if (done()) break; else continue; } ${check}`,
    `switch (mode) { case 1: go(); break; } ${check}`,
    `try { ${check} } catch (e) { note(e); throw e; }`, `try { ${check} } finally { for (const x of [1]) { if (x) continue; close(x); } }`,
    `rows.on('x', () => { return; }); ${check}`,
  ]) assert.deepEqual(verdict(body), [], body);
});

test('review: constant tautologies, aliased modifiers and negative URL checks reject; reversed and changed-value checks pass', () => {
  assert.deepEqual(errorRules(`test('t', async () => { expect(true, 'c-001.1.a').toBeTruthy(); });`), ['tautology-assertion']);
  assert.deepEqual(errorRules(`test('t', async () => { const v = 10; expect(v, 'c-001.1.a').toBe(10); });`), ['tautology-assertion']);
  assert.deepEqual(errorRules(`test('t', async () => { expect(n, 'c-001.1.a').toBeGreaterThanOrEqual(n); });`), ['tautology-assertion']);
  assert.deepEqual(errorRules(`test('t', async () => { expect(200, 'c-001.1.a').toBe(res.status()); });`), []);
  assert.deepEqual(errorRules(`test('t', async () => { const total = computeTotal(prices); expect(t, 'c-001.1.a').toContain(total); });`), []);
  assert.deepEqual(errorRules(`test('t', async ({ page }) => { ${loaded} const total = page.getByTestId('total'); const before = await total.textContent(); await expect(total, 'c-001.1.a').toHaveText(before); });`), ['tautology-assertion']);
  assert.deepEqual(errorRules(`test('t', async ({ page }) => { ${loaded} const total = page.getByTestId('total'); const before = await total.textContent(); await page.reload(); await expect(total, 'c-001.1.a').toHaveText(before); });`), []);

  assert.deepEqual(errorRules(`import { test as base } from '@playwright/test';\nbase.only('t', async () => { expect(v, 'c-001.1.a').toBe(1); });`), ['forbidden-test-modifier']);
  assert.deepEqual(errorRules(`test['skip']('t', async () => { expect(v, 'c-001.1.a').toBe(1); });`), ['forbidden-test-modifier']);

  assert.deepEqual(errorRules(`test('t', async ({ page }) => { await expect(page, 'c-001.1.a').not.toHaveURL(/login/); });`), ['empty-page-assertion']);
  assert.deepEqual(errorRules(`test('t', async ({ page }) => { await expect(page.getByTestId('x'), 'c-001.1.a').not.toBeEmpty(); });`), []);
  assert.deepEqual(errorRules(`test.beforeEach(async ({ page }) => { ${loaded} });\ntest('t', async ({ page }) => { await expect(page.getByTestId('x'), 'c-001.1.a').toHaveCount(0); });`), []);
});

test('review: loops over all(), literal arrays and parameterized tests are guarded; negated or bare-token expected values are not found', () => {
  assert.deepEqual(errorRules(`test('t', async ({ page }) => { ${loaded} const rows = page.getByTestId('row'); await expect(rows).toHaveCount(3); for (const row of await rows.all()) { await expect(row, 'c-001.1.a').toBeVisible(); } });`), []);
  assert.deepEqual(errorRules(`test('t', async ({ page }) => { ${loaded} const rows = page.getByTestId('row'); expect(await rows.count()).toBeGreaterThan(0); for (const row of await rows.all()) { await expect(row, 'c-001.1.a').toBeVisible(); } });`), []);
  assert.deepEqual(errorRules(`test('t', async ({ page }) => { ${loaded} for (const id of ['a', 'b']) { await expect(page.getByTestId(id), 'c-001.1.a').toBeVisible(); } });`), []);
  assert.deepEqual(errorRules(`const IDS = ['a', 'b'];\nfor (const id of IDS) { test(id, async ({ page }) => { ${loaded} await expect(page.getByTestId(id), 'c-001.1.a').toBeVisible(); }); }`), []);
  assert.deepEqual(errorRules(`test('t', async () => { for (let i = 0; i <= n; i++) { expect(values[i], 'c-001.1.a').toBe(1); } });`), ['unguarded-collection-loop']);

  const literal = (value: string | number | boolean) => [item('c-001.1.a', { expected_kind: 'literal', expected_value: value })];
  const found = (body: string, value: string | number | boolean) => analyzeBody(body, literal(value)).expectedValueFound.get('c-001.1.a');
  assert.equal(found(`const TOTAL = 10;\ntest('t', async () => { expect(n, 'c-001.1.a').toBe(TOTAL); });`, 10), true);
  assert.equal(found(`test('t', async ({ page }) => { ${loaded} await expect(page.getByTestId('t'), 'c-001.1.a').toHaveText('Total USD 10.83'); });`, 10.83), true);
  assert.equal(found(`test('t', async ({ page }) => { ${loaded} await expect(page.getByTestId('t'), 'c-001.1.a').toHaveText('Total USD 110.83'); });`, 10.83), false);
  assert.equal(found(`test('t', async ({ page }) => { ${loaded} await expect(page.getByTestId('t'), 'c-001.1.a').toHaveText('Total USD 10.830'); });`, 10.83), false);
  assert.equal(found(`test('t', async () => { expect(n, 'c-001.1.a').not.toBe(10); });`, 10), false);
  assert.equal(found(`test('t', async ({ page }) => { ${loaded} await expect(page.getByTestId('menu'), 'c-001.1.a').toBeVisible(); });`, true), true);
  assert.equal(found(`test('t', async ({ page }) => { ${loaded} await expect(page.getByTestId('menu'), 'c-001.1.a').not.toBeVisible(); });`, true), false);
  assert.equal(found(`function check(value: any, expected: any, id: string) { expect(value, id).toBe(expected); }\nconst WANT = 10;\ntest('t', async () => { check(n, WANT, 'c-001.1.a'); });`, 10), true);
  assert.equal(found(`test('t', async () => { const v = String(10); expect(n, 'c-001.1.a').toBe(v); });`, '10'), true);
  assert.equal(found(`test('t', async () => { const v = await api.get('/total'); expect(n, 'c-001.1.a').toBe(v); });`, 'total'), false);
});

test('review: lint rejects an aliased .only like the earlier regex did', () => {
  const workspace = tempWorkspace();
  try {
    const relative = writeFixture(workspace, `import { test as base } from '@playwright/test';\nbase.only('t', async () => { expect(value, 'c-001.1.a').toBe(1); });`);
    const lint = lintSpecFile(workspace, relative, [fixtureCase([item()])]);
    assert.equal(lint.ok, false);
    assert.ok(lint.problems.some((problem) => problem.rule === 'forbidden-construct' && problem.message.includes('only')), JSON.stringify(lint.problems));
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
