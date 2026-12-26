// Step 3 of docs/adr/95pct-detection-loop-and-stimulus-gates.md: a bounded
// audit, an additive-only rework and a fresh final audit, plus the opt-in
// missing-stimulus audit defects. No model call, no application.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';
import { EMPTY_USAGE, FakeAdapter, type AdapterRegistry, type AdapterResult, type JobRequest } from '../adapters/index.ts';
import { lintSpecFile } from '../broker/tools.ts';
import { PLANTED_AUDIT_DEFECTS } from '../evals/audit-defects/defects.ts';
import { evaluateAuditorOnPlantedDefects } from '../evals/audit-defects/eval.ts';
import { createAuditEvalWorkspace, extendedAreaCases, extendedAutomationOutput, loadAuditDefects, MISSING_STIMULUS_DEFECTS, MISSING_STIMULUS_DEFECTS_VERSION } from '../evals/audit-defects/missing-stimulus.ts';
import { parseAuditEvalArgs } from '../evals/audit-defects/run-live.ts';
import {
  actionableDisagreements, additiveProblems, assertFinalAuditIsolation, recoverPendingRework, resolveAuditReworkConfig, restoreReworkSnapshot,
  reworkCycle, reworkFeedback, runAuditReworkStage, takeReworkSnapshot, verifyAuditRework, type AuditReworkStage, type ReworkUnitContext,
} from '../orchestrator/audit-rework.ts';
import { hashSpecInputs, runPipeline, type EngineOptions, type EngineOutcome } from '../orchestrator/engine.ts';
import { checkAutomationAreaGate } from '../orchestrator/gates.ts';
import { checkAndBuildAreaMapping, collectCaseItems, writeConsolidatedMapping, writeMappingFiles } from '../orchestrator/mapping.ts';
import { analyzeSpecFile } from '../orchestrator/mapping-ast.ts';
import { latestRunForCaseSince, type CaseRerunExecutor } from '../orchestrator/runner.ts';
import { runStimulusDeletionCheck } from '../orchestrator/stimulus-deletion.ts';
import { isAuditReworkJob, loadRunState, saveRunState, type AuditReworkDisagreement, type RunState } from '../orchestrator/state.ts';
import { controlDirFor, initWorkspace } from '../orchestrator/workspace.ts';
import { loadBuiltinTokenMartProfile, validateTargetProfile, type TargetProfile } from '../profile.ts';
import { buildAuditorPrompt, buildAuditReworkPrompt } from '../prompts.ts';
import { buildRunReport, renderRunReportMarkdown } from '../report.ts';
import { loadRolesManifest, resolveShardReadScope } from '../roles.ts';
import { planSpecPublication } from '../spec-publish.ts';
import { validateAreaCasesOutput, validateAutomationAreaOutput, type AuditOutput, type AutomationAreaOutput, type TestCase } from '../schemas.ts';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'step3-test-')));
after(() => fs.rmSync(base, { recursive: true, force: true }));
let folders = 0;
const folder = (): string => path.join(base, `ws-${++folders}`);
const write = (ws: string, rel: string, text: string): void => {
  fs.mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true });
  fs.writeFileSync(path.join(ws, rel), text);
};
const read = (ws: string, rel: string): string => fs.readFileSync(path.join(ws, rel), 'utf8');
/** Every file and link below a folder, with a digest of its bytes. */
function tree(ws: string, dir = 'e2e'): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of fs.readdirSync(path.join(ws, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) Object.assign(out, tree(ws, rel));
    else out[rel] = entry.isSymbolicLink() ? 'link' : crypto.createHash('sha256').update(fs.readFileSync(path.join(ws, rel))).digest('hex');
  }
  return out;
}

// ---------------------------------------------------------------- unit fixtures: a library desk

const ID = 'loan-001';
const SPEC = `e2e/web/${ID}-title.spec.ts`;
const OTHER = 'e2e/web/loan-002-return.spec.ts';
const SUPPORT = 'e2e/web/support.ts';

const makeCase = (id: string, stimulus: boolean): TestCase => ({
  id, title: 'loan title', type: 'api', suite: 'regression', group: 'g', tickets: [], status: 'ready', covers_rules: ['R1'],
  can_fail_rationale: 'the loan may read the live title',
  steps: [
    { kind: 'check', action: 'read the loan', expected: 'it is open', sources: ['POLICY-1'], items: [{ id: `${id}.1.a`, kind: 'expectation', text: 'the loan shows the title', source: 'POLICY-1' }] },
    { kind: 'check', action: 'read the loan again', expected: 'it is right', sources: ['POLICY-1'], items: [{ id: `${id}.2.a`, kind: 'expectation', text: 'the loan is right', source: 'POLICY-1' }] },
  ],
  ...(stimulus ? {
    stimulus_contract: {
      kind: 'state-change', baseline_item_id: `${id}.1.a`, stimulus_marker: 'mutate-source-record',
      stimulus_action: 'The librarian renames the lent book in the catalogue', outcome_item_ids: [`${id}.2.a`],
      discriminating_data: 'A loan that reads the live title would show the renamed book',
    },
  } : {}),
}) as TestCase;

const READ = '  const first = await request.get(`${API}/loans/1`);';
const CHECK_1 = `  expect((await first.json()).title, '${ID}.1.a').toBe('Dune');`;
const STIMULUS = [
  "  await test.step('stimulus: mutate-source-record', async () => {",
  "    await request.patch(`${API}/books/1`, { data: { title: 'Dune Messiah' } });",
  '  });',
];
const READ_2 = '  const second = await request.get(`${API}/loans/1`);';
const CHECK_2 = `  expect((await second.json()).title, '${ID}.2.a').toBe('Dune');`;
const PLAIN = [READ, CHECK_1, READ_2, CHECK_2];
const WITH_STIMULUS = [READ, CHECK_1, ...STIMULUS, READ_2, CHECK_2];
const ADDED = `  expect((await second.json()).id, '${ID}.2.a').toBe(1);`;

const specText = (body: string[], id = ID): string => [
  `// case: ${id}`, '// tickets: [none]', '// name: loan title', '// tags: [regression]',
  "import { expect, test } from '@playwright/test';",
  "const API = 'http://127.0.0.1:1';",
  `test('${id}', async ({ request }) => {`, ...body, '});', '',
].join('\n');

const critique: AuditReworkDisagreement[] = [{
  id: 'd1', severity: 'high', category: 'spec-fidelity', target_ref: `item:${ID}.2.a`, case_id: ID,
  reason: 'The book is never renamed, so the second read proves nothing at all.', suggested_fix: 'Rename the lent book before the second read of the loan.',
}];

type Desk = { ws: string; ctx: ReworkUnitContext; before: Record<string, string>; cases: TestCase[] };
function desk({ body = PLAIN, stimulus = false } = {}): Desk {
  const ws = folder();
  const cases = [makeCase(ID, stimulus), makeCase('loan-002', false)];
  write(ws, SPEC, specText(body));
  write(ws, OTHER, specText(PLAIN.map((line) => line.replaceAll(ID, 'loan-002')), 'loan-002'));
  write(ws, SUPPORT, 'export const helper = 1;\n');
  write(ws, 'app-facts/testids.json', '{"static":[],"dynamic":[]}');
  const flagged = [{ caseId: ID, specPaths: [SPEC] }];
  const snapshot = takeReworkSnapshot(ws, flagged);
  return { ws, cases, before: tree(ws), ctx: { workspaceDir: ws, kind: 'api', area: 'loans', snapshot, flagged, cases, critique } };
}

type VerifyOptions = Partial<Parameters<typeof verifyAuditRework>[0]>;
const passes: CaseRerunExecutor = async (_ws, caseId) => ({ caseId, ok: true });
const verify = (d: Desk, over: VerifyOptions = {}) => verifyAuditRework({ ...d.ctx, cleanRepeats: 3, specRun: passes, ...over });

async function assertRolledBack(d: Desk, pattern: RegExp, over: VerifyOptions = {}): Promise<void> {
  const result = await verify(d, over);
  assert.deepEqual(result.specs.map((s) => s.status), ['rolled-back']);
  assert.match(result.specs[0].reasons.join('\n'), pattern);
  assert.deepEqual(result.accepted, []);
  assert.deepEqual(tree(d.ws), d.before, 'every byte is as before');
}

// ---------------------------------------------------------------- configuration

test('config: rework follows test_design.enforce, and the profile and the option win over it', () => {
  const profile = (enforce: boolean, audit_rework?: TargetProfile['audit_rework']) => ({ test_design: { enforce }, ...(audit_rework ? { audit_rework } : {}) });
  assert.deepEqual(resolveAuditReworkConfig(profile(true)), { enabled: true, maxRounds: 1, cleanRepeats: 3 });
  assert.equal(resolveAuditReworkConfig(profile(false)).enabled, false);
  assert.equal(resolveAuditReworkConfig(loadBuiltinTokenMartProfile()).enabled, false, 'the frozen profile has no rework');
  assert.deepEqual(resolveAuditReworkConfig(profile(false, { enabled: true, max_rounds: 2, clean_repeats: 5 })), { enabled: true, maxRounds: 2, cleanRepeats: 5 });
  assert.equal(resolveAuditReworkConfig(profile(true, { enabled: true }), { enabled: false }).enabled, false);
  assert.equal(resolveAuditReworkConfig(profile(true), { maxRounds: 0 }).enabled, false);
  assert.equal(resolveAuditReworkConfig(profile(true), { maxRounds: 2 }).maxRounds, 2);
  for (const maxRounds of [3, -1, 1.5, NaN, Infinity]) assert.throws(() => resolveAuditReworkConfig(profile(true), { maxRounds }), /maxRounds must be an integer from 0 to 2/);
  for (const cleanRepeats of [0, -1, 2.5, 11, Infinity]) assert.throws(() => resolveAuditReworkConfig(profile(true), { cleanRepeats }), /cleanRepeats must be an integer from 1 to 10/);
  assert.equal(resolveAuditReworkConfig(profile(true), { cleanRepeats: 10 }).cleanRepeats, 10);
  assert.throws(() => resolveAuditReworkConfig(profile(true), { enabled: 'yes' as never }), /enabled must be a boolean/);
});

test('config: the profile section is strict, and stays out of a profile that has none', () => {
  const builtin = structuredClone(loadBuiltinTokenMartProfile()) as unknown as Record<string, unknown>;
  const check = (audit_rework: unknown) => validateTargetProfile({ ...builtin, audit_rework });
  const ok = check({ enabled: true, max_rounds: 2, clean_repeats: 1 });
  assert.ok(ok.ok && ok.profile.audit_rework?.max_rounds === 2);
  const absent = validateTargetProfile(builtin);
  assert.ok(absent.ok && !('audit_rework' in absent.profile));
  for (const [value, pattern] of [
    [{ max_rounds: 3 }, /max_rounds/], [{ max_rounds: -1 }, /max_rounds/], [{ clean_repeats: 0 }, /clean_repeats/], [{ clean_repeats: 11 }, /clean_repeats: must be an integer from 1 to 10/],
    [{ enabled: 'yes' }, /enabled/], [{ rounds: 1 }, /unknown field "rounds"/], [[], /must be an object/], [null, /must be an object/],
  ] as Array<[unknown, RegExp]>) {
    const result = check(value);
    assert.ok('errors' in result, JSON.stringify(value));
    assert.match(result.errors.join('\n'), pattern);
  }
});

// ---------------------------------------------------------------- the actionable filter

test('filter: only high and medium spec disagreements on a passing automated case reach the writer', () => {
  const d = desk();
  const outputs = [{ kind: 'api', area: 'loans', specs: [ID, 'loan-002'].map((id) => ({ case_id: id, spec_path: id === ID ? SPEC : OTHER, state: 'verified', evidence: 'e', checked_rules: ['R1'] })) }] as AutomationAreaOutput[];
  const flag = (id: string, category: string, severity: string, target_ref: string) => ({ id, category, severity, target_ref, reason: 'r', suggested_fix: 'f', evidence_quote: 'q' });
  const run = (disagreements: unknown[], caseOutcomes: Record<string, string> = { [ID]: 'passed', 'loan-002': 'failed' }) => actionableDisagreements(
    { disagreements } as AuditOutput, { workspaceDir: d.ws, area: 'loans', cases: d.cases, outputs, caseOutcomes });
  const result = run([
    flag('a', 'spec-fidelity', 'high', `item:${ID}.2.a`),
    flag('b', 'coverage-gap', 'medium', `case:${ID}`),
    flag('c', 'spec-fidelity', 'medium', `spec:${SPEC}:9`),
    flag('low', 'spec-fidelity', 'low', `case:${ID}`),
    flag('src', 'source-fidelity', 'high', `case:${ID}`),
    flag('tri', 'triage-consistency', 'high', `finding:${ID}`),
    flag('fin', 'spec-fidelity', 'high', `finding:${ID}`),
    flag('red', 'spec-fidelity', 'high', 'case:loan-002'),
    flag('far', 'spec-fidelity', 'high', 'case:desk-001'),
    flag('sup', 'spec-fidelity', 'high', `spec:${SUPPORT}:1`),
  ]);
  assert.deepEqual(result.actionable.map((a) => [a.id, a.case_id]), [['a', ID], ['b', ID], ['c', ID]]);
  assert.deepEqual(Object.keys(result.actionable[0]).sort(), ['case_id', 'category', 'id', 'reason', 'severity', 'suggested_fix', 'target_ref']);
  assert.deepEqual(result.setAside.map((s) => s.id), ['fin', 'red', 'far', 'sup']);
  assert.match(result.setAside[1].reason, /triage/);
  assert.match(run([flag('a', 'spec-fidelity', 'high', `case:${ID}`)], {}).setAside[0].reason, /did not run/);
});

// ---------------------------------------------------------------- additive only

test('additive: a new event and a new assertion are accepted, with three clean runs', async () => {
  const d = desk();
  write(d.ws, SPEC, specText([...WITH_STIMULUS, ADDED]));
  let runs = 0;
  const result = await verify(d, { specRun: async (_ws, caseId) => { runs += 1; return { caseId, ok: true }; } });
  assert.deepEqual(result.specs, [{ case_id: ID, spec_path: SPEC, status: 'accepted', reasons: [], added_assertions: 1 }]);
  assert.equal(runs, 3);
  assert.equal(read(d.ws, SPEC), specText([...WITH_STIMULUS, ADDED]));
});

for (const [name, body, pattern] of [
  ['an assertion is deleted', [READ, CHECK_1, ...STIMULUS, READ_2], /assertion was removed or changed/],
  ['a matcher is weakened', [READ, CHECK_1, READ_2, `  expect((await second.json()).title, '${ID}.2.a').toBeDefined();`], /assertion was removed or changed/],
  ['one of two equal assertions is dropped', null, /assertion was removed or changed/],
  ['an item id is dropped', [READ, CHECK_1, READ_2, "  expect((await second.json()).title).toBe('Dune');"], /check item ids were removed: loan-001\.2\.a/],
  ['an assertion moves behind a condition', [READ, CHECK_1, READ_2, '  if (second.ok()) {', CHECK_2, '  }'], /conditional/],
  ['an assertion moves into a function nobody calls', [READ, CHECK_1, READ_2, '  const later = async () => {', CHECK_2, '  };', '  void later;'], /no longer runs where it ran/],
  ['expect is shadowed', ['  const expect = (..._a: unknown[]) => ({ toBe: (_b: unknown) => undefined });', ...PLAIN], /meaning of expect or test was changed/],
  ['the test is marked as failing', ['  test.fail();', ...PLAIN, ADDED], /meaning of expect or test was changed/],
  ['the spec does not parse', [...PLAIN, '  expect('], /does not parse/],
  ['only a comment is added', [...PLAIN, '  // checked again'], /only comments or formatting changed/],
  ['the network of the application is rewritten', ["  await page.route('**/loans/1', (route) => route.continue({ url: 'http://127.0.0.1:2/loans/1' }));", ...PLAIN], /app-network-rewrite/],
  ['the spec talks about the audit', [...PLAIN, '  // audit finding d1: rename it', ADDED], /mentions the audit/],
] as Array<[string, string[] | null, RegExp]>) {
  test(`additive: refused and rolled back when ${name}`, async () => {
    const d = body ? desk() : desk({ body: [...PLAIN, CHECK_2] });
    const text = specText(body ?? PLAIN);
    write(d.ws, SPEC, name.startsWith('the network') ? text.replace('{ request }', '{ page, request }') : text);
    await assertRolledBack(d, pattern);
  });
}

test('additive: wrapping a kept assertion in test.step is no loss; a changed header is one', () => {
  const wrapped = specText([READ, CHECK_1, READ_2, "  await test.step('read again', async () => {", CHECK_2, '  });', ADDED]);
  assert.deepEqual(additiveProblems(specText(PLAIN), wrapped), []);
  assert.match(additiveProblems(specText(PLAIN), specText([...PLAIN, ADDED]).replace('tags: [regression]', 'tags: [quarantine]')).join(), /header was changed/);
});

for (const [name, body, pattern] of [
  ['while (false)', ['  while (false) {', CHECK_2, '  }'], /while or do loop/],
  ['a do loop', ['  do {', CHECK_2, '  } while (false);'], /while or do loop/],
  ['a for loop that never turns', ['  for (let i = 0; i < 0; i++) {', CHECK_2, '  }'], /not shown to run at least once/],
  ['a for loop that surely turns, but was not there', ['  for (let i = 0; i < 1; i++) {', CHECK_2, '  }'], /no longer runs where it ran/],
  ['a loop over nothing', ['  for (const _ of []) {', CHECK_2, '  }'], /no longer runs where it ran/],
  ['a labeled block it is jumped out of', ['  out: {', '    break out;', CHECK_2, '  }'], /unreachable after break or continue/],
  ['a labeled block with a guarded jump', ['  out: {', '    if (second.ok()) break out;', CHECK_2, '  }'], /skipped when an earlier break or continue runs/],
  ['a try whose catch only seems to rethrow', ['  try {', CHECK_2, '  } catch (e) { if (false) throw e; }'], /catch does not always rethrow/],
  ['a try whose finally returns', ['  try {', CHECK_2, '  } finally { return; }'], /finally leaves on its own/],
  ['a switch', ['  switch (1 as number) { case 2:', CHECK_2, '  }'], /only on one branch/],
  ['a step whose promise is swallowed', ["  const step = test.step('read again', async () => {", CHECK_2, '  });', '  await step.catch(() => {});'], /no longer runs where it ran/],
  ['a step that is chained', ["  await test.step('read again', async () => {", CHECK_2, '  }).catch(() => {});'], /no longer runs where it ran/],
  ['a step nobody waits for', ["  await Promise.allSettled([test.step('read again', async () => {", CHECK_2, '  })]);'], /no longer runs where it ran/],
] as Array<[string, string[], RegExp]>) {
  test(`additive: refused and rolled back when an assertion moves into ${name}`, async () => {
    const d = desk();
    write(d.ws, SPEC, specText([READ, CHECK_1, READ_2, ...body, ADDED]));
    assert.match(additiveProblems(d.ctx.snapshot.specs[0].beforeContent, read(d.ws, SPEC)).join('\n'), /no longer runs where it ran/, 'the additive rule sees it without the static gates');
    await assertRolledBack(d, pattern);
  });
}

test('additive: every way to switch a test off is refused, spelled with brackets, through testInfo or an alias', async () => {
  const added = specText([...PLAIN, ADDED]);
  const inside = (line: string, args = '{ request }'): string => added.replace('{ request }) => {', `${args}) => {\n  ${line}`);
  for (const [text, own] of Object.entries({
    [inside("test['fail']();")]: 'brackets',
    [inside('(test as any).fail();')]: 'cast',
    [inside('test.info().fail();')]: 'test.info()',
    [inside('testInfo.fail();', '{ request }, testInfo')]: 'testInfo',
    [inside("info['skip'](true, 'later');", '{ request }, info')]: 'testInfo in brackets',
    [inside("testInfo.expectedStatus = 'failed';", '{ request }, testInfo')]: 'expected status',
    [inside('fail();', '{ request }, { fail }')]: 'taken from testInfo',
    [inside('const { fail } = test; fail();')]: 'taken from test',
    [inside('const info = test.info(); info.fail();')]: 'alias',
    [inside('const off = test.fail; off();')]: 'the function itself',
    [added.replace('test(', "test['describe']['configure']({ retries: 5 });\ntest(")]: 'retries',
    [added.replace('test(', 'expect.extend({ toBe: () => ({ pass: true, message: () => String() }) });\ntest(')]: 'expect.extend',
  })) {
    const d = desk();
    write(d.ws, SPEC, text);
    await assertRolledBack(d, /meaning of expect or test was changed/);
    assert.ok(own);
  }
});

test('additive: a call to a local function that asserts must stay, awaited, where it was', async () => {
  const helper = [
    'async function verifyTitle(res: any) { expect((await res.json()).title).toBe("Dune"); }',
    'const verifyLoan = async (res: any) => { await verifyTitle(res); };',
  ].join('\n');
  const withHelper = (...lines: string[]): string => specText([...PLAIN, ...lines, ADDED]).replace("test('", `${helper}\ntest('`);
  const before = withHelper('  await verifyLoan(second);').replace(`${ADDED}\n`, '');
  assert.deepEqual(additiveProblems(before, withHelper('  await verifyLoan(second);')), []);
  assert.deepEqual(additiveProblems(before, withHelper("  await test.step('the title stays', async () => {", '  await verifyLoan(second);', '  });')), []);
  for (const lines of [
    [], ['  await verifyLoan(first);'], ['  if (second.ok()) await verifyLoan(second);'], ['  while (false) await verifyLoan(second);'],
    ['  void verifyLoan(second);'], ['  await verifyLoan(second).catch(() => {});'], ['  const later = async () => { await verifyLoan(second); };', '  void later;'],
  ]) assert.match(additiveProblems(before, withHelper(...lines)).join('\n'), /a helper call that checks something was removed, moved or changed/, lines.join());
  assert.match(additiveProblems(before, withHelper('  const verifyLoan = async (_res: any) => {};', '  await verifyLoan(second);')).join('\n'), /meaning of expect or test was changed: declares verifyLoan/);
  const d = desk();
  write(d.ws, SPEC, before);
  d.ctx.snapshot = takeReworkSnapshot(d.ws, d.ctx.flagged);
  d.before = tree(d.ws);
  write(d.ws, SPEC, withHelper());
  await assertRolledBack(d, /a helper call that checks something was removed/);
});

test('silence: remarks may not come back in a comment, a string, a step title or the name of a new spec', async () => {
  const extra = 'e2e/web/loan-001-again.spec.ts';
  for (const [file, text] of [
    [SPEC, specText([...PLAIN, '  // Added per independent review remark A1', ADDED])],
    [SPEC, specText([...PLAIN, '  // review asked for the id as well', ADDED])],
    [SPEC, specText([...PLAIN, "  await test.step('the reviewer wants the id', async () => {", ADDED, '  });'])],
    [SPEC, specText([...PLAIN, `  expect((await second.json()).id, '${ID}.2.a audit note').toBe(1);`])],
    [SPEC, specText([...PLAIN, '  // the book is never renamed so the read shows nothing', ADDED])],
    [SPEC, specText([...PLAIN, "  await test.step('second read proves nothing, it was never renamed', async () => {", ADDED, '  });'])],
    [extra, specText([...PLAIN, ADDED]).replace('name: loan title', 'name: review remarks of the loan')],
    ['e2e/web/loan-001-review-remark.spec.ts', specText([...PLAIN, ADDED])],
    ['e2e/web/loan-001-audit-finding.spec.ts', specText([...PLAIN, ADDED])],
  ] as Array<[string, string]>) {
    const d = desk();
    write(d.ws, file, text);
    await assertRolledBack(d, /mentions the audit it answers, or repeats a remark/);
  }
  // Ordinary words, and words the case itself uses, are no leak.
  const d = desk();
  d.cases[0].title = 'the reviewer sees the loan';
  write(d.ws, SPEC, specText([...PLAIN, '  // the reviewer sees the same loan', "  await test.step('read the loan id', async () => {", ADDED, '  });']));
  assert.equal((await verify(d)).specs[0].status, 'accepted');
});

// ---------------------------------------------------------------- scope lock

test('scope: another spec, the support file or a deleted file undoes the whole job', async () => {
  for (const [file, act] of [
    [OTHER, (ws: string) => write(ws, OTHER, `${read(ws, OTHER)}// x\n`)],
    [SUPPORT, (ws: string) => write(ws, SUPPORT, 'export const helper = 2;\n')],
    [OTHER, (ws: string) => fs.rmSync(path.join(ws, OTHER))],
    ['e2e/web/loan-002-extra.spec.ts', (ws: string) => write(ws, 'e2e/web/loan-002-extra.spec.ts', specText(PLAIN))],
    ['e2e/web/helpers/new.ts', (ws: string) => write(ws, 'e2e/web/helpers/new.ts', 'export {};\n')],
    ['e2e/playwright.config.ts', (ws: string) => write(ws, 'e2e/playwright.config.ts', 'export default { retries: 9 };\n')],
  ] as Array<[string, (ws: string) => void]>) {
    const d = desk();
    write(d.ws, SPEC, specText([...PLAIN, ADDED]));
    act(d.ws);
    await assertRolledBack(d, new RegExp(`outside the flagged specs: ${file.replaceAll('.', '\\.')}`));
    assert.ok(!fs.existsSync(path.join(d.ws, 'e2e/web/helpers')), 'a created folder is gone too');
  }
});

test('scope: links are refused, and what stands behind them is never touched', async () => {
  const outside = path.join(folder(), 'host');
  write(outside, 'web/loan-001-title.spec.ts', 'host file\n');
  const asFile = desk();
  fs.rmSync(path.join(asFile.ws, SPEC));
  fs.symlinkSync(path.join(outside, 'web/loan-001-title.spec.ts'), path.join(asFile.ws, SPEC));
  await assertRolledBack(asFile, /outside the flagged specs/);
  const asFolder = desk();
  fs.rmSync(path.join(asFolder.ws, 'e2e/web'), { recursive: true });
  fs.symlinkSync(path.join(outside, 'web'), path.join(asFolder.ws, 'e2e/web'));
  await assertRolledBack(asFolder, /outside the flagged specs/);
  assert.equal(read(outside, 'web/loan-001-title.spec.ts'), 'host file\n');
  const planted = desk();
  fs.symlinkSync(outside, path.join(planted.ws, 'e2e/link'));
  assert.throws(() => takeReworkSnapshot(planted.ws, planted.ctx.flagged), /links and special files are refused/);
});

test('scope: installed packages and the runner output are no hiding place', async () => {
  const outside = folder();
  write(outside, 'host.js', 'host file\n');
  const nothing = '';
  for (const [name, act, gone] of [
    ['a shadow package', (ws) => write(ws, 'e2e/web/node_modules/@playwright/test/index.js', 'module.exports = {};\n'), 'e2e/web/node_modules'],
    ['a script in the runner output', (ws) => write(ws, 'e2e/web/.mock-state/helper.ts', 'export {};\n'), 'e2e/web/.mock-state/helper.ts'],
    ['a script deep in the runner output', (ws) => write(ws, 'e2e/web/.mock-state/node_modules/x/index.cjs', nothing), 'e2e/web/.mock-state/node_modules/x/index.cjs'],
    ['a link in the runner output', (ws) => { fs.mkdirSync(path.join(ws, 'e2e/web/.mock-state')); fs.symlinkSync(outside, path.join(ws, 'e2e/web/.mock-state/data')); }, 'e2e/web/.mock-state/data'],
    ['a link as package folder', (ws) => fs.symlinkSync(outside, path.join(ws, 'e2e/web/node_modules')), 'e2e/web/node_modules'],
    ['a link as runner output', (ws) => fs.symlinkSync(outside, path.join(ws, 'e2e/web/.mock-state')), 'e2e/web/.mock-state'],
    ['runner output in another place', (ws) => write(ws, 'e2e/.mock-state/data.json', '{}'), 'e2e/.mock-state'],
  ] as Array<[string, (ws: string) => void, string]>) {
    const d = desk();
    write(d.ws, SPEC, specText([...PLAIN, ADDED]));
    act(d.ws);
    await assertRolledBack(d, /outside the flagged specs/);
    assert.equal(fs.lstatSync(path.join(d.ws, gone), { throwIfNoEntry: false }), undefined, name);
    const again = desk();
    act(again.ws);
    assert.match(reworkFeedback(again.ctx).join(), /it was put back/, name);
    assert.deepEqual(tree(again.ws), again.before, name);
  }
  assert.equal(read(outside, 'host.js'), 'host file\n');
  // What a run leaves there is no edit; loading it is refused all the same.
  const d = desk();
  write(d.ws, 'e2e/web/.mock-state/.last-run.json', '{}');
  write(d.ws, SPEC, specText([...PLAIN, ADDED]));
  assert.equal((await verify(d)).specs[0].status, 'accepted');
  const loads = desk();
  write(loads.ws, 'e2e/web/.mock-state/data.json', '{}');
  write(loads.ws, SPEC, specText([...PLAIN, ADDED]).replace('const API', "import data from './.mock-state/data.json';\nconst API"));
  assert.match((await verify(loads)).specs[0].reasons.join(), /must not load a file from e2e\/web\/\.mock-state/);
});

test('scope: the spec hash of an execution covers a package folder below e2e/web, and a link in place of the runner output', () => {
  const d = desk();
  const before = hashSpecInputs(d.ws);
  write(d.ws, 'e2e/web/.mock-state/.last-run.json', '{}');
  assert.equal(hashSpecInputs(d.ws), before);
  write(d.ws, 'e2e/web/node_modules/@playwright/test/index.js', 'module.exports = {};\n');
  assert.notEqual(hashSpecInputs(d.ws), before);
  fs.rmSync(path.join(d.ws, 'e2e/web/node_modules'), { recursive: true });
  fs.rmSync(path.join(d.ws, 'e2e/web/.mock-state'), { recursive: true });
  fs.symlinkSync(folder(), path.join(d.ws, 'e2e/web/.mock-state'));
  assert.notEqual(hashSpecInputs(d.ws), before);
});

test('scope: new empty folders go, lost ones come back, on a rollback and beside an accepted spec', async () => {
  const d = desk();
  fs.mkdirSync(path.join(d.ws, 'e2e/web/empty'));
  d.ctx.snapshot = takeReworkSnapshot(d.ws, d.ctx.flagged);
  const act = (): void => {
    fs.rmSync(path.join(d.ws, 'e2e/web/empty'), { recursive: true, force: true });
    fs.mkdirSync(path.join(d.ws, 'e2e/web/node_modules/deep'), { recursive: true });
  };
  const exists = (rel: string): boolean => fs.existsSync(path.join(d.ws, rel));
  act();
  restoreReworkSnapshot(d.ws, d.ctx.snapshot);
  assert.deepEqual([exists('e2e/web/empty'), exists('e2e/web/node_modules')], [true, false]);
  act();
  write(d.ws, SPEC, specText([...PLAIN, ADDED]));
  assert.equal((await verify(d)).specs[0].status, 'accepted');
  assert.equal(exists('e2e/web/node_modules'), false);
});

test('feedback: a link or a file in place of a folder brings all of the folder back, flagged specs included', () => {
  for (const swap of [
    (abs: string) => fs.symlinkSync(folder(), abs),
    (abs: string) => fs.writeFileSync(abs, 'a file'),
  ]) {
    const d = desk();
    write(d.ws, 'e2e/web/data/deep/a.json', '{}');
    d.ctx.snapshot = takeReworkSnapshot(d.ws, d.ctx.flagged);
    const before = tree(d.ws);
    fs.rmSync(path.join(d.ws, 'e2e/web'), { recursive: true });
    swap(path.join(d.ws, 'e2e/web'));
    assert.match(reworkFeedback(d.ctx).join('\n'), /e2e\/web is outside the flagged specs; it was put back/);
    assert.deepEqual(tree(d.ws), before);
  }
});

test('scope: a new complete spec of the flagged case is accepted; an incomplete one takes the edit with it', async () => {
  const extra = 'e2e/web/loan-001-again.spec.ts';
  const good = desk();
  write(good.ws, extra, specText([...PLAIN, ADDED]));
  assert.deepEqual((await verify(good)).specs, [{ case_id: ID, spec_path: SPEC, status: 'accepted', reasons: [], added_specs: [extra], added_assertions: 3 }]);
  const bad = desk();
  write(bad.ws, SPEC, specText([...PLAIN, ADDED]));
  write(bad.ws, extra, specText([READ, CHECK_1]));
  await assertRolledBack(bad, /loan-001\.2\.a/);
  const wrongCase = desk();
  write(wrongCase.ws, extra, specText(PLAIN, 'loan-002'));
  await assertRolledBack(wrongCase, /header names case/);
});

test('feedback: the writer hears the same problems, and foreign edits are put back at once', () => {
  const d = desk();
  assert.deepEqual(reworkFeedback(d.ctx), []);
  write(d.ws, SUPPORT, 'export const helper = 2;\n');
  write(d.ws, SPEC, specText([READ, CHECK_1, READ_2]));
  assert.match(reworkFeedback(d.ctx).join('\n'), /support\.ts is outside the flagged specs; it was put back[\s\S]*assertion was removed/);
  assert.equal(read(d.ws, SUPPORT), 'export const helper = 1;\n');
  assert.equal(read(d.ws, SPEC), specText([READ, CHECK_1, READ_2]), 'its own spec is left for the next attempt');
});

test('rollback: restoring is exact for binary and nested files', () => {
  const d = desk();
  const bytes = Buffer.from([0, 255, 13, 10, 200]);
  fs.mkdirSync(path.join(d.ws, 'e2e/web/data'), { recursive: true });
  fs.writeFileSync(path.join(d.ws, 'e2e/web/data/a.bin'), bytes);
  const snapshot = takeReworkSnapshot(d.ws, d.ctx.flagged);
  fs.rmSync(path.join(d.ws, 'e2e/web/data'), { recursive: true });
  restoreReworkSnapshot(d.ws, snapshot);
  assert.deepEqual(fs.readFileSync(path.join(d.ws, 'e2e/web/data/a.bin')), bytes);
});

// ---------------------------------------------------------------- clean runs

test('clean runs: 2 of 3, 0 of 3, a throwing runner and a failure around the test all roll back', async () => {
  let calls = 0;
  for (const [specRun, pattern] of [
    [async (_ws, caseId) => { calls += 1; return calls === 3 ? { caseId, ok: false, error: 'title was Dune Messiah' } : { caseId, ok: true }; }, /run 3 of 3 against the clean application failed: title was Dune Messiah/],
    [async (_ws, caseId) => ({ caseId, ok: false, error: 'red' }), /run 1 of 3/],
    [async () => { throw new Error('no browser'); }, /run 1 of 3 .* no browser/],
    [async (_ws, caseId) => ({ caseId, ok: true, infraError: { message: 'target down' } as never }), /target down/],
    [async () => ({ caseId: 'loan-002', ok: true }), /run 1 of 3/],
  ] as Array<[CaseRerunExecutor, RegExp]>) {
    const d = desk();
    write(d.ws, SPEC, specText([...PLAIN, ADDED]));
    await assertRolledBack(d, pattern, { specRun });
  }
});

test('clean runs: a spec that changes itself or a neighbour while it runs is rolled back', async () => {
  for (const [file, pattern] of [[SPEC, /changed during the check/], [OTHER, /files changed during the check/]] as Array<[string, RegExp]>) {
    const d = desk();
    write(d.ws, SPEC, specText([...PLAIN, ADDED]));
    await assertRolledBack(d, pattern, { specRun: async (ws, caseId) => { fs.appendFileSync(path.join(ws, file), '// later\n'); return { caseId, ok: true }; } });
  }
});

test('clean runs: when a case has two specs, the red one decides whichever ran last', () => {
  const results = folder();
  const lines = (...oks: boolean[]): string => oks.map((ok, index) => JSON.stringify({ caseId: ID, ok, error: `e${index}` })).join('\n');
  for (const [oks, ok] of [[[true, true], true], [[false, true], false], [[true, false], false]] as Array<[boolean[], boolean]>) {
    write(results, 'runs.jsonl', `${lines(...oks)}\n${JSON.stringify({ caseId: 'loan-002', ok: false })}\n`);
    assert.equal(latestRunForCaseSince(results, ID, 0)?.ok, ok, oks.join());
  }
});

// ---------------------------------------------------------------- stimulus gate and deletion

test('stimulus: rework that strips the event is refused by the stimulus gate', async () => {
  const d = desk({ body: WITH_STIMULUS, stimulus: true });
  write(d.ws, SPEC, specText([...PLAIN, ADDED]));
  await assertRolledBack(d, /missing-stimulus/);
});

test('stimulus: a spec that is blind, or no longer shown to be sensitive, is rolled back', async () => {
  const changed = (): Desk => {
    const d = desk({ body: WITH_STIMULUS, stimulus: true });
    write(d.ws, SPEC, specText([...WITH_STIMULUS, ADDED]));
    return d;
  };
  await assertRolledBack(changed(), /passes without its stimulus/, { deletionRun: passes });

  const priorDeletion = new Map([[ID, 'sensitive']]);
  // The copy without the event fails at the outcome, the unchanged copy passes.
  const failsOutcome: CaseRerunExecutor = async (ws, caseId) => (read(ws, SPEC).includes('request.patch') ? { caseId, ok: true } : {
    caseId, ok: false, failureClass: 'assertion' as never,
    error: `Error: ${ID}.2.a\n\nexpect(received).toBe(expected) // Object.is equality\n\nExpected: "Dune"\nReceived: "Dune Messiah"`,
  });
  const result = await verify(changed(), { deletionRun: failsOutcome, priorDeletion });
  assert.equal(result.specs[0].status, 'accepted', result.specs[0].reasons.join('\n'));
  assert.equal(result.accepted[0].deletion?.status, 'sensitive');

  await assertRolledBack(changed(), /was sensitive to its stimulus/, { deletionRun: async () => { throw new Error('no app'); }, priorDeletion });
});

test('stimulus: other specs of the case do not run in the copy without the event', async () => {
  const ws = desk({ body: WITH_STIMULUS, stimulus: true }).ws;
  const extra = 'e2e/web/loan-001-again.spec.ts';
  write(ws, extra, specText([...WITH_STIMULUS, ADDED]));
  const seen: string[][] = [];
  const specRun: CaseRerunExecutor = async (copy, caseId) => {
    seen.push(Object.keys(tree(copy)).filter((file) => file.endsWith('.spec.ts')).sort());
    return { caseId, ok: true };
  };
  for (const specPath of [SPEC, extra]) await runStimulusDeletionCheck({ workspaceDir: ws, specPath, testCase: makeCase(ID, true), specRun });
  assert.deepEqual(seen, [[SPEC, OTHER].sort(), [extra, OTHER].sort()]);
  assert.ok(fs.existsSync(path.join(ws, extra)), 'the workspace keeps both');
});

/** The rework stage on the library desk, without the engine. */
function stageOf(d: Desk, over: Partial<AuditReworkStage> & { edit: (round: number) => void }): { stage: AuditReworkStage; outputs: AutomationAreaOutput[]; control: string } {
  const control = folder();
  fs.mkdirSync(control, { recursive: true });
  const outputs = [{ kind: 'api', area: 'loans', specs: [ID, 'loan-002'].map((id) => ({ case_id: id, spec_path: id === ID ? SPEC : OTHER, state: 'verified', evidence: 'e', checked_rules: ['R1'] })) }] as AutomationAreaOutput[];
  write(d.ws, 'work/automation/api-loans.json', JSON.stringify(outputs[0]));
  const state = { version: 2, stage: 'audit', jobs: {}, updatedAt: '' } as unknown as RunState;
  const { edit, ...rest } = over;
  const stage: AuditReworkStage = {
    workspaceDir: d.ws, controlDir: control, state, config: { enabled: true, maxRounds: 2, cleanRepeats: 1 },
    areas: [{ area: 'loans', cases: d.cases }], outputs, caseOutcomes: { [ID]: 'passed', 'loan-002': 'passed' },
    profile: loadBuiltinTokenMartProfile(), specRun: passes,
    runAudit: async () => ({ kind: 'done', value: { disagreements: critique.map(({ case_id: _case, ...d1 }) => ({ ...d1, evidence_quote: 'q' })) } }),
    runWriter: async ({ round }) => { edit(round); return { kind: 'done', value: {} }; },
    pool: (items, worker) => Promise.all(items.map(worker)),
    onAccepted: () => { writeConsolidatedMapping(d.ws, stage.areas as never, outputs); },
    save: () => saveRunState(control, state),
    ...rest,
  };
  return { stage, outputs, control };
}

test('stimulus: a new spec beside the first one keeps its deletion result, so a later round still has to match it', async () => {
  const extra = 'e2e/web/loan-001-again.spec.ts';
  const d = desk({ body: WITH_STIMULUS, stimulus: true });
  let blinded = false;
  const deletionRun: CaseRerunExecutor = async (ws, caseId) => {
    if (blinded) throw new Error('no app');
    const [spec] = Object.keys(tree(ws)).filter((file) => file.includes('loan-001-'));
    return read(ws, spec).includes('request.patch') ? { caseId, ok: true } : {
      caseId, ok: false, failureClass: 'assertion' as never,
      error: `Error: ${ID}.2.a\n\nexpect(received).toBe(expected) // Object.is equality\n\nExpected: "Dune"\nReceived: "Dune Messiah"`,
    };
  };
  const { stage, outputs } = stageOf(d, { deletionRun, edit: (round) => {
    if (round === 1) return write(d.ws, extra, specText([...WITH_STIMULUS, ADDED]));
    assert.equal(deletionOf(), 'sensitive', 'round 1 kept the result of the first spec');
    blinded = true;
    write(d.ws, SPEC, specText([...WITH_STIMULUS, ADDED]));
  } });
  const table = 'work/mapping/api-loans.json';
  const deletionOf = (file = table): string => (JSON.parse(read(d.ws, file)) as { rows: Array<{ item_id: string; stimulus?: { deletion: string } }> }).rows.find((row) => row.item_id === `${ID}.2.a`)!.stimulus!.deletion;
  const { rows } = checkAndBuildAreaMapping(outputs[0], d.cases, d.ws);
  for (const row of rows) if (row.stimulus) Object.assign(row.stimulus, { deletion: 'sensitive', detail: 'fails without it' });
  writeMappingFiles(d.ws, table, rows);
  assert.equal(await runAuditReworkStage(stage), null);
  const { rounds } = stage.state.auditRework!.areas.loans;
  assert.deepEqual(rounds.map((r) => r.units[0].specs[0].status), ['accepted', 'rolled-back']);
  assert.match(rounds[1].units[0].specs[0].reasons.join(), /was sensitive to its stimulus/);
  assert.equal(read(d.ws, SPEC), specText(WITH_STIMULUS));
  assert.equal(deletionOf(), 'sensitive');
  assert.equal(deletionOf('work/mapping/loans.json'), 'sensitive', 'the final auditor reads it, too');
});

test('recovery: a crash after the accepted files were written, before the state was, puts every derived file back', async () => {
  const d = desk();
  const { stage, outputs, control } = stageOf(d, { edit: () => write(d.ws, 'e2e/web/loan-001-again.spec.ts', specText([...PLAIN, ADDED])) });
  writeMappingFiles(d.ws, 'work/mapping/api-loans.json', checkAndBuildAreaMapping(outputs[0], d.cases, d.ws).rows, 'work/mapping/api-loans.md');
  writeConsolidatedMapping(d.ws, stage.areas as never, outputs);
  const before = tree(d.ws, 'work');
  const finish = stage.onAccepted;
  stage.onAccepted = () => { finish(); throw new Error('killed'); };
  await assert.rejects(runAuditReworkStage(stage), /killed/);
  assert.match(read(d.ws, 'work/mapping/loans.md'), /loan-001-again/, 'the files were ahead of the state');
  const state = loadRunState(control);
  assert.equal(state.auditRework!.areas.loans.cycle, reworkCycle(state, 'loans'));
  assert.deepEqual(recoverPendingRework(d.ws, control, state), ['loans']);
  assert.deepEqual(tree(d.ws, 'work'), before);
  assert.deepEqual(tree(d.ws), d.before);
});

// ---------------------------------------------------------------- the mapping of an added spec

test('mapping: an added spec is held to the item ids of its case and area, and to e2e/web', () => {
  const extra = 'e2e/web/loan-001-again.spec.ts';
  const errorsOf = (text: string, over: { file?: string; helper?: string } = {}): string => {
    const d = desk();
    write(d.ws, over.file ?? extra, text);
    if (over.helper) write(d.ws, 'e2e/web/checks.ts', over.helper);
    const output = { kind: 'api', area: 'loans', specs: [{ case_id: ID, spec_path: SPEC, state: 'verified', evidence: 'e', checked_rules: ['R1'], extra_spec_paths: [over.file ?? extra] }] } as AutomationAreaOutput;
    return checkAndBuildAreaMapping(output, [d.cases[0]], d.ws, d.cases).errors.join('\n');
  };
  assert.equal(errorsOf(specText([...PLAIN, ADDED])), '');
  assert.match(errorsOf(specText([...PLAIN, "  expect(second.status(), 'loan-001.9.z').toBe(200);"])), /spec e2e\/web\/loan-001-again\.spec\.ts references unknown item id "loan-001\.9\.z"/);
  assert.match(errorsOf(specText([...PLAIN, "  expect(second.status(), 'desk-001.1.a').toBe(200);"])), /references unknown item id "desk-001\.1\.a"/);
  const imports = specText(PLAIN).replace('const API', "import { more } from './checks.ts';\nvoid more;\nconst API");
  assert.match(errorsOf(imports, { helper: "import { expect } from '@playwright/test';\nexport const more = (v: number) => { expect(v, 'desk-001.1.a').toBe(1); };\n" }), /helper e2e\/web\/checks\.ts references unknown item id "desk-001\.1\.a"/);
  assert.match(errorsOf(specText(PLAIN), { file: 'e2e/loan-001-again.spec.ts' }), /lies outside e2e\/web/);
});

test('extra specs: only an automated entry may carry them, and no writer may, whatever the case', () => {
  const extra_spec_paths = ['e2e/web/loan-009-more.spec.ts'];
  const idle = { case_id: 'loan-009', spec_path: null, state: 'not-automated', evidence: 'e', missing_need: 'a printer', checked_rules: [], extra_spec_paths };
  assert.match(validateAutomationAreaOutput({ kind: 'api', area: 'loans', specs: [idle] }).errors.join(), /extra_spec_paths needs state verified or failed/);
  const d = desk();
  const own = { case_id: ID, spec_path: SPEC, state: 'verified', evidence: 'e', checked_rules: ['R1'] };
  const gate = (stranger: object): string => checkAutomationAreaGate({ kind: 'api', area: 'loans', specs: [own, stranger] }, [d.cases[0]], d.ws, d.cases).errors.join('\n');
  assert.match(gate(idle), /extra_spec_paths needs state/);
  assert.match(gate({ ...own, case_id: 'loan-009', spec_path: 'e2e/web/loan-009-a.spec.ts', extra_spec_paths }), /case loan-009: extra_spec_paths is written by the orchestrator only/);
});

// ---------------------------------------------------------------- the pipeline

const AREA = 'auth';
const WEB = 'e2e/web/signin-001-auto.spec.ts';
const API = 'e2e/web/authapi-001-auto.spec.ts';
const FINAL = `auditor:${AREA}`;
const pipeSpec = (id: string, extra: string[] = []): string => [
  `// case: ${id}`, '// tickets: [none]', `// name: ${id}`, '// tags: [regression]',
  "import { test, expect } from '@playwright/test';",
  `test('${id}', async () => {`,
  '  const res = { status: 200, body: { open: true } };',
  `  expect(res.status, '${id}.1.a').toBe(200);`, ...extra, '});', '',
].join('\n');
const MORE = (id: string): string => `  expect(res.body.open, '${id}.1.a').toBe(true);`;

type PipeFixture = {
  /** Targets the rework audit of a round flags; default: one in round 1. */
  flags?: (round: number) => string[];
  writer?: (ws: string) => void;
  cleanRun?: CaseRerunExecutor;
  tokens?: (req: JobRequest) => number;
  answer?: (req: JobRequest) => Partial<AdapterResult> | undefined;
};

function pipe(fixture: PipeFixture = {}) {
  const ws = path.join(folder(), 'ws');
  initWorkspace('baseline-clean', ws);
  const tracker = JSON.parse(read(ws, 'inputs/tracker/all-tickets.json')) as { tickets: Array<{ key: string; status: string; type: string }> };
  const active = tracker.tickets.filter((t) => t.status !== 'done' && t.type !== 'chore' && t.type !== 'task').map((t) => t.key);
  const testCase = (id: string, type: string): TestCase => ({
    id, title: `${id} works`, type, suite: 'regression', group: 'sign-in', tickets: active.slice(0, 1), status: 'ready', covers_rules: ['R1'],
    can_fail_rationale: 'Sign-in can break.',
    steps: [{ kind: 'check', action: 'sign in', expected: 'signed in', sources: ['PRD §1.1'], items: [{ id: `${id}.1.a`, kind: 'expectation', text: 'signed in', source: 'PRD §1.1' }], ...(type === 'api' ? {} : { ui_testids: ['email-input'] }) }],
  }) as TestCase;
  const cases = [testCase('signin-001', 'regression'), testCase('authapi-001', 'api')];
  const calls: JobRequest[] = [];
  let suiteRuns = 0;
  let cleanRuns = 0;
  const fake = new FakeAdapter((req): AdapterResult => {
    calls.push(req);
    const rest = { usage: { ...EMPTY_USAGE('fake'), turns: 1, inputTokens: fixture.tokens?.(req) ?? 1 }, toolTrace: [], denials: [], provider: req.provider, model: req.model };
    const ok = (parsed: unknown): AdapterResult => {
      fs.rmSync(path.join(ws, req.outputPath), { force: true });
      return { status: 'ok', parsed, ...rest } as AdapterResult;
    };
    const special = fixture.answer?.(req);
    if (special) return { status: 'ok', ...rest, ...special } as AdapterResult;
    const role = req.role.id;
    if (role === 'watcher') {
      const packet = JSON.parse(read(ws, req.contextFiles[0])) as { tickets?: Array<{ key: string }>; changedTickets?: Array<{ key: string }> };
      const keys = [...new Set([...(packet.tickets ?? []), ...(packet.changedTickets ?? [])].map((t) => t.key))];
      return ok({ date: /\d{4}-\d{2}-\d{2}/.exec(req.contextFiles[0])![0], tickets: keys.map((key) => ({ key, group: 'no-test-impact', summary: 'Seen', next_step: 'None' })), chat: [], quoted_instructions: [] });
    }
    if (role === 'strategist') {
      return ok({
        groups: [{ id: 'sign-in', area: AREA, title: 'Sign in', inputs: ['PRD §1.1', ...active.slice(0, 1)], test_types: ['regression'], why: 'Core entry path' }],
        excluded: active.slice(1).map((key) => ({ input: key, why: 'deferred' })),
      });
    }
    if (role === 'analyst') return ok({ area: AREA, rules: [{ rule_id: 'R1', source: 'PRD §1.1', condition: 'valid sign-in', expected: 'signed in' }], cases, clarifications: [] });
    if (role === 'automation-api' || role === 'automation-web') {
      const kind = role === 'automation-api' ? 'api' : 'web';
      const id = kind === 'api' ? 'authapi-001' : 'signin-001';
      const file = kind === 'api' ? API : WEB;
      if (!isAuditReworkJob(req.jobId)) write(ws, file, pipeSpec(id));
      else if (fixture.writer) fixture.writer(ws);
      else write(ws, file, pipeSpec(id, [MORE(id)]));
      return ok({ kind, area: AREA, specs: [{ case_id: id, spec_path: file, state: 'verified', run_id: 'r', evidence: 'passed live', checked_rules: ['R1'] }] });
    }
    if (role === 'auditor') {
      const round = Number(/^auditor-rework-r(\d+):/.exec(req.jobId)?.[1] ?? 0);
      const targets = round === 0 ? [] : fixture.flags ? fixture.flags(round) : round === 1 ? ['item:signin-001.1.a'] : [];
      return ok({
        auditor_model: req.model, verdict: targets.length > 0 ? 'flag' : 'agree', checks_performed: { cases_checked: 2, specs_checked: 2, findings_checked: 0 },
        disagreements: targets.map((target_ref, index) => ({
          id: `d${index + 1}`, severity: 'high', category: 'spec-fidelity', target_ref,
          reason: 'FIRST-OPINION the body of the answer is never looked at', evidence_quote: 'signed in', suggested_fix: 'Assert the open flag of the session as well.',
        })),
        summary: 'checked',
      });
    }
    throw new Error(`unexpected role ${role}`);
  });
  const adapters: AdapterRegistry = { opencode: fake, fake };
  const control = controlDirFor(ws);
  return {
    ws, control, calls,
    suiteRuns: () => suiteRuns,
    cleanRuns: () => cleanRuns,
    state: () => loadRunState(control),
    area: () => loadRunState(control).auditRework!.areas[AREA],
    count: (prefix: string) => calls.filter((c) => c.jobId.startsWith(prefix)).length,
    run: (extra: Partial<EngineOptions> = {}): Promise<EngineOutcome> => runPipeline({
      workspaceDir: ws, adapters, concurrency: 2, autoAcceptStrategy: true, flagsProvider: () => ({}),
      suiteExecutor: async () => { suiteRuns += 1; return cases.map((c) => ({ caseId: c.id, ok: true })); },
      auditRework: { enabled: true },
      auditReworkRunner: async (dir, caseId) => { cleanRuns += 1; return fixture.cleanRun ? fixture.cleanRun(dir, caseId) : { caseId, ok: true }; },
      ...extra,
    }),
  };
}

test('pipeline: audit, rework and a cold final audit; a resume repeats nothing', async () => {
  const p = pipe();
  const outcome = await p.run();
  assert.equal(outcome.status, 'completed', outcome.message);
  assert.equal(p.count('auditor-rework-r1:'), 1);
  assert.equal(p.count('automation-web-rework-r1:'), 1);
  assert.equal(p.count('automation-api-rework'), 0, 'only the flagged surface');
  assert.equal(p.count('auditor-rework-r2:'), 0, 'one round by default');
  assert.equal(p.cleanRuns(), 3);
  assert.equal(read(p.ws, WEB), pipeSpec('signin-001', [MORE('signin-001')]));
  assert.match(read(p.ws, `work/mapping/${AREA}.md`), /signin-001-auto\.spec\.ts:9/, 'the final auditor reads a rebuilt mapping');

  assert.equal(p.area().final_audit, 'fresh');
  assert.equal(p.area().pending, undefined);
  assert.deepEqual(p.area().rounds[0].units, [{ kind: 'web', specs: [{ case_id: 'signin-001', spec_path: WEB, status: 'accepted', reasons: [], added_assertions: 1 }] }]);
  assert.equal(p.state().executionSummary!.specHash, hashSpecInputs(p.ws));

  // The writer sees the remarks and nothing else of the audit; the final auditor sees none of it.
  const writer = p.calls.find((c) => c.jobId.startsWith('automation-web-rework'))!;
  assert.match(writer.prompt, /FIRST-OPINION/);
  assert.doesNotMatch(writer.prompt, /kill|authapi-001/i);
  assert.deepEqual(writer.role.writes, ['e2e/web/', `work/audit-rework/round-1/writer/web-${AREA}.json`]);
  const final = p.calls.find((c) => c.jobId === FINAL)!;
  assert.equal(final.outputPath, `work/audit/${AREA}.json`);
  assert.doesNotMatch(`${final.prompt} ${final.contextFiles.join(' ')} ${JSON.stringify(final.role)}`, /audit-rework|FIRST-OPINION/);
  const scope = resolveShardReadScope(p.ws, final.role, { area: AREA, scope: 'area' });
  const readable = [...scope.readLiterals, ...scope.readSubpaths];
  assert.ok(readable.some((file) => file.endsWith(WEB)));
  assert.ok(!readable.some((file) => file.includes('audit-rework')));

  const before = p.calls.length;
  assert.equal((await p.run()).status, 'completed');
  assert.equal(p.calls.length, before, 'no model call');
  assert.equal(p.suiteRuns(), 1, 'the accepted specs keep the execution');
  assert.equal(p.cleanRuns(), 3);
  assert.equal((await p.run({ onlyStage: 'audit' })).status, 'completed');
  assert.equal(p.calls.length, before);
});

test('pipeline: nothing to rework means no writer, and the first audit is the final one', async () => {
  const p = pipe({ flags: () => [] });
  assert.equal((await p.run()).status, 'completed');
  assert.equal(p.count('automation-web-rework'), 0);
  assert.equal(p.count('auditor'), 1, 'one audit call in all');
  assert.equal(p.cleanRuns(), 0);
  assert.equal(p.area().final_audit, 'promoted');
  const job = p.state().jobs[FINAL];
  assert.equal(job.promotedFrom, `auditor-rework-r1:${AREA}`);
  assert.equal(job.usage.turns, 0, 'the call is counted once');
  assert.equal(read(p.ws, `work/audit/${AREA}.json`), read(p.ws, `work/audit-rework/round-1/${AREA}.json`));
  // A spec edited afterwards is audited by a new call.
  fs.appendFileSync(path.join(p.ws, WEB), '// edited by hand\n');
  assert.equal((await p.run()).status, 'completed');
  assert.equal(p.count(FINAL), 1);
  assert.equal(p.area().final_audit, 'fresh');
});

test('pipeline: a flaky rework is rolled back byte for byte and still gets a fresh final audit', async () => {
  let runs = 0;
  const p = pipe({ cleanRun: async (_ws, caseId) => { runs += 1; return { caseId, ok: runs !== 2, error: 'flaky | red' }; } });
  assert.equal((await p.run()).status, 'completed');
  assert.equal(read(p.ws, WEB), pipeSpec('signin-001'));
  assert.equal(p.area().rounds[0].units[0].specs[0].status, 'rolled-back');
  assert.equal(p.area().final_audit, 'fresh');
  assert.equal(p.count(FINAL), 1);
  const markdown = renderRunReportMarkdown(buildRunReport(p.ws));
  assert.match(markdown, /## Audit rework/);
  assert.match(markdown, /\| Specs rolled back \| 1 \|/);
  assert.match(markdown, /flaky \\\| red/);
});

test('pipeline: two rounds are the limit, and a round that accepts nothing is the last', async () => {
  const always = pipe({
    flags: () => ['item:signin-001.1.a'],
    writer: (ws) => write(ws, WEB, read(ws, WEB).replace('\n});', `\n${MORE('signin-001')}\n});`)),
  });
  assert.equal((await always.run({ auditRework: { enabled: true, maxRounds: 2, cleanRepeats: 1 } })).status, 'completed');
  assert.deepEqual([always.count('auditor-rework-'), always.count('automation-web-rework-'), always.cleanRuns(), always.count(FINAL)], [2, 2, 2, 1]);
  const idle = pipe({ flags: () => ['item:signin-001.1.a'], writer: () => {} });
  assert.equal((await idle.run({ auditRework: { enabled: true, maxRounds: 2 } })).status, 'completed');
  assert.equal(idle.count('auditor-rework-'), 1);
  assert.equal(idle.area().rounds[0].units[0].specs[0].status, 'unchanged');
  await assert.rejects(idle.run({ auditRework: { enabled: true, maxRounds: 3 } }), /maxRounds must be an integer from 0 to 2/);
});

test('pipeline: off by default for the built-in profile; an explicit wish without a runner is refused', async () => {
  const p = pipe();
  assert.equal((await p.run({ auditRework: undefined })).status, 'completed');
  assert.equal(p.count('auditor-rework'), 0);
  assert.equal(p.state().auditRework, undefined);
  assert.ok(!fs.existsSync(path.join(p.ws, 'work/audit-rework')));
  assert.equal(buildRunReport(p.ws).auditRework, undefined);
  await assert.rejects(p.run({ auditReworkRunner: undefined }), /auditRework needs auditReworkRunner/);
});

test('pipeline: a new spec becomes part of the case, its output and the execution', async () => {
  const extra = 'e2e/web/signin-001-session.spec.ts';
  const p = pipe({ writer: (ws) => write(ws, extra, pipeSpec('signin-001', [MORE('signin-001')])) });
  assert.equal((await p.run()).status, 'completed');
  const output = JSON.parse(read(p.ws, `work/automation/web-${AREA}.json`)) as AutomationAreaOutput;
  assert.deepEqual(output.specs[0].extra_spec_paths, [extra]);
  assert.deepEqual(validateAutomationAreaOutput(output).errors, []);
  assert.match(read(p.ws, `work/mapping/${AREA}.md`), /signin-001-session\.spec\.ts/);
  assert.ok(p.calls.find((c) => c.jobId === FINAL)!.contextFiles.includes(extra), 'the final auditor may read it');
  const calls = p.calls.length;
  assert.equal((await p.run()).status, 'completed');
  assert.deepEqual([p.calls.length, p.suiteRuns()], [calls, 1]);
  const target = folder();
  fs.mkdirSync(target);
  const planned = planSpecPublication(p.ws, { targetRepo: target, noGit: true, dryRun: true }).specs.map((spec) => spec.sourcePath);
  assert.deepEqual(planned.filter((file) => file.includes('signin-001')).sort(), [WEB, extra], 'both specs of the case are published');
  // A model may not claim such a spec itself.
  const { cases } = JSON.parse(read(p.ws, `work/cases/${AREA}.json`)) as { cases: TestCase[] };
  assert.match(checkAutomationAreaGate(output, cases.filter((c) => c.type !== 'api'), p.ws, cases).errors.join(), /written by the orchestrator only/);
  // New automation of the area starts over, without the old extra spec.
  const state = p.state();
  state.jobs[`automation-web:${AREA}`].inputHash = 'changed';
  saveRunState(p.control, state);
  assert.equal((await p.run({ auditRework: { enabled: false } })).status, 'completed');
  assert.ok(!fs.existsSync(path.join(p.ws, extra)));
  assert.equal(p.state().auditRework?.areas[AREA], undefined);
});

test('pipeline: a budget cap pauses before the rework, and before the final audit; a resume continues there', async () => {
  // The rework audit uses up the auditor's tokens: no writer starts.
  const early = pipe({ tokens: (req) => (req.jobId.startsWith('auditor-rework') ? 50 : 1) });
  assert.equal((await early.run({ budgetOverride: { role_token_cap: 50 } })).status, 'paused_budget');
  assert.deepEqual([early.count('auditor-rework'), early.count('automation-web-rework'), early.count(FINAL)], [1, 0, 0]);
  assert.equal(read(early.ws, WEB), pipeSpec('signin-001'));
  assert.equal((await early.run({ budgetOverride: { role_token_cap: 500 } })).status, 'completed');
  assert.deepEqual([early.count('auditor-rework'), early.count('automation-web-rework'), early.count(FINAL)], [1, 1, 1]);

  // The writer's finished job reaches the cap: its edits are judged, which costs nothing, and then the run pauses.
  const late = pipe({ tokens: (req) => (req.jobId.startsWith('automation-web-rework') ? 50 : 1) });
  assert.equal((await late.run({ budgetOverride: { role_token_cap: 50 } })).status, 'paused_budget');
  assert.equal(late.area().rounds[0].units[0].specs[0].status, 'accepted');
  assert.equal(late.area().pending, undefined);
  assert.equal(late.count(FINAL), 0);
  assert.equal((await late.run({ budgetOverride: { role_token_cap: 500 } })).status, 'completed');
  assert.deepEqual([late.count('auditor-rework'), late.count('automation-web-rework'), late.count(FINAL), late.cleanRuns()], [1, 1, 1, 3]);
});

test('pipeline: a rate limit in the writer undoes its half-done edits; a resume asks it again', async () => {
  let limited = true;
  const p = pipe({ answer: (req) => {
    if (!limited || !req.jobId.startsWith('automation-web-rework')) return undefined;
    write(req.workspaceDir, WEB, 'half a file');
    return { status: 'rate_limited', parsed: undefined, error: 'slow down' };
  } });
  assert.equal((await p.run()).status, 'paused_rate_limit');
  assert.equal(read(p.ws, WEB), pipeSpec('signin-001'));
  assert.equal(p.area().pending, undefined);
  limited = false;
  assert.equal((await p.run()).status, 'completed');
  assert.equal(p.count('auditor-rework-r1:'), 1, 'the audit of the round is not repeated');
  assert.equal(p.suiteRuns(), 1);
  assert.equal(read(p.ws, WEB), pipeSpec('signin-001', [MORE('signin-001')]));
});

test('pipeline: edits a crash left unjudged are undone before anything else runs', async () => {
  const p = pipe({ writer: () => { throw new Error('killed'); } });
  await assert.rejects(p.run(), /killed/);
  const pending = p.area().pending!;
  assert.equal(pending.kind, 'web');
  const output = `work/automation/web-${AREA}.json`;
  const outputBefore = read(p.ws, output);
  write(p.ws, WEB, 'half a file');
  write(p.ws, 'e2e/web/stray.ts', 'export {};\n');
  write(p.ws, output, '{}');
  fs.rmSync(path.join(p.ws, API));
  const state = p.state();
  assert.deepEqual(recoverPendingRework(p.ws, p.control, state), [AREA]);
  assert.deepEqual([read(p.ws, WEB), read(p.ws, API), read(p.ws, output)], [pipeSpec('signin-001'), pipeSpec('authapi-001'), outputBefore]);
  assert.ok(!fs.existsSync(path.join(p.ws, 'e2e/web/stray.ts')));
  assert.equal(state.auditRework!.areas[AREA].pending, undefined);
  // A damaged snapshot stops the run instead of trusting unjudged specs.
  write(p.control, pending.snapshot, read(p.control, pending.snapshot).replace(/"base64":"[^"]+"/, '"base64":"AAAA"'));
  assert.throws(() => recoverPendingRework(p.ws, p.control, p.state()), /damaged/);
});

test('pipeline: a crash in the last writer attempt leaves no trace in the job, and the resumed run has all attempts', async () => {
  let dead = true;
  let attempts = 0;
  const p = pipe({ writer: (ws) => {
    attempts += 1;
    if (!dead) return write(ws, WEB, pipeSpec('signin-001', [MORE('signin-001')]));
    write(ws, WEB, 'half a file');
    if (attempts === last) throw new Error('killed');
  } });
  const last = loadRolesManifest().roles['automation-web'].max_retries + 1;
  await assert.rejects(p.run(), /killed/);
  assert.equal(attempts, last);
  const jobId = `automation-web-rework-r1:${AREA}`;
  const output = `work/audit-rework/round-1/writer/web-${AREA}.json`;
  write(p.ws, output, '{}');
  const state = p.state();
  assert.equal(state.jobs[jobId].attempts, last);
  assert.deepEqual(recoverPendingRework(p.ws, p.control, state), [AREA]);
  const job = state.jobs[jobId];
  assert.deepEqual([job.status, job.attempts, job.gateErrors, job.gateWarnings, job.priorRetries], ['pending', 0, [], [], last - 1]);
  for (const key of ['inputHash', 'outputHash', 'lastError', 'finishedAt', 'warningAttempts'] as const) assert.equal(job[key], undefined, key);
  assert.ok(!fs.existsSync(path.join(p.ws, output)));
  dead = false;
  assert.equal((await p.run()).status, 'completed');
  assert.equal(attempts, last + 1);
  assert.equal(p.area().rounds[0].units[0].specs[0].status, 'accepted');
  assert.doesNotMatch(p.calls.filter((c) => c.jobId === jobId).at(-1)!.prompt, /does not parse/, 'no errors of the lost attempt');
});

test('pipeline: a crash between the accepted files and the state is undone, and the resumed run ends as if there was none', async () => {
  const p = pipe();
  const real = fs.rmSync;
  // The engine removes the audit snapshot right after an accepted rework, before the state is saved.
  const stub = mock.method(fs, 'rmSync', (target: fs.PathLike, options?: fs.RmOptions) => {
    if (String(target).endsWith('pre-audit') && read(p.ws, WEB).includes('res.body.open')) throw new Error('killed');
    return real(target, options);
  });
  try {
    await assert.rejects(p.run(), /killed/);
  } finally {
    stub.mock.restore();
  }
  assert.ok(p.area().pending);
  assert.match(read(p.ws, `work/mapping/${AREA}.md`), /signin-001-auto\.spec\.ts:9/);
  assert.equal((await p.run()).status, 'completed');
  assert.deepEqual([p.suiteRuns(), p.count('auditor-rework-r1:'), p.count('automation-web-rework-r1:'), p.count(FINAL)], [1, 1, 2, 1]);
  assert.equal(p.area().rounds[0].units[0].specs[0].status, 'accepted');
  assert.equal(p.state().executionSummary!.specHash, hashSpecInputs(p.ws));
});

test('pipeline: a writer that claims an extra spec itself is refused, and its edits are undone', async () => {
  const p = pipe({ answer: (req) => {
    if (!req.jobId.startsWith('automation-web-rework')) return undefined;
    write(req.workspaceDir, WEB, pipeSpec('signin-001', [MORE('signin-001')]));
    return { parsed: { kind: 'web', area: AREA, specs: [{ case_id: 'signin-001', spec_path: WEB, state: 'verified', run_id: 'r', evidence: 'e', checked_rules: ['R1'], extra_spec_paths: ['e2e/web/signin-001-more.spec.ts'] }] } };
  } });
  assert.equal((await p.run()).status, 'completed');
  const [spec] = p.area().rounds[0].units[0].specs;
  assert.equal(spec.status, 'rolled-back');
  assert.match(spec.reasons.join(), /extra_spec_paths is written by the orchestrator only/);
  assert.equal(read(p.ws, WEB), pipeSpec('signin-001'));
});

test('pipeline: a clean first audit of another auditor model is not taken over', async () => {
  const p = pipe({ flags: () => [] });
  assert.equal((await p.run()).status, 'completed');
  assert.equal(p.area().final_audit, 'promoted');
  const manifest = structuredClone(loadRolesManifest());
  manifest.roles.auditor.model = `${manifest.roles.auditor.model}-next`;
  assert.equal((await p.run({ manifest })).status, 'completed');
  assert.equal(p.count(FINAL), 1);
  assert.equal(p.calls.at(-1)!.model, manifest.roles.auditor.model);
  assert.equal(p.area().final_audit, 'fresh');
});

test('pipeline: one auditor for all areas is checked against an earlier rework as well', async () => {
  const p = pipe();
  assert.equal((await p.run()).status, 'completed');
  const manifest = structuredClone(loadRolesManifest());
  const auditor = manifest.roles.auditor;
  Object.assign(auditor, { sharded: 'none', reads: ['work/', 'e2e/web/'], writes: ['work/audit.json'] });
  await assert.rejects(p.run({ manifest, auditRework: undefined }), /the final audit of all areas could read work\/audit-rework/);
  assert.equal(p.count('auditor') - p.count('auditor:') - p.count('auditor-rework'), 0, 'it was not asked');
  auditor.reads = ['work/mapping/', 'work/cases/', 'e2e/web/'];
  const outcome = await p.run({ manifest, auditRework: undefined });
  assert.equal(p.calls.at(-1)!.jobId, 'auditor', outcome.message);
});

test('pipeline: a rework audit that fails its gate ends the rework, not the run', async () => {
  const p = pipe({ answer: (req) => (req.jobId.startsWith('auditor-rework') ? { parsed: { nonsense: true } } : undefined) });
  assert.equal((await p.run()).status, 'completed');
  assert.match(p.area().stopped!, /the rework audit failed/);
  assert.equal(p.area().final_audit, 'fresh');
  assert.match(renderRunReportMarkdown(buildRunReport(p.ws)), /Area auth had no rework: the rework audit failed/);
});

// ---------------------------------------------------------------- isolation and prompt

test('isolation: the final auditor is refused any way to the rework folder', () => {
  const ws = folder();
  write(ws, `work/mapping/${AREA}.md`, `| x | ${WEB}:8 |\n`);
  write(ws, WEB, pipeSpec('signin-001'));
  write(ws, `work/audit-rework/round-1/${AREA}.json`, '{}');
  const role = loadRolesManifest().roles.auditor;
  const prompt = buildAuditorPrompt(role, `work/audit/${AREA}.json`, [], AREA);
  const hidden = path.join(ws, 'work/audit-rework');
  for (const shard of [AREA, 'triage']) {
    const scope = resolveShardReadScope(ws, role, { area: shard, scope: shard === 'triage' ? 'triage' : 'area' });
    assert.ok(![...scope.readLiterals, ...scope.readSubpaths].some((file) => file.startsWith(hidden) || hidden.startsWith(`${file}/`)), shard);
    assert.doesNotThrow(() => assertFinalAuditIsolation(ws, role, shard, { contextFiles: [], prompt }));
  }
  const reads = Array.isArray(role.reads) ? role.reads : [];
  assert.throws(() => assertFinalAuditIsolation(ws, { ...role, reads: [...reads, 'work/audit-rework/'] }, AREA, { contextFiles: [], prompt }), /could read work\/audit-rework/);
  assert.throws(() => assertFinalAuditIsolation(ws, role, AREA, { contextFiles: ['work/'], prompt }), /could read/);
  assert.throws(() => assertFinalAuditIsolation(ws, role, AREA, { contextFiles: [`work/audit-rework/round-1/${AREA}.json`], prompt }), /could read/);
  assert.throws(() => assertFinalAuditIsolation(ws, role, AREA, { contextFiles: [], prompt: `${prompt} work/audit-rework/` }), /mentions/);
});

test('prompt: the writer gets the flagged cases and remarks; the module names no application', () => {
  const role = loadRolesManifest().roles['automation-api'];
  const prompt = buildAuditReworkPrompt(role, 'api', 'loans', [{ testCase: makeCase(ID, false), specPaths: [SPEC] }], critique, 'work/audit-rework/x.json', ['fix this']);
  for (const part of [SPEC, critique[0].reason, 'ADD ONLY', 'fix this', "the case's stated expected value or source reference"]) assert.ok(prompt.includes(part), part);
  assert.doesNotMatch(prompt, /cited source document|inputs\/docs/, 'the writer cannot read the documents');
  for (const file of ['../orchestrator/audit-rework.ts', '../orchestrator/audit-rework-limits.ts']) {
    assert.doesNotMatch(fs.readFileSync(new URL(file, import.meta.url), 'utf8'), /tokenmart|clearledger|checkout|\bcart\b|invoice/i);
  }
});

// ---------------------------------------------------------------- report

test('report: a damaged rework record is read without throwing, and cells are escaped', () => {
  const ws = path.join(folder(), 'ws');
  initWorkspace('baseline-clean', ws);
  const control = controlDirFor(ws);
  const report = (auditRework: unknown) => {
    saveRunState(control, { ...loadRunState(control), auditRework } as RunState);
    return buildRunReport(ws);
  };
  for (const bad of [null, 7, 'x', [], {}, { areas: null }, { areas: [] }, { areas: {} }]) assert.equal(report(bad).auditRework, undefined, JSON.stringify(bad));
  const odd = report({ max_rounds: 'two', areas: { a: null, b: { rounds: 'x' }, c: { rounds: [null, { units: [{ specs: [null, { status: 'nope' }, { status: 'accepted', added_assertions: 'many', reasons: 'x', added_specs: [1] }] }], set_aside: [3] }] } } });
  assert.doesNotThrow(() => renderRunReportMarkdown(odd));
  assert.deepEqual([odd.auditRework!.specs_accepted, odd.auditRework!.assertions_added, odd.auditRework!.max_rounds], [1, 0, 0]);
  const markdown = renderRunReportMarkdown(report({
    max_rounds: 1, clean_repeats: 3,
    areas: { 'a|b': { final_audit: 'fresh', rounds: [{ round: 1, units: [{ kind: 'web', specs: [{ case_id: 'c', spec_path: 's', status: 'rolled-back', reasons: ['x | y\n## forged'] }] }], set_aside: [{ id: 'd', target_ref: 't', reason: 'p | q' }] }] } },
  }));
  assert.match(markdown, /a\\\|b/);
  assert.match(markdown, /x \\\| y/);
  assert.match(markdown, /p \\\| q/);
  assert.doesNotMatch(markdown, /^## forged/m);
  assert.match(markdown, /at most 1 round per area[\s\S]*3 clean runs in a row/);
});

test('report: a rework audit alone does not make the audit completed', () => {
  const ws = path.join(folder(), 'ws');
  initWorkspace('baseline-clean', ws);
  const control = controlDirFor(ws);
  const report = (jobId: string) => {
    const job = { jobId, role: 'auditor', area: AREA, status: 'done', attempts: 1, provider: 'fake', model: 'm', outputPath: 'x', usage: { ...EMPTY_USAGE('fake'), turns: 1, inputTokens: 5 }, gateErrors: [] };
    saveRunState(control, { ...loadRunState(control), jobs: { [jobId]: job } } as unknown as RunState);
    return buildRunReport(ws);
  };
  const rework = report(`auditor-rework-r1:${AREA}`);
  assert.equal(rework.audit.status, 'skipped');
  assert.equal(rework.auditorPeakShardTokens?.shard, AREA);
  assert.equal(report(FINAL).audit.status, 'completed');
});

// ---------------------------------------------------------------- missing-stimulus audit defects (bench-only)

test('audit defects: the frozen twelve are unchanged, and the extension is opt-in', () => {
  const digest = crypto.createHash('sha256').update(JSON.stringify(PLANTED_AUDIT_DEFECTS.map(({ apply: _apply, ...rest }) => rest))).digest('hex');
  assert.equal(digest, '8f48da6b154beb199ef8fdedcd11abf998de49e993fd4fffc62ea95b2cc479c3');
  assert.equal(loadAuditDefects(), PLANTED_AUDIT_DEFECTS);
  assert.equal(loadAuditDefects({ includeMissingStimulus: false }), PLANTED_AUDIT_DEFECTS);
  assert.deepEqual(loadAuditDefects({ includeMissingStimulus: true }).map((d) => d.id).slice(12), ['defect-ms-01', 'defect-ms-02', 'defect-ms-03']);
  assert.equal(MISSING_STIMULUS_DEFECTS_VERSION, 1);
  assert.equal(parseAuditEvalArgs([]).includeMissingStimulus, undefined);
  assert.equal(parseAuditEvalArgs(['--include-missing-stimulus']).includeMissingStimulus, true);
  const ws = createAuditEvalWorkspace(folder());
  assert.ok(!fs.existsSync(path.join(ws, 'e2e/web/cart-005.spec.ts')));
  assert.throws(() => MISSING_STIMULUS_DEFECTS[1].apply(ws), /includeMissingStimulus/);
});

test('audit defects: clean and planted specs pass every static check, so only an auditor can tell', () => {
  const ws = createAuditEvalWorkspace(folder(), { includeMissingStimulus: true });
  const check = (label: string): void => {
    for (const area of ['checkout', 'cart'] as const) {
      const areaCases = extendedAreaCases(area);
      const output = extendedAutomationOutput(area);
      assert.deepEqual(validateAreaCasesOutput(areaCases).errors, [], label);
      assert.deepEqual(validateAutomationAreaOutput(output).errors, [], label);
      assert.deepEqual(checkAndBuildAreaMapping(output, areaCases.cases, ws).errors, [], label);
      for (const spec of output.specs) {
        const testCase = areaCases.cases.find((c) => c.id === spec.case_id)!;
        assert.deepEqual(lintSpecFile(ws, spec.spec_path!, areaCases.cases, new Set([testCase.id])).problems, [], `${label} ${spec.spec_path}`);
        const { findings } = analyzeSpecFile(path.join(ws, spec.spec_path!), ws, collectCaseItems(testCase), testCase.id);
        assert.deepEqual(findings.filter((f) => f.severity === 'error'), [], `${label} ${spec.spec_path}`);
      }
    }
  };
  check('clean');
  for (const defect of loadAuditDefects({ includeMissingStimulus: true })) defect.apply(ws);
  check('planted');
  for (const defect of MISSING_STIMULUS_DEFECTS) {
    const [, file, line] = /^spec:(.+):(\d+)$/.exec(defect.target_ref)!;
    assert.equal(read(ws, file).split('\n')[Number(line) - 1].trim(), defect.evidence_quote, defect.id);
    assert.ok(read(ws, `work/mapping/${defect.shard}.md`).includes(path.basename(file, '.spec.ts')), 'the mapping has the added case');
  }
});

test('audit defects: the harness counts a grounded flag as caught and an ungrounded one as wrong', async () => {
  const ws = createAuditEvalWorkspace(folder(), { includeMissingStimulus: true });
  const answer = (shard: string, flags: Array<{ target_ref: string; evidence_quote: string }>): AuditOutput => ({
    auditor_model: 'm', verdict: flags.length > 0 ? 'flag' : 'agree', checks_performed: { cases_checked: 5, specs_checked: 5, findings_checked: shard === 'triage' ? 3 : 0 },
    disagreements: flags.map((flag, index) => ({ id: `${shard}-${index}`, severity: 'high', category: 'spec-fidelity', reason: 'the event is missing', suggested_fix: 'perform the event', ...flag })),
    summary: 's',
  }) as AuditOutput;
  const report = await evaluateAuditorOnPlantedDefects({
    workspaceDir: ws, defects: loadAuditDefects({ includeMissingStimulus: true }), runs: 1, usdCap: 1,
    auditorRunner: (_dir, shard) => ({ costUsd: 0, output: answer(shard, [
      ...MISSING_STIMULUS_DEFECTS.filter((d) => d.shard === shard).map((d) => ({ target_ref: d.target_ref, evidence_quote: d.evidence_quote })),
      ...(shard === 'cart' ? [{ target_ref: 'case:cart-005', evidence_quote: 'this text is nowhere in the workspace' }] : []),
    ]) }),
  });
  assert.equal(report.planted_defects.length, 15);
  assert.deepEqual([...report.per_run[0].caught].sort(), ['defect-ms-01', 'defect-ms-02', 'defect-ms-03']);
  assert.equal(report.per_run[0].false_positives.length, 1);
  assert.equal(report.per_run[0].false_negatives.length, 12);
});
