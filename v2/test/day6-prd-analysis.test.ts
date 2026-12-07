import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkAreaCasesGate,
  checkStatementPartsCoverage,
  summarizeAreaCasesV2,
} from '../orchestrator/gates.ts';
import { buildAnalystPrompt } from '../prompts.ts';
import { loadRolesManifest } from '../roles.ts';
import { validateAreaCasesOutput, type StrategyGroup } from '../schemas.ts';

const inventory = [{ id: 'PRD §1.1', file: 'docs/prd.md', text: 'A user signs in with a code. Examples are illustrative. The code is used once.' }];
const groups: StrategyGroup[] = [
  {
    id: 'auth',
    area: 'auth',
    title: 'Authentication',
    inputs: ['PRD §1.1'],
    test_types: ['regression'] as const,
    why: 'coverage',
  },
];

function validV2(): Record<string, unknown> {
  return {
    schema_version: 2,
    area: 'auth',
    statement_parts: [
      {
        statement_id: 'PRD §1.1',
        parts: [
          {
            part_id: 'p-1',
            text: 'A user signs in with a code.',
            kind: 'testable',
            rule_ids: ['PRD §1.1-R1'],
          },
          {
            part_id: 'p-2',
            text: 'Examples are illustrative.',
            kind: 'informational',
            reason: 'This is a cross-reference for readers, not a behavior.',
          },
          {
            part_id: 'p-3',
            text: 'The code is used once.',
            kind: 'needs_clarification',
            clarification_id: 'C1',
          },
        ],
      },
    ],
    rules: [
      {
        rule_id: 'PRD §1.1-R1',
        source: 'PRD §1.1',
        condition: 'a user signs in with a code',
        expected: 'sign-in succeeds',
      },
    ],
    cases: [
      {
        id: 'auth-001',
        title: 'Sign in with a code',
        type: 'regression',
        suite: 'regression',
        group: 'auth',
        tickets: [],
        status: 'ready',
        covers_rules: ['PRD §1.1-R1'],
        can_fail_rationale: 'A rejected code would make the expected sign-in assertion fail.',
        steps: [
          {
            kind: 'check',
            action: 'submit a code',
            expected: 'sign-in succeeds',
            sources: ['PRD §1.1'],
            items: [
              {
                id: 'auth-001.1.a',
                kind: 'expectation',
                text: 'sign-in succeeds',
                source: 'PRD §1.1',
                expected_kind: 'literal',
                expected_value: true,
              },
              {
                id: 'auth-001.1.b',
                kind: 'expectation',
                text: 'the resulting state matches the state read before submission',
                source: 'PRD §1.1',
                expected_kind: 'derived',
                derived_from: 'state captured before submission',
              },
            ],
          },
        ],
      },
    ],
    clarifications: [
      {
        id: 'C1',
        title: 'Clarify one-time code behavior',
        kind: 'gap',
        gap: 'The source does not define the repeated-use outcome.',
      },
    ],
  };
}

function gate(value: unknown) {
  return checkAreaCasesGate(value, groups, inventory, new Set());
}

test('schema_version 2 validates traceability and produces deterministic counts', () => {
  const value = validV2();
  assert.equal(validateAreaCasesOutput(value).ok, true);
  assert.equal(gate(value).ok, true);
  assert.deepEqual(summarizeAreaCasesV2(value as never), {
    schema_version: 2,
    statements_decomposed: 1,
    testable_parts: 1,
    informational_parts: 1,
    needs_clarification_parts: 1,
    literal_expectations: 1,
    derived_expectations: 1,
  });
});

test('statement coverage names omitted text at the start, middle, and end', () => {
  const cases: Array<{ name: string; omit: number; text: string }> = [
    { name: 'start', omit: 0, text: 'A user signs in with a code' },
    { name: 'middle', omit: 1, text: 'Examples are illustrative' },
    { name: 'end', omit: 2, text: 'The code is used once' },
  ];
  for (const omitted of cases) {
    const value = validV2();
    const parts = (value.statement_parts as Array<{ parts: unknown[] }>)[0].parts;
    parts.splice(omitted.omit, 1);
    const result = gate(value);
    assert.equal(result.ok, false, omitted.name);
    assert.ok(result.errors.some((error) => error.includes(`"${omitted.text}"`)), omitted.name);
  }
});

test('paraphrased and out-of-order parts are rejected', () => {
  const paraphrased = validV2();
  (paraphrased.statement_parts as Array<{ parts: Array<{ text: string }> }>)[0].parts[0].text =
    'A person signs in using a code.';
  const paraphraseResult = gate(paraphrased);
  assert.equal(paraphraseResult.ok, false);
  assert.ok(paraphraseResult.errors.some((error) => error.includes('does not match statement text in order')));

  const outOfOrder = validV2();
  const outOfOrderParts = (outOfOrder.statement_parts as Array<{ parts: unknown[] }>)[0].parts;
  outOfOrderParts.reverse();
  const orderResult = gate(outOfOrder);
  assert.equal(orderResult.ok, false);
  assert.ok(orderResult.errors.some((error) => error.includes('does not match statement text in order')));

  assert.ok(
    checkStatementPartsCoverage('PRD §1.1', inventory[0].text, [
      { part_id: 'empty', text: '---', kind: 'informational', reason: 'no behavior' },
    ]).some((error) => error.includes('part "empty" has no text')),
  );
});

test('informational parts need reasons and can be the only content without rules', () => {
  const value = validV2();
  const part = (value.statement_parts as Array<{ parts: Array<Record<string, unknown>> }>)[0].parts[1];
  delete part.reason;
  assert.equal(validateAreaCasesOutput(value).ok, false);

  const informationalOnly = validV2();
  informationalOnly.statement_parts = [
    {
      statement_id: 'PRD §1.1',
      parts: [{ part_id: 'p-info', text: inventory[0].text, kind: 'informational', reason: 'context only' }],
    },
  ];
  informationalOnly.rules = [];
  informationalOnly.cases = [];
  informationalOnly.clarifications = [];
  assert.equal(validateAreaCasesOutput(informationalOnly).ok, true);
  assert.equal(gate(informationalOnly).ok, true);
  assert.equal(summarizeAreaCasesV2(informationalOnly as never).informational_parts, 1);
});

test('needs_clarification requires a gap and every gap must be referenced', () => {
  const missing = validV2();
  (missing.statement_parts as Array<{ parts: Array<Record<string, unknown>> }>)[0].parts[2].clarification_id =
    'C9';
  assert.equal(validateAreaCasesOutput(missing).ok, true);
  assert.ok(gate(missing).errors.some((error) => error.includes('must reference a gap clarification')));

  const conflict = validV2();
  conflict.clarifications = [
    {
      id: 'C1',
      title: 'Source conflict',
      kind: 'conflict',
      sources: ['PRD §1.1', 'TM-101 AC1'],
      resolution: 'Use the higher-ranked source.',
    },
  ];
  assert.ok(gate(conflict).errors.some((error) => error.includes('must reference a gap clarification')));

  const floating = validV2();
  (floating.clarifications as Array<Record<string, unknown>>).push({
    id: 'C2',
    title: 'Another gap',
    kind: 'gap',
    gap: 'An expected result is not stated.',
  });
  assert.ok(gate(floating).errors.some((error) => error.includes('gap clarification C2 is not referenced')));
});

test('schema_version 2 requires statement-anchored rule IDs', () => {
  const unanchored = validV2();
  (unanchored.rules as Array<Record<string, unknown>>)[0].rule_id = 'R1';
  assert.ok(validateAreaCasesOutput(unanchored).errors.some((error) => error.includes('anchored to source')));

  const wrongStatement = validV2();
  (wrongStatement.rules as Array<Record<string, unknown>>)[0].rule_id = 'PRD §1.2-R1';
  assert.ok(validateAreaCasesOutput(wrongStatement).errors.some((error) => error.includes('anchored to source')));
});

test('schema_version 2 validates literal and derived expectation metadata', () => {
  const variants = [
    {
      change(item: Record<string, unknown>) {
        item.expected_kind = 'derived';
        delete item.derived_from;
      },
      text: 'derived_from is required',
    },
    {
      change(item: Record<string, unknown>) {
        item.expected_kind = 'literal';
        delete item.expected_value;
      },
      text: 'expected_value is required',
    },
    {
      change(item: Record<string, unknown>) {
        item.expected_kind = 'literal';
        item.expected_value = 'fixed';
        item.derived_from = 'runtime value';
      },
      text: 'derived_from must not be set',
    },
    {
      change(item: Record<string, unknown>) {
        item.expected_kind = 'derived';
        delete item.expected_value;
        item.derived_from = 'runtime value';
        item.expected_value = 10;
      },
      text: 'expected_value must not be set',
    },
  ];
  for (const variant of variants) {
    const value = validV2();
    const item = (value.cases as Array<{ steps: Array<{ items: Record<string, unknown>[] }> }>)[0].steps[0].items[0];
    variant.change(item);
    const result = validateAreaCasesOutput(value);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.includes(variant.text)));
  }
});

test('schema_version 1 and omitted schema_version retain the frozen shape', () => {
  for (const schemaVersion of [1, undefined]) {
    const value = validV2();
    if (schemaVersion === undefined) delete value.schema_version;
    else value.schema_version = schemaVersion;
    delete value.statement_parts;
    (value.rules as Array<Record<string, unknown>>)[0].rule_id = 'R1';
    (value.cases as Array<Record<string, unknown>>)[0].covers_rules = ['R1'];
    const item = (value.cases as Array<{ steps: Array<{ items: Record<string, unknown>[] }> }>)[0].steps[0].items;
    for (const checkItem of item) {
      delete checkItem.expected_kind;
      delete checkItem.expected_value;
      delete checkItem.derived_from;
    }
    assert.equal(validateAreaCasesOutput(value).ok, true);
    assert.equal(gate(value).ok, true);
  }
});

test('unknown schema versions are rejected', () => {
  const value = validV2();
  value.schema_version = 3;
  assert.equal(validateAreaCasesOutput(value).ok, false);
});

test('statement coverage ignores whitespace, punctuation, and case, and rejects overlapping parts', () => {
  const relaxed = validV2();
  const parts = (relaxed.statement_parts as Array<{ parts: Array<{ text: string }> }>)[0].parts;
  parts[0].text = 'a   USER signs-in with a code';
  parts[1].text = 'EXAMPLES, are illustrative!';
  parts[2].text = 'the code is used once';
  assert.equal(gate(relaxed).ok, true);

  const overlapping = checkStatementPartsCoverage('PRD §1.1', inventory[0].text, [
    { part_id: 'p-1', text: 'A user signs in with a code. Examples', kind: 'informational', reason: 'overlap test' },
    { part_id: 'p-2', text: 'Examples are illustrative. The code is used once.', kind: 'informational', reason: 'overlap test' },
  ]);
  assert.ok(overlapping.some((error) => error.includes('does not match statement text in order')));
  assert.ok(overlapping.some((error) => error.includes('uncovered text left out of parts')));
});

test('schema_version 2 validates blocked gap-only cases, rejects bogus covers_rules, duplicate clarifications, and partial setup metadata', () => {
  const gapOnly = validV2();
  gapOnly.statement_parts = [
    {
      statement_id: 'PRD §1.1',
      parts: [{ part_id: 'p-gap', text: inventory[0].text, kind: 'needs_clarification', clarification_id: 'C1' }],
    },
  ];
  gapOnly.rules = [];
  gapOnly.cases = [
    {
      id: 'auth-001',
      title: 'Blocked on gap clarification',
      type: 'regression',
      suite: 'regression',
      group: 'auth',
      tickets: [],
      status: 'blocked',
      blocked_reason: 'Clarification C1 is unanswered',
      covers_rules: [],
      can_fail_rationale: 'Blocked until product defines the expected outcome.',
      steps: [
        {
          kind: 'setup',
          action: 'prepare precondition',
          sources: ['PRD §1.1'],
          items: [{ id: 'auth-001.1.a', kind: 'setup', text: 'initial state', source: 'PRD §1.1' }],
        },
      ],
    },
  ];
  assert.equal(validateAreaCasesOutput(gapOnly).ok, true);
  assert.equal(gate(gapOnly).ok, true);

  const bogusRule = structuredClone(gapOnly);
  (bogusRule.cases as Array<{ covers_rules: string[] }>)[0].covers_rules = ['PRD §1.1-R99'];
  assert.ok(
    validateAreaCasesOutput(bogusRule).errors.some((error) => error.includes('unknown rule_id: PRD §1.1-R99')),
  );

  const dupClar = validV2();
  (dupClar.clarifications as Array<Record<string, unknown>>).push({
    id: 'C1',
    title: 'Duplicate id',
    kind: 'conflict',
    sources: ['PRD §1.1', 'TM-101 AC1'],
    resolution: 'PRD §1.1',
  });
  assert.ok(
    validateAreaCasesOutput(dupClar).errors.some((error) => error.includes('duplicate clarification id: C1')),
  );

  const partialSetup = validV2();
  (partialSetup.cases as Array<{ steps: Array<{ items: Record<string, unknown>[] }> }>)[0].steps[0].items.push({
    id: 'auth-001.1.c',
    kind: 'setup',
    text: 'partial metadata',
    source: 'PRD §1.1',
    expected_value: 42,
  });
  assert.ok(
    validateAreaCasesOutput(partialSetup).errors.some((error) => error.includes('expected_kind must be literal or derived')),
  );
});

test('schema_version 2 gate rejects missing decomposition and cross-statement testable part rule links', () => {
  const twoStatements = [
    ...inventory,
    { id: 'PRD §1.2', file: 'docs/prd.md', text: 'A second rule applies.' },
  ];
  const twoGroups: StrategyGroup[] = [
    { ...groups[0], inputs: ['PRD §1.1', 'PRD §1.2'] },
  ];

  const missingDecomposition = validV2();
  const missingResult = checkAreaCasesGate(missingDecomposition, twoGroups, twoStatements, new Set());
  assert.equal(missingResult.ok, false);
  assert.ok(missingResult.errors.some((error) => error.includes('PRD §1.2') && error.includes('no statement_parts entry')));

  const wrongSourceLink = validV2();
  (wrongSourceLink.statement_parts as Array<Record<string, unknown>>).push({
    statement_id: 'PRD §1.2',
    parts: [{ part_id: 'p-4', text: 'A second rule applies.', kind: 'testable', rule_ids: ['PRD §1.1-R1'] }],
  });
  const wrongResult = checkAreaCasesGate(wrongSourceLink, twoGroups, twoStatements, new Set());
  assert.equal(wrongResult.ok, false);
  assert.ok(wrongResult.errors.some((error) => error.includes('has wrong source PRD §1.1')));
});

test('buildAnalystPrompt documents schema_version 2 and conflict/gap rules with generic placeholders only', () => {
  const manifest = loadRolesManifest();
  const prompt = buildAnalystPrompt(manifest.roles['analyst'], 'auth', groups, 'work/cases/auth.json');
  assert.match(prompt, /schema_version: 2/);
  assert.match(prompt, /statement_parts\[\]/);
  assert.match(prompt, /expected_kind:"literal"/);
  assert.match(prompt, /expected_kind:"derived"/);
  assert.match(prompt, /kind:"conflict"/);
  assert.match(prompt, /kind:"gap"/);
  assert.doesNotMatch(prompt, /answer key|benchmark/i);
});

test('schema_version 2 with no rules still requires a cases array, so the gate cannot crash on it', () => {
  const noCasesArray = validV2();
  noCasesArray.statement_parts = [
    {
      statement_id: 'PRD §1.1',
      parts: [{ part_id: 'p-info', text: inventory[0].text, kind: 'informational', reason: 'context only' }],
    },
  ];
  noCasesArray.rules = [];
  noCasesArray.clarifications = [];
  delete noCasesArray.cases;
  assert.ok(validateAreaCasesOutput(noCasesArray).errors.includes('cases must be a non-empty array'));
  const result = gate(noCasesArray);
  assert.equal(result.ok, false);
  assert.ok(result.errors.includes('cases must be a non-empty array'));
});

test('schema_version 2 waives the API case only when no group input is testable', () => {
  const apiInventory = [
    ...inventory,
    { id: 'API §1.1', file: 'docs/api-spec.md', text: 'The endpoint returns a status.' },
  ];
  const apiGroups: StrategyGroup[] = [
    { ...groups[0], inputs: ['PRD §1.1', 'API §1.1'], test_types: ['regression', 'api'] },
  ];
  const apiGapPart = {
    statement_id: 'API §1.1',
    parts: [{ part_id: 'p-api', text: 'The endpoint returns a status.', kind: 'needs_clarification', clarification_id: 'C2' }],
  };
  const apiGap = { id: 'C2', title: 'Undefined status', kind: 'gap', gap: 'The source names no status.' };

  // Testable PRD input plus an all-gap API input: an API case is still required.
  const testablePlusGap = validV2();
  (testablePlusGap.statement_parts as unknown[]).push(apiGapPart);
  (testablePlusGap.clarifications as unknown[]).push(apiGap);
  assert.equal(validateAreaCasesOutput(testablePlusGap).ok, true);
  const required = checkAreaCasesGate(testablePlusGap, apiGroups, apiInventory, new Set());
  assert.equal(required.ok, false);
  assert.ok(required.errors.some((error) => error.includes('requires test_type "api" but has no type:api case')));

  // Every input informational or a gap: no rule and no API case is required.
  const nothingTestable = validV2();
  nothingTestable.statement_parts = [
    {
      statement_id: 'PRD §1.1',
      parts: [{ part_id: 'p-info', text: inventory[0].text, kind: 'informational', reason: 'context only' }],
    },
    apiGapPart,
  ];
  nothingTestable.rules = [];
  nothingTestable.cases = [];
  nothingTestable.clarifications = [apiGap];
  assert.equal(validateAreaCasesOutput(nothingTestable).ok, true);
  assert.equal(checkAreaCasesGate(nothingTestable, apiGroups, apiInventory, new Set()).ok, true);
});
