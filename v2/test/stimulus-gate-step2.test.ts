// The stimulus contract, its AST gate and the deletion of the stimulus.
// Everything is a small library desk; `library` below is the only application.
// No model call.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, mock, test } from 'node:test';
import ts from 'typescript';
import { ROOT } from '../../control/lib.ts';
import { lintSpecFile } from '../broker/tools.ts';
import { checkAreaCasesGate, checkAutomationAreaGate, type VerifyStimulusDeletion } from '../orchestrator/gates.ts';
import { runValidateOutput } from '../broker/validate-output.ts';
import { analyzeSpecFile } from '../orchestrator/mapping-ast.ts';
import { collectCaseItems, countStimulusDeletions, readMappingRows, writeConsolidatedMapping, type SpecMappingRow } from '../orchestrator/mapping.ts';
import { checkRepairProposal, evaluateRepairProposal, type RepairCtx } from '../orchestrator/repair.ts';
import type { CaseRerunExecutor, RunRecord } from '../orchestrator/runner.ts';
import { blindMessage, buildStimulusDeletedSpec, classifyDeletedRun, DELETION_TEMP_PREFIX, helperChecks, runStimulusDeletionCheck } from '../orchestrator/stimulus-deletion.ts';
import { analyzeStimulus, RETURN_VALUE_MESSAGE, stimulusContractObligations, stimulusCues } from '../orchestrator/stimulus-gate.ts';
import { loadBuiltinTokenMartProfile, type TargetProfile } from '../profile.ts';
import { analystGapLines, buildAutomationPrompt } from '../prompts.ts';
import { loadRolesManifest } from '../roles.ts';
import { validateAreaCasesOutput, type AtomicRule, type AutomationAreaOutput, type RepairProposal, type StimulusContract, type StimulusKind, type TestCase } from '../schemas.ts';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stimulus-gate-test-')));
after(() => fs.rmSync(base, { recursive: true, force: true }));
// Other test files make deletion copies at the same time; this process looks at its own only.
process.env.TMPDIR = path.join(base, 'tmp');
fs.mkdirSync(os.tmpdir());
let folders = 0;

// ---------------------------------------------------------------- fixtures

const ID = 'loan-001';
const SPEC = `e2e/web/${ID}-title.spec.ts`;
const BASELINE = `${ID}.1.a`;
const OUTCOME = `${ID}.2.a`;

const contract = (kind: StimulusKind, over: Partial<StimulusContract> = {}): StimulusContract => ({
  kind, stimulus_marker: 'mutate-source-record',
  stimulus_action: 'The librarian renames the lent book in the catalogue',
  outcome_item_ids: [OUTCOME],
  discriminating_data: 'A loan that reads the live title would show the renamed book',
  ...over,
});

const makeCase = (kind: StimulusKind | null, over: Partial<StimulusContract> = {}, role?: 'unchanged'): TestCase => ({
  id: ID, title: 'loan title', type: 'api', suite: 'regression', group: 'g', tickets: [], status: 'ready', covers_rules: ['R1'],
  can_fail_rationale: 'the loan may read the live title',
  steps: [
    { kind: 'check', action: 'read the loan', expected: 'it is open', sources: ['POLICY-1'], items: [{ id: BASELINE, kind: 'expectation', text: 'the loan shows the title', source: 'POLICY-1' }] },
    { kind: 'check', action: 'read the loan again', expected: 'it is right', sources: ['POLICY-1'], items: [{ id: OUTCOME, kind: 'expectation', text: 'the loan is right', source: 'POLICY-1', ...(role ? { role } : {}) }] },
  ],
  ...(kind ? { stimulus_contract: contract(kind, { baseline_item_id: BASELINE, ...over }) } : {}),
}) as TestCase;

const BEFORE = [
  '  const first = await request.get(`${API}/loans/1`);',
  `  expect((await first.json()).title, '${BASELINE}').toBe('Dune');`,
];
const AFTER = [
  '  const second = await request.get(`${API}/loans/1`);',
  `  expect((await second.json()).title, '${OUTCOME}').toBe('Dune');`,
];
const step = (...lines: string[]): string[] => ["  await test.step('stimulus: mutate-source-record', async () => {", ...lines.map((l) => `    ${l}`), '  });'];
const RENAME = "await request.patch(`${API}/books/1`, { data: { title: 'Dune Messiah' } });";

const specText = (body: string[], { top = [] as string[], fixtures = '{ page, request }' } = {}): string => [
  `// case: ${ID}`, '// tickets: [none]', '// name: loan title', '// tags: [regression]',
  "import { expect, test } from '@playwright/test';",
  "const API = process.env.API_URL ?? 'http://127.0.0.1:1';",
  ...top,
  `test('${ID}', async (${fixtures}) => {`, ...body, '});', '',
].join('\n');

function workspace(text: string, files: Record<string, string> = {}): string {
  const ws = path.join(base, `ws-${++folders}`);
  for (const [rel, content] of Object.entries({ [SPEC]: text, 'app-facts/testids.json': '{"static":[],"dynamic":[]}', ...files })) {
    fs.mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true });
    fs.writeFileSync(path.join(ws, rel), content);
  }
  return ws;
}
const analyze = (text: string, testCase: TestCase, files?: Record<string, string>) => {
  const ws = workspace(text, files);
  return analyzeStimulus(analyzeSpecFile(path.join(ws, SPEC), ws, collectCaseItems(testCase), testCase.id), testCase);
};
const rules = (text: string, testCase: TestCase, files?: Record<string, string>): string[] => analyze(text, testCase, files).findings.map((f) => f.rule);

/** Baseline check, the stimulus, then the outcome check. */
const around = (...stimulus: string[]): string => specText([...BEFORE, ...stimulus, ...AFTER]);

const automation = (state = 'verified'): AutomationAreaOutput => ({
  kind: 'api', area: 'loans', specs: [{ case_id: ID, spec_path: SPEC, state, evidence: 'passed live', checked_rules: ['R1'] }],
}) as AutomationAreaOutput;

const areaOutput = (stimulus: unknown) => ({
  schema_version: 1, area: 'loans',
  rules: [{ rule_id: 'R1', source: 'POLICY-1', condition: 'a book is renamed', expected: 'the loan keeps its title' }],
  cases: [{ ...makeCase(null), ...(stimulus === undefined ? {} : { stimulus_contract: stimulus }) }],
  clarifications: [],
});
const schemaErrors = (stimulus: unknown): string[] => validateAreaCasesOutput(areaOutput(stimulus)).errors.filter((e) => e.includes('stimulus_contract'));

// ---------------------------------------------------------------- schema

test('schema: a complete contract is valid, and a case without one stays valid', () => {
  assert.deepEqual(validateAreaCasesOutput(areaOutput(undefined)).errors, []);
  for (const kind of ['state-change', 'concurrency', 'filter-combination', 'refusal-receipt'] as const) {
    assert.deepEqual(validateAreaCasesOutput(areaOutput(contract(kind, { baseline_item_id: BASELINE }))).errors, [], kind);
  }
});

test('schema: unknown, inherited and prototype keys never pass', () => {
  assert.match(schemaErrors({ ...contract('state-change'), note: 'x' }).join(), /unknown key "note"/);
  assert.match(schemaErrors(JSON.parse(`{"__proto__":{"a":1},${JSON.stringify(contract('state-change')).slice(1)}`)).join(), /unknown key "__proto__"/);
  assert.match(schemaErrors({ ...contract('state-change'), ['constructor']: 'x' }).join(), /unknown key "constructor"/);
  const { kind: _kind, ...rest } = contract('state-change');
  assert.match(schemaErrors(Object.assign(Object.create({ kind: 'state-change' }), rest)).join(), /must be a plain object/);
  assert.match(schemaErrors({ ...contract('state-change'), 'a‮b': 1 }).join(), /unknown key "a\?b"/, 'the message holds no bidi character');
  for (const value of [null, 'state-change', [], 7]) assert.ok(schemaErrors(value).length > 0, JSON.stringify(value));
});

test('schema: kind, marker and item ids are checked against the case', () => {
  const bad = (over: Record<string, unknown>): string => schemaErrors({ ...contract('state-change'), ...over }).join('\n');
  assert.match(bad({ kind: 'toString' }), /kind must be one of/);
  for (const marker of ['', 'a', 'Rename', '1-x', 'a_b', 'a b', "x'", 'a'.repeat(65), 'ab\n', 7]) assert.match(bad({ stimulus_marker: marker }), /kebab-case/, String(marker));
  assert.equal(bad({ stimulus_marker: 'a'.repeat(64) }), '');
  assert.match(bad({ outcome_item_ids: [] }), /non-empty array/);
  assert.match(bad({ outcome_item_ids: OUTCOME }), /non-empty array/);
  assert.match(bad({ outcome_item_ids: [OUTCOME, OUTCOME] }), /duplicates/);
  assert.match(bad({ outcome_item_ids: ['loan-002.1.a'] }), /no check item of this case/);
  assert.match(bad({ baseline_item_id: 'loan-002.1.a' }), /no check item of this case/);
  assert.match(bad({ baseline_item_id: OUTCOME }), /must not be one of outcome_item_ids/);
  assert.match(bad({ baseline_item_id: undefined }), /must be a check item id/);
  const withSetup = areaOutput(contract('state-change', { outcome_item_ids: [BASELINE] }));
  withSetup.cases[0].steps[0].items[0].kind = 'setup';
  assert.match(validateAreaCasesOutput(withSetup).errors.join(), /not a kind:"expectation" item/);
});

test('schema: the action and the data must say something, in visible characters', () => {
  for (const key of ['stimulus_action', 'discriminating_data']) {
    const bad = (text: unknown): string => schemaErrors({ ...contract('state-change'), [key]: text }).join('\n');
    for (const text of [undefined, '', '  ', 7]) assert.match(bad(text), /is required/);
    assert.match(bad('rename'), /shorter than 15/);
    for (const text of ['works as expected by design', 'aaaaaaaaaaaaaaaaaaaaaa', 'the check reads the same value']) assert.match(bad(text), /says nothing concrete/, text);
    for (const hidden of ['​', '‮', '\u0000', '\u0007', '\n', ' ']) {
      assert.match(bad(`The librarian renames${hidden} the lent book`), /control, bidi or zero-width/, JSON.stringify(hidden));
    }
    assert.match(bad(`The librarian renames ${'book '.repeat(80)}`), /at most 300/);
  }
});

// ---------------------------------------------------------------- the five blind specs

const SEARCH = (query: string): string[] => [
  '  let found: Array<{ id: number }> = [];',
  ...step(`found = await (await request.get(\`\${API}/books${query}\`)).json();`),
  `  expect(found.map((b) => b.id), '${OUTCOME}').toEqual([2]);`,
];

const BLIND: Array<{ name: string; text: string; testCase: TestCase; rule: string }> = [
  {
    name: 'the source value is never changed',
    text: around(...step('await request.get(`${API}/books/1`);')),
    testCase: makeCase('state-change'), rule: 'stimulus-no-event',
  },
  {
    name: 'the same value is read twice',
    text: specText([...BEFORE, ...AFTER]),
    testCase: makeCase('state-change'), rule: 'missing-stimulus',
  },
  {
    name: 'a mode is set and nothing is sent',
    text: around(...step("await setPrinterMode('offline');")),
    testCase: makeCase('refusal-receipt', {}, 'unchanged'), rule: 'stimulus-no-event',
  },
  {
    name: 'one click instead of a double submission',
    text: around(...step("await page.getByRole('button', { name: 'Lend' }).click();")),
    testCase: makeCase('concurrency'), rule: 'stimulus-not-concurrent',
  },
  {
    name: 'one filter instead of a combination',
    text: specText([...BEFORE, ...SEARCH('?genre=scifi')]),
    testCase: makeCase('filter-combination'), rule: 'stimulus-single-filter',
  },
];

for (const { name, text, testCase, rule } of BLIND) {
  test(`blind spec is refused: ${name}`, () => {
    assert.ok(rules(text, testCase).includes(rule), rules(text, testCase).join());
    // The gate, `spec_lint` and the finding agree.
    const ws = workspace(text);
    const gate = checkAutomationAreaGate(automation(), [testCase], ws);
    assert.equal(gate.ok, false);
    assert.equal(gate.errors.filter((e) => e.startsWith(`error:${rule} ${SPEC}:`)).length, 1, gate.errors.join('\n'));
    assert.equal(gate.errors.filter((e) => e.includes(rule)).length, 1, 'said once');
    assert.ok(!fs.existsSync(path.join(ws, 'work/mapping/api-loans.json')));
    const lint = lintSpecFile(ws, SPEC, [testCase], new Set([ID]));
    assert.ok(lint.problems.some((p) => p.rule === rule), JSON.stringify(lint.problems));
  });
}

test('refusal-receipt accepts a refused GET request (e.g. 401/403 on read endpoints) while still refusing mock-only steps', () => {
  const refusedGet = specText([
    ...BEFORE,
    "  let res: { status: () => number } | undefined;",
    ...step("res = await request.get(`${API}/books/private`);", `expect(res.status(), '${OUTCOME}').toBe(403);`),
  ]);
  assert.deepEqual(rules(refusedGet, makeCase('refusal-receipt', {}, 'unchanged')), []);
  const refusedGetAfter = specText([
    ...BEFORE,
    "  let status = 0;",
    ...step("status = (await request.get(`${API}/books/private`)).status();"),
    `  expect(status, '${OUTCOME}').toBe(401);`,
  ]);
  assert.deepEqual(rules(refusedGetAfter, makeCase('refusal-receipt', {}, 'unchanged')), []);
});

test('blind spec is refused: no filter at all', () => {
  assert.deepEqual(rules(specText([...BEFORE, ...SEARCH('')]), makeCase('filter-combination')), ['stimulus-single-filter']);
});

test('a contract is optional: without one the spec is judged as before', () => {
  assert.deepEqual(rules(specText([...BEFORE, ...AFTER]), makeCase(null)), []);
});

// ---------------------------------------------------------------- good specs of every kind

test('state-change: requests, user actions and helpers count as the event', () => {
  const good = [
    step(RENAME),
    ['  // stimulus: mutate-source-record', `  ${RENAME}`],
    ['  // stimulus: mutate-source-record', '  {', `    ${RENAME}`, '  }'],
    ['  // stimulus: mutate-source-record', ...step(RENAME)],
    step("await apiCall('PATCH', '/books/1', { body: { title: 'x' } });"),
    step("await fetch(`${API}/books/1`, { method: 'PUT', body: '{}' });"),
    step('const res = await request.patch(`${API}/books/1`);', 'expect(res.status()).toBe(200);'),
    step("await page.getByLabel('Title').fill('Dune Messiah');", "await page.getByRole('button', { name: 'Save' }).click();"),
    step("await catalogue.updateTitle(1, 'x');"),
    step("await withPrinterMode('offline', async () => {", `  ${RENAME}`, '});'),
    step("await setPrinterMode('offline');", RENAME),
  ];
  for (const lines of good) assert.deepEqual(rules(around(...lines), makeCase('state-change')), [], lines.join('\n'));
  assert.deepEqual(rules(specText([...BEFORE, ...step('await rename();'), ...AFTER], { top: [`async function rename() { ${RENAME.replace('request.', 'client.')} }`] }), makeCase('state-change')), []);
  assert.deepEqual(rules(specText([...BEFORE, ...step('await rename(request);'), ...AFTER], { top: ["import { rename } from './desk.ts';"] }), makeCase('state-change'),
    { 'e2e/web/desk.ts': "export const rename = async (request) => { await request.patch('/books/1', { data: {} }); };\n" }), []);
});

test('state-change: a page object is judged by what its methods do', () => {
  const desk = (body: string, ...more: string[]): Record<string, string> => ({ 'e2e/web/desk.ts': [
    "import { expect } from '@playwright/test';", 'export class Desk {', '  constructor(page) { this.page = page; }', `  async lendBook(name) { ${body} }`, ...more, '}', '',
  ].join('\n') });
  const text = (...after: string[]): string => specText([...BEFORE, '  const desk = new Desk(page);', ...step("await desk.lendBook('Dune');"), ...after], { top: ["import { Desk } from './desk.ts';"] });
  const c = makeCase('state-change');
  assert.deepEqual(rules(text(...AFTER), c, desk('await this.page.getByRole("button", { name }).click();')), []);
  assert.deepEqual(rules(text(...AFTER), c, desk('await this.page.reload();')), ['stimulus-no-event']);
  const seen = `  async seesLoan() { await expect(this.page.getByRole('status'), '${OUTCOME}').toHaveText('Lent'); }`;
  assert.deepEqual(rules(text('  await desk.seesLoan();'), c, desk('await this.page.getByText(name).click();', seen)), []);
});

test('state-change: what only looks like an event is none', () => {
  const none = [
    step(),
    step("await setPrinterMode('offline');"),
    step("await withPrinterMode('offline', async () => {});"),
    step('await mockPrinter.setOutage(true);'),
    step("await request.post(`${API}/__mock/printer/mode`, { data: { mode: 'offline' } });"),
    step('await request.get(`${API}/books/1`);', 'await page.reload();'),
    step("await page.getByRole('button', { name: 'Save' }).click({ trial: true });"),
    step("page.on('dialog', async (dialog) => { await request.post(`${API}/books`); });"),
    step("await page.route('**/books', async (route) => { await page.getByText('Save').click(); });"),
    step('const seen = new Map();', "seen.set('a', 1);", "seen.delete('a');", 'new Array(3).fill(0);'),
    step('await page.setViewportSize({ width: 1, height: 1 });', 'page.setDefaultTimeout(5);'),
    step("expect(['POST']).toContain('POST');"),
    // Never awaited, and never surely run.
    step('request.patch(`${API}/books/1`);'),
    step('void request.patch(`${API}/books/1`);'),
    step('if (process.env.CI) await request.patch(`${API}/books/1`);'),
    step('[1].forEach(async () => { await request.patch(`${API}/books/1`); });'),
  ];
  for (const lines of none) assert.ok(rules(around(...lines), makeCase('state-change')).includes('stimulus-no-event'), lines.join('\n'));
  // A helper is judged by its body, not by its name.
  assert.deepEqual(rules(specText([...BEFORE, ...step('await updateTitle(request);'), ...AFTER], { top: ['async function updateTitle(client) { await client.get(API); }'] }), makeCase('state-change')), ['stimulus-no-event']);
});

test('state-change: an event that never happens is none, wherever it is hidden', () => {
  const c = makeCase('state-change');
  const plain = RENAME.replace('await ', '');
  const none: Array<{ lines: string[]; top?: string[] }> = [
    { lines: step(`while (false) { ${RENAME} }`) },
    { lines: step(`for (const _ of []) { ${RENAME} }`) },
    { lines: step(`for (let i = 0; i < 0; i++) { ${RENAME} }`) },
    { lines: step(`for (let i = 0, j = 0; i < 2; j++) { ${RENAME} }`) },
    { lines: step(`for (const key in {}) { ${RENAME} }`) },
    { lines: step(`if (false) { ${RENAME} }`) },
    { lines: step('return;', RENAME) },
    { lines: step(`false && (${RENAME.slice(0, -1)});`) },
    { lines: step(`await Promise.all([].map(async () => { ${RENAME} }));`) },
    { lines: step(`const later = async () => { ${RENAME} };`) },
    { lines: step(`page.on('dialog', async () => { ${RENAME} });`) },
    { lines: step("await page.getByRole('button', { name: 'Save' }).click({ trial: true as boolean });") },
    { lines: step("await page.getByRole('button', { name: 'Save' }).click({ trial: (true) });") },
    { lines: step("await noop('POST', '/x');"), top: ['const noop = async (method, path) => {};'] },
    { lines: step("await noop('POST', '/x');"), top: ['async function noop(method, path) { return { method, path }; }'] },
    { lines: step('await rename(request);'), top: [`async function rename(request) { if (false) { ${RENAME} } }`] },
    { lines: step('await rename(request);'), top: [`async function rename(request) { return; ${RENAME} }`] },
    { lines: step('await rename(request);'), top: [`async function rename(request) { while (false) { ${RENAME} } }`] },
    { lines: step('await rename(request);'), top: [`async function rename(request) { void ${plain} }`] },
    { lines: step(`await withPrinterMode('offline', async () => { ${RENAME} });`), top: ['async function withPrinterMode(mode, run) { return mode; }'] },
    { lines: step(`await withPrinterMode('offline', async () => { ${RENAME} });`), top: ['async function withPrinterMode(mode, run) { if (false) await run(); }'] },
  ];
  for (const { lines, top = [] } of none) assert.deepEqual(rules(specText([...BEFORE, ...lines, ...AFTER], { top }), c), ['stimulus-no-event'], [...top, ...lines].join('\n'));

  const events: Array<{ lines: string[]; top?: string[] }> = [
    { lines: step(`for (const _ of [1]) { ${RENAME} }`) },
    { lines: step(`for (let i = 0; i < 2; i++) { ${RENAME} }`) },
    { lines: step("await page.getByRole('button', { name: 'Save' }).click({ trial: false });") },
    { lines: step("await apiCall('patch', '/books/1', { title: 'x' });") },
    { lines: step("await send('patch', '/books/1');"), top: ['async function send(method, path) { return fetch(API + path, { method }); }'] },
    { lines: step(`await withPrinterMode('offline', async () => { ${RENAME} });`), top: ['async function withPrinterMode(mode, run) { try { return await run(); } finally { await fetch(API); } }'] },
  ];
  for (const { lines, top = [] } of events) assert.deepEqual(rules(specText([...BEFORE, ...lines, ...AFTER], { top }), c), [], [...top, ...lines].join('\n'));
});

test('the stimulus itself is a statement that runs', () => {
  const c = makeCase('state-change');
  const marked = '  // stimulus: mutate-source-record';
  for (const lines of [
    [marked, `  async function rename() { ${RENAME} }`],
    [marked, `  class Desk { async rename() { ${RENAME} } }`],
    ['  while (false) {', ...step(RENAME), '  }'],
    ['  for (const _ of []) {', ...step(RENAME), '  }'],
    ['  for (let i = 0; i < 0; i++) {', ...step(RENAME), '  }'],
    ["  page.on('dialog', async () => {", ...step(RENAME), '  });'],
    ['  [1].forEach(async () => {', ...step(RENAME), '  });'],
    ["  test.step('outer', async () => {", ...step(RENAME), '  });'],
    ['  return;', ...step(RENAME)],
  ]) {
    const found = rules(around(...lines), c);
    assert.ok(found.includes('stimulus-not-executed'), `${lines.join('\n')}\n${found.join()}`);
  }
  assert.deepEqual(rules(around("  await test.step('outer', async () => {", ...step(RENAME), '  });'), c), []);
});

test('the stimulus is marked once, awaited, and stands in the test', () => {
  const c = makeCase('state-change');
  assert.deepEqual(rules(around(...step(RENAME), ...step(RENAME)), c), ['duplicate-stimulus']);
  assert.deepEqual(rules(around('  // stimulus: mutate-source-record', `  ${RENAME}`, ...step(RENAME)), c), ['duplicate-stimulus']);
  const other = analyze(around(...step(RENAME).map((l) => l.replace('mutate-source-record', 'other-event'))), c).findings;
  assert.deepEqual(other.map((f) => f.rule), ['missing-stimulus']);
  assert.match(other[0].message, /the spec marks other-event/);
  assert.deepEqual(rules(around('  // stimulus: mutate-source-record', '', `  ${RENAME}`), c), ['missing-stimulus'], 'a blank line leaves the comment alone');
  assert.deepEqual(rules(around(`  const note = '// stimulus: mutate-source-record'; ${RENAME}`), c), ['missing-stimulus'], 'text is no marker');
  assert.deepEqual(rules(around(...step(RENAME).map((l) => l.replace('await test.step', 'test.step'))), c), ['stimulus-not-executed']);
  assert.deepEqual(rules(around('  if (process.env.CI) {', ...step(RENAME), '  }'), c), ['stimulus-not-executed']);
  assert.deepEqual(rules(specText([...BEFORE, ...AFTER], { top: ['test.beforeEach(async ({ request }) => {', ...step(RENAME), '});'] }), c), ['stimulus-not-executed']);
  assert.deepEqual(rules(specText([...BEFORE, '  await act();', ...AFTER], { top: ['const act = async () => {', ...step(RENAME), '};'] }), c), ['stimulus-not-executed']);
});

test('order: the baseline stands before the stimulus and every outcome after it, in the same test', () => {
  const c = makeCase('state-change');
  assert.deepEqual(rules(specText([...BEFORE, ...AFTER, ...step(RENAME)]), c), ['stimulus-order']);
  assert.deepEqual(rules(specText([...step(RENAME), ...BEFORE, ...AFTER]), c), ['stimulus-order']);
  assert.deepEqual(rules(specText([...BEFORE, ...step(RENAME, ...AFTER)]), c), ['stimulus-order'], 'an outcome inside the step would be deleted with it');
  const elsewhere = `${specText([...BEFORE, ...step(RENAME)])}test('other', async ({ request }) => {\n${AFTER.join('\n')}\n});\n`;
  assert.deepEqual(rules(elsewhere, c), ['stimulus-order']);
  const early = analyze(specText([...BEFORE, `  expect(1 + first.status(), '${OUTCOME}').toBe(201);`, ...step(RENAME), ...AFTER]), c).findings;
  assert.deepEqual(early.map((f) => [f.rule, f.item_id]), [['stimulus-order', OUTCOME]], 'one early check is enough');

  // A helper's assertion runs where the helper is called.
  const helper = ['async function check(request, id) {', "  expect((await (await request.get(API)).json()).title, id).toBe('Dune');", '}'];
  const call = (id: string): string => `  await check(request, '${id}');`;
  assert.deepEqual(rules(specText([call(BASELINE), ...step(RENAME), call(OUTCOME)], { top: helper }), c), []);
  assert.deepEqual(rules(specText([call(BASELINE), call(OUTCOME), ...step(RENAME)], { top: helper }), c), ['stimulus-order']);
  assert.deepEqual(rules(specText([...step(RENAME), ...AFTER], { top: ['test.beforeEach(async ({ request }) => {', ...BEFORE, '});'] }), c), [], 'a baseline in beforeEach');
});

test('concurrency: the actions are in flight together', () => {
  const c = makeCase('concurrency');
  const lend = 'request.post(`${API}/loans`, { data: { book: 1 } })';
  const good = [
    [`await Promise.all([${lend}, ${lend}]);`],
    [`const all = await Promise.allSettled([${lend}, ${lend}]);`, 'expect(all).toHaveLength(2);'],
    [`await Promise.all(Array.from({ length: 3 }, () => ${lend}));`],
    [`await Promise.all([1, 2].map(async (n) => { await ${lend}; }));`],
    [`const one = ${lend};`, `const two = ${lend};`, 'await one;', 'await two;'],
    ['const sent = [];', `for (let i = 0; i < 2; i++) sent.push(${lend});`, 'await Promise.all(sent);'],
    ["await page.getByRole('button', { name: 'Lend' }).dblclick();"],
    ["const lend = page.getByRole('button', { name: 'Lend' });", 'await Promise.all([lend.click(), lend.click()]);'],
    ["await page.evaluate(() => { document.querySelector('button').click(); document.querySelector('button').click(); });"],
  ];
  for (const lines of good) assert.deepEqual(rules(around(...step(...lines)), c), [], lines.join('\n'));
  const bad = [
    [`await ${lend};`, `await ${lend};`],
    [`await Promise.all([await ${lend}, await ${lend}]);`],
    ["await Promise.all([page.waitForResponse('**/loans'), page.getByText('Lend').click()]);"],
    [`await Promise.all(Array.from({ length: 1 }, () => ${lend}));`],
    [`const one = ${lend};`, 'await one;', `const two = ${lend};`, 'await two;'],
    ['const sent = [];', `for (let i = 0; i < 1; i++) sent.push(${lend});`, 'await Promise.all(sent);'],
  ];
  for (const lines of bad) assert.deepEqual(rules(around(...step(...lines)), c), ['stimulus-not-concurrent'], lines.join('\n'));
  assert.deepEqual(rules(specText([...BEFORE, ...step(`const [one] = await Promise.all([${lend}, ${lend}]);`, `expect(one.status(), '${OUTCOME}').toBe(201);`)]), c), [], 'the answer may be read inside the step');
});

test('concurrency: only requests that are really sent and awaited count', () => {
  const lend = 'request.post(`${API}/loans`, { data: { book: 1 } })';
  const both = `await Promise.all([${lend}, ${lend}]);`;
  for (const { lines, top = [] } of [
    { lines: [`if (false) { ${both} }`] },
    { lines: [`while (false) { ${both} }`] },
    { lines: ["const twice = () => page.getByRole('button', { name: 'Lend' }).dblclick();"] },
    { lines: [`const twice = async () => { ${both} };`] },
    { lines: [`const a = ${lend};`, `const b = ${lend};`, 'void [a, b];'] },
    { lines: [`Boolean(${lend});`, `Boolean(${lend});`] },
    { lines: [`void Promise.all([${lend}, ${lend}]);`] },
    { lines: [`await Promise.all([noop('POST', '/x'), noop('POST', '/x')]);`], top: ['const noop = async (method, path) => {};'] },
  ] as Array<{ lines: string[]; top?: string[] }>) {
    const found = rules(specText([...BEFORE, ...step(...lines), ...AFTER], { top }), makeCase('concurrency'));
    assert.ok(found.length > 0 && found.every((rule) => ['stimulus-not-concurrent', 'stimulus-no-event'].includes(rule)), `${lines.join('\n')}\n${found.join()}`);
  }
  const top = ['async function lend(client) { return client.post(`${API}/loans`); }'];
  assert.deepEqual(rules(specText([...BEFORE, ...step('await Promise.all([lend(request), lend(request)]);'), ...AFTER], { top }), makeCase('concurrency')), []);
});

test('filter-combination: two different filters with values, in one request or on one page', () => {
  const c = makeCase('filter-combination');
  const search = (...lines: string[]): string => around(...step(...lines));
  const good = [
    ['await request.get(`${API}/books?genre=scifi&year=1965`);'],
    ["await request.get(`${API}/books`, { params: { genre: 'scifi', year: 1965 } });"],
    ["const query = new URLSearchParams({ genre: 'scifi' });", "query.set('year', '1965');", 'await request.get(`${API}/books?${query}`);'],
    ["await apiCall('GET', '/books?genre=' + 'scifi' + '&year=' + 1965);"],
    ["await request.post(`${API}/search`, { data: { filters: { genre: 'scifi', year: 1965 } } });"],
    ["await page.goto('/books?genre=scifi&year=1965');"],
    ["await page.getByLabel('Genre').selectOption('scifi');", "await page.getByLabel('Year').fill('1965');", "await page.getByRole('button', { name: 'Apply' }).click();"],
    ["await page.getByLabel('Genre').click();", "await page.getByRole('option', { name: 'Science' }).click();", "await page.getByLabel('Year').fill('1965');"],
  ];
  for (const lines of good) assert.deepEqual(rules(search(...lines), c), [], lines.join('\n'));
  const bad = [
    ['await request.get(`${API}/books?genre=scifi&page=2&sort=year`);'],
    ['await request.get(`${API}/books?genre=scifi&year=`);'],
    ['await request.get(`${API}/books?genre=scifi`);', 'await request.get(`${API}/books?year=1965`);'],
    ["await request.get(`${API}/books`, { params: { genre: 'scifi' }, headers: { accept: 'x' } });"],
    ["await page.getByLabel('Genre').selectOption('scifi');", "await page.getByRole('button', { name: 'Apply' }).click();"],
    ["await page.getByLabel('Genre').click();", "await page.getByRole('option', { name: 'Science' }).click();"],
    ["await page.getByLabel('Year').fill('1964');", "await page.getByLabel('Year').fill('1965');"],
    ["await page.getByLabel('Genre').selectOption('scifi');", "await page.getByLabel('Year').fill('');"],
  ];
  for (const lines of bad) assert.deepEqual(rules(search(...lines), c), ['stimulus-single-filter'], lines.join('\n'));
});

test('filter-combination: one filter written twice stays one filter', () => {
  const c = makeCase('filter-combination');
  for (const lines of [
    ['await request.get(`${API}/books?genre=scifi&GENRE=scifi`);'],
    ['await request.get(`${API}/books?genre=scifi&gen%72e=scifi`);'],
    ["await request.get(`${API}/books`, { params: { genre: 'scifi', Genre: 'scifi' } });"],
    ["await globalThis.fetch(`${API}/books?genre=scifi`, { credentials: 'include', cache: 'no-store' });"],
    ["await fetch(`${API}/books?genre=scifi`, { mode: 'cors', redirect: 'follow', integrity: 'x', keepalive: true, referrer: 'x', referrerPolicy: 'origin' });"],
    ["const year = page.getByLabel('Year');", "await year.fill('1964');", "await page.getByLabel('Year').fill('1965');"],
    ["const year = page.getByLabel('Year');", 'const same = year;', "await year.fill('1964');", "await same.fill('1965');"],
  ]) assert.deepEqual(rules(around(...step(...lines)), c), ['stimulus-single-filter'], lines.join('\n'));
  for (const lines of [
    ["await globalThis.fetch(`${API}/books?genre=scifi&year=1965`, { credentials: 'include' });"],
    ["const year = page.getByLabel('Year');", "await year.fill('1965');", "await page.getByLabel('Genre').selectOption('scifi');"],
    // A key that is no valid escape is still a key.
    ['await request.get(`${API}/books?genre=scifi&100%=1965`);'],
  ]) assert.deepEqual(rules(around(...step(...lines)), c), [], lines.join('\n'));
});

test('refusal-receipt: the event is sent and the test shows that it arrived', () => {
  const c = makeCase('refusal-receipt', {}, 'unchanged');
  const lend = 'await request.post(`${API}/loans`, { data: { book: 1 } })';
  const click = "await page.getByRole('button', { name: 'Lend' }).click();";
  const good: string[][] = [
    step(`const res = ${lend};`, 'expect(res.status()).toBe(409);'),
    step(`expect((${lend}).status()).toBe(409);`),
    step(`const res = ${lend};`, 'const body = await res.json();', "expect(body.error).toBe('already lent');"),
    ['  let res;', ...step(`res = ${lend};`), '  expect(res.ok()).toBe(false);'],
    step("await Promise.all([page.waitForResponse('**/loans'), page.getByRole('button', { name: 'Lend' }).click()]);"),
    step("const answer = page.waitForResponse('**/loans');", click, 'await answer;'),
    ['  const sent = [];', "  page.on('request', (r) => sent.push(r.url()));", ...step(click), '  expect(sent).toHaveLength(1);'],
  ];
  for (const lines of good) assert.deepEqual(rules(around(...lines), c), [], lines.join('\n'));
  // An answer is a receipt whatever the item is about; "still open" on the screen is none.
  const own = (...lines: string[]): string[] => rules(specText([...BEFORE, ...lines]), c);
  assert.deepEqual(own(...step(`const res = ${lend};`, `expect(res.status(), '${OUTCOME}').toBe(409);`)), []);
  assert.deepEqual(own(...step(click), `  await expect(page.getByRole('status'), '${OUTCOME}').toHaveText('Open');`), ['stimulus-no-receipt']);
  // What the page shows is a receipt when it is a declared outcome that is not "nothing changed".
  const shows = (...lines: string[]): string[] => rules(specText([...BEFORE, ...lines]), makeCase('refusal-receipt'));
  assert.deepEqual(shows(...step(click), `  await expect(page.getByRole('alert'), '${OUTCOME}').toHaveText('Already lent');`), []);
  assert.deepEqual(shows(...step(click, `await expect(page.getByRole('alert'), '${OUTCOME}').toBeVisible();`)), []);
  assert.deepEqual(rules(around(...step(click), "  await expect(page.getByRole('alert')).toHaveText('Already lent');"), makeCase('refusal-receipt')), ['stimulus-no-receipt'], 'no item id');
  const bad: string[][] = [
    step(`${lend};`),
    step(click),
    step(`const res = ${lend};`, 'expect(res).toBeDefined();'),
    ['  let res;', ...step(`res = ${lend};`), '  const again = await request.get(`${API}/loans/${res.id}`);', '  expect(again.status()).toBe(200);'],
    step(click, "page.waitForResponse('**/loans');"),
    [...step(click), "  await expect(page.getByRole('alert')).toBeHidden();"],
    [...step(click), '  await page.reload();', "  await expect(page.getByRole('heading')).toBeVisible();"],
    ["  await expect(page.getByRole('status')).toHaveText('Open');", ...step(click), "  await expect(page.getByRole('status')).toHaveText('Open');"],
    step("await page.getByLabel('Copies').fill('-1');", "await expect(page.getByLabel('Copies')).toHaveValue('-1');"),
    ['  const sent = [];', "  page.on('request', (r) => sent.push(r.url()));", ...step(click), '  expect(sent).toHaveLength(0);'],
  ];
  for (const lines of bad) assert.deepEqual(rules(around(...lines), c), ['stimulus-no-receipt'], lines.join('\n'));
});

test('refusal-receipt: a check that is always true is no receipt', () => {
  const lend = 'await request.post(`${API}/loans`, { data: { book: 1 } })';
  const click = "await page.getByRole('button', { name: 'Lend' }).click();";
  const answer = (...lines: string[]): string[] => step(`const res = ${lend};`, ...lines);
  const sent = (matcher: string): string[] => ['  const sent = [];', "  page.on('request', (r) => sent.push(r.url()));", ...step(click), `  expect(sent).${matcher};`];
  const visible = (locator: string): string => `  await expect(${locator}, '${OUTCOME}').toBeVisible();`;
  const bad: string[][] = [
    ...['toHaveLength(0 as any)', 'toHaveLength((0))', 'toEqual([] as any)', 'toEqual(([]))'].map(sent),
    answer('expect(res).not.toBe(undefined);'),
    answer('expect(res.status()).not.toBe(undefined);'),
    answer('expect(res.status()).not.toBe(500);'),
    answer("expect(res).toHaveProperty('status');"),
    answer('expect(res.status()).toBeGreaterThan(-1);'),
    answer('expect(res.status()).toEqual(expect.anything());'),
    answer('expect(409 || res.status()).toBe(409);'),
    answer('expect(409 ?? res.status()).toBe(409);'),
    answer('if (false) expect(res.status()).toBe(409);'),
    answer('for (const _ of []) expect(res.status()).toBe(409);'),
    // The page says nothing about a request the test sent past it.
    [...step(`${lend};`), visible("page.getByRole('heading')")],
    // The test reads back what it typed itself.
    step("const field = page.getByLabel('Copies');", "await field.fill('-1');", `await expect(page.getByLabel('Copies'), '${OUTCOME}').toHaveValue('-1');`),
    ["  const field = page.getByLabel('Copies');", ...step("await page.getByLabel('Copies').fill('-1');"), `  await expect(field, '${OUTCOME}').toHaveValue('-1');`],
    // An unlabelled heading.
    [...step(click), "  await expect(page.getByRole('heading')).toBeVisible();"],
    // A wait that was over before the event, or that begins after it.
    ["  const loaded = await page.waitForResponse('**/loans');", ...step(click), '  expect(loaded.status()).toBe(200);'],
    ["  const loaded = page.waitForResponse('**/loans');", '  await loaded;', ...step(click)],
    [...step(click), "  await page.waitForResponse('**/loans');"],
  ];
  // The outcome stays asserted, so that only the receipt can be missing.
  const outcome = AFTER.map((line) => line.replace('second', 'last').replace('second', 'last'));
  for (const lines of bad) assert.deepEqual(rules(specText([...BEFORE, ...lines, ...outcome]), makeCase('refusal-receipt')), ['stimulus-no-receipt'], lines.join('\n'));
  const good: string[][] = [
    sent('toHaveLength(1 as number)'),
    answer('expect((res).status() as number).toBe(409);'),
    answer('expect(res.status()).toBeGreaterThanOrEqual(400);'),
    ["  const answer = page.waitForResponse('**/loans');", ...step(click), '  expect((await answer).status()).toBe(409);'],
    [...step(click), visible("page.getByRole('alert')")],
  ];
  for (const lines of good) assert.deepEqual(rules(specText([...BEFORE, ...lines, ...outcome]), makeCase('refusal-receipt')), [], lines.join('\n'));
});

test('a value that leaves the stimulus is refused for the kinds that are deleted', () => {
  const c = makeCase('state-change');
  const use = '  expect(saved.status()).toBe(200);';
  for (const lines of [
    ["  const saved = await test.step('stimulus: mutate-source-record', async () => {", `    return ${RENAME}`, '  });', use],
    ['  // stimulus: mutate-source-record', '  const saved = await request.patch(`${API}/books/1`);', use],
    ['  let saved;', ...step('saved = await request.patch(`${API}/books/1`);'), use],
    ['  let saved = undefined;', ...step('saved = await request.patch(`${API}/books/1`);'), use],
    // A starting value keeps the shortened spec running, and makes it fail for the wrong reason.
    ['  let saved = 0;', ...step('saved = (await request.patch(`${API}/books/1`)).status();'), '  expect(saved).toBe(200);'],
    ["  let saved = '';", ...step(RENAME, "saved = 'Dune Messiah';"), "  expect(saved).toBe('Dune Messiah');"],
    ['  const saved = { res: null };', ...step(`saved.res = ${RENAME}`), '  expect(saved.res.status()).toBe(200);'],
    ['  const saved = {};', ...step(`saved['res'] = ${RENAME}`), "  expect(saved['res'].status()).toBe(200);"],
    ['  const saved = [];', ...step(`saved.push(${RENAME.slice(0, -1)});`), '  expect(saved).toHaveLength(1);'],
    ['  const saved = new Map();', ...step(`saved.set('a', ${RENAME.slice(0, -1)});`), "  expect(saved.get('a').status()).toBe(200);"],
    ['  const saved = new Set();', ...step(RENAME, 'saved.add(1);'), '  expect(saved.size).toBe(1);'],
    ['  const saved = {};', ...step(`Object.assign(saved, { res: ${RENAME.slice(0, -1)} });`), '  expect(saved.res.status()).toBe(200);'],
    ["  let saved = '';", ...step(`const res = ${RENAME}`, '({ title: saved } = await res.json());'), "  expect(saved).toBe('Dune Messiah');"],
    ["  let saved = '';", ...step(`const res = ${RENAME}`, '[saved] = await res.json();'), "  expect(saved).toBe('Dune Messiah');"],
    ['  let saved = 0;', ...step(RENAME, 'saved++;'), '  expect(saved).toBe(1);'],
    ['  const saved = globalThis as any;', ...step(`saved.res = ${RENAME}`), '  expect(saved.res.status()).toBe(200);'],
    ['  const saved: number[] = [];', '  const same = saved;', ...step(RENAME, 'same.push(1);'), '  expect(saved).toHaveLength(1);'],
  ]) {
    const { findings } = analyze(around(...lines), c);
    assert.deepEqual(findings.map((f) => f.rule), ['stimulus-returns-value'], lines.join('\n'));
    assert.ok(findings[0].message.startsWith(RETURN_VALUE_MESSAGE));
    assert.match(findings[0].message, /"saved"/);
  }
  // Written in the step and read only there, or never: nothing leaves.
  assert.deepEqual(rules(around('  let saved = 0;', ...step('saved = (await request.patch(`${API}/books/1`)).status();', 'expect(saved).toBe(200);')), c), []);
  assert.deepEqual(rules(around(...step('const seen = [];', `seen.push(${RENAME.slice(0, -1)});`, 'expect(seen).toHaveLength(1);')), c), []);
  // A search has no other place for its answer; a value that is no answer still may not leave.
  const search = (assigned: string): string => specText([...BEFORE, ...SEARCH('?genre=scifi&year=1969')]).replace('found = await', assigned);
  assert.deepEqual(rules(search('found = await'), makeCase('filter-combination')), []);
  assert.deepEqual(rules(search('found = [{ id: 2 }]; await'), makeCase('filter-combination')), ['stimulus-returns-value']);
});

// ---------------------------------------------------------------- which cases need a contract

const RULE: AtomicRule = { rule_id: 'R1', source: 'POLICY-1', condition: 'a member opens the desk', expected: 'the loans are listed' };

test('obligation: general wording in English and Turkish asks for a contract', () => {
  const kinds = (text: string): string[] => stimulusCues(text).map((c) => c.kinds[0]);
  for (const text of [
    'The loan keeps its title after the book is renamed.', 'After the title is updated, the old loan is unchanged.', 'Later changes to the book do not alter the loan.',
    'Kitap güncellendikten sonra ödünç kaydı aynı kalır.', 'Sonraki değişiklikler kaydı etkilemez.',
  ]) assert.ok(kinds(text).includes('state-change'), text);
  for (const text of ['Two concurrent requests lend the copy once.', 'A double submission creates one loan.', 'Aynı anda gönderilen iki istek tek kayıt açar.', 'Eşzamanlı istekler tek kayıt açar.']) assert.deepEqual(kinds(text), ['concurrency'], text);
  for (const text of ['Filters can be combined.', 'Multiple filters narrow the list.', 'Birden fazla filtre birlikte uygulanır.']) assert.deepEqual(kinds(text), ['filter-combination'], text);
  for (const text of ['An unknown field is ignored.', 'A repeated return has no effect.', 'Bilinmeyen alan yok sayılır.']) assert.deepEqual(kinds(text), ['refusal-receipt'], text);
  for (const text of [
    'Case is ignored when titles are compared.', 'Leading spaces are ignored.', 'Büyük/küçük harf farkı dikkate alınmaz.', 'A member sees the open loans.',
    'The status is shown.', 'At most five concurrent loans are allowed.', 'A filter narrows the list.',
  ]) assert.deepEqual(kinds(text), [], text);
});

test('obligation: ready cases of a state transition or a cued rule need a fitting contract', () => {
  const cued: AtomicRule = { ...RULE, condition: 'the title is changed after the loan', expected: 'the loan keeps its title after the title is changed' };
  assert.deepEqual(stimulusContractObligations([makeCase(null)], [RULE]), []);
  assert.match(stimulusContractObligations([makeCase(null)], [{ ...RULE, rule_kind: 'state_transition' }]).join(), /loan-001: needs a stimulus_contract, because rule R1 is a state_transition/);
  assert.match(stimulusContractObligations([makeCase(null)], [cued]).join(), /declares a state change \(kind state-change\)/);
  assert.deepEqual(stimulusContractObligations([makeCase('state-change')], [cued]), []);
  assert.match(stimulusContractObligations([makeCase('concurrency')], [cued]).join(), /kind "concurrency" does not fit/);
  assert.deepEqual(stimulusContractObligations([makeCase('refusal-receipt')], [{ ...cued, rule_kind: 'state_transition' }]), [], 'any kind fits a transition');
  assert.deepEqual(stimulusContractObligations([{ ...makeCase(null), status: 'blocked' }], [cued]), []);
  // The waiver is about the typed design of the rule, not about the event its text speaks of.
  const waived: AtomicRule = { ...cued, rule_kind: 'plain', design_exempt: { reason: 'the title is display text only' } };
  assert.match(stimulusContractObligations([makeCase(null)], [waived]).join(), /declares a state change \(kind state-change\)/);
  assert.deepEqual(stimulusContractObligations([makeCase('state-change')], [waived]), []);
  const byStep = makeCase(null);
  byStep.steps[1].action = 'send two requests concurrently';
  assert.match(stimulusContractObligations([byStep], [RULE]).join(), /concurrent submissions/);
});

const enforced = (enforce: boolean): TargetProfile => {
  const profile = loadBuiltinTokenMartProfile();
  return { ...profile, test_design: { ...profile.test_design, enforce } };
};

test('profile: the obligation and the prompt lines exist only when test design is enforced', () => {
  const output = { ...areaOutput(undefined), schema_version: 1, rules: [{ ...RULE, condition: 'the title is changed', expected: 'the loan keeps its title after the title is changed' }] };
  assert.doesNotMatch(checkAreaCasesGate(output, [], [], new Set(), { profile: enforced(false) }).errors.join('\n'), /needs a stimulus_contract/);
  assert.deepEqual(analystGapLines(enforced(false)), ['']);
  assert.match(analystGapLines(enforced(true)).join('\n'), /stimulus_contract:\{"kind":"state-change\|concurrency/);

  const role = loadRolesManifest().roles['automation-api'];
  const prompt = (enforce: boolean, c: TestCase): string => buildAutomationPrompt(role, 'api', 'loans', [c], 'out.json', [], {}, enforced(enforce));
  assert.match(prompt(true, makeCase('state-change')), /await test\.step\('stimulus: <stimulus_marker>'/);
  assert.doesNotMatch(prompt(true, makeCase(null)), /stimulus/);
  assert.doesNotMatch(prompt(false, makeCase('state-change')), /Stimulus contract/);
});

// ---------------------------------------------------------------- deletion

test('the shortened spec keeps every line number and every assertion', () => {
  for (const lines of [step('// two', '// lines', RENAME), ['  // stimulus: mutate-source-record', '  {', `    ${RENAME}`, '  }']]) {
    const text = around(...lines);
    const { span, findings } = analyze(text, makeCase('state-change'));
    assert.deepEqual(findings, []);
    const deleted = buildStimulusDeletedSpec(text, span!);
    assert.ok(deleted.includes("await test.step('stimulus-deleted: mutate-source-record', async () => { /* stimulus deleted by verification gate */ });"));
    assert.ok(!deleted.includes('patch'));
    const [a, b] = [text.split('\n'), deleted.split('\n')];
    assert.equal(b.length, a.length);
    for (const [i, line] of a.entries()) if (line.includes('expect(')) assert.equal(b[i], line);
    assert.deepEqual(ts.transpileModule(deleted, { reportDiagnostics: true }).diagnostics, []);
  }
  const alias = around(...step(RENAME)).replace('{ expect, test }', '{ expect, test as desk }').replaceAll('test.step', 'desk.step').replace("test('loan", "desk('loan");
  assert.match(buildStimulusDeletedSpec(alias, analyze(alias, makeCase('state-change')).span!), /await desk\.step\('stimulus-deleted: /);
  const span = analyze(around(...step(RENAME)), makeCase('state-change')).span!;
  assert.throws(() => buildStimulusDeletedSpec('short', span), /outside the spec/);
  assert.throws(() => buildStimulusDeletedSpec(around(...step(RENAME)), { ...span, marker: "x'); evil('" }), /malformed/);
});

test('a run counts as sensitive only when an outcome assertion fails', () => {
  const c = makeCase('state-change');
  const status = (error: string, over: Partial<RunRecord> = {}): string => classifyDeletedRun({ caseId: ID, ok: false, error, ...over }, c).status;
  const failed = (id: string): string => `Error: ${id}\n\n\u001b[2mexpect(\u001b[22mreceived\u001b[2m).\u001b[22mtoBe\u001b[2m(\u001b[22mexpected\u001b[2m)\u001b[22m // Object.is equality\n\nExpected: "a"\nReceived: "b"`;
  assert.equal(status(failed(OUTCOME)), 'sensitive');
  assert.equal(status(`Error: ${OUTCOME}\n\nexpect(locator).toHaveText(expected) failed\n\nTimeout: 5000ms`), 'sensitive', 'a matcher that waited is an assertion');
  assert.equal(status(failed(BASELINE)), 'inconclusive');
  assert.equal(status(`${failed(BASELINE)}\n  12 | expect(x, '${OUTCOME}').toBe(1)\n    at spec.ts:12`), 'inconclusive', 'the quoted source names no failure');
  for (const error of [
    'ReferenceError: saved is not defined', "TypeError: Cannot read properties of undefined (reading 'status')", 'SyntaxError: Unexpected token',
    'Error: apiRequestContext.get: connect ECONNREFUSED', 'Test timeout of 30000ms exceeded.', '',
  ]) assert.equal(status(error), 'inconclusive', error);
  assert.equal(status(failed(OUTCOME), { infraError: { code: 'driver', message: 'no results', case_id: ID } }), 'inconclusive');
  assert.deepEqual(classifyDeletedRun({ caseId: ID, ok: true }, c), { status: 'blind', detail: blindMessage('mutate-source-record') });

  // An assertion that names no item, and an item that is no outcome.
  const unlabelled = failed(OUTCOME).replace(`${OUTCOME}\n\n`, '');
  assert.match(unlabelled, /^Error: \S*expect/);
  assert.equal(status(unlabelled), 'inconclusive');
  assert.equal(status(unlabelled.replace('"a"', `"${OUTCOME}"`)), 'inconclusive', 'a value of the application is no label');
  assert.equal(status(failed(`${OUTCOME}b`)), 'inconclusive', 'another id that begins the same way');
  assert.equal(status(failed(OUTCOME.replaceAll('.', 'x'))), 'inconclusive', 'the dots of an id are dots');
  assert.equal(status(`${unlabelled}\n${failed(OUTCOME)}`), 'sensitive', 'soft assertions are read one by one');
  // A crash, however it is wrapped.
  for (const error of [
    "Error: page.evaluate: TypeError: Cannot read properties of null (reading 'click')", 'Error: apiRequestContext.post: RangeError: too deep',
    'UnhandledPromiseRejection: x', `${failed(OUTCOME)}\nTypeError: x is not a function`,
  ]) assert.equal(status(error), 'inconclusive', error);
  // Text that only looks like an assertion.
  for (const error of [
    'Error: expect(x).toBe(1)', `Error: ${OUTCOME} expect(x).toBe(1)`, `Error: ${OUTCOME}\n\nexpect(received).toBe(expected)`,
    `Error: ${OUTCOME} said expect(received).toBe(expected)\n\nExpected: 1\nReceived: 2`,
  ]) assert.equal(status(error), 'inconclusive', error);
  assert.equal(status(`Error: ${OUTCOME}\n\nexpect(received).toHaveLength(expected)\n\nMatcher error: received value must have a length property\n\nReceived has value: undefined`), 'inconclusive');
  for (const failureClass of ['driver', 'env', 'selector', 'test']) assert.equal(status(failed(OUTCOME), { failureClass }), 'inconclusive', failureClass);
  for (const failureClass of ['app', null]) assert.equal(status(failed(OUTCOME), { failureClass }), 'sensitive', String(failureClass));
});

test('an assertion in a helper that prints no item is read from its stack', () => {
  const c = makeCase('state-change');
  const helper = "import { expect } from '@playwright/test';\nexport async function check(request, id) {\n  const loan = await (await request.get('/')).json();\n  expect(loan.title, id).toBe('Dune');\n}\n";
  const body = [`  await check(request, '${BASELINE}');`, ...step(RENAME), `  await check(request, '${OUTCOME}');`];
  const text = specText(body, { top: ["import { check } from './desk.ts';"] });
  const ws = workspace(text, { 'e2e/web/desk.ts': helper });
  const checks = helperChecks(analyzeSpecFile(path.join(ws, SPEC), ws, collectCaseItems(c), ID));
  const line = (needle: string): number => text.split('\n').findIndex((l) => l.includes(needle)) + 1;
  const callLine = (id: string): number => line(`check(request, '${id}')`);
  const at = { file: 'e2e/web/desk.ts', line: 4, column: 26, calls: [BASELINE, OUTCOME].map((id) => ({ file: SPEC, from: callLine(id), to: callLine(id), ids: [id] })) };
  assert.deepEqual(checks, [at]);
  const error = (...frames: string[]): string => ['Error: expect(received).toBe(expected) // Object.is equality', '', 'Expected: "Dune"', 'Received: "Emma"', '', ...frames.map((f) => `    at ${f}`)].join('\n');
  const inHelper = 'check (/copy/e2e/web/desk.ts:4:26)';
  const status = (known: Parameters<typeof classifyDeletedRun>[2], ...frames: string[]): string => classifyDeletedRun({ caseId: ID, ok: false, error: error(...frames) }, c, known).status;
  assert.equal(status([at], inHelper, `/copy/${SPEC}:${callLine(OUTCOME)}:3`), 'sensitive');
  assert.equal(status([at], inHelper, `/copy/${SPEC}:${callLine(BASELINE)}:3`), 'inconclusive');
  assert.equal(status([at], inHelper), 'inconclusive', 'the caller is not known');
  assert.equal(status([{ ...at, calls: at.calls.slice(1) }], inHelper), 'sensitive', 'only an outcome calls it');
  assert.equal(status([{ ...at, calls: [...at.calls.slice(1), { file: SPEC, from: 1, to: 1, ids: [] }] }], inHelper), 'inconclusive', 'a call without an item');
  assert.equal(status([at], 'check (/copy/e2e/web/desk.ts:9:26)', `/copy/${SPEC}:${callLine(OUTCOME)}:3`), 'inconclusive', 'another assertion');
  assert.equal(status([], inHelper, `/copy/${SPEC}:${callLine(OUTCOME)}:3`), 'inconclusive');
});

/** A library whose loans keep the title they were made with, and list the live title beside it. */
let api = '';
let library: http.Server;
let books: Array<{ id: number; title: string; genre: string; year: number }> = [];
const resetLibrary = (): void => {
  books = [
    { id: 1, title: 'Dune', genre: 'scifi', year: 1965 },
    { id: 2, title: 'Ubik', genre: 'scifi', year: 1969 },
    { id: 3, title: 'Papillon', genre: 'memoir', year: 1969 },
  ];
};
before(async () => {
  library = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const url = new URL(req.url!, 'http://127.0.0.1');
      const id = Number(url.pathname.split('/')[2]);
      const send = (value: unknown): void => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(value)); };
      const book = books.find((b) => b.id === id);
      if (url.pathname.startsWith('/loans/')) return send({ title: 'Dune', live_title: book?.title });
      if (req.method === 'PATCH' && book) return send(Object.assign(book, JSON.parse(body)));
      if (book) return send(book);
      send(books.filter((b) => [...url.searchParams].every(([key, value]) => String(b[key as 'genre']) === value)));
    });
  });
  await new Promise<void>((resolve) => library.listen(0, '127.0.0.1', resolve));
  api = `http://127.0.0.1:${(library.address() as { port: number }).port}`;
});
after(() => { library.close(); });

/** Real Playwright on the copy the check made, against a fresh library. The child gets no more environment than it needs. */
const copies: string[] = [];
const playwright: CaseRerunExecutor = async (workspaceDir, caseId) => {
  resetLibrary();
  copies.push(workspaceDir);
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(workspaceDir, 'node_modules'));
  const child = spawn(process.execPath, [path.join(ROOT, 'node_modules', '@playwright', 'test', 'cli.js'), 'test', `${caseId}-`, '--reporter=json', '--workers=1'], {
    cwd: workspaceDir, env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: os.tmpdir(), API_URL: api }, stdio: ['ignore', 'pipe', 'ignore'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  await new Promise((resolve) => child.on('close', resolve));
  type Suite = { suites?: Suite[]; specs?: Array<{ ok: boolean; tests: Array<{ results: Array<{ errors: Array<{ message: string }> }> }> }> };
  const report = JSON.parse(output) as Suite & { errors: Array<{ message: string }> };
  const all = (suite: Suite): NonNullable<Suite['specs']> => [...(suite.specs ?? []), ...(suite.suites ?? []).flatMap(all)];
  const specs = all(report);
  const errors = [...report.errors, ...specs.flatMap((s) => s.tests.flatMap((t) => t.results.flatMap((r) => r.errors)))];
  return { caseId, ok: specs.length === 1 && specs[0].ok && errors.length === 0, error: errors.map((e) => e.message).join('\n') || null };
};
const leftovers = (): string[] => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(DELETION_TEMP_PREFIX));
const check = (ws: string, testCase: TestCase, specRun: CaseRerunExecutor = playwright) => runStimulusDeletionCheck({ workspaceDir: ws, specPath: SPEC, testCase, specRun });

const API_ONLY = { fixtures: '{ request }' };
const SOURCE_CHANGED = ['  const source = await request.get(`${API}/loans/1`);', `  expect((await source.json()).live_title, '${OUTCOME}').toBe('Dune Messiah');`];
const GENUINE = specText([...BEFORE, ...step(RENAME), ...AFTER, ...SOURCE_CHANGED], API_ONLY);
/** The loan keeps its title whether or not the book is renamed. */
const STALE = specText([...BEFORE, ...step(RENAME), ...AFTER], API_ONLY);

test('deletion: a genuine spec fails without its stimulus, and nothing is left behind', async () => {
  const ws = workspace(GENUINE);
  const started = copies.length;
  const known = leftovers();
  const result = await check(ws, makeCase('state-change'));
  assert.equal(result.status, 'sensitive', result.detail);
  assert.match(result.detail, /fails on loan-001\.2\.a/);
  assert.equal(copies.length - started, 2, 'the unchanged spec ran as well');
  for (const copy of copies.slice(started)) assert.ok(!fs.existsSync(copy));
  assert.deepEqual(leftovers().filter((name) => !known.includes(name)), []);
  assert.equal(fs.readFileSync(path.join(ws, SPEC), 'utf8'), GENUINE, 'the workspace is not edited');
});

test('deletion: a combination of filters is sensitive, too', async () => {
  const text = specText([...BEFORE, ...SEARCH('?genre=scifi&year=1969')], API_ONLY);
  const result = await check(workspace(text), makeCase('filter-combination'));
  assert.equal(result.status, 'sensitive', result.detail);
});

test('deletion: a stale value and an update without a change are blind, and the gate refuses them', async () => {
  const sameValue = specText([...BEFORE, ...step(RENAME.replace('Dune Messiah', 'Dune')), ...AFTER], API_ONLY);
  for (const text of [STALE, sameValue]) {
    const testCase = makeCase('state-change');
    assert.equal(checkAutomationAreaGate(automation(), [testCase], workspace(text)).ok, true, 'the source alone does not show it');
    const ws = workspace(text);
    const gate = await checkAutomationAreaGate(automation(), [testCase], ws, undefined, { verifyStimulusDeletion: (c) => check(ws, c) });
    assert.equal(gate.ok, false);
    assert.equal(gate.errors.length, 1);
    assert.ok(gate.errors[0].startsWith('error:stimulus-deletion-blind '));
    assert.ok(gate.errors[0].includes('Deleting stimulus `mutate-source-record` still passed on the clean app; this test cannot detect when the rule is ignored'));
    assert.ok(!fs.existsSync(path.join(ws, 'work/mapping/api-loans.json')));
  }
});

test('deletion: a spec that breaks is inconclusive, never sensitive', async () => {
  // The renamed book only exists after the event.
  const crash = specText([
    ...BEFORE, ...step(RENAME),
    '  const list: Array<{ title: string }> = await (await request.get(`${API}/books`)).json();',
    `  expect(list.find((b) => b.title === 'Dune Messiah')!.title, '${OUTCOME}').toBe('Dune Messiah');`,
  ], API_ONLY);
  const crashed = await check(workspace(crash), makeCase('state-change'));
  assert.equal(crashed.status, 'inconclusive');
  assert.match(crashed.detail, /cannot run without its stimulus: TypeError/);

  const undefinedName = specText([...BEFORE, ...step(RENAME, '(globalThis as any).renamed = 1;'), '  renamed;', ...AFTER], API_ONLY);
  const reference = await check(workspace(undefinedName), makeCase('state-change'));
  assert.equal(reference.status, 'inconclusive');
  assert.match(reference.detail, /ReferenceError/);

  // The same assertion fails with the stimulus in place: the application is at fault, not the deletion.
  const wrong = await check(workspace(GENUINE.replace("toBe('Dune Messiah')", "toBe('Emma')")), makeCase('state-change'));
  assert.equal(wrong.status, 'inconclusive');
  assert.match(wrong.detail, /the unchanged spec does not pass either/);
});

test('deletion: an unlabelled assertion that fails shows nothing about the outcome', async () => {
  const text = specText([
    ...BEFORE, ...step(RENAME), '  const source = await request.get(`${API}/loans/1`);', "  expect((await source.json()).live_title).toBe('Dune Messiah');", ...AFTER,
  ], API_ONLY);
  const result = await check(workspace(text), makeCase('state-change'));
  assert.equal(result.status, 'inconclusive');
  assert.match(result.detail, /names no item/);
});

test('deletion: a labelled helper check is sensitive in a real run', async () => {
  const top = ['async function title(request: any, field: string, value: string, id: string) {', '  expect((await (await request.get(`${API}/loans/1`)).json())[field], id).toBe(value);', '}'];
  const text = specText([
    `  await title(request, 'live_title', 'Dune', '${BASELINE}');`, ...step(RENAME), `  await title(request, 'live_title', 'Dune Messiah', '${OUTCOME}');`,
  ], { ...API_ONLY, top });
  const result = await check(workspace(text), makeCase('state-change'));
  assert.equal(result.status, 'sensitive', result.detail);
});

test('deletion: a value returned from the step is refused before anything runs', async () => {
  const text = specText([...BEFORE, "  const saved = await test.step('stimulus: mutate-source-record', async () => request.patch(`${API}/books/1`));", '  expect(saved.status()).toBe(200);', ...AFTER]);
  const result = await check(workspace(text), makeCase('state-change'), async () => assert.fail('must not run'));
  assert.equal(result.status, 'inconclusive');
  assert.ok(result.detail.includes(RETURN_VALUE_MESSAGE));
});

test('deletion: links are refused, a runner that throws is inconclusive, and the copies go away', async () => {
  const known = leftovers();
  const never: CaseRerunExecutor = async () => assert.fail('must not run');
  const outside = path.join(base, 'outside.ts');
  fs.writeFileSync(outside, GENUINE);

  const linkedSpec = workspace(GENUINE);
  fs.rmSync(path.join(linkedSpec, SPEC));
  fs.symlinkSync(outside, path.join(linkedSpec, SPEC));
  const linkedHelper = workspace(GENUINE);
  fs.symlinkSync(outside, path.join(linkedHelper, 'e2e/web/helper.ts'));
  const linkedFolder = workspace(GENUINE);
  fs.symlinkSync(base, path.join(linkedFolder, 'inputs'));
  for (const ws of [linkedSpec, linkedHelper, linkedFolder]) {
    const result = await check(ws, makeCase('state-change'), never);
    assert.equal(result.status, 'inconclusive');
    assert.match(result.detail, /refusing symlink/);
  }
  const escape = await runStimulusDeletionCheck({ workspaceDir: workspace(GENUINE), specPath: '../outside.ts', testCase: makeCase('state-change'), specRun: never });
  assert.match(escape.detail, /outside e2e\/web/);

  const thrown = await check(workspace(GENUINE), makeCase('state-change'), async () => { throw new Error('the desk is closed'); });
  assert.deepEqual([thrown.status, thrown.detail], ['inconclusive', 'the check could not run: the desk is closed']);
  assert.equal((await check(workspace(GENUINE), makeCase('concurrency'), never)).status, 'inconclusive', 'other kinds are never deleted');
  assert.deepEqual(leftovers().filter((name) => !known.includes(name)), []);
});

test('deletion: a spec or helper that changes during the check gives no result', async () => {
  const failing: RunRecord = { caseId: ID, ok: false, error: `Error: ${OUTCOME}\n\nexpect(received).toBe(expected)\n\nExpected: 1\nReceived: 2` };
  const helped = GENUINE.replace("const API =", "import { nothing } from './desk.ts';\nconst API =").replace(`  expect((await second`, `  nothing();\n  expect((await second`);
  const files = { 'e2e/web/desk.ts': 'export const nothing = () => {};\n' };
  const withEdit = async (edited: string | null, inRun: number): Promise<{ status: string; detail: string; runs: number }> => {
    const ws = workspace(helped, files);
    let runs = 0;
    const result = await check(ws, makeCase('state-change'), async () => {
      if (++runs === inRun && edited) fs.appendFileSync(path.join(ws, edited), '// changed\n');
      return runs === 1 ? failing : { caseId: ID, ok: true };
    });
    return { status: result.status, detail: result.detail, runs };
  };
  assert.deepEqual((await withEdit(null, 1)).status, 'sensitive');
  for (const file of [SPEC, 'e2e/web/desk.ts']) for (const inRun of [1, 2]) {
    const { status, detail, runs } = await withEdit(file, inRun);
    assert.equal(status, 'inconclusive', `${file} in run ${inRun}`);
    assert.ok(detail.includes(`${file} changed during the check`), detail);
    assert.equal(runs, inRun, 'no further run on changed files');
  }
  // A pass is no "blind" either when the spec is another one by now.
  const ws = workspace(GENUINE);
  const passed = await check(ws, makeCase('state-change'), async () => { fs.appendFileSync(path.join(ws, SPEC), '// changed\n'); return { caseId: ID, ok: true }; });
  assert.equal(passed.status, 'inconclusive');
});

test('deletion: a copy that cannot be removed changes no result', async () => {
  const known = leftovers();
  const real = fs.rmSync;
  const failing = mock.method(fs, 'rmSync', (target: fs.PathLike, options?: fs.RmOptions) => {
    if (String(target).includes(DELETION_TEMP_PREFIX)) throw new Error('EBUSY');
    real(target, options);
  });
  try {
    const result = await check(workspace(GENUINE), makeCase('state-change'), async () => ({ caseId: ID, ok: true }));
    assert.equal(result.status, 'blind', result.detail);
  } finally {
    failing.mock.restore();
  }
  for (const name of leftovers().filter((n) => !known.includes(n))) fs.rmSync(path.join(os.tmpdir(), name), { recursive: true, force: true });
});

// ---------------------------------------------------------------- the gate and the mapping

const verdict = (status: 'sensitive' | 'inconclusive', calls: string[] = []): VerifyStimulusDeletion => async (c, specPath) => {
  calls.push(`${c.id} ${specPath}`);
  return { case_id: c.id, spec_path: specPath, marker: c.stimulus_contract!.stimulus_marker, status, detail: `answer ${status}` };
};

test('gate: the deletion runs only for verified specs that pass every other check', async () => {
  const run = async (text: string, testCase: TestCase, state = 'verified'): Promise<string[]> => {
    const calls: string[] = [];
    await checkAutomationAreaGate(automation(state), [testCase], workspace(text), undefined, { verifyStimulusDeletion: verdict('sensitive', calls) });
    return calls;
  };
  assert.deepEqual(await run(GENUINE, makeCase('state-change')), [`${ID} ${SPEC}`]);
  assert.deepEqual(await run(GENUINE, makeCase('state-change'), 'failed'), []);
  assert.deepEqual(await run(GENUINE, makeCase(null)), []);
  assert.deepEqual(await run(BLIND[0].text, makeCase('state-change')), []);
  assert.deepEqual(await run(around(...step('await Promise.all([request.post(API), request.post(API)]);')), makeCase('concurrency')), []);
});

test('gate: only a known answer of the deletion passes', async () => {
  const run = async (verify: () => unknown) => {
    const ws = workspace(GENUINE);
    const gate = await checkAutomationAreaGate(automation(), [makeCase('state-change')], ws, undefined, { verifyStimulusDeletion: verify as unknown as VerifyStimulusDeletion });
    return { ok: gate.ok, text: [...gate.errors, ...(gate.warnings ?? [])].join('\n'), written: fs.existsSync(path.join(ws, 'work/mapping/api-loans.json')) };
  };
  assert.deepEqual(await run(async () => ({ status: 'sensitive', detail: 'x' })), { ok: true, text: '', written: true });
  const notRun = await run(async () => ({ status: 'not-run', detail: 'no runner' }));
  assert.equal(notRun.ok, true);
  assert.match(notRun.text, /stimulus-deletion-not-run .*no runner/);
  for (const answer of [{ status: 'SENSITIVE', detail: 'x' }, { status: 'not-applicable', detail: 'x' }, { detail: 'x' }, undefined, null, 'sensitive']) {
    const result = await run(async () => answer);
    assert.equal(result.ok, false, JSON.stringify(answer));
    assert.match(result.text, /^error:stimulus-deletion-invalid /);
    assert.equal(result.written, false);
  }
  for (const [thrown, text] of [[new Error('desk closed'), 'desk closed'], ['a string', 'a string'], [undefined, 'undefined'], [null, 'null']] as const) {
    const result = await run(async () => { throw thrown; });
    assert.equal(result.ok, true);
    assert.ok(result.text.includes(`the check could not run: ${text}`), result.text);
  }
});

test('mapping: results are counted, shown, and dropped when the spec changes', async () => {
  const ws = workspace(GENUINE);
  const testCase = makeCase('state-change');
  const gate = await checkAutomationAreaGate(automation(), [testCase], ws, undefined, { verifyStimulusDeletion: verdict('inconclusive') });
  assert.equal(gate.ok, true, gate.errors.join());
  assert.match(gate.warnings!.join(), /stimulus-deletion-inconclusive .*answer inconclusive/);
  const markdown = (name: string): string => fs.readFileSync(path.join(ws, `work/mapping/${name}.md`), 'utf8');
  assert.match(markdown('api-loans'), /Stimulus deletion \(cases\): 0 sensitive, 0 blind, 1 inconclusive, 0 not run/);
  assert.match(markdown('api-loans'), /stimulus mutate-source-record \(state-change\): deletion inconclusive, answer inconclusive/);

  await checkAutomationAreaGate(automation(), [testCase], ws, undefined, { verifyStimulusDeletion: verdict('sensitive') });
  const area = { area: 'loans', rules: [], cases: [testCase], clarifications: [] };
  const consolidate = (): SpecMappingRow[] => writeConsolidatedMapping(ws, [area], [automation()]).rows;
  assert.deepEqual(consolidate().map((r) => [r.item_id, r.stimulus?.deletion]), [[BASELINE, undefined], [OUTCOME, 'sensitive']]);
  assert.match(markdown('loans'), /1 sensitive, 0 blind, 0 inconclusive, 0 not run/);
  assert.deepEqual(countStimulusDeletions(readMappingRows(ws)), { sensitive: 1, blind: 0, inconclusive: 0, not_run: 0 });

  fs.appendFileSync(path.join(ws, SPEC), '// changed\n');
  assert.deepEqual(countStimulusDeletions(consolidate()), { sensitive: 0, blind: 0, inconclusive: 0, not_run: 1 });

  const plain = workspace(GENUINE);
  checkAutomationAreaGate(automation(), [makeCase(null)], plain);
  // The assertions quoted in the table name no stimulus either.
  assert.doesNotMatch(fs.readFileSync(path.join(plain, 'work/mapping/api-loans.md'), 'utf8'), /timulus/, 'nothing new without a contract');
});

test('mapping: a result is kept only for the same spec, helpers and contract, and only when it is one', async () => {
  const text = GENUINE.replace('const API =', "import { nothing } from './desk.ts';\nconst API =").replace('  expect((await second', '  nothing();\n  expect((await second');
  const table = 'work/mapping/api-loans.json';
  const run = async (change: (ws: string) => void, testCase = makeCase('state-change')) => {
    const ws = workspace(text, { 'e2e/web/desk.ts': 'export const nothing = () => {};\n' });
    const gate = await checkAutomationAreaGate(automation(), [makeCase('state-change')], ws, undefined, { verifyStimulusDeletion: verdict('sensitive') });
    assert.equal(gate.ok, true, gate.errors.join());
    change(ws);
    return writeConsolidatedMapping(ws, [{ area: 'loans', rules: [], cases: [testCase], clarifications: [] }], [automation()]).rows.find((r) => r.item_id === OUTCOME)!.stimulus!;
  };
  const kept = await run(() => {});
  assert.deepEqual([kept.deletion, kept.detail], ['sensitive', 'answer sensitive']);
  assert.equal((await run((ws) => fs.appendFileSync(path.join(ws, 'e2e/web/desk.ts'), '// changed\n'))).deletion, 'not-run', 'a helper changed');
  assert.equal((await run(() => {}, makeCase('state-change', { discriminating_data: 'Another title that only the live record can show' }))).deletion, 'not-run', 'the contract changed');
  const reordered = makeCase('state-change');
  reordered.stimulus_contract = Object.fromEntries(Object.entries(reordered.stimulus_contract!).reverse()) as unknown as StimulusContract;
  assert.equal((await run(() => {}, reordered)).deletion, 'sensitive', 'the order of the keys says nothing');

  const forge = (over: Record<string, unknown>) => (ws: string): void => {
    const file = path.join(ws, table);
    const json = JSON.parse(fs.readFileSync(file, 'utf8')) as { rows: SpecMappingRow[] };
    for (const row of json.rows) if (row.stimulus) Object.assign(row.stimulus, over);
    fs.writeFileSync(file, JSON.stringify(json));
  };
  for (const over of [{ deletion: 'great' }, { deletion: ['sensitive'] }, { deletion: null }, { deletion: 'not-applicable' }, { detail: 7 }, { detail: { toString: 'x' } }, { detail: null }]) {
    const row = await run(forge(over));
    assert.equal(row.deletion, 'not-run', JSON.stringify(over));
    assert.equal(row.detail, undefined);
  }
  const extra = await run(forge({ note: '<b>x</b>' }));
  assert.equal(extra.deletion, 'sensitive');
  assert.ok(!('note' in extra), 'only the result is taken over');
});

// ---------------------------------------------------------------- repairs

test('repair: a patch may not remove or weaken the stimulus', async () => {
  const testCase = makeCase('state-change');
  const ws = workspace(GENUINE);
  const lines = GENUINE.split('\n');
  const start = lines.findIndex((l) => l.includes("test.step('stimulus:")) + 1;
  const ctx: RepairCtx = {
    workspaceDir: ws, expectedSpecFile: SPEC, allowedCases: new Set([ID]), caseItems: collectCaseItems(testCase), testCase, watch: { tickets: [], chat: [] },
    triage: { findings: [{
      case_id: ID, class: 'test', confidence: 'settled', evidence_refs: ['work/evidence/x.json'], env_check: 'none', reason: 'The step is slow.',
      repair: { surface: 'web', reason_code: 'timeout', item_ids: [OUTCOME], evidence: { error_context_ref: 'work/evidence/x.json', aria_snapshot_ref: 'work/evidence/x.md' } },
    }], drafts: [] } as unknown as RepairCtx['triage'],
  };
  const patch = (from: number, to: number, after: string): RepairProposal => ({
    patch_id: `fix-${ID}`, case_id: ID, spec_file: SPEC, triage_ref: ID, kind: 'wait', provenance: { type: 'test-defect' }, rationale: 'The step takes longer than the check waits.',
    edits: [{ line_start: from, line_end: to, before: lines.slice(from - 1, to).join('\n'), after }], item_ids_before: [BASELINE, OUTCOME], item_ids_after: [BASELINE, OUTCOME],
  });
  const apply = (p: RepairProposal): string => [...lines.slice(0, p.edits[0].line_start - 1), ...p.edits[0].after.split('\n'), ...lines.slice(p.edits[0].line_end)].join('\n');
  const contractErrors = (p: RepairProposal, over: Partial<RepairCtx> = {}): string[] =>
    checkRepairProposal(p, GENUINE, apply(p), { ...ctx, ...over }).filter((e) => e.includes('breaks its stimulus contract'));

  const removed = patch(start, start + 2, '');
  const count = (text: string): number => text.split('expect(').length;
  assert.equal(count(apply(removed)), count(GENUINE), 'every assertion stays');
  assert.match(contractErrors(removed).join(), /missing-stimulus/);
  const weakened = patch(start + 1, start + 1, '    await request.get(`${API}/books/1`);');
  assert.match(contractErrors(weakened).join(), /stimulus-no-event/);
  assert.deepEqual(contractErrors(patch(start + 1, start + 1, `    ${RENAME} // slow`)), [], 'an edit that keeps the event');
  assert.deepEqual(contractErrors(removed, { testCase: undefined }), []);

  // The original already breaks the contract: a repair does not inherit that.
  const other = makeCase('state-change', { stimulus_marker: 'another-event' });
  assert.match(contractErrors(patch(start + 1, start + 1, `    ${RENAME} // slow`), { testCase: other }).join(), /missing-stimulus/);

  const evaluated = await evaluateRepairProposal(ws, removed, ctx, { trialRunner: async () => assert.fail('must not run') });
  assert.equal(evaluated.decision, 'stopped-by-checks');
  assert.match(evaluated.rejection_reasons!.join(), /missing-stimulus/);
  assert.match(evaluated.verification!.mapping.ast_flags.join(), /error:missing-stimulus/);

  // The proposer's own `validate_output` says the same, from the case the engine pinned.
  const out = 'work/repair-proposals/loans.json';
  fs.mkdirSync(path.join(ws, 'work/repair-proposals'), { recursive: true });
  fs.writeFileSync(path.join(ws, out), JSON.stringify({ schema_version: 1, run_id: 'r', area: 'loans', patches: [removed] }));
  const validate = async (pinned: unknown): Promise<string> => (await runValidateOutput({
    jobId: 'repair-proposer:loans', role: 'repair-proposer', area: 'loans', workspaceDir: ws, outputPath: out, allowedTools: ['validate_output'],
    gateContext: { triage: ctx.triage, allowed_cases: [ID], cases: { [ID]: { spec_file: SPEC, items: ctx.caseItems, test_case: pinned, test_ids: [], text: '' } }, missing_test_ids: [], watch: ctx.watch },
  })).errors.join('\n');
  assert.match(await validate(testCase), /breaks its stimulus contract: error:missing-stimulus/);
  for (const pinned of [null, 'x', { ...testCase, id: 'loan-002' }]) assert.match(await validate(pinned), /the pinned test_case is not loan-001/);
});
