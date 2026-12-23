import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  REQUIRED_TECHNIQUE_IDS,
  SKILL_MARKDOWN_PATH,
  SKILL_YAML_PATH,
  WORKSPACE_SKILL_GUIDE_PATH,
  loadTestCaseDesignSkill,
  renderAnalystSkillPromptBlock,
  renderSkillMarkdown,
  renderWorkspaceSkillGuide,
  skillVersionHash,
} from '../skills/test-case-design/render.ts';
import {
  getItemSources,
  getPrimaryItemSource,
  validateAreaCasesOutput,
  type AreaCasesOutput,
  type AtomicRule,
  type CaseCheckItem,
  type StrategyGroup,
  type TestCase,
} from '../schemas.ts';
import {
  checkAreaDesignObligations,
  computeRuleObligations,
  detectTriggeredTechniques,
  renderDesignCoverageMarkdown,
} from '../orchestrator/design-obligations.ts';
import { checkAreaCasesGate } from '../orchestrator/gates.ts';
import { runValidateOutput } from '../broker/validate-output.ts';
import { buildAnalystPrompt } from '../prompts.ts';
import { loadBuiltinTokenMartProfile, validateTargetProfile, type TargetProfile } from '../profile.ts';
import { loadRolesManifest, resolveRoleReads, type RoleSpec } from '../roles.ts';
import { analyzeSpecFile } from '../orchestrator/mapping-ast.ts';
import { sampleHeldOutItems } from '../evals/live-judge.ts';
import { buildCalibrationCandidates } from '../evals/build-calibration-key.ts';
import { buildRunReport, renderRunReportMarkdown } from '../report.ts';
import { buildPrdAnalysis, renderPrdAnalysisMarkdown } from '../prd-analysis.ts';
import { initWorkspace, type StatementEntry } from '../orchestrator/workspace.ts';
import { runPipeline } from '../orchestrator/engine.ts';
import { loadRunState } from '../orchestrator/state.ts';
import {
  EMPTY_USAGE,
  FakeAdapter,
  type AdapterRegistry,
  type AdapterResult,
  type JobRequest,
} from '../adapters/index.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STATEMENT_ID = 'POLICY §1.1';
const RULE_ID = `${STATEMENT_ID}-R1`;

function syntheticRole(id: string): RoleSpec {
  return {
    id,
    purpose: `Synthetic ${id} role.`,
    provider: 'fake',
    model: 'fake/model',
    model_family: 'fake',
    billing: 'subscription',
    max_retries: 1,
    tools: ['Read'],
    bash_allow: [],
    mcp_tools: [],
    reads: ['inputs/docs/', 'work/cases/<area>.json'],
    writes: ['work/x.json'],
    output_schema: 'area-cases',
    gate: 'checkAreaCasesGate',
    sharded: 'none',
    conditional: false,
    wake_when: 'never',
  };
}

function enforcedProfile(enforce = true): TargetProfile {
  const result = validateTargetProfile({
    version: 1,
    project: 'library-desk',
    sources: {
      docs: [{ path: 'inputs/docs/prd.md', prefix: 'POLICY', kind: 'prd' }],
      intake_mode: 'tagged-only',
      hierarchy: ['POLICY'],
    },
    surfaces: {
      api: { base_url: 'http://127.0.0.1:4010', enabled: true },
      web: { base_url: 'http://127.0.0.1:5173', enabled: false },
    },
    target: { allow_hosts: ['127.0.0.1'], environment: 'bench' },
    actors: {
      librarian: { secret_env: 'QA_TEST_CRED_LIBRARIAN_TOKEN', role: 'librarian' },
      member: { user_env: 'QA_TEST_CRED_MEMBER', secret_env: 'QA_TEST_CRED_MEMBER_PASSWORD', role: 'member' },
    },
    domain: {
      money_minor_units: 2,
      timezone: 'UTC',
      state_sets: { request: ['draft', 'submitted', 'archived'] },
    },
    locators: { strategy: 'semantic-first' },
    harness: {
      prompt_facts: {
        tracker_statuses: 'Every in-scope ticket must be grouped or excluded.',
        analyst_service_note: 'Use only the services each rule needs.',
        api_helper_line: 'These are API cases: use the typed request helper.',
        web_locator_line: 'These are Web UI cases: use semantic locators.',
        spec_forbidden_line: 'NEVER weaken an active scenario mode.',
      },
    },
    test_design: { enforce, method: 'pinned-test-case-design-skill' },
  });
  if ('errors' in result) throw new Error(result.errors.join('; '));
  return result.profile;
}

const PROFILE = enforcedProfile();

function strategyGroup(area: string, inputs: string[] = [STATEMENT_ID]): StrategyGroup {
  return {
    id: `${area}-01`,
    area,
    title: `${area} rules`,
    inputs,
    test_types: ['regression'],
    why: 'in scope',
  };
}

function expectationItem(
  id: string,
  overrides: Partial<CaseCheckItem> = {},
): CaseCheckItem {
  return {
    id,
    kind: 'expectation',
    text: 'expected behavior',
    sources: [STATEMENT_ID],
    expected_kind: 'literal',
    expected_value: 'ok',
    ...overrides,
  };
}

function refusalStep(caseId: string, point?: number, unchangedId = `${caseId}.1.a`) {
  return {
    kind: 'check' as const,
    action: `refused request${point === undefined ? '' : ` ${point}`}`,
    expected: 'refused',
    sources: [STATEMENT_ID],
    is_refusal: true,
    unchanged_checks: ['state unchanged'],
    items: [
      expectationItem(unchangedId, {
        role: 'unchanged',
        text: 'state unchanged',
        expected_value: 'unchanged',
        ...(point === undefined ? {} : { input_values: [point] }),
      }),
    ],
  };
}

function boundaryArea(statementText = 'A loan is allowed only when the member balance is at least $50.00.'): AreaCasesOutput {
  const shared = {
    group: 'loans-01',
    tickets: [] as string[],
    status: 'ready' as const,
    covers_rules: [RULE_ID],
    can_fail_rationale: 'A broken threshold would allow or deny the wrong balance.',
  };
  const rule: AtomicRule = {
    rule_id: RULE_ID,
    source: STATEMENT_ID,
    condition: 'balance is at least 5000 minor units',
    expected: 'loan allowed',
    rule_kind: 'boundary',
    design: { value: 5000, unit: 'money', step: 1, allowed_side: 'gte' },
  };
  const positive = (caseId: string, point: number): TestCase => ({
    ...shared,
    id: caseId,
    title: `loan allowed at ${point}`,
    type: 'regression',
    suite: 'regression',
    design_targets: [{ rule_id: RULE_ID, point: String(point) }],
    steps: [
      {
        kind: 'check',
        action: `request loan with balance ${point} minor units`,
        expected: 'loan allowed',
        sources: [STATEMENT_ID],
        items: [
          expectationItem(`${caseId}.1.a`, {
            text: 'loan allowed',
            expected_value: 'allowed',
            input_values: [point],
          }),
        ],
      },
    ],
  });
  const refusal: TestCase = {
    ...shared,
    id: 'loan-003',
    title: 'loan refused below threshold',
    type: 'regression',
    suite: 'regression',
    design_targets: [{ rule_id: RULE_ID, point: '4999' }],
    steps: [
      {
        ...refusalStep('loan-003', 4999),
        items: [
          expectationItem('loan-003.1.a', {
            role: 'unchanged',
            text: 'balance unchanged and loan refused',
            expected_value: 'unchanged',
            input_values: [4999],
          }),
        ],
      },
    ],
  };
  return {
    schema_version: 3,
    area: 'loans',
    statement_parts: [
      {
        statement_id: STATEMENT_ID,
        parts: [{ part_id: 'p1', text: statementText, kind: 'testable', rule_ids: [RULE_ID] }],
      },
    ],
    rules: [rule],
    cases: [positive('loan-001', 5001), positive('loan-002', 5000), refusal],
    clarifications: [],
  };
}

function inventoryFor(statementText = 'A loan is allowed only when the member balance is at least $50.00.'): StatementEntry[] {
  return [{ id: STATEMENT_ID, file: 'docs/prd.md', text: statementText }];
}

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

// ---------------------------------------------------------------- skill artifact

test('render.ts --check is byte-for-byte stable and the skill stays project-neutral', () => {
  const renderPath = path.resolve(HERE, '../skills/test-case-design/render.ts');
  const run = spawnSync(process.execPath, [renderPath, '--check'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  assert.match(run.stdout, /skill render check: OK/);

  const markdown = fs.readFileSync(SKILL_MARKDOWN_PATH, 'utf8');
  assert.equal(markdown, renderSkillMarkdown());
  const yaml = fs.readFileSync(SKILL_YAML_PATH, 'utf8');

  const skill = loadTestCaseDesignSkill();
  assert.equal(skill.id, 'test-case-design');
  assert.equal(skill.version, 1);
  assert.deepEqual(skill.techniques.map((technique) => technique.id), [...REQUIRED_TECHNIQUE_IDS]);
  assert.match(skillVersionHash(), /^[a-f0-9]{64}$/);
  assert.notEqual(skillVersionHash(), '');

  const forbidden = [
    'tokenmart',
    'clearledger',
    'TM-',
    'CL-',
    'withPaymentMode',
    'withShippingMode',
    'withSellersMode',
    'apiSignIn',
    '/admin/',
    'app-facts/testids.json',
  ];
  for (const source of [yaml, markdown]) {
    for (const term of forbidden) {
      assert.equal(source.toLowerCase().includes(term.toLowerCase()), false, `skill leaks project-specific term: ${term}`);
    }
  }
  assert.equal(yaml.toLowerCase().includes('token'), false);
  assert.equal(markdown.toLowerCase().includes('clear ledger'), false);

  const promptBlock = renderAnalystSkillPromptBlock();
  assert.ok(promptBlock.split('\n').length >= 10 && promptBlock.split('\n').length <= 40);
  for (const id of REQUIRED_TECHNIQUE_IDS) assert.ok(promptBlock.includes(id), id);
  const guide = renderWorkspaceSkillGuide();
  assert.ok(guide.includes('Worked example'));
  assert.ok(guide.includes(WORKSPACE_SKILL_GUIDE_PATH) === false);
  assert.ok(guide.includes('boundary'));
  assert.ok(guide.includes('independent_oracle'));
});

test('Analyst prompt includes the pinned skill block and Schema v3 guidance only when enforced', () => {
  const role = syntheticRole('analyst');
  const groups = [strategyGroup('loans')];
  const builtinPrompt = buildAnalystPrompt(role, 'loans', groups, 'work/cases/loans.json');
  assert.equal(builtinPrompt.includes('test-case-design'), false);
  assert.equal(builtinPrompt.includes(WORKSPACE_SKILL_GUIDE_PATH), false);
  assert.equal(builtinPrompt.includes('schema_version: 3'), false);
  assert.ok(builtinPrompt.includes('schema_version: 2'));

  const enforcedPrompt = buildAnalystPrompt(role, 'loans', groups, 'work/cases/loans.json', [], PROFILE);
  assert.ok(enforcedPrompt.includes(WORKSPACE_SKILL_GUIDE_PATH));
  assert.ok(enforcedPrompt.includes('schema_version: 3'));
  assert.equal(enforcedPrompt.includes('schema_version: 2'), false);
  assert.ok(enforcedPrompt.includes('rule_kind'));
  assert.ok(enforcedPrompt.includes('design_targets'));
  assert.ok(enforcedPrompt.includes('boundary: for limit value V and step S'));
  assert.ok(enforcedPrompt.includes('inputs/qa-method/test-case-design.md'));
  assert.equal(enforcedPrompt.includes('withPaymentMode'), false);
  assert.equal(enforcedPrompt.includes('apiSignIn'), false);
});

// ---------------------------------------------------------------- boundary computation

test('boundary arithmetic uses integer minor units, integer counts and UTC calendar days', () => {
  const money = computeRuleObligations(
    {
      rule_id: RULE_ID,
      source: STATEMENT_ID,
      condition: 'balance at least $50.00',
      expected: 'allowed',
      rule_kind: 'boundary',
      design: { value: 5000, unit: 'money', step: 1, allowed_side: 'gte' },
    },
    PROFILE,
  );
  assert.deepEqual(money.points.map((point) => point.point), ['4999', '5000', '5001']);
  assert.deepEqual(money.points.map((point) => point.kind), ['invalid', 'valid', 'valid']);
  assert.equal(money.points[0].valid, false);
  assert.equal(money.points[1].valid, true);

  const thousand = computeRuleObligations(
    {
      rule_id: RULE_ID,
      source: STATEMENT_ID,
      condition: 'limit $1,000.00',
      expected: 'allowed',
      rule_kind: 'boundary',
      design: { value: 100000, unit: 'money', step: 1, allowed_side: 'lte' },
    },
    PROFILE,
  );
  assert.deepEqual(thousand.points.map((point) => point.point), ['99999', '100000', '100001']);
  assert.deepEqual(thousand.points.map((point) => point.kind), ['valid', 'valid', 'invalid']);

  const count = computeRuleObligations(
    {
      rule_id: RULE_ID,
      source: STATEMENT_ID,
      condition: 'at most 3 items',
      expected: 'allowed',
      rule_kind: 'boundary',
      design: { value: 3, unit: 'int', step: 1, allowed_side: 'lte' },
    },
    PROFILE,
  );
  assert.deepEqual(count.points.map((point) => point.point), ['2', '3', '4']);
  assert.deepEqual(count.points.map((point) => point.kind), ['valid', 'valid', 'invalid']);

  const duration = computeRuleObligations(
    {
      rule_id: RULE_ID,
      source: STATEMENT_ID,
      condition: 'limit 90 days',
      expected: 'allowed',
      rule_kind: 'boundary',
      design: { value: 90, unit: 'duration', step: 1, allowed_side: 'lte' },
    },
    PROFILE,
  );
  assert.deepEqual(duration.points.map((point) => point.point), ['89', '90', '91']);

  // UTC calendar-day math around a year boundary: today, tomorrow and the next day.
  const date = computeRuleObligations(
    {
      rule_id: RULE_ID,
      source: STATEMENT_ID,
      condition: 'date boundary',
      expected: 'allowed',
      rule_kind: 'boundary',
      design: { value: '2026-12-31', unit: 'date', step: 1, allowed_side: 'eq' },
    },
    PROFILE,
  );
  assert.deepEqual(date.points.map((point) => point.point), ['2026-12-30', '2026-12-31', '2027-01-01']);
  assert.deepEqual(date.points.map((point) => point.kind), ['invalid', 'valid', 'invalid']);

  const todayTomorrow = computeRuleObligations(
    {
      rule_id: RULE_ID,
      source: STATEMENT_ID,
      condition: 'tomorrow boundary',
      expected: 'allowed',
      rule_kind: 'boundary',
      design: { value: '2026-12-22', unit: 'date', step: 1, allowed_side: 'lte' },
    },
    PROFILE,
  );
  assert.deepEqual(todayTomorrow.points.map((point) => point.point), ['2026-12-21', '2026-12-22', '2026-12-23']);
});

test('boundary grounding verifies the declared value appears in the cited statement text', () => {
  const good = boundaryArea('A loan is allowed only when the member balance is at least $50.00.');
  const goodResult = checkAreaDesignObligations(good, PROFILE, inventoryFor('A loan is allowed only when the member balance is at least $50.00.'));
  assert.equal(goodResult.ok, true, goodResult.errors.join('\n'));

  const ungrounded = boundaryArea('A loan is allowed only when the member balance is at least fifty dollars.');
  const badResult = checkAreaDesignObligations(
    ungrounded,
    PROFILE,
    inventoryFor('A loan is allowed only when the member balance is at least fifty dollars.'),
  );
  assert.equal(badResult.ok, false);
  assert.ok(
    badResult.errors.some((error) => error.includes('boundary value $50.00 does not appear in cited statement')),
    badResult.errors.join('\n'),
  );

  const thousandStatement = 'A refund above $1,000.00 requires approval.';
  const thousandArea = boundaryArea(thousandStatement);
  (thousandArea.rules[0] as AtomicRule).design = { value: 100000, unit: 'money', step: 1, allowed_side: 'lte' };
  const groundedThousand = checkAreaDesignObligations(thousandArea, PROFILE, inventoryFor(thousandStatement));
  assert.equal(
    groundedThousand.errors.some((error) => error.includes('boundary value $1,000.00 does not appear')),
    false,
    groundedThousand.errors.join('\n'),
  );
});

test('happy-path-only boundary output is rejected naming the exact missing point', () => {
  const output = boundaryArea();
  output.cases = output.cases.filter((caseDef) => caseDef.id !== 'loan-001'); // drops point 5001
  const result = checkAreaCasesGate(output, [strategyGroup('loans')], inventoryFor(), new Set(), {
    requireV2: true,
    minSchemaVersion: 3,
    profile: PROFILE,
  });
  assert.equal(result.ok, false);
  assert.ok(result.errors.includes(`rule ${RULE_ID} missing boundary point 5001`), result.errors.join('\n'));

  const noRefusal = boundaryArea();
  const refusalCase = noRefusal.cases.find((caseDef) => caseDef.id === 'loan-003')!;
  delete refusalCase.steps[0].is_refusal;
  delete refusalCase.steps[0].unchanged_checks;
  delete refusalCase.steps[0].items[0].role;
  const noRefusalResult = checkAreaCasesGate(noRefusal, [strategyGroup('loans')], inventoryFor(), new Set(), {
    requireV2: true,
    minSchemaVersion: 3,
    profile: PROFILE,
  });
  assert.equal(noRefusalResult.ok, false);
  assert.ok(
    noRefusalResult.errors.some((error) => error.includes(`rule ${RULE_ID} requires at least one negative/refusal case`)),
    noRefusalResult.errors.join('\n'),
  );

  const fullPass = checkAreaCasesGate(boundaryArea(), [strategyGroup('loans')], inventoryFor(), new Set(), {
    requireV2: true,
    minSchemaVersion: 3,
    profile: PROFILE,
  });
  assert.equal(fullPass.ok, true, fullPass.errors.join('\n'));
});

test('branch boundary gate accepts a multi-step case covering both sides and rejects identical outcomes hidden by secondary text', () => {
  const statementText = 'Expenses above $1,000.00 require finance approval.';
  const rule: AtomicRule = {
    rule_id: RULE_ID,
    source: STATEMENT_ID,
    condition: 'amount is above 100000 cents',
    expected: 'at most $1,000.00 is approved; above escalates to pending_finance',
    rule_kind: 'boundary',
    design: { value: 100000, unit: 'money', step: 1, allowed_side: 'lte', outcome_mode: 'branch' },
  };
  const item = (
    caseId: string,
    stepNo: number,
    letter: string,
    input: number,
    expected: string,
    text = 'outcome follows the branch',
  ): CaseCheckItem => ({
    id: `${caseId}.${stepNo}.${letter}`,
    kind: 'expectation',
    text,
    sources: [STATEMENT_ID],
    expected_kind: 'literal',
    expected_value: expected,
    input_values: [input],
  });
  const checkStep = (caseId: string, stepNo: number, input: number, expected: string, extra: CaseCheckItem[] = []) => ({
    kind: 'check' as const,
    action: `submit ${input} cents`,
    expected: 'branch outcome',
    sources: [STATEMENT_ID],
    items: [item(caseId, stepNo, 'a', input, expected), ...extra],
  });
  const secondaryEcho = (caseId: string, input: number): CaseCheckItem => ({
    id: `${caseId}.1.b`,
    kind: 'expectation',
    text: `the recorded input was ${input} cents`,
    sources: [STATEMENT_ID],
    expected_kind: 'derived',
    derived_from: 'the submitted input amount',
  });
  const shared = {
    type: 'api' as const,
    suite: 'regression' as const,
    group: 'policy-01',
    tickets: [] as string[],
    status: 'ready' as const,
    covers_rules: [RULE_ID],
    can_fail_rationale: 'A wrong boundary branch sends an expense to the wrong approver.',
  };
  const area = (cases: TestCase[]): AreaCasesOutput => ({
    schema_version: 3,
    area: 'policy',
    statement_parts: [
      {
        statement_id: STATEMENT_ID,
        parts: [{ part_id: 'p1', text: statementText, kind: 'testable', rule_ids: [RULE_ID] }],
      },
    ],
    rules: [rule],
    cases,
    clarifications: [],
  });
  const inventory = [{ id: STATEMENT_ID, file: 'docs/prd.md', text: statementText }];
  const groups = [{ id: 'policy-01', area: 'policy', title: 'policy', inputs: [STATEMENT_ID], test_types: ['regression' as const], why: 'boundary' }];

  const multiStep: TestCase = {
    ...shared,
    id: 'policy-201',
    title: 'one case tests both sides of the boundary',
    type: 'regression',
    design_targets: [
      { rule_id: RULE_ID, point: '99999' },
      { rule_id: RULE_ID, point: '100000' },
      { rule_id: RULE_ID, point: '100001' },
    ],
    steps: [
      checkStep('policy-201', 1, 99999, 'approved'),
      checkStep('policy-201', 2, 100000, 'approved'),
      checkStep('policy-201', 3, 100001, 'pending_finance'),
    ],
  };
  assert.equal(validateAreaCasesOutput(area([multiStep])).ok, true);
  const multiResult = checkAreaDesignObligations(area([multiStep]), PROFILE, inventory);
  assert.equal(multiResult.ok, true, multiResult.errors.join('\n'));
  const multiGate = checkAreaCasesGate(area([multiStep]), groups, inventory, new Set(), {
    minSchemaVersion: 3,
    profile: PROFILE,
  });
  assert.equal(multiGate.ok, true, multiGate.errors.join('\n'));

  const sameOutcomeCases: TestCase[] = [
    {
      ...shared,
      id: 'policy-202',
      title: 'valid below threshold',
      type: 'regression',
      design_targets: [{ rule_id: RULE_ID, point: '100000' }],
      steps: [checkStep('policy-202', 1, 100000, 'approved', [secondaryEcho('policy-202', 100000)])],
    },
    {
      ...shared,
      id: 'policy-203',
      title: 'invalid above threshold but same claimed outcome',
      type: 'regression',
      design_targets: [{ rule_id: RULE_ID, point: '100001' }],
      steps: [checkStep('policy-203', 1, 100001, 'approved', [secondaryEcho('policy-203', 100001)])],
    },
    {
      ...shared,
      id: 'policy-204',
      title: 'valid boundary point coverage',
      type: 'regression',
      design_targets: [{ rule_id: RULE_ID, point: '99999' }],
      steps: [checkStep('policy-204', 1, 99999, 'approved', [secondaryEcho('policy-204', 99999)])],
    },
  ];
  assert.equal(validateAreaCasesOutput(area(sameOutcomeCases)).ok, true);
  const sameOutcome = checkAreaDesignObligations(area(sameOutcomeCases), PROFILE, inventory);
  assert.equal(sameOutcome.ok, false);
  assert.ok(
    sameOutcome.errors.some((error) => error.includes('must cover distinct outcomes across the boundary')),
    sameOutcome.errors.join('\n'),
  );
});

test('branch boundary gate masks echoed point literals so identical outcomes never look distinct', () => {
  const statementText = 'Expenses above $1,000.00 require finance approval.';
  const rule: AtomicRule = {
    rule_id: RULE_ID,
    source: STATEMENT_ID,
    condition: 'amount is above 100000 cents',
    expected: 'at most $1,000.00 is approved; above escalates to finance',
    rule_kind: 'boundary',
    design: { value: 100000, unit: 'money', step: 1, allowed_side: 'lte', outcome_mode: 'branch' },
  };
  const branchCase = (id: string, point: string, amount: string, outcome: string, value?: string): TestCase => ({
    id,
    title: `expense of ${amount}`,
    type: 'regression',
    suite: 'regression',
    group: 'policy-01',
    tickets: [],
    status: 'ready',
    covers_rules: [RULE_ID],
    can_fail_rationale: 'A wrong boundary branch sends an expense to the wrong approver.',
    design_targets: [{ rule_id: RULE_ID, point }],
    steps: [
      {
        kind: 'check',
        action: `submit an expense of ${amount}`,
        expected: 'branch outcome',
        sources: [STATEMENT_ID],
        items: [
          {
            id: `${id}.1.a`,
            kind: 'expectation',
            text: `an expense of ${amount} is ${outcome}`,
            sources: [STATEMENT_ID],
            ...(value === undefined
              ? { expected_kind: 'derived' as const, derived_from: 'the submitted expense' }
              : { expected_kind: 'literal' as const, expected_value: value }),
          },
        ],
      },
    ],
  });
  const area = (cases: TestCase[]): AreaCasesOutput => ({
    schema_version: 3,
    area: 'policy',
    statement_parts: [
      { statement_id: STATEMENT_ID, parts: [{ part_id: 'p1', text: statementText, kind: 'testable', rule_ids: [RULE_ID] }] },
    ],
    rules: [rule],
    cases,
    clarifications: [],
  });
  const inventory = [{ id: STATEMENT_ID, file: 'docs/prd.md', text: statementText }];

  // Free-text outcomes that differ only by the echoed amount are one outcome.
  const textEcho = [
    branchCase('policy-301', '99999', '$999.99', 'approved'),
    branchCase('policy-302', '100000', '$1,000.00', 'approved'),
    branchCase('policy-303', '100001', '$1,000.01', 'approved'),
  ];
  assert.equal(validateAreaCasesOutput(area(textEcho)).ok, true);
  const textEchoResult = checkAreaDesignObligations(area(textEcho), PROFILE, inventory);
  assert.equal(textEchoResult.ok, false);
  assert.ok(
    textEchoResult.errors.some((error) => error.includes('must cover distinct outcomes across the boundary')),
    textEchoResult.errors.join('\n'),
  );

  // An expected_value that embeds the echoed amount is masked the same way.
  const valueEcho = [
    branchCase('policy-311', '99999', '$999.99', 'approved', 'approved 999.99'),
    branchCase('policy-312', '100000', '$1,000.00', 'approved', 'approved 1000.00'),
    branchCase('policy-313', '100001', '$1,000.01', 'approved', 'approved 1000.01'),
  ];
  const valueEchoResult = checkAreaDesignObligations(area(valueEcho), PROFILE, inventory);
  assert.equal(valueEchoResult.ok, false);
  assert.ok(
    valueEchoResult.errors.some((error) => error.includes('must cover distinct outcomes across the boundary')),
    valueEchoResult.errors.join('\n'),
  );

  // Genuinely distinct outcomes still pass, whatever form the echoed amount takes.
  const distinct = [
    branchCase('policy-321', '99999', '$999.99', 'approved'),
    branchCase('policy-322', '100000', '100000 cents', 'approved'),
    branchCase('policy-323', '100001', '$1,000.01', 'escalated to finance'),
  ];
  const distinctResult = checkAreaDesignObligations(area(distinct), PROFILE, inventory);
  assert.equal(distinctResult.ok, true, distinctResult.errors.join('\n'));
});

// ---------------------------------------------------------------- anti-dodge

test('detectTriggeredTechniques scans boundary cues, domain states and profile actors', () => {
  assert.deepEqual(detectTriggeredTechniques('Balance must be at least $50.00.', PROFILE), ['boundary']);
  assert.deepEqual(detectTriggeredTechniques('A request stays in draft until submitted.', PROFILE), ['state_transition']);
  assert.deepEqual(detectTriggeredTechniques('Only a librarian can archive a record.', PROFILE), ['rbac']);
  assert.deepEqual(detectTriggeredTechniques('The page shows a summary.', PROFILE), []);
});

test('plain rules on triggered statements are rejected unless design_exempt carries a reason', () => {
  const statementText = 'A request in draft may be submitted by a librarian when the balance is at least $50.00.';
  const makeOutput = (designExempt?: { reason: string }): AreaCasesOutput => ({
    schema_version: 3,
    area: 'loans',
    statement_parts: [
      {
        statement_id: STATEMENT_ID,
        parts: [{ part_id: 'p1', text: statementText, kind: 'testable', rule_ids: [RULE_ID] }],
      },
    ],
    rules: [
      {
        rule_id: RULE_ID,
        source: STATEMENT_ID,
        condition: 'c',
        expected: 'e',
        rule_kind: 'plain',
        ...(designExempt === undefined ? {} : { design_exempt: designExempt }),
      },
    ],
    cases: [
      {
        id: 'loans-001',
        title: 'plain check',
        type: 'regression',
        suite: 'regression',
        group: 'loans-01',
        tickets: [],
        status: 'ready',
        covers_rules: [RULE_ID],
        can_fail_rationale: 'Can fail if the statement is wrong.',
        steps: [
          {
            kind: 'check',
            action: 'check',
            expected: 'ok',
            sources: [STATEMENT_ID],
            items: [expectationItem('loans-001.1.a')],
          },
        ],
      },
    ],
    clarifications: [],
  });

  assert.equal(validateAreaCasesOutput(makeOutput()).ok, true);
  const rejected = checkAreaDesignObligations(makeOutput(), PROFILE, inventoryFor(statementText));
  assert.equal(rejected.ok, false);
  assert.ok(
    rejected.errors.some(
      (error) =>
        error.includes(`rule ${RULE_ID}`) &&
        error.includes('triggers boundary, state_transition, rbac') &&
        error.includes('declares rule_kind "plain" without design_exempt.reason'),
    ),
    rejected.errors.join('\n'),
  );

  const waived = checkAreaDesignObligations(
    makeOutput({ reason: 'owner-reviewed manual case' }),
    PROFILE,
    inventoryFor(statementText),
  );
  assert.equal(waived.ok, true, waived.errors.join('\n'));

  const notTriggered = 'The page shows a summary.';
  const plainOutput = makeOutput();
  plainOutput.statement_parts![0].parts[0].text = notTriggered;
  const allowed = checkAreaDesignObligations(plainOutput, PROFILE, inventoryFor(notTriggered));
  assert.equal(allowed.ok, true, allowed.errors.join('\n'));
});

// ---------------------------------------------------------------- rbac

function rbacArea(): AreaCasesOutput {
  const statementText = 'Only a librarian may archive a catalog record; every other actor is refused.';
  const shared = {
    group: 'access-01',
    tickets: [],
    status: 'ready' as const,
    covers_rules: [RULE_ID],
    can_fail_rationale: 'Wrong access control would archive a record without permission.',
  };
  const refusalCase = (caseId: string, actor: string, code = '403'): TestCase => ({
    ...shared,
    id: caseId,
    title: `${actor} refused`,
    type: 'regression',
    suite: 'regression',
    design_targets: [{ rule_id: RULE_ID, point: actor }],
    steps: [
      {
        kind: 'check',
        action: `${actor} archive request`,
        expected: `refused with ${code}`,
        sources: [STATEMENT_ID],
        is_refusal: true,
        unchanged_checks: ['record unchanged'],
        items: [
          expectationItem(`${caseId}.1.a`, {
            role: 'unchanged',
            text: `record unchanged, status ${code}`,
            expected_value: code,
          }),
        ],
      },
    ],
  });
  return {
    schema_version: 3,
    area: 'access',
    statement_parts: [
      {
        statement_id: STATEMENT_ID,
        parts: [{ part_id: 'p1', text: statementText, kind: 'testable', rule_ids: [RULE_ID] }],
      },
    ],
    rules: [
      {
        rule_id: RULE_ID,
        source: STATEMENT_ID,
        condition: 'archive a catalog record',
        expected: 'only librarian allowed',
        rule_kind: 'rbac',
        design: { action: 'archive_catalog_record', allowed_actors: ['librarian'], denied_status: 403 },
      },
    ],
    cases: [
      {
        ...shared,
        id: 'access-001',
        title: 'librarian allowed',
        type: 'regression',
        suite: 'regression',
        design_targets: [{ rule_id: RULE_ID, point: 'librarian' }],
        steps: [
          {
            kind: 'check',
            action: 'librarian archives record',
            expected: 'archived',
            sources: [STATEMENT_ID],
            items: [expectationItem('access-001.1.a', { text: 'record archived', expected_value: 'archived' })],
          },
        ],
      },
      refusalCase('access-002', 'member'),
      refusalCase('access-003', 'anonymous'),
    ],
    clarifications: [],
  };
}

test('RBAC derives the full actor universe from profile.actors plus anonymous', () => {
  const statementText = 'Only a librarian may archive a catalog record; every other actor is refused.';
  const rule: AtomicRule = {
    rule_id: RULE_ID,
    source: STATEMENT_ID,
    condition: 'archive',
    expected: 'librarian only',
    rule_kind: 'rbac',
    design: { action: 'archive_catalog_record', allowed_actors: ['librarian'], denied_status: 403 },
  };
  const obligations = computeRuleObligations(rule, PROFILE);
  assert.deepEqual(obligations.points.map((point) => point.point), ['anonymous', 'librarian', 'member']);
  assert.deepEqual(obligations.points.map((point) => point.kind), ['denied', 'allowed', 'denied']);

  const ok = checkAreaDesignObligations(rbacArea(), PROFILE, inventoryFor(statementText));
  assert.equal(ok.ok, true, ok.errors.join('\n'));

  const missingActor = rbacArea();
  missingActor.cases = missingActor.cases.filter((caseDef) => caseDef.id !== 'access-002');
  const missingActorResult = checkAreaDesignObligations(missingActor, PROFILE, inventoryFor(statementText));
  assert.ok(
    missingActorResult.errors.some((error) => error.includes(`rule ${RULE_ID} missing denied actor member refusal case`)),
    missingActorResult.errors.join('\n'),
  );

  const missingCode = rbacArea();
  const member = missingCode.cases.find((caseDef) => caseDef.id === 'access-002')!;
  member.steps[0].expected = 'refused';
  member.steps[0].items[0].text = 'record unchanged, access denied';
  member.steps[0].items[0].expected_value = 'denied';
  const missingCodeResult = checkAreaDesignObligations(missingCode, PROFILE, inventoryFor(statementText));
  assert.ok(
    missingCodeResult.errors.some(
      (error) => error.includes(`rule ${RULE_ID} missing denied actor member`) && error.includes('literal status code'),
    ),
    missingCodeResult.errors.join('\n'),
  );

  const unknownActor = rbacArea();
  (unknownActor.rules[0].design as { allowed_actors: string[] }).allowed_actors = ['librarian', 'ghost'];
  const unknownResult = checkAreaDesignObligations(unknownActor, PROFILE, inventoryFor(statementText));
  assert.ok(
    unknownResult.errors.some((error) => error.includes('names actor "ghost" outside the target profile actor universe')),
    unknownResult.errors.join('\n'),
  );
});

// ---------------------------------------------------------------- state transitions

function stateTransitionArea(): AreaCasesOutput {
  const statementText = 'A request starts in draft, moves to submitted on submit, and no other event, such as archive or withdraw, changes it.';
  const shared = {
    group: 'requests-01',
    tickets: [],
    status: 'ready' as const,
    covers_rules: [RULE_ID],
    can_fail_rationale: 'A forbidden event must never mutate the request state.',
  };
  const forbidden = [
    ['draft', 'archive'],
    ['draft', 'withdraw'],
    ['submitted', 'submit'],
    ['submitted', 'archive'],
    ['submitted', 'withdraw'],
  ];
  const cases: TestCase[] = [
    {
      ...shared,
      id: 'request-001',
      title: 'valid submit transition',
      type: 'regression',
      suite: 'regression',
      design_targets: [{ rule_id: RULE_ID, point: 'draft->submit->submitted' }],
      steps: [
        {
          kind: 'check',
          action: 'submit a draft request',
          expected: 'submitted',
          sources: [STATEMENT_ID],
          items: [expectationItem('request-001.1.a', { text: 'state is submitted', expected_value: 'submitted' })],
        },
      ],
    },
    ...forbidden.map(([from, event], index): TestCase => {
      const caseId = `request-${String(index + 2).padStart(3, '0')}`;
      const unchangedId = index === 0 ? `${caseId}.2.b` : `${caseId}.1.a`;
      const steps = index === 0
        ? [
            {
              kind: 'setup' as const,
              action: 'place request in draft',
              sources: [STATEMENT_ID],
              items: [
                {
                  id: `${caseId}.1.a`,
                  kind: 'setup' as const,
                  text: 'draft request exists',
                  sources: [STATEMENT_ID],
                },
              ],
            },
            {
              kind: 'check' as const,
              action: `${event} on ${from}`,
              expected: 'refused and unchanged',
              sources: [STATEMENT_ID],
              is_refusal: true,
              unchanged_checks: ['request state unchanged'],
              items: [
                expectationItem(`${caseId}.2.a`, {
                  text: 'request refused',
                  expected_value: 'refused',
                }),
                expectationItem(unchangedId, {
                  role: 'unchanged',
                  text: 'request state remains draft',
                  expected_value: 'draft',
                }),
              ],
            },
          ]
        : [refusalStep(caseId, undefined, unchangedId)];
      return {
        ...shared,
        id: caseId,
        title: `${event} on ${from} refused`,
        type: 'regression',
        suite: 'regression',
        design_targets: [{ rule_id: RULE_ID, point: `${from}->${event}` }],
        steps,
      };
    }),
  ];
  return {
    schema_version: 3,
    area: 'requests',
    statement_parts: [
      {
        statement_id: STATEMENT_ID,
        parts: [{ part_id: 'p1', text: statementText, kind: 'testable', rule_ids: [RULE_ID] }],
      },
    ],
    rules: [
      {
        rule_id: RULE_ID,
        source: STATEMENT_ID,
        condition: 'request lifecycle',
        expected: 'only submit moves draft to submitted',
        rule_kind: 'state_transition',
        design: {
          states: ['draft', 'submitted'],
          events: ['submit', 'archive', 'withdraw'],
          transitions: [{ from: 'draft', event: 'submit', to: 'submitted' }],
        },
      },
    ],
    cases,
    clarifications: [],
  };
}

test('state transition obligations compute valid transitions and forbidden pairs', () => {
  const rule: AtomicRule = {
    rule_id: RULE_ID,
    source: STATEMENT_ID,
    condition: 'request lifecycle',
    expected: 'only submit',
    rule_kind: 'state_transition',
    design: {
      states: ['draft', 'submitted'],
      events: ['submit', 'archive', 'withdraw'],
      transitions: [{ from: 'draft', event: 'submit', to: 'submitted' }],
    },
  };
  const obligations = computeRuleObligations(rule, PROFILE);
  assert.equal(obligations.state_transition_forbidden_mode, 'all');
  const forbidden = obligations.points.filter((point) => point.kind === 'forbidden').map((point) => point.point);
  assert.deepEqual(forbidden, [
    'draft->archive',
    'draft->withdraw',
    'submitted->submit',
    'submitted->archive',
    'submitted->withdraw',
  ]);
  assert.ok(obligations.points.some((point) => point.point === 'draft->submit->submitted' && point.kind === 'transition'));

  // More than six forbidden pairs switches to one refused forbidden event per state.
  const wide: AtomicRule = {
    ...rule,
    design: {
      states: ['draft', 'submitted', 'archived'],
      events: ['submit', 'archive', 'withdraw'],
      transitions: [{ from: 'draft', event: 'submit', to: 'submitted' }],
    },
  };
  const wideObligations = computeRuleObligations(wide, PROFILE);
  assert.equal(wideObligations.state_transition_forbidden_mode, 'per_from');
  assert.equal(wideObligations.points.filter((point) => point.kind === 'forbidden').length, 8);
});

test('state transition gate requires forbidden refusal cases and role unchanged items with item ids', () => {
  const statementText = 'A request starts in draft, moves to submitted on submit, and no other event, such as archive or withdraw, changes it.';
  const pass = checkAreaDesignObligations(stateTransitionArea(), PROFILE, inventoryFor(statementText));
  assert.equal(pass.ok, true, pass.errors.join('\n'));

  const missingForbidden = stateTransitionArea();
  missingForbidden.cases = missingForbidden.cases.filter((caseDef) => caseDef.id !== 'request-006');
  const missingResult = checkAreaDesignObligations(missingForbidden, PROFILE, inventoryFor(statementText));
  assert.ok(
    missingResult.errors.some((error) => error.includes(`rule ${RULE_ID} missing forbidden transition submitted->withdraw as a refusal case`)),
    missingResult.errors.join('\n'),
  );

  const missingUnchanged = stateTransitionArea();
  const firstRefusal = missingUnchanged.cases.find((caseDef) => caseDef.id === 'request-002')!;
  delete firstRefusal.steps[1].items[1].role;
  const unchangedResult = checkAreaDesignObligations(missingUnchanged, PROFILE, inventoryFor(statementText));
  assert.ok(
    unchangedResult.errors.includes(
      'case request-002 step 2 is a refusal and requires an expectation item with role "unchanged"',
    ),
    unchangedResult.errors.join('\n'),
  );

  // The role: unchanged item keeps its <case id>.<step>.<letter> id, so the
  // AST mapper maps it 1-to-1 in a Playwright spec.
  const workspace = tmpDir('v2-design-ast-');
  try {
    fs.mkdirSync(path.join(workspace, 'e2e', 'web'), { recursive: true });
    const specRel = 'e2e/web/request-002.spec.ts';
    fs.writeFileSync(
      path.join(workspace, specRel),
      [
        '// case: request-002',
        '// tickets: [none]',
        '// name: archive on draft refused',
        '// tags: [regression]',
        "import { expect, test } from '@playwright/test';",
        "async function currentState() { return 'draft'; }",
        "test('forbidden event leaves state unchanged', async () => {",
        "  await expect(currentState(), 'request-002.2.b').toBe('draft');",
        '});',
        '',
      ].join('\n'),
    );
    const items = firstRefusal.steps.flatMap((step) => step.items);
    const unchangedItem = items.find((item) => item.id === 'request-002.2.b')!;
    const analysis = analyzeSpecFile(path.join(workspace, specRel), workspace, [unchangedItem], 'request-002');
    assert.equal(analysis.byItemId.get('request-002.2.b')?.length, 1);
    assert.equal(analysis.expectedValueFound.get('request-002.2.b'), true);
    assert.equal(
      analysis.findings.some((finding) => finding.severity === 'error'),
      false,
      JSON.stringify(analysis.findings),
    );
    const mapped = analysis.byItemId.get('request-002.2.b')![0]!;
    assert.equal(mapped.file, specRel);
    assert.match(mapped.code, /request-002\.2\.b/);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- decision table & oracle

function decisionArea(): AreaCasesOutput {
  const statementText = 'A loan is allowed only for an active member with no overdue item; all other combinations are refused.';
  const shared = {
    group: 'eligibility-01',
    tickets: [],
    status: 'ready' as const,
    covers_rules: [RULE_ID],
    can_fail_rationale: 'A wrong decision row would allow an ineligible loan.',
  };
  const rowCase = (caseId: string, rowId: string, refusal: boolean, whenText: string): TestCase => ({
    ...shared,
    id: caseId,
    title: `${rowId} outcome`,
    type: 'regression',
    suite: 'regression',
    design_targets: [{ rule_id: RULE_ID, point: rowId }],
    steps: [
      refusal
        ? refusalStep(caseId)
        : {
            kind: 'check' as const,
            action: whenText,
            expected: 'allowed',
            sources: [STATEMENT_ID],
            items: [expectationItem(`${caseId}.1.a`, { text: `${whenText} allowed`, expected_value: 'allow_loan' })],
          },
    ],
  });
  return {
    schema_version: 3,
    area: 'eligibility',
    statement_parts: [
      {
        statement_id: STATEMENT_ID,
        parts: [{ part_id: 'p1', text: statementText, kind: 'testable', rule_ids: [RULE_ID] }],
      },
    ],
    rules: [
      {
        rule_id: RULE_ID,
        source: STATEMENT_ID,
        condition: 'membership and overdue state',
        expected: 'allow only active without overdue',
        rule_kind: 'decision_table',
        design: {
          conditions: ['member_active', 'has_overdue'],
          rows: [
            { id: 'row-allow', when: { member_active: true, has_overdue: false }, then: 'allow_loan' },
            { id: 'row-deny-overdue', when: { member_active: true, has_overdue: true }, then: 'deny_loan' },
            { id: 'row-deny-inactive', when: { member_active: false, has_overdue: false }, then: 'deny_loan' },
          ],
        },
      },
    ],
    cases: [
      rowCase('elig-001', 'row-allow', false, 'active member without overdue'),
      rowCase('elig-002', 'row-deny-overdue', true, 'active member with overdue'),
      rowCase('elig-003', 'row-deny-inactive', true, 'inactive member without overdue'),
    ],
    clarifications: [],
  };
}

test('decision table checks row coverage and condition value flips across covered rows', () => {
  const statementText = 'A loan is allowed only for an active member with no overdue item; all other combinations are refused.';
  const pass = checkAreaDesignObligations(decisionArea(), PROFILE, inventoryFor(statementText));
  assert.equal(pass.ok, true, pass.errors.join('\n'));

  const constant = decisionArea();
  const table = constant.rules[0].design as { rows: Array<{ id: string; when: Record<string, boolean>; then: string }> };
  for (const row of table.rows) row.when.has_overdue = false;
  const constantResult = checkAreaDesignObligations(constant, PROFILE, inventoryFor(statementText));
  assert.ok(
    constantResult.errors.some((error) =>
      error.includes(`rule ${RULE_ID} decision condition "has_overdue" does not flip independently`),
    ),
    constantResult.errors.join('\n'),
  );

  const missingRow = decisionArea();
  missingRow.cases = missingRow.cases.filter((caseDef) => caseDef.id !== 'elig-003');
  const missingResult = checkAreaDesignObligations(missingRow, PROFILE, inventoryFor(statementText));
  assert.ok(
    missingResult.errors.some((error) => error.includes(`rule ${RULE_ID} missing decision row row-deny-inactive`)),
    missingResult.errors.join('\n'),
  );
});

function oracleArea(kind: 'independent_oracle' | 'plain' = 'independent_oracle'): AreaCasesOutput {
  const statementText = 'The total fine equals the sum of the daily fees for the listed loan items.';
  return {
    schema_version: 3,
    area: 'fines',
    statement_parts: [
      {
        statement_id: STATEMENT_ID,
        parts: [{ part_id: 'p1', text: statementText, kind: 'testable', rule_ids: [RULE_ID] }],
      },
    ],
    rules: [
      {
        rule_id: RULE_ID,
        source: STATEMENT_ID,
        condition: 'sum of listed daily fees',
        expected: 'total fine 9',
        rule_kind: kind,
        design: { oracle: 'independent', method: 'sum the setup fees' },
      },
    ],
    cases: [
      {
        id: 'fines-001',
        title: 'independent total',
        type: 'regression',
        suite: 'regression',
        group: 'fines-01',
        tickets: [],
        status: 'ready',
        covers_rules: [RULE_ID],
        can_fail_rationale: 'A copied total would pass even if the sum is wrong.',
        steps: [
          {
            kind: 'setup',
            action: 'seed three fees',
            sources: [STATEMENT_ID],
            items: [
              {
                id: 'fines-001.1.a',
                kind: 'setup',
                text: 'fees 2, 3 and 4 are listed',
                sources: [STATEMENT_ID],
              },
            ],
          },
          {
            kind: 'check',
            action: 'compute total fine',
            expected: 'total fine is 9',
            sources: [STATEMENT_ID],
            items: [
              expectationItem('fines-001.2.a', {
                kind: 'expectation',
                text: 'total fine is 9',
                expected_kind: 'derived',
                expected_value: undefined,
                derived_from: 'sum of the listed setup fees',
                derived_from_items: ['fines-001.1.a'],
              }),
            ],
          },
        ],
      },
    ],
    clarifications: [],
  };
}

test('independent oracle requires derived expectations naming same-case setup items', () => {
  const statementText = 'The total fine equals the sum of the daily fees for the listed loan items.';
  assert.equal(validateAreaCasesOutput(oracleArea()).ok, true);
  const pass = checkAreaDesignObligations(oracleArea(), PROFILE, inventoryFor(statementText));
  assert.equal(pass.ok, true, pass.errors.join('\n'));

  const literal = oracleArea();
  literal.cases[0].steps[1].items[0] = expectationItem('fines-001.2.a', {
    text: 'total fine is 9',
    expected_kind: 'literal',
    expected_value: 9,
  });
  const literalResult = checkAreaDesignObligations(literal, PROFILE, inventoryFor(statementText));
  assert.ok(
    literalResult.errors.some((error) => error.includes('must have expected_kind "derived"')),
    literalResult.errors.join('\n'),
  );

  const missingDerivedItems = oracleArea();
  delete missingDerivedItems.cases[0].steps[1].items[0].derived_from_items;
  const missingResult = checkAreaDesignObligations(missingDerivedItems, PROFILE, inventoryFor(statementText));
  assert.ok(
    missingResult.errors.some((error) => error.includes('requires non-empty derived_from_items')),
    missingResult.errors.join('\n'),
  );

  const wrongCaseRef = oracleArea();
  wrongCaseRef.cases[0].steps[1].items[0].derived_from_items = ['fines-001.1.a', 'other-001.1.a'];
  const wrongRefResult = checkAreaDesignObligations(wrongCaseRef, PROFILE, inventoryFor(statementText));
  assert.ok(
    wrongRefResult.errors.some((error) => error.includes('which is not a setup item in the same case')),
    wrongRefResult.errors.join('\n'),
  );

  // design.oracle === "independent" triggers the same obligation on a plain rule.
  const plainOracle = oracleArea('plain');
  plainOracle.cases[0].steps[1].items[0] = expectationItem('fines-001.2.a', {
    text: 'total fine is 9',
    expected_kind: 'literal',
    expected_value: 9,
  });
  const plainResult = checkAreaDesignObligations(plainOracle, PROFILE, inventoryFor(statementText));
  assert.ok(
    plainResult.errors.some((error) => error.includes('must have expected_kind "derived"')),
    plainResult.errors.join('\n'),
  );
});

// ---------------------------------------------------------------- Schema v3 fields

test('Schema v3 validates sources[], setup_role, role unchanged, derived_from_items and input_values', () => {
  const base = boundaryArea();
  assert.equal(validateAreaCasesOutput(base).ok, true);
  assert.deepEqual(getItemSources(base.cases[0].steps[0].items[0]), [STATEMENT_ID]);
  assert.equal(getPrimaryItemSource(base.cases[0].steps[0].items[0]), STATEMENT_ID);

  const noSources = structuredClone(base);
  delete (noSources.cases[0].steps[0].items[0] as { sources?: string[] }).sources;
  const noSourcesResult = validateAreaCasesOutput(noSources);
  assert.equal(noSourcesResult.ok, false);
  assert.ok(noSourcesResult.errors.some((error) => error.includes('sources must be a non-empty array')));

  const mismatch = structuredClone(base);
  mismatch.cases[0].steps[0].items[0].source = 'OTHER-1';
  const mismatchResult = validateAreaCasesOutput(mismatch);
  assert.equal(mismatchResult.ok, false);
  assert.ok(mismatchResult.errors.some((error) => error.includes('source must equal sources[0]')));

  const withSource = structuredClone(base);
  withSource.cases[0].steps[0].items[0].source = STATEMENT_ID;
  assert.equal(validateAreaCasesOutput(withSource).ok, true);
  assert.equal(getPrimaryItemSource(withSource.cases[0].steps[0].items[0]), STATEMENT_ID);

  const badSetupRole = structuredClone(base);
  badSetupRole.cases[0].steps[0].items[0].setup_role = 'fixture';
  const badSetupResult = validateAreaCasesOutput(badSetupRole);
  assert.equal(badSetupResult.ok, false);
  assert.ok(badSetupResult.errors.some((error) => error.includes('setup_role is only allowed on setup items')));

  const badRole = structuredClone(base);
  (badRole.cases[0].steps[0].items[0] as { role?: string }).role = 'unchanged';
  // An expectation item accepts role unchanged.
  assert.equal(validateAreaCasesOutput(badRole).ok, true);
  const setupWithRole = structuredClone(base);
  setupWithRole.cases[2].steps[0].items[0].kind = 'setup';
  (setupWithRole.cases[2].steps[0].items[0] as { role?: string }).role = 'unchanged';
  const setupRoleResult = validateAreaCasesOutput(setupWithRole);
  assert.equal(setupRoleResult.ok, false);
  assert.ok(setupRoleResult.errors.some((error) => error.includes('role is only allowed on expectation items')));

  const badDerivedItems = structuredClone(base);
  badDerivedItems.cases[0].steps[0].items[0].derived_from_items = ['x.1.a'];
  const derivedResult = validateAreaCasesOutput(badDerivedItems);
  assert.equal(derivedResult.ok, false);
  assert.ok(derivedResult.errors.some((error) => error.includes('derived_from_items is only allowed when expected_kind is derived')));

  const badInputs = structuredClone(base);
  (badInputs.cases[0].steps[0].items[0] as { input_values?: unknown[] }).input_values = [true as unknown as number];
  const inputsResult = validateAreaCasesOutput(badInputs);
  assert.equal(inputsResult.ok, false);
  assert.ok(inputsResult.errors.some((error) => error.includes('input_values must be an array of strings or finite numbers')));
});

test('gate allows fixture and profile actor citations only on fixture-role setup items', () => {
  const statementText = 'Fixtures prepare the catalog state.';
  const makeArea = (sources: string[], setupRole: 'fixture' | undefined, onSetup = true): AreaCasesOutput => {
    const setupItem = {
      id: 'fix-001.1.a',
      kind: 'setup' as const,
      text: 'seeded catalog state',
      sources: onSetup ? sources : [STATEMENT_ID],
      ...(setupRole === undefined ? {} : { setup_role: setupRole }),
    };
    const expectation = expectationItem('fix-001.2.a', {
      text: 'catalog ready',
      expected_value: 'ready',
      ...(onSetup ? {} : { sources }),
    });
    const steps = [
      { kind: 'setup' as const, action: 'seed state', sources: [STATEMENT_ID], items: [setupItem] },
      { kind: 'check' as const, action: 'verify state', expected: 'ready', sources: [STATEMENT_ID], items: [expectation] },
    ];
    return {
      schema_version: 3,
      area: 'fixtures',
      statement_parts: [
        {
          statement_id: STATEMENT_ID,
          parts: [{ part_id: 'p1', text: statementText, kind: 'testable', rule_ids: [RULE_ID] }],
        },
      ],
      rules: [{ rule_id: RULE_ID, source: STATEMENT_ID, condition: 'fixture', expected: 'ready', rule_kind: 'plain' }],
      cases: [
        {
          id: 'fix-001',
          title: 'fixture check',
          type: 'regression',
          suite: 'regression',
          group: 'fixtures-01',
          tickets: [],
          status: 'ready',
          covers_rules: [RULE_ID],
          can_fail_rationale: 'Can fail if the fixture is wrong.',
          steps,
        },
      ],
      clarifications: [],
    };
  };
  const inventory = inventoryFor(statementText);
  const groups = [strategyGroup('fixtures')];

  const ok = checkAreaCasesGate(
    makeArea(['fixture:seed-catalog', 'profile:actors.librarian', STATEMENT_ID], 'fixture'),
    groups,
    inventory,
    new Set(),
    { minSchemaVersion: 3, profile: PROFILE },
  );
  assert.equal(ok.ok, true, ok.errors.join('\n'));

  const onExpectation = checkAreaCasesGate(
    makeArea(['fixture:seed-catalog', 'profile:actors.librarian', STATEMENT_ID], 'fixture', false),
    groups,
    inventory,
    new Set(),
    { minSchemaVersion: 3, profile: PROFILE },
  );
  assert.equal(onExpectation.ok, false);
  assert.ok(
    onExpectation.errors.some((error) =>
      error.includes('only allowed on a setup item with setup_role "fixture" in schema_version 3'),
    ),
    onExpectation.errors.join('\n'),
  );

  const badActor = checkAreaCasesGate(
    makeArea(['profile:actors.ghost', STATEMENT_ID], 'fixture'),
    groups,
    inventory,
    new Set(),
    { minSchemaVersion: 3, profile: PROFILE },
  );
  assert.equal(badActor.ok, false);
  assert.ok(
    badActor.errors.some((error) => error.includes('cites unknown profile actor in profile:actors.ghost')),
    badActor.errors.join('\n'),
  );

  const noSetupRole = checkAreaCasesGate(
    makeArea(['fixture:seed-catalog', STATEMENT_ID], undefined),
    groups,
    inventory,
    new Set(),
    { minSchemaVersion: 3, profile: PROFILE },
  );
  assert.equal(noSetupRole.ok, false);
  assert.ok(
    noSetupRole.errors.some((error) => error.includes('setup_role "fixture"')),
    noSetupRole.errors.join('\n'),
  );
});

test('fixture setup_role items are excluded from faithfulness sampling and readers fall back to sources[0]', () => {
  const workspace = tmpDir('v2-design-sampling-');
  try {
    const statementText = 'The total fine equals the sum of the daily fees for the listed loan items.';
    writeJson(path.join(workspace, 'inputs', 'statement-inventory.json'), {
      statements: [{ id: STATEMENT_ID, file: 'docs/prd.md', text: statementText }],
    });
    const area = oracleArea();
    const caseDef = area.cases[0];
    caseDef.steps[0].items = [
      {
        id: 'fines-001.1.a',
        kind: 'setup',
        setup_role: 'fixture',
        text: 'seed fees 2, 3 and 4',
        sources: ['fixture:fee-seed'],
      },
    ];
    writeJson(path.join(workspace, 'work', 'cases', 'fines.json'), area);

    const sample = sampleHeldOutItems(workspace, { sampleSize: 10, seed: 'seed-1', runId: 'run-1' });
    const sampledIds = sample.items.map((entry) => entry.item.id);
    assert.ok(sampledIds.includes('fines-001.2.a'), sampledIds.join(','));
    assert.equal(
      sample.items.some((entry) => entry.item.id === 'fines-001.1.a' || entry.item.setup_role === 'fixture'),
      false,
    );
    const expectation = sample.items.find((entry) => entry.item.id === 'fines-001.2.a')!;
    assert.equal(expectation.item.source, undefined);
    assert.equal(getPrimaryItemSource(expectation.item), STATEMENT_ID);
    assert.deepEqual(expectation.sources, [{ statement_id: STATEMENT_ID, text: statementText }]);

    const candidates = buildCalibrationCandidates(workspace, { count: 10, seed: 'seed-1' });
    assert.equal(
      candidates.items.some((item) => item.item_id.startsWith('fines-001.1.a')),
      false,
      candidates.items.map((item) => item.item_id).join(', '),
    );
    const supported = candidates.items.filter((item) => item.expected_label === 'supported');
    assert.ok(supported.some((item) => item.item_id === 'fines-001.2.a'));
    for (const item of supported) assert.deepEqual(item.source_ids, [STATEMENT_ID]);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- validate_output in-turn

test('validate_output broker runs the exact Schema v3 obligation gate in-turn', async () => {
  const workspace = tmpDir('v2-design-validate-output-');
  try {
    const missingPoint = boundaryArea();
    missingPoint.cases = missingPoint.cases.filter((caseDef) => caseDef.id !== 'loan-001');
    writeJson(path.join(workspace, 'work', 'cases', 'loans.json'), missingPoint);

    const inventory = inventoryFor();
    const groups = [strategyGroup('loans')];
    const jobBase = {
      jobId: 'analyst:loans',
      role: 'analyst',
      allowedTools: ['validate_output'],
      workspaceDir: workspace,
      outputPath: 'work/cases/loans.json',
      gateContext: {
        groups,
        statements: inventory,
        ticket_keys: [],
        require_v2: true,
        profile: PROFILE,
        min_schema_version: 3,
      },
    };
    const rejected = await runValidateOutput(jobBase);
    assert.equal(rejected.ok, false);
    assert.ok(
      rejected.errors.includes(`rule ${RULE_ID} missing boundary point 5001`),
      rejected.errors.join('\n'),
    );

    writeJson(path.join(workspace, 'work', 'cases', 'loans.json'), boundaryArea());
    const accepted = await runValidateOutput(jobBase);
    assert.equal(accepted.ok, true, accepted.errors.join('\n'));
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- design coverage & reports

test('renderDesignCoverageMarkdown lists rules, techniques, points, covered cases and waivers', () => {
  const statementText = 'A loan is allowed only when the member balance is at least $50.00.';
  const exemptArea: AreaCasesOutput = {
    schema_version: 3,
    area: 'notes',
    statement_parts: [
      {
        statement_id: STATEMENT_ID,
        parts: [{ part_id: 'p1', text: statementText, kind: 'testable', rule_ids: [RULE_ID] }],
      },
    ],
    rules: [
      {
        rule_id: RULE_ID,
        source: STATEMENT_ID,
        condition: 'manual review',
        expected: 'documented',
        rule_kind: 'plain',
        design_exempt: { reason: 'owner-reviewed manual case' },
      },
    ],
    cases: [
      {
        id: 'notes-001',
        title: 'manual check',
        type: 'regression',
        suite: 'regression',
        group: 'notes-01',
        tickets: [],
        status: 'ready',
        covers_rules: [RULE_ID],
        can_fail_rationale: 'Can fail if the note is wrong.',
        steps: [
          {
            kind: 'check',
            action: 'check note',
            expected: 'ok',
            sources: [STATEMENT_ID],
            items: [expectationItem('notes-001.1.a')],
          },
        ],
      },
    ],
    clarifications: [],
  };
  const markdown = renderDesignCoverageMarkdown(
    [boundaryArea(statementText), exemptArea],
    PROFILE,
    [{ id: STATEMENT_ID, text: statementText }],
  );
  assert.ok(markdown.includes('# Design coverage'));
  assert.ok(markdown.includes(skillVersionHash()));
  assert.ok(markdown.includes(RULE_ID));
  for (const point of ['4999', '5000', '5001']) assert.ok(markdown.includes(point), point);
  assert.ok(markdown.includes('4999[invalid]'));
  assert.ok(markdown.includes('loan-001, loan-002, loan-003'));
  assert.ok(markdown.includes('design_exempt'));
  assert.ok(markdown.includes('owner-reviewed manual case'));
  assert.ok(markdown.includes('loan-003'));
  assert.ok(markdown.includes('loan-003.1.a'));
  assert.ok(markdown.includes('boundary'));
  assert.ok(markdown.includes('plain'));
});

test('run-report and prd-analysis show skill_version and design summary only when the skill is active', () => {
  const workspace = tmpDir('v2-design-reports-');
  try {
    const statementText = 'A loan is allowed only when the member balance is at least $50.00.';
    writeJson(path.join(workspace, 'inputs', 'statement-inventory.json'), {
      statements: [{ id: STATEMENT_ID, file: 'docs/prd.md', text: statementText }],
    });
    writeJson(path.join(workspace, 'work', 'cases', 'loans.json'), boundaryArea(statementText));
    writeJson(path.join(workspace, 'work', 'cases', 'notes.json'), {
      schema_version: 3,
      area: 'notes',
      statement_parts: [
        {
          statement_id: STATEMENT_ID,
          parts: [{ part_id: 'p1', text: statementText, kind: 'testable', rule_ids: [`${STATEMENT_ID}-R2`] }],
        },
      ],
      rules: [
        {
          rule_id: `${STATEMENT_ID}-R2`,
          source: STATEMENT_ID,
          condition: 'manual review',
          expected: 'documented',
          rule_kind: 'plain',
          design_exempt: { reason: 'owner-reviewed manual case' },
        },
      ],
      cases: [
        {
          id: 'notes-001',
          title: 'manual check',
          type: 'regression',
          suite: 'regression',
          group: 'notes-01',
          tickets: [],
          status: 'ready',
          covers_rules: [`${STATEMENT_ID}-R2`],
          can_fail_rationale: 'Can fail if the note is wrong.',
          steps: [
            {
              kind: 'check',
              action: 'check note',
              expected: 'ok',
              sources: [STATEMENT_ID],
              items: [expectationItem('notes-001.1.a')],
            },
          ],
        },
      ],
      clarifications: [],
    });

    const reportMarkdown = renderRunReportMarkdown(buildRunReport(workspace));
    assert.ok(reportMarkdown.includes('Design skill_version'));
    assert.ok(reportMarkdown.includes(skillVersionHash()));
    assert.ok(reportMarkdown.includes('design_exempt 1'));
    assert.ok(reportMarkdown.includes('Design coverage'));

    const prd = buildPrdAnalysis(workspace);
    assert.equal(prd.design?.skill_version, skillVersionHash());
    assert.equal(prd.design?.design_exempt, 1);
    const prdMarkdown = renderPrdAnalysisMarkdown(prd);
    assert.ok(prdMarkdown.includes('Design skill_version'));
    assert.ok(prdMarkdown.includes(skillVersionHash()));
    assert.ok(prdMarkdown.includes('design_exempt 1'));
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }

  const inactive = tmpDir('v2-design-reports-inactive-');
  try {
    writeJson(path.join(inactive, 'inputs', 'statement-inventory.json'), {
      statements: [{ id: STATEMENT_ID, file: 'docs/prd.md', text: 'Legacy statement.' }],
    });
    const v2Output = {
      schema_version: 2,
      area: 'loans',
      statement_parts: [
        {
          statement_id: STATEMENT_ID,
          parts: [{ part_id: 'p1', text: 'Legacy statement.', kind: 'testable', rule_ids: [RULE_ID] }],
        },
      ],
      rules: [{ rule_id: RULE_ID, source: STATEMENT_ID, condition: 'c', expected: 'e' }],
      cases: [
        {
          id: 'loans-001',
          title: 'legacy',
          type: 'regression',
          suite: 'regression',
          group: 'loans-01',
          tickets: [],
          status: 'ready',
          covers_rules: [RULE_ID],
          can_fail_rationale: 'reason',
          steps: [
            {
              kind: 'check',
              action: 'a',
              expected: 'e',
              sources: [STATEMENT_ID],
              items: [{ id: 'loans-001.1.a', kind: 'expectation', text: 'e', source: STATEMENT_ID, expected_kind: 'literal', expected_value: 'ok' }],
            },
          ],
        },
      ],
      clarifications: [],
    };
    writeJson(path.join(inactive, 'work', 'cases', 'loans.json'), v2Output);
    const reportMarkdown = renderRunReportMarkdown(buildRunReport(inactive));
    assert.equal(reportMarkdown.includes('Design skill_version'), false);
    assert.equal(reportMarkdown.includes('design_exempt'), false);
    const prdMarkdown = renderPrdAnalysisMarkdown(buildPrdAnalysis(inactive));
    assert.equal(prdMarkdown.includes('Design skill_version'), false);
    assert.equal(prdMarkdown.includes('design_exempt'), false);
  } finally {
    fs.rmSync(inactive, { recursive: true, force: true });
  }
});

async function runEngineThroughAnalyst(
  profile: TargetProfile,
): Promise<{ root: string; ws: string; calls: JobRequest[]; outcome: Awaited<ReturnType<typeof runPipeline>> }> {
  const root = tmpDir('v2-design-engine-');
  const ws = path.join(root, 'ws');
  try {
    initWorkspace('baseline-clean', ws);
    const statementText = 'A loan is allowed only when the member balance is at least $50.00.';
    writeJson(path.join(ws, 'inputs', 'statement-inventory.json'), {
      statements: [{ id: STATEMENT_ID, file: 'docs/prd.md', text: statementText }],
    });
    const tracker = JSON.parse(fs.readFileSync(path.join(ws, 'inputs', 'tracker', 'all-tickets.json'), 'utf8')) as {
      tickets: Array<{ key: string; status: string; type: string }>;
    };
    const active = tracker.tickets
      .filter((ticket) => ticket.status !== 'done' && ticket.type !== 'chore' && ticket.type !== 'task')
      .map((ticket) => ticket.key);
    const calls: JobRequest[] = [];
    const fake = new FakeAdapter((req: JobRequest): AdapterResult => {
      calls.push(req);
      const base = {
        usage: { ...EMPTY_USAGE('fake'), costUsd: 0, turns: 1 },
        toolTrace: [],
        denials: [],
        provider: req.provider,
        model: req.model,
      };
      const ok = (parsed: unknown): AdapterResult => {
        fs.rmSync(path.join(ws, req.outputPath), { force: true });
        return { status: 'ok', parsed, ...base } as AdapterResult;
      };
      if (req.role.id === 'watcher') {
        const watchFile = path.join(ws, req.contextFiles[0]);
        const wd = fs.existsSync(watchFile)
          ? (JSON.parse(fs.readFileSync(watchFile, 'utf8')) as {
              tickets?: Array<{ key: string }>;
              changedTickets?: Array<{ key: string }>;
            })
          : {};
        const seen = new Map<string, { key: string }>();
        for (const ticket of [...(wd.tickets ?? []), ...(wd.changedTickets ?? [])]) seen.set(ticket.key, ticket);
        return ok({
          date: req.contextFiles[0].match(/(\d{4}-\d{2}-\d{2})/)?.[1] ?? '2026-12-21',
          tickets: [...seen.values()].map((ticket) => ({
            key: ticket.key,
            group: 'no-test-impact',
            summary: 'Seen',
            next_step: 'None',
          })),
          chat: [],
          quoted_instructions: [],
        });
      }
      if (req.role.id === 'strategist') {
        return ok({
          groups: [
            {
              id: 'loans-01',
              area: 'loans',
              title: 'Loans',
              inputs: [STATEMENT_ID],
              test_types: ['regression'],
              why: 'loan threshold',
            },
          ],
          excluded: active.map((key) => ({ input: key, why: 'out of scope for this engine test' })),
        });
      }
      if (req.role.id === 'analyst') return ok(boundaryArea(statementText));
      return { status: 'error', error: `unexpected role ${req.role.id}`, ...base } as AdapterResult;
    });
    const adapters: AdapterRegistry = { opencode: fake, fake };
    const outcome = await runPipeline({
      workspaceDir: ws,
      adapters,
      concurrency: 1,
      autoAcceptStrategy: true,
      toStage: 'analyst',
      profile,
    });
    return { root, ws, calls, outcome };
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

test('runPipeline pins the guide, threads the profile into gate and validate context, and writes design coverage', async () => {
  const { root, ws, calls, outcome } = await runEngineThroughAnalyst(PROFILE);
  try {
    assert.equal(outcome.status, 'completed', outcome.message);
    assert.equal(
      fs.readFileSync(path.join(ws, WORKSPACE_SKILL_GUIDE_PATH), 'utf8'),
      renderWorkspaceSkillGuide(),
    );
    const coverage = fs.readFileSync(path.join(ws, 'work', 'design-coverage.md'), 'utf8');
    assert.ok(coverage.includes(RULE_ID));
    assert.ok(coverage.includes('4999'));
    assert.ok(coverage.includes('5001'));

    const analystCall = calls.find((call) => call.role.id === 'analyst');
    assert.ok(analystCall, 'analyst job ran');
    assert.ok(analystCall.prompt.includes('schema_version: 3'));
    assert.ok(analystCall.prompt.includes(WORKSPACE_SKILL_GUIDE_PATH));
    assert.ok(analystCall.contextFiles.includes(WORKSPACE_SKILL_GUIDE_PATH));
    assert.ok(Array.isArray(analystCall.role.reads) && analystCall.role.reads.includes(WORKSPACE_SKILL_GUIDE_PATH));
    assert.equal(analystCall.gateContext?.min_schema_version, 3);
    assert.equal((analystCall.gateContext?.profile as TargetProfile).project, 'library-desk');
    const state = loadRunState(path.join(ws + '.control'));
    assert.match(state.jobs['analyst:loans']?.inputHash ?? '', /^[a-f0-9]{64}$/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('TokenMart default role contract and built-in profile stay untouched by the design skill', () => {
  const builtin = loadBuiltinTokenMartProfile();
  assert.equal(builtin.test_design.enforce, false);
  const manifest = loadRolesManifest();
  assert.equal(resolveRoleReads(manifest.roles.analyst, { area: 'cart' }).includes(WORKSPACE_SKILL_GUIDE_PATH), false);
  const prompt = buildAnalystPrompt(manifest.roles.analyst, 'cart', [], 'work/cases/cart.json');
  assert.equal(prompt.includes('test-case-design'), false);
  assert.equal(prompt.includes(WORKSPACE_SKILL_GUIDE_PATH), false);
});

// ---------------------------------------------------------------- Stage 1 review regressions

function groundingErrors(statementText: string, design: AtomicRule['design']): string[] {
  const area = boundaryArea(statementText);
  area.rules[0].design = design;
  return checkAreaDesignObligations(area, PROFILE, inventoryFor(statementText)).errors.filter((error) =>
    error.includes('cited statement'),
  );
}

test('boundary grounding accepts whole currency amounts, grouped integers and prose dates without embedded-number false positives', () => {
  const money = (value: number) => ({ value, unit: 'money' as const, step: 1, allowed_side: 'gte' as const });
  const int = (value: number) => ({ value, unit: 'int' as const, step: 1, allowed_side: 'lte' as const });
  const date = (value: string) => ({ value, unit: 'date' as const, step: 1, allowed_side: 'lte' as const });

  // Grounded: the declared value is the number the statement states.
  assert.deepEqual(groundingErrors('A loan needs a balance of at least $50.', money(5000)), []);
  assert.deepEqual(groundingErrors('A loan needs a balance of at least $50.00.', money(5000)), []);
  assert.deepEqual(groundingErrors('Orders over $1,000 need approval.', money(100000)), []);
  assert.deepEqual(groundingErrors('Orders over $1,000.00 need approval.', money(100000)), []);
  assert.deepEqual(groundingErrors('Orders above €50 ship free.', money(5000)), []);
  assert.deepEqual(groundingErrors('Orders over 50 USD ship free.', money(5000)), []);
  assert.deepEqual(groundingErrors('The fee is at least 4999 cents.', money(4999)), []);
  assert.deepEqual(groundingErrors('A cart holds at most 1,000 items.', int(1000)), []);
  assert.deepEqual(groundingErrors('Holds last at most 90 days.', int(90)), []);
  assert.deepEqual(groundingErrors('Offers end on 2026-12-31.', date('2026-12-31')), []);
  assert.deepEqual(groundingErrors('Offers end on December 31, 2026.', date('2026-12-31')), []);
  assert.deepEqual(groundingErrors('Offers end on 31 Dec 2026.', date('2026-12-31')), []);

  // Not grounded: the declared number only appears inside another number, a date or an identifier.
  assert.equal(groundingErrors('Orders over $1,500.00 need approval.', money(5000)).length, 1);
  assert.equal(groundingErrors('A cart holds at most 1500 items.', int(50)).length, 1);
  assert.equal(groundingErrors('From 2026-12-21 a cart holds at most 5 items.', int(12)).length, 1);
  assert.equal(groundingErrors('Ticket TM-50 says a cart holds at most 5 items.', int(50)).length, 1);
  assert.equal(groundingErrors('A cart holds at most 5000 items.', money(5000)).length, 1);
  assert.equal(groundingErrors('The rate is 50.5 per day at most.', int(50)).length, 1);
});

test('boundary points need the matching case polarity: valid on a positive case, invalid on a refusal case', () => {
  const invalidOnPositive = boundaryArea();
  const refusalCase = invalidOnPositive.cases.find((caseDef) => caseDef.id === 'loan-003')!;
  refusalCase.steps = [
    {
      kind: 'check',
      action: 'request loan with balance 4999 minor units',
      expected: 'loan allowed',
      sources: [STATEMENT_ID],
      items: [expectationItem('loan-003.1.a', { text: 'loan allowed', expected_value: 'allowed', input_values: [4999] })],
    },
  ];
  // A refusal case for the rule still exists, so only the point polarity is wrong.
  invalidOnPositive.cases.push({
    ...refusalCase,
    id: 'loan-004',
    design_targets: [{ rule_id: RULE_ID, point: '5000' }],
    steps: [refusalStep('loan-004', 5000)],
  });
  const invalidResult = checkAreaDesignObligations(invalidOnPositive, PROFILE, inventoryFor());
  assert.ok(
    invalidResult.errors.includes(`rule ${RULE_ID} boundary point 4999 is invalid and needs a refusal case`),
    invalidResult.errors.join('\n'),
  );

  const validOnRefusal = boundaryArea();
  const positive = validOnRefusal.cases.find((caseDef) => caseDef.id === 'loan-001')!;
  positive.steps = [refusalStep('loan-001', 5001)];
  const validResult = checkAreaDesignObligations(validOnRefusal, PROFILE, inventoryFor());
  assert.ok(
    validResult.errors.includes(`rule ${RULE_ID} boundary point 5001 is valid and needs a positive case`),
    validResult.errors.join('\n'),
  );
});

function equivalenceArea(cases: TestCase[]): AreaCasesOutput {
  const statementText = 'A room hold lasts 1 to 3 days; shorter or longer holds are refused.';
  return {
    schema_version: 3,
    area: 'rooms',
    statement_parts: [
      { statement_id: STATEMENT_ID, parts: [{ part_id: 'p1', text: statementText, kind: 'testable', rule_ids: [RULE_ID] }] },
    ],
    rules: [
      {
        rule_id: RULE_ID,
        source: STATEMENT_ID,
        condition: 'hold length',
        expected: '1 to 3 days accepted',
        rule_kind: 'equivalence',
        design: {
          partitions: [
            { id: 'in-range', valid: true, representative: '2 days' },
            { id: 'zero', valid: false, representative: '0 days' },
          ],
        },
      },
    ],
    cases,
    clarifications: [],
  };
}

function equivalenceCase(caseId: string, point: string, refusal: boolean, text: string): TestCase {
  return {
    id: caseId,
    title: `${point} hold`,
    type: 'regression',
    suite: 'regression',
    group: 'rooms-01',
    tickets: [],
    status: 'ready',
    covers_rules: [RULE_ID],
    can_fail_rationale: 'A wrong partition would accept an invalid hold.',
    design_targets: [{ rule_id: RULE_ID, point }],
    steps: [
      refusal
        ? { ...refusalStep(caseId), items: [expectationItem(`${caseId}.1.a`, { role: 'unchanged', text, expected_value: 'unchanged' })] }
        : {
            kind: 'check',
            action: 'place hold',
            expected: 'hold placed',
            sources: [STATEMENT_ID],
            items: [expectationItem(`${caseId}.1.a`, { text, expected_value: 'placed' })],
          },
    ],
  };
}

test('equivalence: an invalid partition needs its own refusal case and representatives match whole words only', () => {
  const statementText = 'A room hold lasts 1 to 3 days; shorter or longer holds are refused.';
  const good = equivalenceArea([
    equivalenceCase('rooms-001', 'in-range', false, 'hold of 2 days placed'),
    equivalenceCase('rooms-002', 'zero', true, 'hold of 0 days refused, agenda unchanged'),
  ]);
  const goodResult = checkAreaDesignObligations(good, PROFILE, inventoryFor(statementText));
  assert.equal(goodResult.ok, true, goodResult.errors.join('\n'));

  // The invalid partition is targeted by a positive case while an unrelated refusal case exists.
  const invalidOnPositive = equivalenceArea([
    equivalenceCase('rooms-001', 'in-range', false, 'hold of 2 days placed'),
    equivalenceCase('rooms-002', 'zero', false, 'hold of 0 days placed'),
    equivalenceCase('rooms-003', 'in-range', true, 'hold of 2 days refused, agenda unchanged'),
  ]);
  const invalidResult = checkAreaDesignObligations(invalidOnPositive, PROFILE, inventoryFor(statementText));
  assert.ok(
    invalidResult.errors.includes(`rule ${RULE_ID} equivalence partition zero is invalid and needs a refusal case`),
    invalidResult.errors.join('\n'),
  );

  // "0 days" must not be found inside "10 days".
  const substring = equivalenceArea([
    equivalenceCase('rooms-001', 'in-range', false, 'hold of 2 days placed'),
    equivalenceCase('rooms-002', 'zero', true, 'hold of 10 days refused, agenda unchanged'),
  ]);
  const substringResult = checkAreaDesignObligations(substring, PROFILE, inventoryFor(statementText));
  assert.ok(
    substringResult.errors.includes(`rule ${RULE_ID} missing equivalence partition zero`),
    substringResult.errors.join('\n'),
  );
});

test('state transition: a valid transition targeted only by a refusal case is not covered', () => {
  const area = stateTransitionArea();
  const validCase = area.cases.find((caseDef) =>
    caseDef.design_targets?.some((target) => target.point === 'draft->submit->submitted'),
  )!;
  validCase.steps = [refusalStep(validCase.id)];
  const result = checkAreaDesignObligations(area, PROFILE, inventoryFor('A request starts in draft, moves to submitted on submit, and no other event, such as archive or withdraw, changes it.'));
  assert.ok(
    result.errors.includes(`rule ${RULE_ID} missing state transition draft->submit->submitted as a positive case`),
    result.errors.join('\n'),
  );
});

test('decision table: two conditions flipping in lockstep do not prove either condition', () => {
  const statementText = 'A loan is allowed only for an active member with no overdue item; all other combinations are refused.';
  const lockstep = decisionArea();
  const design = lockstep.rules[0].design as { rows: Array<{ id: string; when: Record<string, boolean>; then: string }> };
  // Both rows flip member_active and has_overdue together: no row pair isolates either condition.
  design.rows = [
    { id: 'row-allow', when: { member_active: true, has_overdue: false }, then: 'allow_loan' },
    { id: 'row-deny-overdue', when: { member_active: false, has_overdue: true }, then: 'deny_loan' },
  ];
  lockstep.cases = lockstep.cases.filter((caseDef) => caseDef.id !== 'elig-003');
  const result = checkAreaDesignObligations(lockstep, PROFILE, inventoryFor(statementText));
  for (const condition of ['member_active', 'has_overdue']) {
    assert.ok(
      result.errors.some((error) => error.includes(`decision condition "${condition}" does not flip independently`)),
      result.errors.join('\n'),
    );
  }
  assert.deepEqual(
    result.rules[0].condition_flip_checks.map((check) => check.ok),
    [false, false],
  );
});

test('rbac: the denied status must be expected by the refusal step, not mentioned in setup or an action', () => {
  const statementText = 'Only a librarian may archive a catalog record; every other actor is refused.';
  const area = rbacArea();
  const member = area.cases.find((caseDef) => caseDef.id === 'access-002')!;
  member.steps = [
    {
      kind: 'setup',
      action: 'prepare a 403 audit sample',
      sources: [STATEMENT_ID],
      items: [{ id: 'access-002.1.a', kind: 'setup', text: 'audit log lists status 403 entries', sources: [STATEMENT_ID] }],
    },
    {
      kind: 'check',
      action: 'member archive request returning 403',
      expected: 'refused',
      sources: [STATEMENT_ID],
      is_refusal: true,
      unchanged_checks: ['record unchanged'],
      items: [expectationItem('access-002.2.a', { role: 'unchanged', text: 'record unchanged', expected_value: 'unchanged' })],
    },
  ];
  const result = checkAreaDesignObligations(area, PROFILE, inventoryFor(statementText));
  assert.ok(
    result.errors.some((error) => error.includes(`rule ${RULE_ID} missing denied actor member refusal case with literal status code`)),
    result.errors.join('\n'),
  );
});

test('Schema v3: derived_from_items always names same-case setup items and oracle is exactly "independent"', () => {
  const plainArea = oracleArea('plain');
  delete plainArea.rules[0].design;
  plainArea.rules[0].design_exempt = { reason: 'sum check is covered by the oracle rule elsewhere' };
  const expectation = plainArea.cases[0].steps[1].items[0];
  expectation.derived_from_items = ['fines-001.2.a', 'other-001.1.a'];
  const result = validateAreaCasesOutput(plainArea);
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.includes(
      'cases[0].steps[1].items[0].derived_from_items references "fines-001.2.a", which is not a setup item in the same case',
    ),
    result.errors.join('\n'),
  );
  assert.ok(
    result.errors.includes(
      'cases[0].steps[1].items[0].derived_from_items references "other-001.1.a", which is not a setup item in the same case',
    ),
    result.errors.join('\n'),
  );

  const casedOracle = oracleArea();
  (casedOracle.rules[0].design as { oracle: string }).oracle = 'Independent';
  const oracleResult = validateAreaCasesOutput(casedOracle);
  assert.ok(
    oracleResult.errors.includes('rules[0].design.oracle must be "independent" when present'),
    oracleResult.errors.join('\n'),
  );
  assert.equal(validateAreaCasesOutput(oracleArea()).ok, true);
});

test('anti-dodge triggers on limit words, other currencies, ISO dates, time units, plural actors and actor roles', () => {
  for (const text of [
    'Quantity must not exceed 10.',
    'Orders above €50 ship free.',
    'Offers end on 2026-12-31.',
    'Sessions expire after 30 minutes.',
    'Passwords need 8 to 64 characters.',
  ]) {
    assert.ok(detectTriggeredTechniques(text, PROFILE).includes('boundary'), text);
  }
  assert.ok(detectTriggeredTechniques('Only librarians may archive a record.', PROFILE).includes('rbac'));
  const clerkProfile = validateTargetProfile({
    ...JSON.parse(JSON.stringify(PROFILE)),
    actors: { desk_clerk: { role: 'clerk' } },
  });
  if ('errors' in clerkProfile) throw new Error(clerkProfile.errors.join('; '));
  assert.ok(detectTriggeredTechniques('Only a desk clerk may archive a record.', clerkProfile.profile).includes('rbac'));
  assert.ok(detectTriggeredTechniques('Clerks may archive a record.', clerkProfile.profile).includes('rbac'));
  assert.deepEqual(detectTriggeredTechniques('The catalog lists every record.', PROFILE), []);
});

test('design-coverage cells neutralize pipes, backslashes, carriage returns and HTML from model text', () => {
  const statementText = 'The catalog lists every record.';
  const area = boundaryArea(statementText);
  area.rules[0] = {
    rule_id: RULE_ID,
    source: STATEMENT_ID,
    condition: 'listing',
    expected: 'listed',
    rule_kind: 'plain',
    design_exempt: { reason: 'evil\\| x\rinjected | row <img src=x>' },
  };
  const markdown = renderDesignCoverageMarkdown(area, PROFILE, inventoryFor(statementText));
  assert.equal(markdown.includes('\r'), false);
  assert.equal(markdown.includes('<img'), false);
  const waiverRow = markdown.split('\n').find((line) => line.includes('evil') && line.startsWith('| loans | ') && line.split(' | ').length === 4)!;
  assert.ok(waiverRow, markdown);
  // Every pipe inside the reason is escaped by an odd number of backslashes.
  const reason = waiverRow.slice(waiverRow.indexOf('evil'), waiverRow.lastIndexOf(' |'));
  for (const match of reason.matchAll(/(\\*)\|/g)) assert.equal(match[1].length % 2, 1, reason);
});

test('profile:actors.anonymous is a valid fixture citation; unknown actors still fail', () => {
  const statementText = 'The catalog lists every record.';
  const area = boundaryArea(statementText);
  area.rules[0] = { rule_id: RULE_ID, source: STATEMENT_ID, condition: 'listing', expected: 'listed', rule_kind: 'plain' };
  area.cases = [area.cases[0]];
  area.cases[0].design_targets = [];
  area.cases[0].steps = [
    {
      kind: 'setup',
      action: 'no sign-in',
      sources: [STATEMENT_ID],
      items: [{ id: 'loan-001.1.a', kind: 'setup', text: 'anonymous visitor', sources: ['profile:actors.anonymous'], setup_role: 'fixture' }],
    },
    {
      kind: 'check',
      action: 'open catalog',
      expected: 'records listed',
      sources: [STATEMENT_ID],
      items: [expectationItem('loan-001.2.a', { text: 'records listed', expected_value: 'listed' })],
    },
  ];
  const ok = checkAreaCasesGate(area, [strategyGroup('loans')], inventoryFor(statementText), new Set(), {
    minSchemaVersion: 3,
    profile: PROFILE,
  });
  assert.equal(ok.ok, true, ok.errors.join('\n'));
});

test('a v2 item with a stray sources[] still has its source checked, and cannot skip faithfulness sampling', () => {
  assert.deepEqual(getItemSources({ source: 'BOGUS', sources: [STATEMENT_ID] }), ['BOGUS', STATEMENT_ID]);
  assert.deepEqual(getItemSources({ source: STATEMENT_ID, sources: [STATEMENT_ID, 'API §1'] }), [STATEMENT_ID, 'API §1']);
  assert.deepEqual(getItemSources({ sources: [STATEMENT_ID] }), [STATEMENT_ID]);

  const v2 = boundaryArea() as AreaCasesOutput & Record<string, unknown>;
  v2.schema_version = 2;
  for (const caseDef of v2.cases) {
    for (const step of caseDef.steps) for (const item of step.items) item.source = STATEMENT_ID;
  }
  v2.cases[0].steps[0].items[0].source = 'BOGUS';
  const gate = checkAreaCasesGate(v2, [strategyGroup('loans')], inventoryFor(), new Set());
  assert.ok(
    gate.errors.includes('case loan-001 item loan-001.1.a cites unknown source: BOGUS'),
    gate.errors.join('\n'),
  );

  const workspace = tmpDir('v2-design-sampling-v2-');
  try {
    writeJson(path.join(workspace, 'inputs', 'statement-inventory.json'), {
      statements: [{ id: STATEMENT_ID, file: 'docs/prd.md', text: 'A loan is allowed only when the member balance is at least $50.00.' }],
    });
    const evasive = boundaryArea() as AreaCasesOutput & Record<string, unknown>;
    evasive.schema_version = 2;
    for (const caseDef of evasive.cases) {
      for (const step of caseDef.steps) {
        for (const item of step.items) {
          item.source = STATEMENT_ID;
          item.setup_role = 'fixture';
        }
      }
    }
    writeJson(path.join(workspace, 'work', 'cases', 'loans.json'), evasive);
    const sample = sampleHeldOutItems(workspace, { sampleSize: 10, seed: 'seed-1', runId: 'run-1' });
    assert.deepEqual(
      sample.items.map((entry) => entry.item.id).sort(),
      ['loan-001.1.a', 'loan-002.1.a', 'loan-003.1.a'],
    );
    const candidates = buildCalibrationCandidates(workspace, { count: 10, seed: 'seed-1' });
    assert.ok(candidates.items.some((item) => item.item_id === 'loan-001.1.a'));
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('runPipeline pins the profile into validate_output context for a custom profile even when the design skill is off', async () => {
  const { root, ws, calls, outcome } = await runEngineThroughAnalyst(enforcedProfile(false));
  try {
    assert.equal(outcome.status, 'completed', outcome.message);
    const analystCall = calls.find((call) => call.role.id === 'analyst');
    assert.ok(analystCall, 'analyst job ran');
    // The engine gate runs with this profile's patterns, so the broker gate must too.
    assert.equal((analystCall.gateContext?.profile as TargetProfile).project, 'library-desk');
    assert.equal(analystCall.gateContext?.min_schema_version, undefined);
    // With the skill off the guide is neither written, readable nor named in the prompt.
    assert.equal(fs.existsSync(path.join(ws, WORKSPACE_SKILL_GUIDE_PATH)), false);
    assert.equal(analystCall.contextFiles.includes(WORKSPACE_SKILL_GUIDE_PATH), false);
    assert.equal(Array.isArray(analystCall.role.reads) && analystCall.role.reads.includes(WORKSPACE_SKILL_GUIDE_PATH), false);
    assert.equal(analystCall.prompt.includes(WORKSPACE_SKILL_GUIDE_PATH), false);
    assert.equal(analystCall.prompt.includes('schema_version: 2'), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('design_exempt.reason must explain the waiver; placeholders never waive a triggered statement', () => {
  const statementText = 'A loan needs a balance of at least $50.00.';
  const withReason = (reason: string): AreaCasesOutput => {
    const area = boundaryArea(statementText);
    area.rules[0] = {
      rule_id: RULE_ID,
      source: STATEMENT_ID,
      condition: 'balance threshold',
      expected: 'loan allowed',
      rule_kind: 'plain',
      design_exempt: { reason },
    };
    return area;
  };
  for (const reason of ['-', 'x', 'n/a', 'N/A.', 'TBD', 'not applicable', 'skip it']) {
    const result = validateAreaCasesOutput(withReason(reason));
    assert.ok(
      result.errors.some((error) => error.startsWith('rules[0].design_exempt.reason must explain the waiver')),
      `${reason}: ${result.errors.join('\n')}`,
    );
    const gate = checkAreaCasesGate(withReason(reason), [strategyGroup('loans')], inventoryFor(statementText), new Set(), {
      minSchemaVersion: 3,
      profile: PROFILE,
    });
    assert.equal(gate.ok, false, reason);
  }
  const real = withReason('owner-reviewed manual threshold check');
  assert.equal(validateAreaCasesOutput(real).ok, true);
  const waived = checkAreaDesignObligations(real, PROFILE, inventoryFor(statementText));
  assert.equal(waived.ok, true, waived.errors.join('\n'));
  assert.equal(waived.summary.design_exempt, 1);
});
