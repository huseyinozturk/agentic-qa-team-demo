// Warnings that go back to the writer once (real): checks that read the same
// value twice, and rules that only blocked cases cover. The writer fixes the
// finding or says why it stands; nothing is dropped and no job fails for it.
// No model call.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EMPTY_USAGE, FakeAdapter, type AdapterResult, type JobRequest } from '../adapters/index.ts';
import { lintSpecFile, runSpecLint } from '../broker/tools.ts';
import { runValidateOutput } from '../broker/validate-output.ts';
import { sameRuleDefinition } from '../case-suggestions-v3.ts';
import { runPipeline, type EngineOutcome } from '../orchestrator/engine.ts';
import { checkAreaCasesGate, checkAutomationAreaGate } from '../orchestrator/gates.ts';
import { inlineOptOutReason, optOutReasonProblem, shownReason } from '../orchestrator/warning-routing.ts';
import { markdownCell, writeMappingFiles, type SpecMappingRow } from '../orchestrator/mapping.ts';
import { controlDirFor, initWorkspace } from '../orchestrator/workspace.ts';
import { loadBuiltinTokenMartProfile, type TargetProfile } from '../profile.ts';
import { buildPrdAnalysis, renderPrdAnalysisMarkdown } from '../prd-analysis.ts';
import { buildRunReport, renderRunReportMarkdown } from '../report.ts';
import { loadRolesManifest } from '../roles.ts';
import { validateAreaCasesOutput, validateAutomationAreaOutput, type AtomicRule, type StrategyGroup, type TestCase } from '../schemas.ts';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'warning-routing-test-')));
after(() => fs.rmSync(base, { recursive: true, force: true }));
let folders = 0;
const newFolder = (): string => {
  const dir = path.join(base, `ws-${++folders}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
const write = (root: string, relative: string, content: unknown): void => {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
};
const read = (root: string, relative: string): string => fs.readFileSync(path.join(root, relative), 'utf8');

const REASON = 'The rule says that reading an order never changes its state';
const COMMENT = `// opt-out: unstimulated-reread — ${REASON}`;

// ---------------------------------------------------------------- one flagged spec

const SPEC = 'e2e/web/ord-001-x.spec.ts';
const FLAG_LINE = 12;

/** The second read starts on FLAG_LINE - 1; `action` goes between the reads, `above` and `end` around the flagged check. */
const specText = ({ action = '', above = '', end = '', id = 'ord-001' } = {}): string => [
  `// case: ${id}`,
  '// tickets: [none]',
  `// name: ${id}`,
  '// tags: [regression]',
  "import { expect, test } from '@playwright/test';",
  `test('${id}', async () => {`,
  "  const before = await api('GET', '/orders/1', { token });",
  `  expect(before.body.state, '${id}.1.a').toBe('open');`,
  `  ${action}`,
  "  const after = await api('GET', '/orders/1', { token });",
  `  ${above}`,
  `  expect(after.body.state, '${id}.1.b').toBe('open');${end}`,
  '});',
  '',
].join('\n');

const makeCase = (id: string, over: Partial<TestCase> = {}): TestCase => ({
  id, title: `case ${id}`, type: 'api', suite: 'regression', group: 'g', tickets: [], status: 'ready', covers_rules: ['R1'],
  can_fail_rationale: 'the state can change',
  steps: [{
    kind: 'check', action: 'read the order', expected: 'it is open', sources: ['PRD §1.1'],
    items: ['a', 'b'].map((letter) => ({ id: `${id}.1.${letter}`, kind: 'expectation', text: 'the order is open', source: 'PRD §1.1' })),
  }],
  ...over,
}) as TestCase;

const ORDER_CASE = makeCase('ord-001');
const optOut = (reason: string, over: Record<string, unknown> = {}) => ({ spec_path: SPEC, item_id: 'ord-001.1.b', flag: 'unstimulated-reread', reason, ...over });
const automation = (optOuts?: unknown[]) => ({
  kind: 'api', area: 'orders',
  specs: [{ case_id: 'ord-001', spec_path: SPEC, state: 'verified', evidence: 'passed live', checked_rules: ['R1'] }],
  ...(optOuts === undefined ? {} : { warning_opt_outs: optOuts }),
});

function specWorkspace(text: string): string {
  const ws = newFolder();
  write(ws, SPEC, text);
  write(ws, 'app-facts/testids.json', { static: [], dynamic: [] });
  write(ws, 'work/cases/orders.json', { area: 'orders', rules: [], cases: [ORDER_CASE], clarifications: [] });
  return ws;
}
const specGate = (ws: string, output: unknown, routeWarnings: boolean) => checkAutomationAreaGate(output, [ORDER_CASE], ws, undefined, { routeWarnings });

test('opt-out reason: at least 15 characters that say something about the rule', () => {
  for (const reason of [REASON, 'Refund amounts must survive a page reload', '  the ledger keeps both postings  ']) {
    assert.equal(optOutReasonProblem(reason), null, reason);
  }
  for (const reason of [undefined, null, 7, '', '   ']) assert.equal(optOutReasonProblem(reason), 'it gives no reason');
  assert.match(optOutReasonProblem('reads twice')!, /shorter than 15/);
  for (const reason of ['this is intentional behavior', 'false positive, works as expected', 'aaaaaaaaaaaaaaaaaaaaaa', '....................']) {
    assert.match(optOutReasonProblem(reason) ?? 'accepted', /generic/, reason);
  }
  // Text that repeats the flag, or that only looks like text.
  for (const reason of [
    'reading twice is intentional', 'blocked because source missing', 'cannot verify expected behavior', 'the check reads the same value',
    'aaaaaaaaaa bbbbbbbbbb', 'abababababab cdcdcdcdcdcd', 'aaaaaaaabc dddddddefg', 'both reads are identical by design', 'iki kez okuma kasıtlı ve gerekli',
  ]) {
    assert.match(optOutReasonProblem(reason) ?? 'accepted', /generic/, reason);
  }
  assert.match(optOutReasonProblem('ab            cd') ?? 'accepted', /shorter than 15/, 'spaces do not count');
  for (const reason of ['ab\u200bcd' + '\u200b'.repeat(15), 'in\u200btentional be\u200bhavior', `${REASON}\u202e`, `${REASON}\u0007`, `${REASON}\0`]) {
    assert.match(optOutReasonProblem(reason) ?? 'accepted', /control or invisible/, JSON.stringify(reason));
  }
  for (const reason of [
    `The rule says that\n\treading an order\r\nnever changes it`, 'A GET must never change the order', 'Resending the webhook keeps one ledger entry',
    'Sipariş okumak durumunu değiştirmez', 'PRD §4.2 asks for an idempotent lookup',
  ]) {
    assert.equal(optOutReasonProblem(reason), null, reason);
  }
  assert.equal(shownReason('two\nlines‮ | here'), 'two lines | here');
  assert.ok(shownReason('x'.repeat(5000)).length <= 303);
});

test('opt-out comment: counts on the line of the check or directly above it, and nowhere else', () => {
  const reasonOf = (...lines: string[]) => inlineOptOutReason(lines.join('\n'), lines.findIndex((line) => line.includes('expect(')) + 1);
  assert.equal(reasonOf(COMMENT, 'expect(a).toBe(1);'), REASON);
  assert.equal(reasonOf(`expect(a).toBe(1); ${COMMENT}`), REASON);
  assert.equal(reasonOf(COMMENT, '// another note', 'expect(a).toBe(1);'), REASON);
  assert.equal(reasonOf(`/* opt-out: unstimulated-reread - ${REASON} */`, 'expect(a).toBe(1);'), REASON);
  assert.equal(reasonOf('// opt-out: unstimulated-reread', 'expect(a).toBe(1);'), '', 'an opt-out without a reason is seen as one');

  assert.equal(reasonOf('expect(a).toBe(1);'), undefined);
  assert.equal(reasonOf(COMMENT, 'const x = 1;', 'expect(a).toBe(1);'), undefined, 'code in between');
  assert.equal(reasonOf('expect(a).toBe(1);', COMMENT), undefined, 'below the check');
  assert.equal(reasonOf(`// opt-out: another-flag — ${REASON}`, 'expect(a).toBe(1);'), undefined);
  assert.equal(reasonOf(`expect(a).toBe('${COMMENT}');`), undefined, 'text in a string is no comment');
  assert.equal(reasonOf(`expect(a).toBe(\`${COMMENT}\`);`), undefined, 'nor in a template');
});

test('automation gate: a flagged check goes back with its file, line, item and both ways out', () => {
  const ws = specWorkspace(specText());
  const bounced = specGate(ws, automation(), true);
  assert.equal(bounced.ok, false);
  assert.equal(bounced.errors.length, 1);
  assert.deepEqual(bounced.routed, bounced.errors);
  const [message] = bounced.errors;
  assert.ok(message.startsWith(`flag:unstimulated-reread in ${SPEC}:${FLAG_LINE} (ord-001.1.b): `), message);
  for (const part of ['(1) Add the missing state-changing action', '(2) Only when the rule itself asks', '// opt-out: unstimulated-reread — <reason>', 'warning_opt_outs[]', 'sent back once']) {
    assert.ok(message.includes(part), part);
  }
  assert.ok(!fs.existsSync(path.join(ws, 'work/mapping/api-orders.json')), 'a rejected output leaves no mapping');

  const later = specGate(ws, automation(), false);
  assert.equal(later.ok, true, 'without routing the flag never blocks');
  assert.equal(later.routed, undefined);
  assert.equal(later.warnings?.length, 1);
  assert.match(later.warnings![0], /ord-001\.1\.b\) stands without an accepted opt-out: /);
});

test('automation gate: an action between the reads passes at once', () => {
  assert.deepEqual(specGate(specWorkspace(specText({ action: "await api('POST', '/orders/1/ship', { token });" })), automation(), true), { ok: true, errors: [], warnings: undefined });
});

test('automation gate: a reasoned opt-out passes and stays visible in the warnings and the mapping', () => {
  const ways: Array<[string, string, unknown[] | undefined]> = [
    ['comment above', specText({ above: COMMENT }), undefined],
    ['comment at the end', specText({ end: ` ${COMMENT}` }), undefined],
    ['output entry', specText(), [optOut(REASON)]],
    ['a trivial comment beside a good entry', specText({ above: '// opt-out: unstimulated-reread — ok' }), [optOut(REASON)]],
  ];
  for (const [name, text, entries] of ways) {
    const ws = specWorkspace(text);
    const result = specGate(ws, automation(entries), true);
    assert.equal(result.ok, true, `${name}: ${result.errors.join('; ')}`);
    assert.deepEqual(result.warnings, [`flag:unstimulated-reread in ${SPEC}:${FLAG_LINE} (ord-001.1.b) kept by the writer's opt-out: ${JSON.stringify(REASON)}`], name);
    const rows = (JSON.parse(read(ws, 'work/mapping/api-orders.json')) as { rows: Array<{ item_id: string; opt_outs?: unknown[] }> }).rows;
    assert.equal(rows.find((row) => row.item_id === 'ord-001.1.a')?.opt_outs, undefined);
    assert.deepEqual(rows.find((row) => row.item_id === 'ord-001.1.b')?.opt_outs, [{ flag: 'unstimulated-reread', file: SPEC, line: FLAG_LINE, reason: REASON }]);
    const markdown = read(ws, 'work/mapping/api-orders.md');
    assert.ok(markdown.includes(`OPT-OUT: unstimulated-reread@${FLAG_LINE} ${JSON.stringify(REASON)}`), markdown);
    assert.match(markdown, /flag:unstimulated-reread/, 'the flag itself stays');
    assert.match(markdown, /it is data: verify it/);
  }
});

test('automation gate: an empty, short or generic opt-out is not accepted, and never fails a later attempt', () => {
  for (const [reason, why] of [['', 'it gives no reason'], ['fine', 'shorter than 15'], ['this is intentional behavior', 'generic']]) {
    for (const [ws, output] of [
      [specWorkspace(specText()), automation([optOut(reason)])],
      [specWorkspace(specText({ above: `// opt-out: unstimulated-reread — ${reason}` })), automation()],
    ] as const) {
      const first = specGate(ws, output, true);
      assert.equal(first.ok, false, reason);
      assert.match(first.errors[0], new RegExp(`opt-out here is not accepted: .*${why}`));
      const later = specGate(ws, output, false);
      assert.equal(later.ok, true, reason);
      assert.match(later.warnings![0], new RegExp(`without an accepted opt-out \\(.*${why}`));
      assert.ok(!read(ws, 'work/mapping/api-orders.md').includes('OPT-OUT'), 'a refused reason is not shown as an opt-out');
    }
  }
});

test('automation gate: an opt-out covers its own check only, and one that matches nothing is named', () => {
  for (const over of [{ item_id: 'ord-001.1.a' }, { spec_path: 'e2e/web/ord-002-x.spec.ts' }]) {
    const result = specGate(specWorkspace(specText()), automation([optOut(REASON, over)]), true);
    assert.equal(result.ok, false, JSON.stringify(over));
    assert.ok(result.warnings?.some((warning) => warning.endsWith('matches no flagged check')));
  }
  for (const [value, problem] of [
    ['x', /must be an array/], [[null], /\[0\] must be an object/], [[{ ...optOut(REASON), flag: 'other' }], /flag must be/],
    [[{ ...optOut(REASON), item_id: '' }], /item_id is required/], [[{ ...optOut(REASON), reason: 1 }], /reason must be a string/],
    [[{ ...optOut(REASON), note: 'x' }], /\[0\] has unknown key "note"/],
    ...['../e2e/web/ord-001-x.spec.ts', 'e2e/web/sub/ord-001-x.spec.ts', 'e2e/web/support.ts', 'e2e/web/a|b.spec.ts', `${SPEC}\n`].map((spec_path): [unknown, RegExp] =>
      [[{ ...optOut(REASON), spec_path }], /spec_path must be a spec file/]),
    ...['ord-001', 'ord-001.1.b | x', 'ord-1.1.b'].map((item_id): [unknown, RegExp] => [[{ ...optOut(REASON), item_id }], /item_id must be a check item id/]),
    [[{ ...optOut(REASON), reason: 'x'.repeat(1001) }], /reason must be at most 1000 characters/],
  ] as Array<[unknown, RegExp]>) {
    assert.match(validateAutomationAreaOutput({ ...automation(), warning_opt_outs: value }).errors.join('; '), problem);
  }
});

test('mapping: a cell stays one cell, and an opt-out in a helper names its file', () => {
  assert.equal(markdownCell('a\\|b'), 'a\\\\\\|b', 'the backslash is escaped first');
  assert.equal(markdownCell('a|b\r\nx\u202ed\0e\\'), 'a\\|b x d e\\\\');
  const ws = newFolder();
  const row = (item_id: string, file: string): SpecMappingRow => ({
    case_id: 'ord-001', area: 'orders', type: 'api', state: 'verified', spec_path: SPEC, item_id, item_kind: 'expectation', item_text: 'ends in \\| x |', source: 'PRD §1.1',
    assertions: [], ast_flags: [], opt_outs: [{ flag: 'unstimulated-reread', file, line: 7, reason: `${REASON} \\| fake |` }], expected_value_found: null,
  });
  writeMappingFiles(ws, 'work/mapping/m.json', [row('ord-001.1.a', SPEC), row('ord-001.1.b', 'e2e/web/support.ts')], 'work/mapping/m.md');
  const [own, helper] = read(ws, 'work/mapping/m.md').split('\n').filter((line) => line.startsWith('| `ord-001'));
  assert.ok(own.includes('OPT-OUT: unstimulated-reread@7 "'), own);
  assert.ok(helper.includes('OPT-OUT: unstimulated-reread@e2e/web/support.ts:7 "'), helper);
  // A pipe splits a cell unless an odd number of backslashes stands before it.
  for (const line of [own, helper]) assert.equal([...line.matchAll(/(\\*)\|/g)].filter((m) => m[1].length % 2 === 0).length, 6, line);
});

test('automation gate: a real error is reported beside the warning, not hidden by it', () => {
  const ws = specWorkspace(specText().replace("'ord-001.1.a'", "'no item'"));
  const result = specGate(ws, automation(), true);
  assert.equal(result.routed?.length, 1);
  assert.ok(result.errors.length > 1);
  assert.equal(specGate(ws, automation(), false).ok, false, 'the error keeps failing');
});

test('spec_lint: says what the gate will say, on the first attempt and after it', () => {
  const ws = specWorkspace(specText());
  const ctx = (routed: boolean) => ({
    jobId: 'automation-api:orders', role: 'automation-api', area: 'orders', allowedTools: ['spec_lint'], workspaceDir: ws, controlDir: controlDirFor(ws),
    outputPath: 'work/automation/api-orders.json', gateContext: routed ? { route_warnings: true } : {},
  });
  type Lint = ReturnType<typeof lintSpecFile>;
  const lint = (routed: boolean): Lint => (runSpecLint(ctx(routed), [SPEC]) as { results: Lint[] }).results[0];
  const flagged = (entries: Lint['problems'] | undefined) => (entries ?? []).filter((entry) => entry.rule === 'unstimulated-reread');

  assert.deepEqual(flagged(lint(true).problems), [{ line: FLAG_LINE, rule: 'unstimulated-reread', message: specGate(ws, automation(), true).errors[0] }]);
  assert.equal(lint(true).warnings, undefined, 'said once, not twice');
  assert.deepEqual(flagged(lint(false).problems), []);
  assert.deepEqual(flagged(lint(false).warnings).map((w) => w.message), specGate(ws, automation(), false).warnings);

  write(ws, 'work/automation/api-orders.json', automation([optOut(REASON)]));
  assert.deepEqual(flagged(lint(true).problems), [], 'the opt-out in the saved output counts');
  assert.match(flagged(lint(true).warnings)[0].message, /kept by the writer's opt-out/);
  // One bad entry and the gate refuses the output, so the good one beside it does not count either.
  for (const broken of ['{', '[]', { warning_opt_outs: 'x' }, { warning_opt_outs: [null, 3] }, ...[
    null, [], { ...optOut(REASON), reason: 5 }, { ...optOut(REASON), extra: 1 }, { ...optOut(REASON), flag: 'other' }, { ...optOut(REASON), item_id: 'x' }, { ...optOut(REASON), spec_path: 'x' },
  ].map((bad) => ({ ...automation(), warning_opt_outs: [optOut(REASON), bad] }))]) {
    write(ws, 'work/automation/api-orders.json', broken);
    assert.equal(flagged(lint(true).problems).length, 1, JSON.stringify(broken));
    assert.equal(specGate(ws, broken, true).ok, false);
  }

  // An opt-out that matches nothing, alone or beside a refused one, reads the same in both.
  const stray = optOut(REASON, { item_id: 'ord-001.1.a' });
  for (const entries of [[stray], [optOut('fine')], [optOut('fine'), stray], [optOut(REASON), stray]]) {
    write(ws, 'work/automation/api-orders.json', automation(entries));
    assert.deepEqual(flagged(lint(false).warnings).map((w) => w.message), specGate(ws, automation(entries), false).warnings);
    const first = specGate(ws, automation(entries), true);
    assert.deepEqual(flagged(lint(true).problems).map((p) => p.message), first.routed ?? []);
    const open = / stands without an accepted opt-out/;
    assert.deepEqual(flagged(lint(true).warnings).map((w) => w.message), (first.warnings ?? []).filter((message) => !open.test(message)), 'what is sent back is not said twice');
  }
  write(ws, 'work/automation/api-orders.json', automation([optOut(REASON), optOut(REASON, { spec_path: 'e2e/web/ord-002-x.spec.ts' })]));
  assert.equal(flagged(lint(false).warnings).length, 1, 'an entry for another spec is not said here');
});

// ---------------------------------------------------------------- blocked-only rules

const GROUPS: StrategyGroup[] = [{ id: 'g', area: 'codes', title: 'Codes', inputs: ['PRD §1.1'], test_types: ['regression'], why: 'money' }];
const STATEMENTS = [{ id: 'PRD §1.1', file: 'docs/prd.md', text: 'Codes' }];
const BLOCK_REASON = 'No document names an expired campaign code to apply';
const ACK = { blocked_only_acknowledged: true, blocked_only_reason: BLOCK_REASON };
const codeCase = (id: string, rule: string, status: 'ready' | 'blocked') => makeCase(id, {
  type: 'regression', covers_rules: [rule], status, ...(status === 'blocked' ? { blocked_reason: 'no source names a code' } : {}),
} as Partial<TestCase>);

type Marks = { rule?: Record<string, unknown>; c1?: Record<string, unknown>; c2?: Record<string, unknown>; ready?: boolean };
const codes = ({ rule = {}, c1 = {}, c2, ready = false }: Marks = {}) => ({
  area: 'codes',
  rules: [
    { rule_id: 'R1', source: 'PRD §1.1', condition: 'a valid code', expected: 'a discount' },
    { rule_id: 'R2', source: 'PRD §1.1', condition: 'an expired code', expected: 'a message', ...rule },
  ],
  cases: [codeCase('codes-001', 'R1', 'ready'), codeCase('codes-002', 'R2', 'blocked'), ...(ready ? [codeCase('codes-003', 'R2', 'ready')] : [])],
  clarifications: [
    { id: 'C1', title: 'Which code has expired', kind: 'gap', gap: 'no source names a code', blocks_cases: ['codes-002'], ...c1 },
    ...(c2 ? [{ id: 'C2', title: 'Which message', kind: 'gap', gap: 'no source names it', blocks_cases: ['codes-002'], ...c2 }] : []),
  ],
});
const casesGate = (output: unknown, routeWarnings: boolean) => checkAreaCasesGate(output, GROUPS, STATEMENTS, new Set(), { routeWarnings });

test('cases gate: a blocked-only rule goes back with its rule, cases, question and both ways out', () => {
  const bounced = casesGate(codes(), true);
  assert.equal(bounced.ok, false);
  assert.deepEqual(bounced.routed, bounced.errors);
  assert.equal(bounced.errors.length, 1);
  for (const part of ['R2 (blocked: codes-002; waiting for C1)', '(1) Move every part', 'ready case', '"blocked_only_acknowledged": true', 'unblock_attempted', 'Never invent a requirement', 'sent back once']) {
    assert.ok(bounced.errors[0].includes(part), part);
  }
  assert.ok(!bounced.errors[0].includes('R1 ('), 'a rule with a ready case is not named');

  const later = casesGate(codes(), false);
  assert.equal(later.ok, true, 'without routing nobody is forced to write an expectation');
  assert.match(later.warnings!.join('\n'), /1 of 2 rule\(s\) in area "codes" are covered only by blocked cases/);
});

test('cases gate: a ready case for the documented part passes at once', () => {
  assert.deepEqual(casesGate(codes({ ready: true }), true), { ok: true, errors: [], warnings: undefined });
});

test('cases gate: an acknowledgement on the rule or on every blocking question passes and stays visible', () => {
  const accepted: Array<[string, Marks]> = [
    ['rule', { rule: ACK }],
    ['rule, unblock_attempted', { rule: { blocked_only_acknowledged: true, unblock_attempted: 'Searched every design note for an expired code' } }],
    ['the only question', { c1: ACK }],
    ['both questions', { c1: ACK, c2: ACK }],
    ['a hollow note on the rule, a good one on the question', { rule: { blocked_only_acknowledged: true }, c1: ACK }],
  ];
  for (const [name, marks] of accepted) {
    const result = casesGate(codes(marks), true);
    assert.equal(result.ok, true, `${name}: ${result.errors.join('; ')}`);
    assert.match(result.warnings!.join('\n'), /are covered only by blocked cases/, name);
    assert.match(result.warnings!.join('\n'), /rule R2 is untested \(blocked-only\), acknowledged by the analyst: "/, name);
  }
  const refused: Array<[string, Marks, RegExp]> = [
    ['no reason', { rule: { blocked_only_acknowledged: true } }, /not accepted: it gives no reason/],
    ['short', { rule: { ...ACK, blocked_only_reason: 'blocked' } }, /shorter than 15/],
    ['generic', { rule: { ...ACK, blocked_only_reason: 'blocked by a clarification' } }, /generic/],
    ['a reason without the acknowledgement', { rule: { blocked_only_reason: BLOCK_REASON } }, /waiting for C1\)/],
    ['one of two questions', { c1: ACK, c2: {} }, /waiting for C1, C2/],
  ];
  for (const [name, marks, why] of refused) {
    const first = casesGate(codes(marks), true);
    assert.equal(first.ok, false, name);
    assert.match(first.errors[0], why, name);
    assert.equal(casesGate(codes(marks), false).ok, true, name);
  }
  const shape = validateAreaCasesOutput(codes({ rule: { blocked_only_acknowledged: 'yes' }, c1: { unblock_attempted: 3 } })).errors.join('; ');
  assert.match(shape, /rules\[1\]\.blocked_only_acknowledged must be boolean/);
  assert.match(shape, /clarifications\[0\]\.unblock_attempted must be a string/);
  const long = 'a long note '.repeat(100);
  const tooLong = validateAreaCasesOutput(codes({ rule: { ...ACK, blocked_only_reason: long }, c1: { unblock_attempted: long } })).errors.join('; ');
  assert.match(tooLong, /rules\[1\]\.blocked_only_reason must be at most 1000 characters/);
  assert.match(tooLong, /clarifications\[0\]\.unblock_attempted must be at most 1000 characters/);
});

test('reports: malformed workspace JSON is read as far as it goes and never throws', () => {
  const ws = newFolder();
  const odd = [5, null, 'x', [], [[]], {}];
  write(ws, 'inputs/statement-inventory.json', { statements: STATEMENTS });
  const mapped = (item_id: string, opt_outs: unknown) => ({ case_id: 'codes-001', item_id, area: 'codes', assertions: [], ast_flags: [], opt_outs });
  const kept = { flag: 'unstimulated-reread', file: SPEC, line: 7, reason: 'a \\| b' };
  write(ws, 'work/mapping/spec-mapping.json', {
    rows: [mapped('codes-001.1.a', [null]), mapped('codes-001.1.b', [...odd, { ...kept, line: 'x' }, { ...kept, file: 3 }, { ...kept, reason: { a: 1 } }, kept]), mapped('codes-001.1.c', 'text')],
  });
  const good = codes();
  const variants: Array<[string, unknown, number]> = [
    ['only a number', { ...good, clarifications: [5] }, 1],
    ['odd clarifications', { ...good, clarifications: [...odd, { id: 7, title: 'x' }, { id: '', title: 'x' }, { id: 'C1', title: { a: 1 }, blocks_cases: 'codes-002' }, { id: 'C2', title: 'two\nlines\u202e', blocks_cases: ['codes-002', 4] }] }, 1],
    ['odd rules and cases', { ...good, rules: [...odd, ...good.rules], cases: [...odd, ...good.cases, { id: 'codes-009', status: 'blocked', covers_rules: [5, 'R2'], blocked_reason: { a: 1 }, steps: [...odd, { sources: 5, items: odd }] }] }, 1],
    ['no lists', { area: 'codes', rules: 5, cases: 'x', clarifications: {} }, 0],
    ['a list', [], 0],
  ];
  for (const [name, content, blockedOnly] of variants) {
    write(ws, 'work/cases/codes.json', content);
    const report = buildRunReport(ws);
    assert.equal(report.warningRouting?.blocked_only.length, blockedOnly, name);
    assert.deepEqual(report.warningRouting?.opt_outs, [{ ...kept, item_ids: ['codes-001.1.b'] }], name);
    assert.ok(renderRunReportMarkdown(report).includes('| a \\\\\\| b |'), name);
    const prd = buildPrdAnalysis(ws);
    assert.equal(prd.blocked_only?.length ?? 0, blockedOnly, name);
    renderPrdAnalysisMarkdown(prd);
  }
  write(ws, 'work/cases/codes.json', variants[1][1]);
  assert.deepEqual(buildRunReport(ws).warningRouting?.blocked_only[0].clarifications, [{ id: 'C2', title: 'two lines' }], 'only a question with an id counts, and its title is one plain line');
});

test('validate_output: answers as the gate of the same attempt', async () => {
  const ws = newFolder();
  write(ws, 'work/cases/codes.json', codes());
  const check = (routed: boolean) => runValidateOutput({
    jobId: 'analyst:codes', role: 'analyst', area: 'codes', allowedTools: ['validate_output'], workspaceDir: ws, controlDir: controlDirFor(ws), outputPath: 'work/cases/codes.json',
    gateContext: { groups: GROUPS, statements: STATEMENTS, ticket_keys: [], require_v2: false, ...(routed ? { route_warnings: true } : {}) },
  });
  const first = await check(true);
  assert.equal(first.ok, false);
  assert.deepEqual(first.errors, casesGate(codes(), true).errors);
  assert.equal((await check(false)).ok, true);
});

test('case suggestions: an acknowledgement does not make a rule another rule', () => {
  const plain = codes().rules[1] as AtomicRule;
  assert.equal(sameRuleDefinition(plain, codes({ rule: ACK }).rules[1] as AtomicRule), true);
  assert.equal(sameRuleDefinition(plain, { ...plain, expected: 'another message' }), false);
});

// ---------------------------------------------------------------- the engine

type Answer = (attempt: number, req: JobRequest) => unknown;
type Run = { ws: string; outcome: EngineOutcome; calls: JobRequest[] };
/** The provider answers with a rate limit, so the run pauses. */
const RATE_LIMITED = Symbol('rate limited');
/** `ws`: go on in the workspace of an earlier run. `onCall` sees a job's request before anything is written for it. */
type RunOptions = { ws?: string; profile?: TargetProfile; onCall?: (req: JobRequest) => void };

/** A run up to automation: one ready API case, and one rule that only a blocked case covers. `null` breaks the output. */
async function pipeline(answers: { analyst?: Answer; spec?: (attempt: number) => string; automation?: (attempt: number, output: object) => unknown }, options: RunOptions = {}): Promise<Run> {
  const ws = options.ws ?? path.join(newFolder(), 'ws');
  if (!options.ws) initWorkspace('baseline-clean', ws);
  const tickets = (JSON.parse(read(ws, 'inputs/tracker/all-tickets.json')) as { tickets: Array<{ key: string; status: string; type: string }> }).tickets
    .filter((t) => t.status !== 'done' && t.type !== 'chore' && t.type !== 'task').map((t) => t.key);
  const calls: JobRequest[] = [];
  const attempts = new Map<string, number>();
  const fake = new FakeAdapter((req: JobRequest): AdapterResult => {
    calls.push(req);
    options.onCall?.(req);
    const attempt = (attempts.get(req.jobId) ?? 0) + 1;
    attempts.set(req.jobId, attempt);
    const answer = (): unknown => {
      if (req.role.id === 'strategist') {
        return {
          groups: [{ id: 'g', area: 'orders', title: 'Orders', inputs: ['PRD §1.1'], test_types: ['api'], why: 'money' }],
          excluded: tickets.map((input) => ({ input, why: 'not part of this test' })),
        };
      }
      if (req.role.id === 'analyst') return answers.analyst ? answers.analyst(attempt, req) : analysis({ ready: true });
      if (req.role.id === 'automation-api') {
        write(ws, SPEC, answers.spec?.(attempt) ?? specText());
        return answers.automation ? answers.automation(attempt, automation()) : automation();
      }
      throw new Error(`unexpected role ${req.role.id}`);
    };
    const parsed = answer();
    const base = { usage: { ...EMPTY_USAGE('fake'), costUsd: 0, turns: 1 }, toolTrace: [], denials: [], provider: req.provider, model: req.model };
    if (parsed === RATE_LIMITED) return { ...base, status: 'rate_limited', error: 'slow down' } as AdapterResult;
    fs.rmSync(path.join(ws, req.outputPath), { force: true });
    return { ...base, status: 'ok', parsed } as AdapterResult;
  });
  const outcome = await runPipeline({
    workspaceDir: ws, adapters: { opencode: fake, fake }, autoAcceptStrategy: true, suiteExecutor: async () => [], fromStage: 'strategist', toStage: 'automation', flagsProvider: () => ({}),
    ...(options.profile === undefined ? {} : { profile: options.profile }),
  });
  return { ws, outcome, calls };
}

/** `ready`: the ready case also covers the documented part of the blocked rule. */
const analysis = ({ ready = false, ...marks }: Marks = {}) => {
  const output = codes(marks);
  return { ...output, area: 'orders', cases: [ready ? { ...ORDER_CASE, covers_rules: ['R1', 'R2'] } : ORDER_CASE, ...output.cases.slice(1)] };
};
const STIMULATED = specText({ action: "await api('POST', '/orders/1/ship', { token });" });
const jobCalls = (run: Run, jobId: string): JobRequest[] => run.calls.filter((call) => call.jobId === jobId);
const jobOf = (run: Run, role: string) => Object.values(run.outcome.state.jobs).find((job) => job.jobId.startsWith(`${role}:`))!;
const reportOf = (run: Run) => buildRunReport(run.ws);

test('engine: a warning goes back once, the fix passes, and only the retry prompt changes', async () => {
  const run = await pipeline({
    analyst: (attempt) => analysis({ ready: attempt > 1 }),
    spec: (attempt) => (attempt > 1 ? STIMULATED : specText()),
  });
  assert.equal(run.outcome.status, 'completed', run.outcome.message);
  for (const role of ['analyst', 'automation-api']) {
    const job = jobOf(run, role);
    const calls = jobCalls(run, job.jobId);
    assert.equal(calls.length, 2, role);
    assert.equal(job.warningRoundUsed, true);
    assert.deepEqual(job.gateWarnings, [], 'the kept output has no warning left');
    assert.deepEqual(calls.map((call) => call.gateContext?.route_warnings), [true, undefined], 'the broker tools follow the attempt');
    const needle = role === 'analyst' ? 'blocked-only rules in area' : 'flag:unstimulated-reread in';
    assert.ok(!calls[0].prompt.includes(needle), 'the first prompt says nothing about it');
    assert.ok(calls[1].prompt.includes(needle));
  }
  const report = reportOf(run);
  assert.deepEqual(report.warningRouting, { rounds: [jobOf(run, 'analyst').jobId, jobOf(run, 'automation-api').jobId].sort(), opt_outs: [], blocked_only: [] });
});

test('engine: a writer that changes nothing passes the second time, and the report says so', async () => {
  const run = await pipeline({ analyst: () => analysis() });
  assert.equal(run.outcome.status, 'completed', run.outcome.message);
  for (const role of ['analyst', 'automation-api']) {
    const job = jobOf(run, role);
    assert.equal(job.status, 'done');
    assert.equal(jobCalls(run, job.jobId).length, 2, `${role}: never more than one round`);
  }
  const report = reportOf(run);
  assert.deepEqual(report.warningRouting?.blocked_only.map((rule) => [rule.area, rule.rule_id, rule.acknowledged]), [['orders', 'R2', false]]);
  assert.match(jobOf(run, 'automation-api').gateWarnings!.join('\n'), /stands without an accepted opt-out/);
  const markdown = renderRunReportMarkdown(report);
  assert.match(markdown, /## Untested rules and kept warnings/);
  assert.match(markdown, /\| orders \| R2 \| codes-002 \| C1 "Which code has expired" \| \*\*no\*\* \|/);
});

test('engine: an accepted reason passes, and the reports show it', async () => {
  const run = await pipeline({
    analyst: (attempt) => analysis(attempt > 1 ? { rule: ACK } : {}),
    automation: (attempt, output) => (attempt > 1 ? { ...output, warning_opt_outs: [optOut(REASON)] } : output),
  });
  assert.equal(run.outcome.status, 'completed', run.outcome.message);
  const report = reportOf(run);
  assert.deepEqual(report.warningRouting?.opt_outs, [{ flag: 'unstimulated-reread', file: SPEC, line: FLAG_LINE, item_ids: ['ord-001.1.b'], reason: REASON }]);
  const markdown = renderRunReportMarkdown(report);
  assert.ok(markdown.includes(REASON));
  assert.ok(markdown.includes(`yes: ${BLOCK_REASON}`));

  const prd = buildPrdAnalysis(run.ws);
  assert.deepEqual(prd.blocked_only?.map((rule) => [rule.rule_id, rule.reason]), [['R2', BLOCK_REASON]]);
  const prdText = renderPrdAnalysisMarkdown(prd);
  assert.match(prdText, /## Untested rules \(blocked-only\)/);
  assert.match(prdText, /\| R2 \| orders \| .*\*\*\[untested: blocked-only\]\*\* \|/);
  assert.doesNotMatch(prdText, /\| R1 \| orders \| .*untested/);
});

test('engine: a reason given at once costs no round', async () => {
  const run = await pipeline({ analyst: () => analysis({ rule: ACK }), spec: () => specText({ above: COMMENT }) });
  assert.equal(run.outcome.status, 'completed', run.outcome.message);
  for (const role of ['analyst', 'automation-api']) {
    assert.equal(jobCalls(run, jobOf(run, role).jobId).length, 1, role);
    assert.equal(jobOf(run, role).warningRoundUsed, undefined, role);
  }
  const { warningRouting } = reportOf(run);
  assert.deepEqual([warningRouting?.rounds, warningRouting?.opt_outs.length, warningRouting?.blocked_only.length], [[], 1, 1]);
});

test('engine: the round for a warning does not use up a retry for errors, and an error keeps its limit', async () => {
  const retries = loadRolesManifest().roles.analyst.max_retries;
  const warnedThenBroken = await pipeline({ analyst: (attempt) => (attempt === 1 ? analysis() : { area: 'orders' }) });
  assert.equal(warnedThenBroken.outcome.status, 'failed');
  assert.equal(jobCalls(warnedThenBroken, 'analyst:orders').length, 1 + 1 + retries);

  const alwaysBroken = await pipeline({ analyst: () => ({ area: 'orders' }) });
  assert.equal(jobCalls(alwaysBroken, 'analyst:orders').length, 1 + retries, 'no extra attempt without a warning round');

  const brokenThenWarned = await pipeline({ analyst: (attempt) => (attempt === 1 ? { area: 'orders' } : analysis()), spec: () => STIMULATED });
  assert.equal(brokenThenWarned.outcome.status, 'completed', brokenThenWarned.outcome.message);
  const calls = jobCalls(brokenThenWarned, 'analyst:orders');
  assert.equal(calls.length, 3, 'an output that fails its schema does not spend the round');
  assert.deepEqual(calls.map((call) => call.gateContext?.route_warnings), [true, true, undefined]);
  assert.ok(!calls[1].prompt.includes('blocked-only rules in area'));
  assert.ok(calls[2].prompt.includes('blocked-only rules in area'));
  assert.equal(reportOf(brokenThenWarned).warningRouting?.blocked_only.length, 1, 'and the report still names the rule');

  const warnedLast = await pipeline({ analyst: (attempt) => (attempt <= retries ? { area: 'orders' } : analysis()), spec: () => STIMULATED });
  assert.equal(warnedLast.outcome.status, 'completed', warnedLast.outcome.message);
  assert.equal(jobCalls(warnedLast, 'analyst:orders').length, 1 + retries + 1, 'a round on the last attempt still gets its answer');
});

test('engine: a paused job keeps its round for the same input and starts afresh for a new one', async () => {
  const pausedAfterRound = async () => {
    const run = await pipeline({ analyst: (attempt) => (attempt === 1 ? analysis() : RATE_LIMITED) });
    assert.equal(run.outcome.status, 'paused_rate_limit');
    const job = jobOf(run, 'analyst');
    assert.deepEqual([job.status, job.attempts, job.warningRoundUsed, job.warningAttempts], ['paused_rate_limit', 1, true, 1]);
    return run.ws;
  };
  const answers = { analyst: () => analysis(), spec: () => STIMULATED };

  const same = await pipeline(answers, { ws: await pausedAfterRound() });
  assert.equal(same.outcome.status, 'completed', same.outcome.message);
  const resumed = jobCalls(same, 'analyst:orders');
  assert.deepEqual(resumed.map((call) => [call.attempt, call.gateContext?.route_warnings]), [[2, undefined]]);
  assert.ok(resumed[0].prompt.includes('blocked-only rules in area'), 'the feedback is still there');

  const ws = await pausedAfterRound();
  fs.appendFileSync(path.join(ws, 'inputs/flows.md'), '\nA new line.\n');
  write(ws, 'work/cases/orders.json', analysis({ rule: ACK }));
  const present: boolean[] = [];
  const changed = await pipeline(answers, { ws, onCall: (req) => { if (req.role.id === 'analyst') present.push(fs.existsSync(path.join(ws, req.outputPath))); } });
  assert.equal(changed.outcome.status, 'completed', changed.outcome.message);
  const fresh = jobCalls(changed, 'analyst:orders');
  assert.deepEqual(fresh.map((call) => [call.attempt, call.gateContext?.route_warnings]), [[1, true], [2, undefined]]);
  assert.ok(!fresh[0].prompt.includes('blocked-only rules in area'), 'feedback on the old input is gone');
  assert.equal(present[0], false, 'and so is the old output');
});

test('engine: a new input counts the retries of a paused job before it starts again', async () => {
  const run = await pipeline({ analyst: (attempt) => (attempt < 3 ? { area: 'orders' } : RATE_LIMITED) });
  assert.equal(jobOf(run, 'analyst').attempts, 2);
  fs.appendFileSync(path.join(run.ws, 'inputs/flows.md'), '\nA new line.\n');
  const again = await pipeline({ analyst: () => analysis({ ready: true }), spec: () => STIMULATED }, { ws: run.ws });
  const job = jobOf(again, 'analyst');
  assert.deepEqual([job.status, job.attempts, job.priorRetries, job.gateErrors], ['done', 1, 1, []]);
});

test('engine: a reopened job starts without its old output, so spec_lint cannot count an old opt-out', async () => {
  const first = await pipeline({ automation: (_attempt, output) => ({ ...output, warning_opt_outs: [optOut(REASON)] }) });
  assert.equal(jobCalls(first, 'automation-api:orders').length, 1);
  fs.appendFileSync(path.join(first.ws, 'app-facts/urls.json'), '\n');
  const linted: unknown[] = [];
  const second = await pipeline({}, {
    ws: first.ws,
    onCall: (req) => {
      if (req.role.id !== 'automation-api') return;
      const ctx = { jobId: req.jobId, role: req.role.id, area: req.area, allowedTools: ['spec_lint'], workspaceDir: first.ws, controlDir: controlDirFor(first.ws), outputPath: req.outputPath, gateContext: req.gateContext };
      const [result] = (runSpecLint(ctx, [SPEC]) as { results: Array<ReturnType<typeof lintSpecFile>> }).results;
      linted.push([fs.existsSync(path.join(first.ws, req.outputPath)), result.problems.some((problem) => problem.rule === 'unstimulated-reread')]);
    },
  });
  assert.equal(second.outcome.status, 'completed', second.outcome.message);
  assert.deepEqual(linted[0], [false, true]);
  assert.equal(jobOf(second, 'automation-api').warningRoundUsed, true);
});

test('engine: a skipped job keeps its round, and the same input gets no second one', async () => {
  const first = await pipeline({});
  assert.equal(jobCalls(first, 'automation-api:orders').length, 2);
  const profile = structuredClone(loadBuiltinTokenMartProfile());
  profile.surfaces.api.enabled = false;
  const skipped = await pipeline({}, { ws: first.ws, profile });
  assert.equal(skipped.outcome.status, 'completed', skipped.outcome.message);
  const job = jobOf(skipped, 'automation-api');
  assert.deepEqual([job.status, job.warningRoundUsed, job.warningAttempts], ['skipped', true, 1]);
  assert.ok(reportOf(skipped).warningRouting?.rounds.includes('automation-api:orders'));

  const back = await pipeline({}, { ws: first.ws });
  assert.equal(back.outcome.status, 'completed', back.outcome.message);
  assert.deepEqual(jobCalls(back, 'automation-api:orders').map((call) => call.gateContext?.route_warnings), [undefined]);
});
