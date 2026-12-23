// Phase 1c of docs/adr/startup-onboarding-roadmap.md: owner answers, source
// freshness, the onboarding question queue and the three-count report. $0: no
// model, no network.
//
// The project is the messy onboarding fixture. Its PRD leaves two questions
// open, so a first run must stay usable (exit 0) while a release waits (exit 2)
// until the owner has answered both.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { EMPTY_USAGE, FakeAdapter, type AdapterRegistry, type JobRequest } from '../adapters/index.ts';
import { runConnectorTool } from '../broker/connectors.ts';
import type { BrokerJob } from '../broker/tools.ts';
import { decideCaseSuggestion, loadCaseSuggestionsFailClosed, suggestCases } from '../case-suggestions.ts';
import { main, type CliDeps } from '../cli.ts';
import { buildDecisionNotification, renderChatPayload, renderPrCheckPayload, renderTrackerPayload } from '../decision-delivery.ts';
import { resolvePipelineExitCode } from '../exit-codes.ts';
import { loadInbox } from '../inbox.ts';
import {
  MAX_ONBOARDING_QUESTIONS_BYTES,
  ONBOARDING_QUESTIONS_FILE,
  askedQuestions,
  currentOnboardingQuestions,
  draftRepeatsQueuedQuestion,
  inspectOnboardingQuestions,
  loadOnboardingQuestionsFailClosed,
  syncOnboardingQuestions,
  tracksOnboardingQuestions,
  type OnboardingQuestion,
} from '../onboarding-questions.ts';
import { checkAreaCasesGate, checkStrategyGate } from '../orchestrator/gates.ts';
import { runPipeline, type EngineOptions, type EngineOutcome } from '../orchestrator/engine.ts';
import { initProjectWorkspace } from '../orchestrator/project-init.ts';
import type { RunRecord } from '../orchestrator/runner.ts';
import {
  analystSourceNotes,
  caseHasCurrentRequirement,
  checkSourceFreshness,
  citationSupport,
  informationalStatements,
  sourceFreshnessLookup,
  strategistSourceNotes,
} from '../orchestrator/source-freshness.ts';
import { loadRunState, saveRunState } from '../orchestrator/state.ts';
import { TESTABILITY_DEBT_FILE } from '../orchestrator/testability-debt.ts';
import { controlDirFor, initWorkspace, type StatementEntry } from '../orchestrator/workspace.ts';
import {
  MAX_OWNER_ANSWERS_BYTES,
  OWNER_ANSWERS_FILE,
  answerSha256,
  assertOwnerAnswerInventory,
  loadOwnerAnswersFailClosed,
  type OwnerAnswerEntry,
} from '../owner-answers.ts';
import { addOwnerAnswer, answerOnboardingQuestion, editOwnerAnswer, revokeOwnerAnswer } from '../owner-answer-changes.ts';
import { validateTargetProfile, type TargetProfile } from '../profile.ts';
import { buildPrdAnalysis, renderPrdAnalysisMarkdown } from '../prd-analysis.ts';
import { buildAnalystPrompt, buildStrategistPrompt } from '../prompts.ts';
import { buildRunReport, onboardingSummary, renderRunReportMarkdown } from '../report.ts';
import { intakeRequirements } from '../requirements-intake.ts';
import { loadRolesManifest } from '../roles.ts';
import { DEFERRED_PART_REASON } from '../schemas-v3.ts';
import type { AreaCasesOutput, AtomicRule, CaseCheckItem, Clarification, StatementPart, TestCase, TriageOutput } from '../schemas.ts';
import { planSpecPublication } from '../spec-publish.ts';

// ---------------------------------------------------------------- the project

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, 'fixtures', 'onboarding-messy');

const tmpDirs: string[] = [];
function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
process.on('exit', () => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const canDenyWrites = typeof process.getuid !== 'function' || process.getuid() !== 0;
const readJson = <T>(file: string): T => JSON.parse(fs.readFileSync(file, 'utf8')) as T;
const writeJson = (file: string, value: unknown): void => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

function rawProfile(designStatus?: unknown): Record<string, any> {
  const raw = YAML.parse(fs.readFileSync(path.join(FIXTURE, 'qa-project.yaml'), 'utf8')) as Record<string, any>;
  if (designStatus !== undefined) raw.sources.docs[1].status = designStatus;
  return raw;
}

function validProfile(raw: unknown): TargetProfile {
  const result = validateTargetProfile(raw);
  if ('errors' in result) throw new Error(result.errors.join('\n'));
  return result.profile;
}

type Workspace = { ws: string; controlDir: string };

function newWorkspace(designStatus?: string): Workspace {
  const root = tmpDir('onboarding-1c-');
  const project = path.join(root, 'project');
  fs.cpSync(FIXTURE, project, { recursive: true });
  fs.writeFileSync(path.join(project, 'qa-project.yaml'), YAML.stringify(rawProfile(designStatus)));
  const ws = path.join(root, 'ws');
  const meta = initProjectWorkspace({ projectPath: path.join(project, 'qa-project.yaml'), workspaceDir: ws });
  return { ws, controlDir: meta.controlDir };
}

const inventoryOf = (ws: string): StatementEntry[] =>
  readJson<{ statements: StatementEntry[] }>(path.join(ws, 'inputs', 'statement-inventory.json')).statements;
const textOf = (ws: string, id: string): string => inventoryOf(ws).find((statement) => statement.id === id)!.text;
const queueFile = (controlDir: string): string => path.join(controlDir, ONBOARDING_QUESTIONS_FILE);
const answersFile = (ws: string): string => path.join(ws, OWNER_ANSWERS_FILE);

const SAVED = 'After "Save supplier" is pressed the page shows the message "Supplier saved".';
const NOT_NOW = 'Deleting a supplier is not part of this release.';
const A1 = 'OWNER-ANS A1';
const A2 = 'OWNER-ANS A2';

const RULE: AtomicRule = {
  rule_id: 'PRD P3-R1', source: 'PRD P3', condition: 'a buyer saves a new supplier', expected: 'the supplier appears in the list',
  rule_kind: 'plain', design_exempt: { reason: 'One path with one stated outcome; no limit, class or state to partition.' },
} as AtomicRule;
const ANSWER_RULE: AtomicRule = {
  ...RULE, rule_id: `${A1}-R1`, source: A1, expected: 'the page shows the message "Supplier saved"',
} as AtomicRule;

const SPEED: Clarification = {
  id: 'C1', title: 'How fast is quickly?', kind: 'gap', sources: ['PRD P4'],
  gap: 'The PRD gives no limit for saving and does not say what user-friendly means.', asks: ['threshold', 'conditions'],
} as Clarification;
const DELETE: Clarification = {
  id: 'C2', title: 'Who may delete a supplier?', kind: 'gap', sources: ['PRD P6'], gap: 'The PRD does not name the right permission.',
} as Clarification;

const item = (id: string, sources: string[], value: string, extra: Partial<CaseCheckItem> = {}): CaseCheckItem =>
  ({ id, kind: 'expectation', text: `the page shows ${value}`, sources, expected_kind: 'literal', expected_value: value, ...extra }) as CaseCheckItem;

function supplierCase(answered = false): TestCase {
  return {
    id: 'suppliers-001', title: 'A saved supplier appears in the list', type: 'regression', suite: 'regression', group: 'suppliers-01',
    tickets: ['SUP-1'], status: 'ready', covers_rules: answered ? [RULE.rule_id, ANSWER_RULE.rule_id] : [RULE.rule_id],
    can_fail_rationale: 'A supplier that is not stored never appears in the list.',
    steps: [
      {
        kind: 'setup', action: 'Open the suppliers page', sources: ['PRD P3'], route: '/suppliers',
        items: [{ id: 'suppliers-001.1.a', kind: 'setup', text: 'the suppliers page is open', sources: ['PRD P3'] }],
      },
      {
        kind: 'check', action: 'Add the supplier Acme and press "Save supplier"', expected: 'Acme is in the list',
        sources: answered ? ['PRD P3', A1] : ['PRD P3'],
        ui_targets: [{ role: 'button', name: 'Save supplier', route: '/suppliers' }],
        items: [
          item('suppliers-001.2.a', ['PRD P3'], 'Acme'),
          ...(answered ? [item('suppliers-001.2.b', [A1], 'Supplier saved')] : []),
        ],
      },
    ],
  } as TestCase;
}

/** The Analyst's answer for the area, before and after the owner's first answer. */
function supplierArea(ws: string, answers: string[] = []): AreaCasesOutput {
  const answered = answers.includes(A1);
  const part = (id: string, fields: Partial<StatementPart>): unknown => ({
    statement_id: id, parts: [{ part_id: `p-${id}`, text: textOf(ws, id), ...fields }],
  });
  return {
    schema_version: 3,
    area: 'suppliers',
    statement_parts: [
      part('PRD P3', { kind: 'testable', rule_ids: [RULE.rule_id] }),
      answered
        ? part('PRD P4', { kind: 'informational', reason: `${A1} states what the page shows after saving.` })
        : part('PRD P4', { kind: 'needs_clarification', clarification_id: 'C1' }),
      part('PRD P6', { kind: 'needs_clarification', clarification_id: 'C2' }),
      part('SUP-1 P1', { kind: 'informational', reason: 'Points at the flow the PRD states.' }),
      ...(answered ? [part(A1, { kind: 'testable', rule_ids: [ANSWER_RULE.rule_id] })] : []),
      ...(answers.includes(A2) ? [part(A2, { kind: 'informational', reason: 'Says what this release leaves out.' })] : []),
    ],
    rules: answered ? [RULE, ANSWER_RULE] : [RULE],
    cases: [supplierCase(answered)],
    clarifications: answered ? [DELETE] : [SPEED, DELETE],
  } as AreaCasesOutput;
}

const SPEC_REL = 'e2e/web/suppliers-001-save.spec.ts';
const specText = (answered: boolean): string => [
  '// case: suppliers-001', '// tickets: [SUP-1]', '// name: a saved supplier appears in the list', '// tags: [regression]',
  "import { test, expect } from '@playwright/test';",
  "test('a saved supplier appears in the list', async ({ page }) => {",
  "  await page.goto('/suppliers');",
  "  await expect(page.getByRole('heading', { name: 'Suppliers' }), 'suppliers-001.1.a').toBeVisible();",
  "  await page.getByRole('button', { name: 'Save supplier' }).click();",
  "  await expect(page.getByRole('list'), 'suppliers-001.2.a').toContainText('Acme');",
  ...(answered ? ["  await expect(page.getByRole('status'), 'suppliers-001.2.b').toHaveText('Supplier saved');"] : []),
  '});', '',
].join('\n');

type RunOptions = {
  engine?: Partial<EngineOptions>;
  records?: RunRecord[];
  triage?: TriageOutput;
  area?: (area: AreaCasesOutput) => void;
};
type Run = { outcome: EngineOutcome; calls: string[]; prompts: Map<string, string> };

/** One pipeline run whose roles answer for the owner answers that are active right now. */
async function run({ ws }: Workspace, opts: RunOptions = {}): Promise<Run> {
  const answers = inventoryOf(ws).map((statement) => statement.id).filter((id) => id.startsWith('OWNER-ANS '));
  const reply = (req: JobRequest): unknown => {
    switch (req.role.id) {
      case 'watcher':
        return { date: '2026-12-23', tickets: ['SUP-1', 'SUP-2'].map((key) => ({ key, group: 'touches-existing', summary: 's', next_step: 'n' })), chat: [], quoted_instructions: [] };
      case 'strategist':
        return {
          groups: [{ id: 'suppliers-01', area: 'suppliers', title: 'Suppliers', inputs: ['PRD P3', 'PRD P4', 'PRD P6', 'SUP-1', ...answers], test_types: ['regression', 'smoke'], why: 'main flow' }],
          excluded: [{ input: 'SUP-2', why: 'no stated behavior yet' }],
        };
      case 'analyst': {
        const area = supplierArea(ws, answers);
        opts.area?.(area);
        return area;
      }
      case 'automation-web':
        fs.writeFileSync(path.join(req.workspaceDir, SPEC_REL), specText(answers.includes(A1)));
        return {
          kind: 'web', area: 'suppliers',
          specs: [{ case_id: 'suppliers-001', spec_path: SPEC_REL, state: 'verified', run_id: 'run-1', evidence: 'passed', checked_rules: supplierCase(answers.includes(A1)).covers_rules }],
        };
      case 'triage-drafter':
        return opts.triage;
      case 'auditor':
        return {
          auditor_model: req.model, verdict: 'agree', disagreements: [], summary: 'no findings',
          checks_performed: { cases_checked: 1, specs_checked: 1, findings_checked: (opts.triage?.findings.length ?? 0) + (opts.triage?.drafts.length ?? 0) },
        };
      default:
        return undefined;
    }
  };
  const prompts = new Map<string, string>();
  const fake = new FakeAdapter((req) => {
    prompts.set(req.role.id, req.prompt);
    const parsed = reply(req);
    if (parsed === undefined) throw new Error(`unexpected role ${req.role.id}`);
    // A real role replaces its output file; the fake adapter keeps an existing one.
    const output = path.join(req.workspaceDir, req.outputPath);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    writeJson(output, parsed);
    return { status: 'ok', parsed, rawOutput: '', usage: EMPTY_USAGE('fake'), toolTrace: [], denials: [], provider: 'fake', model: 'fake' };
  });
  const outcome = await runPipeline({
    workspaceDir: ws,
    adapters: { opencode: fake, fake } as AdapterRegistry,
    autoAcceptStrategy: true,
    maxReruns: 0,
    suiteExecutor: async () => opts.records ?? [{ caseId: 'suppliers-001', ok: true }],
    ...opts.engine,
  });
  return { outcome, calls: fake.calls.map((call) => call.jobId), prompts };
}

const exitOf = (ws: string, outcome: EngineOutcome, hardGate = false) => resolvePipelineExitCode(outcome, { workspaceDir: ws, hardGate });
const publishable = (ws: string, requireVerified = true): string[] => {
  const targetRepo = path.join(tmpDir('onboarding-publish-'), 'target');
  fs.mkdirSync(targetRepo);
  return planSpecPublication(ws, { targetRepo, dryRun: true, requireVerified }).specs.map((spec) => spec.sourcePath);
};
const questionAbout = (ws: string, source: string): OnboardingQuestion =>
  currentOnboardingQuestions(ws).items.find((question) => question.sources.includes(source))!;

/** The fixture after one green run: two questions wait for the owner. */
async function analysedProject(designStatus?: string): Promise<Workspace & { first: Run }> {
  const project = newWorkspace(designStatus);
  const first = await run(project);
  assert.equal(first.outcome.status, 'completed', first.outcome.message);
  return { ...project, first };
}

// ---------------------------------------------------------------- source freshness

test('a source status in the target profile is optional and an unknown one is refused', () => {
  assert.equal('status' in validProfile(rawProfile()).sources.docs[1]!, false, 'no status is written for a profile that declares none');
  for (const status of ['current', 'stale', 'unknown']) assert.equal(validProfile(rawProfile(status)).sources.docs[1]!.status, status);
  for (const status of ['outdated', 'STALE', '', null, true, ['stale']]) {
    const result = validateTargetProfile(rawProfile(status));
    assert.ok('errors' in result, JSON.stringify(status));
    assert.match(result.errors.join('\n'), /sources\.docs\[1\]\.status/);
  }
  const reserved = rawProfile();
  reserved.sources.docs[1].prefix = 'OWNER-ANS';
  assert.ok('errors' in validateTargetProfile(reserved), 'a document cannot speak for the owner');
});

test('project setup and intake carry the status to every statement, and a project without one is unchanged', () => {
  const plain = newWorkspace();
  const stale = newWorkspace('stale');
  assert.equal(inventoryOf(plain.ws).some((statement) => 'status' in statement || 'origin' in statement), false);
  assert.equal(fs.existsSync(answersFile(plain.ws)), false);
  assert.deepEqual(
    inventoryOf(stale.ws).map(({ status, ...rest }) => rest),
    inventoryOf(plain.ws),
    'the status is the only difference',
  );
  assert.deepEqual(
    [...new Set(inventoryOf(stale.ws).map((statement) => `${statement.file}: ${statement.status ?? '-'}`))],
    ['docs/PRD.md: -', 'designs/DESIGN.md: stale', 'tracker/all-tickets.json: -'],
  );

  // A rebuild without a status keeps the one the design had.
  const designStatus = (): Array<string | undefined> => [...new Set(inventoryOf(stale.ws).filter((statement) => statement.file === 'designs/DESIGN.md').map((statement) => statement.status))];
  intakeRequirements(stale.ws, {});
  assert.deepEqual(designStatus(), ['stale']);
  const design = path.join(tmpDir('design-'), 'DESIGN.md');
  fs.writeFileSync(design, 'The dialog has one field, "Supplier name", and a button named "Save supplier".\n');
  const kept = intakeRequirements(stale.ws, { designs: [design] });
  assert.match(kept.warnings.join('\n'), /designs\/DESIGN\.md keeps its source status "stale"/);
  assert.deepEqual(designStatus(), ['stale']);
  intakeRequirements(stale.ws, { designs: [design], status: 'current' });
  assert.deepEqual(designStatus(), ['current']);

  assert.throws(() => intakeRequirements(stale.ws, { designs: [design], status: 'old' }), /invalid source status "old"/);
  assert.throws(() => intakeRequirements(stale.ws, { status: 'stale' }), /pass --doc or --design/);
  assert.throws(() => intakeRequirements(stale.ws, { designs: [design], prefixes: { 'designs/DESIGN.md': 'OWNER-ANS' } }), /reserved for the owner's approved answers/);
});

const STATEMENTS: StatementEntry[] = [
  { id: 'PRD P3', file: 'docs/PRD.md', text: 'The new supplier appears in the list.' },
  { id: 'DESIGN P2', file: 'designs/DESIGN.md', text: 'The button is named "Create".', status: 'stale' },
  { id: 'DESIGN P3', file: 'designs/DESIGN.md', text: 'The list shows the tax number.', status: 'stale' },
  { id: 'NOTE P1', file: 'docs/note.md', text: 'The list shows the city.', status: 'unknown' },
  { id: A1, file: 'docs/owner-answers.json', text: 'The button is named "Save supplier".', status: 'current', origin: 'clarification' },
] as StatementEntry[];

/** The freshness findings of the whole Analyst gate for one rule and one ready case. */
function freshnessOf(opts: { rule?: string[]; check?: string[]; expectation?: string[]; status?: TestCase['status']; clarifications?: Clarification[]; informational?: string[] }): { errors: string[]; warnings: string[] } {
  const [source, ...further] = opts.rule ?? ['PRD P3'];
  // Only a permission or lifecycle rule may name further sources.
  const rule = {
    ...RULE, rule_id: `${source}-R1`, source,
    ...(further.length ? { rule_kind: 'rbac', design_exempt: undefined, design: { action: 'save a supplier', allowed_actors: ['buyer'], sources: further } } : {}),
  } as AtomicRule;
  const out = {
    schema_version: 3,
    area: 'suppliers',
    statement_parts: [
      { statement_id: source, parts: [{ part_id: 'p-1', text: STATEMENTS.find((statement) => statement.id === source)!.text, kind: 'testable', rule_ids: [rule.rule_id] }] },
      ...(opts.informational ?? []).map((id) => ({ statement_id: id, parts: [{ part_id: `p-${id}`, text: STATEMENTS.find((statement) => statement.id === id)!.text, kind: 'informational', reason: 'Only context.' }] })),
    ],
    rules: [rule],
    cases: [{
      ...supplierCase(), covers_rules: [rule.rule_id], status: opts.status ?? 'ready', ...(opts.status === 'blocked' ? { blocked_reason: 'waits for the owner' } : {}),
      steps: [{ kind: 'check', action: 'save', expected: 'listed', sources: opts.check ?? ['PRD P3'], items: [item('suppliers-001.1.a', opts.expectation ?? ['PRD P3'], 'Acme')] }],
    }],
    clarifications: opts.clarifications ?? [],
  } as unknown as AreaCasesOutput;
  const result = checkAreaCasesGate(out, [], STATEMENTS, new Set(['SUP-1']), { profile: validProfile(rawProfile()) });
  assert.doesNotMatch((result.errors ?? []).join('\n'), /is required|must be|unknown field/, 'the schema is accepted, so the freshness check ran');
  const about = (text: string): boolean => /stale|not confirmed current/.test(text);
  return { errors: (result.errors ?? []).filter(about), warnings: (result.warnings ?? []).filter(about) };
}

test('a rule, a check step or an expectation that rests on stale sources alone is refused', () => {
  const refused: Array<[Parameters<typeof freshnessOf>[0], RegExp]> = [
    [{ rule: ['DESIGN P2'] }, /rule DESIGN P2-R1 cites only stale sources \(DESIGN P2\).*owner answer/],
    [{ rule: ['DESIGN P2', 'DESIGN P3'] }, /cites only stale sources \(DESIGN P2, DESIGN P3\)/],
    [{ expectation: ['DESIGN P2'] }, /case suppliers-001 item suppliers-001\.1\.a expects a result that only stale sources state/],
    [{ check: ['DESIGN P2'] }, /case suppliers-001 step 1 expects a result that only stale sources state/],
    // What says nothing about the product's behavior is no second source.
    [{ expectation: ['DESIGN P2', 'fixture:acme'] }, /only stale sources state/],
    [{ expectation: ['DESIGN P2', 'Clarification C1'] }, /only stale sources state/],
  ];
  for (const [opts, message] of refused) {
    const { errors } = freshnessOf(opts);
    assert.equal(errors.length, 1, JSON.stringify(opts));
    assert.match(errors[0]!, message);
  }
});

test('one source that still applies next to a stale one is enough, with an advisory; questions may cite stale sources', () => {
  for (const opts of [{ rule: ['DESIGN P2', A1] }, { rule: ['PRD P3', 'DESIGN P2'] }, { expectation: ['DESIGN P2', A1] }, { check: ['DESIGN P2', 'SUP-1'] }, { rule: ['NOTE P1'] }, { expectation: ['DESIGN P2', 'NOTE P1'] }]) {
    const { errors, warnings } = freshnessOf(opts);
    assert.deepEqual(errors, [], JSON.stringify(opts));
    assert.equal(warnings.length, 1, JSON.stringify(opts));
    assert.match(warnings[0]!, /not confirmed current \((stale: DESIGN P2|unknown: NOTE P1|stale: DESIGN P2; unknown: NOTE P1)\)/);
  }
  assert.deepEqual(freshnessOf({}), { errors: [], warnings: [] });
  assert.deepEqual(freshnessOf({ rule: [A1], expectation: [A1] }), { errors: [], warnings: [] });
  const question = { ...DELETE, sources: ['DESIGN P2'] } as Clarification;
  assert.deepEqual(freshnessOf({ clarifications: [question] }), { errors: [], warnings: [] });
  assert.deepEqual(freshnessOf({ expectation: ['DESIGN P2'], status: 'blocked' }).errors, [], 'a blocked case expects nothing yet');
});

test('an advisory says whether a citation rests only on unconfirmed sources or has a current one next to them', () => {
  const warned = (opts: Parameters<typeof freshnessOf>[0]): string => freshnessOf(opts).warnings.join('\n');
  assert.match(warned({ rule: ['NOTE P1'] }), /rule NOTE P1-R1 rests only on sources that are not confirmed current \(unknown: NOTE P1\)/);
  assert.match(warned({ expectation: ['DESIGN P2', 'NOTE P1'], check: ['NOTE P1'] }), /case suppliers-001 rests only on sources that are not confirmed current \(stale: DESIGN P2; unknown: NOTE P1\)/);
  assert.match(warned({ expectation: ['DESIGN P2', A1] }), /case suppliers-001 also rests on/);
  assert.match(warned({ expectation: ['NOTE P1'] }), /case suppliers-001 also rests on/, 'the check step cites a current source');
});

test('an informational statement cannot rescue an expectation or a rule that only stale sources state', () => {
  for (const [opts, message] of [
    [{ expectation: ['DESIGN P2', A1], informational: [A1] }, /item suppliers-001\.1\.a expects a result that only stale sources state \(DESIGN P2; OWNER-ANS A1 is only informational in this area and supports nothing\)/],
    [{ check: ['DESIGN P2', 'NOTE P1'], informational: ['NOTE P1'] }, /step 1 expects a result that only stale sources state/],
    [{ expectation: ['DESIGN P2', 'DESIGN P3'], informational: ['DESIGN P3'] }, /only stale sources state \(DESIGN P2, DESIGN P3\)/],
    [{ expectation: ['DESIGN P3'], informational: ['DESIGN P3'] }, /only stale sources state \(DESIGN P3\)/],
    [{ rule: ['DESIGN P2', A1], informational: [A1] }, /rule DESIGN P2-R1 cites only stale sources \(DESIGN P2; OWNER-ANS A1 is only informational/],
  ] as Array<[Parameters<typeof freshnessOf>[0], RegExp]>) {
    const { errors } = freshnessOf(opts);
    assert.equal(errors.length, 1, JSON.stringify(opts));
    assert.match(errors[0]!, message);
  }
  // Next to a source that does state the behavior it changes nothing.
  assert.deepEqual(freshnessOf({ expectation: ['DESIGN P2', 'PRD P3', A1], informational: [A1] }).errors, []);

  const part = (id: string, kind: string, reason?: string) => ({ statement_id: id, parts: [{ part_id: `${id}-${kind}`, text: 't', kind, ...(reason ? { reason } : {}) }] });
  assert.deepEqual([...informationalStatements([
    part('A', 'informational', 'context'),
    part('B', 'informational', 'context'), part('B', 'testable'),
    part('C', 'needs_clarification'),
    // Its rule comes with another suggestion, so it does state a requirement.
    part('D', 'informational', DEFERRED_PART_REASON),
    { statement_id: 'E', parts: [] },
  ] as never)], ['A']);
  assert.deepEqual([...informationalStatements(undefined)], []);
  assert.deepEqual([...informationalStatements([null, { statement_id: 'F' }, { statement_id: 'G', parts: [null] }] as never)], []);
});

test('the freshness check is the same for Schema v1, v2 and v3 areas', () => {
  const area = (version: 1 | 2 | 3, sources: string[], informational: string[] = []): AreaCasesOutput => {
    const text = (id: string): string => STATEMENTS.find((statement) => statement.id === id)!.text;
    return {
      ...(version === 1 ? {} : {
        schema_version: version,
        statement_parts: [
          { statement_id: 'PRD P3', parts: [{ part_id: 'p-1', text: text('PRD P3'), kind: 'testable', rule_ids: [RULE.rule_id] }] },
          ...informational.map((id) => ({ statement_id: id, parts: [{ part_id: `p-${id}`, text: text(id), kind: 'informational', reason: 'Only context.' }] })),
        ],
      }),
      area: 'suppliers',
      rules: [version === 3 ? RULE : { rule_id: RULE.rule_id, source: RULE.source, condition: RULE.condition, expected: RULE.expected }],
      cases: [{
        ...supplierCase(),
        steps: [{
          kind: 'check', action: 'save', expected: 'listed', sources: ['PRD P3'],
          // Several sources per item exist since Schema v3; an older item names one.
          items: [version === 3 ? item('suppliers-001.1.a', sources, 'Acme') : { id: 'suppliers-001.1.a', kind: 'expectation', text: 'Acme is listed', source: sources[0], expected_kind: 'literal', expected_value: 'Acme' }],
        }, ...(version === 3 ? [] : [{ kind: 'check', action: 'save', expected: 'listed', sources, items: [{ id: 'suppliers-001.2.a', kind: 'expectation', text: 'Acme is listed', source: 'PRD P3', expected_kind: 'literal', expected_value: 'Acme' }] }])],
      }],
      clarifications: [],
    } as unknown as AreaCasesOutput;
  };
  const tickets = new Set(['SUP-1']);
  for (const version of [1, 2, 3] as const) {
    const label = `schema v${version}`;
    const stale = checkSourceFreshness(area(version, ['DESIGN P2']), STATEMENTS, tickets);
    assert.match(stale.errors.join('\n'), /item suppliers-001\.1\.a expects a result that only stale sources state \(DESIGN P2\)/, label);
    const gate = checkAreaCasesGate(area(version, ['DESIGN P2']), [], STATEMENTS, tickets, version === 3 ? { profile: validProfile(rawProfile()) } : {});
    assert.deepEqual((gate.errors ?? []).filter((error) => /stale/.test(error)), stale.errors, `${label}: the Analyst gate reports the same`);
    if (version !== 3) assert.deepEqual(gate.errors, stale.errors, `${label}: nothing else is wrong with the area`);
    const unknown = checkSourceFreshness(area(version, ['NOTE P1']), STATEMENTS, tickets);
    assert.deepEqual([unknown.errors, unknown.warnings.length], [[], 1], `${label}: unknown is allowed with a warning`);
    assert.deepEqual(checkSourceFreshness(area(version, ['PRD P3']), STATEMENTS, tickets), { errors: [], warnings: [] }, label);
  }
  for (const version of [2, 3] as const) {
    const rescued = checkSourceFreshness(area(version, ['DESIGN P2', A1]), STATEMENTS, tickets);
    const idle = checkSourceFreshness(area(version, ['DESIGN P2', A1], [A1]), STATEMENTS, tickets);
    assert.equal(idle.errors.length, rescued.errors.length + 1, `schema v${version}: the informational answer rescues nothing`);
  }
  const badStatus = STATEMENTS.map((statement) => (statement.id === 'PRD P3' ? { ...statement, status: 'fresh' } : statement)) as unknown as StatementEntry[];
  assert.match(checkSourceFreshness(area(2, ['PRD P3']), badStatus, tickets).errors.join('\n'), /PRD P3 has an invalid source status "fresh"/);
});

test('only a source confirmed as current makes a requirement: unknown alone, or with stale, does not', () => {
  const freshness = sourceFreshnessLookup(STATEMENTS, new Set(['SUP-1']));
  const supports: Array<[string[], ReturnType<typeof citationSupport>]> = [
    [[], 'none'], [['fixture:acme', 'Clarification C1'], 'none'],
    [['DESIGN P2', 'DESIGN P3'], 'stale-only'],
    [['NOTE P1'], 'unconfirmed'], [['DESIGN P2', 'NOTE P1'], 'unconfirmed'],
    [['PRD P3', 'NOTE P1'], 'mixed'], [['PRD P3', 'DESIGN P2'], 'mixed'], [['SUP-1', 'DESIGN P2', 'NOTE P1'], 'mixed'],
    [['PRD P3', 'SUP-1', A1], 'current'],
  ];
  for (const [sources, expected] of supports) assert.equal(citationSupport(sources, freshness), expected, sources.join(', '));
  assert.equal(citationSupport(['NOTE P1', A1], freshness, new Set([A1])), 'unconfirmed');

  const verified = (rule: string, expectation: string[], extra: Partial<TestCase> = {}, parts: unknown[] = []): boolean => {
    const testCase = { ...supplierCase(), steps: [{ kind: 'check', action: 'save', expected: 'listed', sources: expectation, items: [item('suppliers-001.1.a', expectation, 'Acme')] }], ...extra } as TestCase;
    return caseHasCurrentRequirement(testCase, { rules: [{ ...RULE, source: rule }], statement_parts: parts } as never, freshness);
  };
  assert.equal(verified('NOTE P1', ['NOTE P1']), false, 'unknown only');
  assert.equal(verified('NOTE P1', ['DESIGN P2', 'NOTE P1']), false, 'stale and unknown');
  assert.equal(verified('PRD P3', ['NOTE P1']), true, 'the rule rests on a current source');
  assert.equal(verified('NOTE P1', ['NOTE P1', A1]), true);
  assert.equal(verified('NOTE P1', ['NOTE P1', A1], {}, [{ statement_id: A1, parts: [{ part_id: 'x', text: 't', kind: 'informational', reason: 'context' }] }]), false, 'an informational answer confirms nothing');
  assert.equal(verified('PRD P3', ['DESIGN P2']), false, 'one stale-only expectation is enough to refuse');
  assert.equal(verified('PRD P3', ['PRD P3'], { covers_rules: [RULE.rule_id, 'PRD P9-R1'] }), false, 'a rule the area does not hold proves nothing');
});

test('the prompts name outdated documents and owner answers, and stay as they were without them', () => {
  const roles = loadRolesManifest().roles;
  const profile = validProfile(rawProfile());
  const plain = STATEMENTS.filter((statement) => statement.status === undefined);
  assert.deepEqual([analystSourceNotes(plain, false), strategistSourceNotes(plain, false)], [[], []]);
  assert.equal(buildAnalystPrompt(roles.analyst!, 'suppliers', [], 'x.json', [], profile, []), buildAnalystPrompt(roles.analyst!, 'suppliers', [], 'x.json', [], profile));
  assert.equal(buildStrategistPrompt(roles.strategist!, 'x.json', [], profile, []), buildStrategistPrompt(roles.strategist!, 'x.json', [], profile));
  const analyst = buildAnalystPrompt(roles.analyst!, 'suppliers', [], 'x.json', [], profile, analystSourceNotes(STATEMENTS, true));
  assert.match(analyst, /- Outdated documents: inputs\/designs\/DESIGN\.md\. /);
  assert.match(analyst, /- Documents nobody has confirmed as current: inputs\/docs\/note\.md\. /);
  assert.match(analyst, /inputs\/docs\/owner-answers\.json holds the owner's approved requirements.*never cite it/);
  assert.match(buildStrategistPrompt(roles.strategist!, 'x.json', [], profile, strategistSourceNotes(STATEMENTS, true)), /"OWNER-ANS A<n>" of the inventory MUST be an input/);
});

// ---------------------------------------------------------------- the owner-answers file

const ENTRY: OwnerAnswerEntry = {
  id: A1, origin: 'clarification', origin_ref: 'suppliers:C1', question: 'How fast is quickly?', answer: SAVED,
  approved_by: 'human:owner', approved_at: '2026-12-23T10:00:00.000Z', status: 'active', sha256: answerSha256(SAVED),
};

test('the owner-answers file is refused when it is a link, no file, too large, malformed or changed by hand', () => {
  const { ws } = newWorkspace();
  const file = answersFile(ws);
  assert.equal(loadOwnerAnswersFailClosed(ws), null);
  writeJson(file, { version: 1, entries: [ENTRY] });
  assert.deepEqual(loadOwnerAnswersFailClosed(ws)!.entries, [ENTRY]);
  assert.throws(() => assertOwnerAnswerInventory(ws, inventoryOf(ws)), /disagree.*OWNER-ANS A1 is missing from the inventory/);

  const second = { ...ENTRY, id: 'OWNER-ANS A3' };
  const bad: Array<[string, unknown, RegExp]> = [
    ['hash', { version: 1, entries: [{ ...ENTRY, answer: 'Anybody can delete a supplier.' }] }, /sha256 does not match the answer/],
    ['gap in the ids', { version: 1, entries: [ENTRY, second] }, /must be "OWNER-ANS A2"/],
    ['unknown field', { version: 1, entries: [{ ...ENTRY, note: 'x' }] }, /unknown field "note"/],
    ['missing field', { version: 1, entries: [{ ...ENTRY, approved_by: undefined }] }, /approved_by must name a person/],
    ['approved by an agent', { version: 1, entries: [{ ...ENTRY, approved_by: 'agent:analyst' }] }, /approved_by must name a person/],
    ['status', { version: 1, entries: [{ ...ENTRY, status: 'maybe' }] }, /status must be active or revoked/],
    ['origin', { version: 1, entries: [{ ...ENTRY, origin: 'guess' }] }, /origin must be discovery or clarification/],
    ['time', { version: 1, entries: [{ ...ENTRY, approved_at: 'yesterday' }] }, /approved_at must be an ISO-8601/],
    ['bidi', { version: 1, entries: [{ ...ENTRY, question: 'How‮ fast?' }] }, /question must be a single-line string without control, bidi/],
    ['version', { version: 2, entries: [] }, /version must be 1/],
  ];
  for (const [label, value, message] of bad) {
    writeJson(file, value);
    assert.throws(() => loadOwnerAnswersFailClosed(ws), message, label);
  }
  for (const text of ['{"version":1,"entries":[],"__proto__":{"x":1}}', JSON.stringify({ version: 1, entries: [ENTRY] }).replace('"question"', '"constructor":{},"question"')]) {
    fs.writeFileSync(file, text);
    assert.throws(() => loadOwnerAnswersFailClosed(ws), /forbidden prototype key/);
  }
  fs.writeFileSync(file, '{"version":1,');
  assert.throws(() => loadOwnerAnswersFailClosed(ws), /not valid JSON/);
  fs.writeFileSync(file, Buffer.from([0x7b, 0xff, 0x7d]));
  assert.throws(() => loadOwnerAnswersFailClosed(ws), /not valid UTF-8/);
  fs.writeFileSync(file, ' '.repeat(MAX_OWNER_ANSWERS_BYTES + 1));
  assert.throws(() => loadOwnerAnswersFailClosed(ws), /unreadable or unsafe/);
  fs.unlinkSync(file);
  const outside = path.join(tmpDir('outside-'), 'answers.json');
  writeJson(outside, { version: 1, entries: [ENTRY] });
  fs.symlinkSync(outside, file);
  assert.throws(() => loadOwnerAnswersFailClosed(ws), /unreadable or unsafe/);
  assert.throws(() => addOwnerAnswer(ws, { origin: 'discovery', originRef: 'disc-001', question: 'q', answer: SAVED }), /unreadable or unsafe/);
  assert.deepEqual(readJson<{ entries: unknown[] }>(outside).entries, [ENTRY], 'nothing is written through the link');
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.throws(() => loadOwnerAnswersFailClosed(ws), /unreadable or unsafe/);
});

test('an answer is one visible line from a person, and its secrets never reach the disk', () => {
  const { ws, controlDir } = newWorkspace();
  const add = (answer: string, extra: Record<string, string> = {}, by?: string) =>
    addOwnerAnswer(ws, { origin: 'discovery', originRef: 'disc-001', question: 'What does the health page say?', answer, ...extra }, by === undefined ? {} : { by });
  for (const answer of ['', '   ', 'one\ntwo', 'tab\there', 'zero​width', 'bidi‮abc', 'escape\u001b[31m', 'x'.repeat(2001)]) {
    assert.throws(() => add(answer), /--answer must/, JSON.stringify(answer));
  }
  for (const answer of ['password=hunter2hunter2', `Authorization: Bearer ${'abcd1234'.repeat(3)}`]) assert.throws(() => add(answer), /says nothing once its secrets are removed/, answer);
  assert.throws(() => add(SAVED, { originRef: '../etc' }), /origin_ref must be an identifier/);
  assert.throws(() => add(SAVED, { question: 'a b' }), /question must/);
  for (const by of ['owner', 'agent:analyst', 'policy:auto', 'human:', 'human:a b']) assert.throws(() => add(SAVED, {}, by), /--by must name a person/, by);
  assert.equal(fs.existsSync(answersFile(ws)), false, 'a refused answer writes nothing');

  const secret = ['hunter2', 'hunter2'].join('-');
  const entry = add(`The health page is open and needs no sign-in, unlike token=${secret} calls.`, { question: `Is password=${secret} needed?` });
  assert.match(entry.answer, /token=\[REDACTED:key-value\]/);
  assert.equal(entry.sha256, answerSha256(entry.answer), 'the hash covers the stored text');
  assert.deepEqual([entry.id, entry.origin, entry.origin_ref, entry.approved_by], [A1, 'discovery', 'disc-001', 'human:owner']);
  for (const file of [answersFile(ws), path.join(ws, 'inputs', 'statement-inventory.json')]) {
    assert.equal(fs.readFileSync(file, 'utf8').includes(secret), false, file);
  }
  assert.equal(fs.existsSync(queueFile(controlDir)), false);
});

// ---------------------------------------------------------------- the question queue in a run

test('a first run with open questions stays green, asks nothing twice and blocks a release with exit 2', async () => {
  const project = await analysedProject();
  const { ws, controlDir, first } = project;
  assert.equal(first.calls.includes('triage-drafter'), false, 'a missing requirement is no failure to triage');
  assert.deepEqual(loadInbox(controlDir).items.filter((entry) => entry.stage === 'findings'), []);

  const queue = loadOnboardingQuestionsFailClosed(ws).items;
  assert.deepEqual(queue.map(({ origin_ref, kind, status, sources, asks }) => ({ origin_ref, kind, status, sources, asks })), [
    { origin_ref: 'suppliers:C1', kind: 'vagueness', status: 'open', sources: ['PRD P4'], asks: ['threshold', 'conditions'] },
    { origin_ref: 'suppliers:C2', kind: 'gap', status: 'open', sources: ['PRD P6'], asks: [] },
  ]);
  const ids = queue.map((question) => question.id);

  const green = exitOf(ws, first.outcome);
  assert.deepEqual([green.code, green.reason, green.onboarding], [0, 'completed', { open: ids }]);
  assert.equal(resolvePipelineExitCode(first.outcome, { workspaceDir: ws, policy: 'smoke-only' }).code, 0);
  const release = exitOf(ws, first.outcome, true);
  assert.deepEqual([release.code, release.reason, release.policy, release.onboarding], [2, 'onboarding_questions_open', 'all', { open: ids }]);
  assert.equal(resolvePipelineExitCode(first.outcome, { workspaceDir: ws, hardGate: true, policy: 'smoke-only' }).code, 2);
  const recorded = structuredClone(first.outcome);
  recorded.state!.executionSummary!.hardGate = true;
  assert.equal(exitOf(ws, recorded).code, 2, 'the recorded hard gate counts too');
  assert.equal(resolvePipelineExitCode(first.outcome).code, 0);
  const unproven = resolvePipelineExitCode(first.outcome, { hardGate: true });
  assert.deepEqual([unproven.code, unproven.reason], [3, 'onboarding_questions_unreadable'], 'no workspace, no proof');

  // A stage-limited release does not slip through, and a failed or stale run keeps its own code.
  const limited = { ...first.outcome, stage: 'execution', stageRange: { from: 'execution', to: 'execution', stoppedEarly: true } } as unknown as EngineOutcome;
  assert.equal(exitOf(ws, limited, true).code, 2);
  assert.equal(exitOf(ws, { ...first.outcome, status: 'failed' } as EngineOutcome, true).code, 1);
  assert.equal(exitOf(ws, { ...first.outcome, status: 'paused_budget' } as EngineOutcome, true).code, 3);

  // Running again changes nothing: same questions, same bytes.
  const before = fs.readFileSync(queueFile(controlDir));
  await run(project);
  assert.deepEqual(fs.readFileSync(queueFile(controlDir)), before);
  assert.deepEqual(publishable(ws), [SPEC_REL], 'open questions do not hold back verified specs');
});

test('a real suite exit: --suite regression is 0 and --suite release is 2 with the same open questions', async () => {
  const project = newWorkspace();
  // One smoke case, so every suite has something to run.
  const area = (out: AreaCasesOutput): void => { Object.assign(out.cases[0]!, { suite: 'smoke', type: 'smoke' }); };
  for (const [suite, code] of [['smoke', 0], ['merge', 0], ['regression', 0], ['nightly', 0], ['release', 2]] as const) {
    const { outcome } = await run(project, { engine: { suite }, area });
    assert.equal(outcome.status, 'completed', `${suite}: ${outcome.message}`);
    assert.equal(outcome.state!.executionSummary!.hardGate, suite === 'release', suite);
    // No hard gate is passed in: the exit follows what the engine recorded.
    assert.equal(exitOf(project.ws, outcome).code, code, suite);
    assert.equal(buildRunReport(project.ws).onboarding.awaiting_owner_answer, 2, suite);
  }
});

test('a queue that cannot be trusted stops a run and blocks a release as an infrastructure problem (exit 3)', async () => {
  const { ws, controlDir, first } = await analysedProject();
  const file = queueFile(controlDir);
  const good = fs.readFileSync(file, 'utf8');
  const parsed = JSON.parse(good) as { items: OnboardingQuestion[] };
  const outside = path.join(tmpDir('outside-'), 'queue.json');
  fs.writeFileSync(outside, '{"version":1,"items":[]}');
  const cases: Array<[string, () => void]> = [
    ['corrupt', () => fs.writeFileSync(file, '{"version":1,"items":[')],
    ['symlink', () => fs.symlinkSync(outside, file)],
    ['directory', () => fs.mkdirSync(file)],
    ['prototype key', () => fs.writeFileSync(file, '{"version":1,"items":[],"__proto__":{"open":[]}}')],
    ['too large', () => fs.writeFileSync(file, ' '.repeat(MAX_ONBOARDING_QUESTIONS_BYTES + 1))],
    ['answered without an answer', () => writeJson(file, { version: 1, items: parsed.items.map((entry) => ({ ...entry, status: 'answered' })) })],
    ['dismissed without a reason', () => writeJson(file, { version: 1, items: parsed.items.map((entry) => ({ ...entry, status: 'dismissed' })) })],
    ['changed wording under an old id', () => writeJson(file, { version: 1, items: parsed.items.map((entry) => ({ ...entry, id: `${entry.area}-q-000000000000` })) })],
    ['unsafe text', () => writeJson(file, { version: 1, items: parsed.items.map((entry) => ({ ...entry, question: 'a‮b' })) })],
  ];
  for (const [label, damage] of cases) {
    fs.rmSync(file, { recursive: true, force: true });
    damage();
    const release = exitOf(ws, first.outcome, true);
    assert.deepEqual([release.code, release.reason, release.onboarding!.open], [3, 'onboarding_questions_unreadable', []], label);
    assert.match(release.onboarding!.problem!, /queue/, label);
    assert.equal(exitOf(ws, first.outcome).code, 0, `${label}: an ordinary result does not change`);
    await assert.rejects(run({ ws, controlDir }), /onboarding question queue/, `${label}: the run stops before a model call`);
    const report = buildRunReport(ws).onboarding;
    assert.equal(report.awaiting_owner_answer, null, `${label}: unreadable is not zero`);
  }

  // Deleting or emptying the queue hides nothing: the current cases still ask.
  fs.rmSync(file, { recursive: true, force: true });
  for (const content of [null, '{"version":1,"items":[]}\n']) {
    if (content !== null) fs.writeFileSync(file, content);
    assert.equal(inspectOnboardingQuestions(ws).open.length, 2);
    assert.equal(exitOf(ws, first.outcome, true).reason, 'onboarding_questions_open');
  }
  writeJson(file, { version: 1, items: parsed.items.map((entry) => ({ ...entry, status: 'dismissed', dismissed_reason: 'not now' })) });
  assert.equal(inspectOnboardingQuestions(ws).open.length, 2, 'a question that is still asked cannot be dismissed by hand');
  writeJson(file, { version: 1, items: parsed.items.map((entry) => ({ ...entry, status: 'answered', answer_id: A1, answered_by: 'human:owner', answered_at: ENTRY.approved_at })) });
  assert.equal(inspectOnboardingQuestions(ws).open.length, 2, 'an answer that does not exist settles nothing');

  // Unreadable cases or owner answers are no proof either.
  fs.writeFileSync(file, good);
  fs.writeFileSync(answersFile(ws), '{');
  assert.deepEqual([exitOf(ws, first.outcome, true).code, exitOf(ws, first.outcome, true).reason], [3, 'onboarding_questions_unreadable']);
  fs.unlinkSync(answersFile(ws));
  fs.writeFileSync(path.join(ws, 'work', 'cases', 'suppliers.json'), '{');
  assert.deepEqual([exitOf(ws, first.outcome, true).code, exitOf(ws, first.outcome, true).reason], [3, 'onboarding_questions_unreadable']);
});

test('an unreadable queue wins over a waiting decision and a failing test, and never hides a failed or paused run', async () => {
  const { ws, controlDir, first } = await analysedProject();
  const waiting = { ...first.outcome, status: 'awaiting_decision', stage: 'awaiting_strategy_decision' } as EngineOutcome;
  const failing = structuredClone(first.outcome);
  Object.assign(failing.state!.executionSummary!, { failed: 1, failingCases: ['suppliers-001'], caseOutcomes: { 'suppliers-001': 'failed' } });
  const resolve = (outcome: EngineOutcome, hardGate: boolean): [number, string] => {
    const { code, reason } = exitOf(ws, outcome, hardGate);
    return [code, reason];
  };
  assert.deepEqual([resolve(waiting, true), resolve(failing, true)], [[2, 'awaiting_strategy_decision'], [2, 'onboarding_questions_open']]);
  fs.writeFileSync(queueFile(controlDir), '{');
  for (const outcome of [waiting, failing]) assert.deepEqual(resolve(outcome, true), [3, 'onboarding_questions_unreadable']);
  assert.deepEqual([resolve(waiting, false), resolve(failing, false)], [[2, 'awaiting_strategy_decision'], [1, 'failing_tests']]);
  assert.deepEqual(resolve({ ...first.outcome, status: 'failed' } as EngineOutcome, true), [1, 'pipeline_failed']);
  assert.deepEqual(resolve({ ...first.outcome, status: 'paused_budget' } as EngineOutcome, true), [3, 'paused_budget']);
});

test('the queue follows the current cases: reworded questions are new, dropped ones are closed, asked ones reopen', () => {
  const { ws } = newWorkspace();
  const at = (minute: number): { now: string } => ({ now: `2026-12-23T10:0${minute}:00.000Z` });
  const area = (...clarifications: Clarification[]): AreaCasesOutput[] => [{ ...supplierArea(ws), clarifications }];
  assert.deepEqual(syncOnboardingQuestions(ws, area(), at(0)), { version: 1, items: [] });
  assert.equal(fs.existsSync(queueFile(controlDirFor(ws))), false, 'no question, no file');

  const [speed, who] = syncOnboardingQuestions(ws, area(SPEED, DELETE), at(1))!.items;
  // The same question under another number is the same question.
  const renumbered = syncOnboardingQuestions(ws, area({ ...DELETE, id: 'C1' } as Clarification), at(2))!.items;
  assert.deepEqual(renumbered.map((entry) => [entry.id, entry.status, entry.origin_ref]), [[speed!.id, 'dismissed', 'suppliers:C1'], [who!.id, 'open', 'suppliers:C1']]);
  assert.match(renumbered[0]!.dismissed_reason!, /no longer ask/);
  assert.equal(renumbered[1]!.created_at, who!.created_at);
  const reworded = syncOnboardingQuestions(ws, area(SPEED, { ...DELETE, gap: 'Which role deletes?' } as Clarification), at(3))!.items;
  assert.deepEqual(reworded.map((entry) => entry.status), ['open', 'dismissed', 'open']);
  assert.notEqual(reworded[2]!.id, who!.id);

  // A conflict has a resolution and stays with triage; a rule's own question is a closure question.
  const conflict = { id: 'C3', kind: 'conflict', title: 'Names differ', sources: ['PRD P3', 'DESIGN P2'], resolution: 'PRD wins' } as Clarification;
  assert.deepEqual(askedQuestions(area(conflict)), []);
  const closing = { ...supplierArea(ws), rules: [{ ...RULE, rule_kind: 'rbac', design: { clarification_id: 'C2' } } as AtomicRule] };
  assert.deepEqual(askedQuestions([closing]).map((entry) => entry.kind), ['vagueness', 'closure']);
  // Model text becomes one redacted, visible line.
  const secret = ['hunter2', 'hunter2'].join('-');
  const [hostile] = askedQuestions(area({ ...DELETE, title: `Who?‮\nIs password=${secret} right` } as Clarification));
  assert.match(hostile!.question, /^Who\? Is password=\[REDACTED:key-value\]/);
});

test('an answered question that points at the answer to another question is open again', async () => {
  const project = await analysedProject();
  const { ws, controlDir, first } = project;
  answerOnboardingQuestion(ws, questionAbout(ws, 'PRD P4').id, SAVED);
  const [speed, who] = loadOnboardingQuestionsFailClosed(ws).items as [OnboardingQuestion, OnboardingQuestion];
  assert.deepEqual([speed.status, who.status], ['answered', 'open']);
  const claims = { status: 'answered', answer_id: A1, answered_by: 'human:owner', answered_at: ENTRY.approved_at } as const;

  // The second question claims the first one's active answer, with its own wording and with the copied one.
  for (const tampered of [{ ...who, ...claims }, { ...who, ...claims, question: speed.question, origin_ref: speed.origin_ref }]) {
    for (const items of [[speed, tampered], [tampered, speed]]) {
      writeJson(queueFile(controlDir), { version: 1, items });
      assert.deepEqual(inspectOnboardingQuestions(ws).open.map((question) => question.id), [who.id]);
      const release = exitOf(ws, first.outcome, true);
      assert.deepEqual([release.code, release.reason, release.onboarding], [2, 'onboarding_questions_open', { open: [who.id] }]);
    }
  }
  assert.equal(answerOnboardingQuestion(ws, who.id, NOT_NOW).entry.id, A2, 'the owner can answer it');
  assert.equal(inspectOnboardingQuestions(ws).open.length, 0);
});

test('an answer follows its own question through a new number, and settles one question only', () => {
  const { ws, controlDir } = newWorkspace();
  const secret = ['hunter2', 'hunter2'].join('-');
  const spoken = { ...DELETE, title: `Is password=${secret} enough to delete?` } as Clarification;
  const area = (...clarifications: Clarification[]): AreaCasesOutput[] => [{ ...supplierArea(ws), clarifications }];
  const sync = (...clarifications: Clarification[]): OnboardingQuestion[] => syncOnboardingQuestions(ws, area(...clarifications))!.items;
  sync(spoken);
  answerOnboardingQuestion(ws, 'suppliers:C2', NOT_NOW);
  assert.equal(sync(spoken)[0]!.status, 'answered', 'removed secrets do not break the link to the answer');
  assert.deepEqual(sync({ ...spoken, id: 'C7' } as Clarification).map((entry) => [entry.status, entry.origin_ref, entry.answer_id]), [['answered', 'suppliers:C7', A1]]);

  // The same words about another statement are another question.
  const twin = { ...spoken, id: 'C8', sources: ['PRD P4'] } as Clarification;
  const [answered, open] = sync(spoken, twin);
  assert.deepEqual([answered!.status, open!.status], ['answered', 'open']);
  writeJson(queueFile(controlDir), { version: 1, items: [answered, { ...open, status: 'answered', answer_id: A1, answered_by: 'human:owner', answered_at: ENTRY.approved_at }] });
  assert.deepEqual(sync(spoken, twin).map((entry) => entry.status), ['answered', 'open']);

  // So are the same words in another area.
  const elsewhere = { ...supplierArea(ws), area: 'search', clarifications: [spoken] } as AreaCasesOutput;
  const items = syncOnboardingQuestions(ws, [elsewhere])!.items;
  const moved = items.find((entry) => entry.area === 'search')!;
  writeJson(queueFile(controlDir), { version: 1, items: [{ ...moved, status: 'answered', answer_id: A1, answered_by: 'human:owner', answered_at: ENTRY.approved_at }] });
  assert.equal(syncOnboardingQuestions(ws, [elsewhere])!.items[0]!.status, 'open');
});

test('a triage draft that repeats a queued question raises no second decision; any other draft still does', async () => {
  const { ws } = newWorkspace();
  const areas = [supplierArea(ws)];
  const draft = (fields: Record<string, unknown>) => ({
    id: 'd-1', kind: 'clarification', title: 't', failing_cases: [], violated_sources: ['PRD P6'], expected_behavior: 'e', observed_symptom: 'o',
    evidence_refs: [], body: 'b', clarification_id: 'C2', ...fields,
  }) as unknown as TriageOutput['drafts'][number];
  assert.equal(draftRepeatsQueuedQuestion(draft({}), areas), true);
  assert.equal(draftRepeatsQueuedQuestion(draft({ violated_sources: [] }), areas), true);
  for (const fields of [{ kind: 'bug' }, { clarification_id: undefined }, { clarification_id: 'C9' }, { failing_cases: ['suppliers-001'] }, { violated_sources: ['PRD P3'] }]) {
    assert.equal(draftRepeatsQueuedQuestion(draft(fields), areas), false, JSON.stringify(fields));
  }
  const other = { ...supplierArea(ws), area: 'search', clarifications: [{ id: 'C2', kind: 'conflict', title: 'x', sources: ['PRD P6', 'DESIGN P2'], resolution: 'PRD' }] } as unknown as AreaCasesOutput;
  assert.equal(draftRepeatsQueuedQuestion(draft({}), [...areas, other]), false, 'the id also names a conflict about the same source');
});

test('the frozen bench keeps no queue and its release exit does not change', () => {
  const ws = path.join(tmpDir('onboarding-bench-'), 'ws');
  initWorkspace('baseline-clean', ws);
  assert.equal(tracksOnboardingQuestions(ws), false);
  assert.equal(inventoryOf(ws).some((statement) => 'status' in statement || 'origin' in statement), false);
  fs.mkdirSync(path.join(ws, 'work', 'cases'), { recursive: true });
  assert.equal(syncOnboardingQuestions(ws, []), null);
  const outcome = { status: 'completed', stage: 'completed', message: '', state: { jobs: {} } } as unknown as EngineOutcome;
  assert.deepEqual(exitOf(ws, outcome, true), { code: 0, reason: 'completed', policy: 'all', blockingDecisions: [], nonBlockingDecisions: [] });
  assert.throws(() => answerOnboardingQuestion(ws, 'cart:C1', SAVED), /keeps no onboarding questions/);

  // A gap in a bench area is part of the fixture, not a question to an owner: report and exit code agree on that.
  writeJson(path.join(ws, 'work', 'cases', 'suppliers.json'), supplierArea(newWorkspace().ws));
  assert.equal(currentOnboardingQuestions(ws).items.length, 2);
  assert.deepEqual(inspectOnboardingQuestions(ws), { tracked: false, open: [] });
  const report = buildRunReport(ws).onboarding;
  assert.deepEqual([report.awaiting_owner_answer, 'problem' in report], [0, false]);
  assert.equal(buildPrdAnalysis(ws).onboarding.awaiting_owner_answer, 0);
  assert.equal(exitOf(ws, outcome, true).code, 0);

  // Damaged metadata does not make a workspace a bench one.
  const meta = path.join(controlDirFor(ws), 'meta.json');
  const good = fs.readFileSync(meta, 'utf8');
  const outside = path.join(tmpDir('outside-'), 'meta.json');
  fs.writeFileSync(outside, good);
  for (const [label, damage] of [
    ['corrupt', () => fs.writeFileSync(meta, '{"mode":')],
    ['no object', () => fs.writeFileSync(meta, '["project"]')],
    ['null', () => fs.writeFileSync(meta, 'null')],
    ['link', () => fs.symlinkSync(outside, meta)],
  ] as Array<[string, () => void]>) {
    fs.rmSync(meta);
    damage();
    assert.throws(() => tracksOnboardingQuestions(ws), /meta\.json/, label);
    assert.match(inspectOnboardingQuestions(ws).problem!, /meta\.json/, label);
    assert.deepEqual([exitOf(ws, outcome, true).code, exitOf(ws, outcome).code], [3, 0], label);
    assert.equal(onboardingSummary(ws).awaiting_owner_answer, null, label);
  }
  fs.rmSync(meta);
  assert.equal(tracksOnboardingQuestions(ws), false, 'no metadata at all is an untracked workspace, as before');
});

test('a linked or special workspace root never reads as a workspace without questions', async () => {
  const { ws, first } = await analysedProject();
  const root = tmpDir('onboarding-link-');
  const link = path.join(root, 'link');
  fs.symlinkSync(ws, link);
  const file = path.join(root, 'file');
  fs.writeFileSync(file, '');
  for (const target of [link, `${link}${path.sep}`, file]) {
    for (const read of [tracksOnboardingQuestions, currentOnboardingQuestions]) assert.throws(() => read(target), /workspace must be a real directory, not a symlink/, target);
    const inspection = inspectOnboardingQuestions(target);
    assert.match(inspection.problem!, /real directory/, target);
    const release = exitOf(target, first.outcome, true);
    assert.deepEqual([release.code, release.reason], [3, 'onboarding_questions_unreadable'], target);
  }
  assert.equal(onboardingSummary(link).awaiting_owner_answer, null);
  assert.throws(() => answerOnboardingQuestion(link, 'suppliers:C1', SAVED), /real directory/);
  assert.equal(inspectOnboardingQuestions(ws).open.length, 2, 'the workspace itself is fine');
});

// ---------------------------------------------------------------- answering, editing, revoking

test('answering a question makes the answer a citable, hashed requirement and closes the loop to a green release', async () => {
  const project = await analysedProject();
  const { ws, controlDir } = project;
  const stamp = path.join(controlDir, 'verify-stamp.json');
  assert.ok(fs.existsSync(stamp) && loadRunState(controlDir).verifyStampPath);
  const fingerprint = readJson<{ inputsFingerprint: string }>(path.join(controlDir, 'meta.json')).inputsFingerprint;

  const asked = questionAbout(ws, 'PRD P4');
  assert.throws(() => answerOnboardingQuestion(ws, 'suppliers:C9', SAVED), /no open onboarding question/);
  const { entry, question } = answerOnboardingQuestion(ws, asked.id, SAVED, { by: 'human:product.owner' });
  assert.deepEqual(entry, {
    ...ENTRY, question: asked.question, approved_by: 'human:product.owner', approved_at: entry.approved_at,
  });
  assert.deepEqual([question.status, question.answer_id, question.answered_by], ['answered', A1, 'human:product.owner']);
  assert.deepEqual(loadOnboardingQuestionsFailClosed(ws).items.find((candidate) => candidate.id === asked.id), question);
  assert.throws(() => answerOnboardingQuestion(ws, asked.id, 'Another answer.'), /is answered, not open \(OWNER-ANS A1\)/);

  // The inventory, the connectors, the fingerprint and the stamp moved with it.
  assert.deepEqual(inventoryOf(ws).at(-1), { id: A1, file: 'docs/owner-answers.json', text: SAVED, sha256: entry.sha256, status: 'current', origin: 'clarification' });
  const job = { workspaceDir: ws } as BrokerJob;
  assert.deepEqual(runConnectorTool('source_get', job, { id: A1 }), {
    id: A1, file: 'docs/owner-answers.json', text: SAVED, sha256: entry.sha256, status: 'current', origin: 'clarification', untrusted: true,
  });
  assert.deepEqual((runConnectorTool('source_search', job, { q: 'supplier saved' }) as { matches: Array<{ id: string }> }).matches.map((match) => match.id), [A1]);
  assert.equal('status' in (runConnectorTool('source_get', job, { id: 'PRD P3' }) as object), false);
  assert.notEqual(readJson<{ inputsFingerprint: string }>(path.join(controlDir, 'meta.json')).inputsFingerprint, fingerprint);
  assert.equal(fs.existsSync(stamp), false);
  assert.equal(loadRunState(controlDir).verifyStampPath, undefined);

  // The strategist must place the answer; nobody may leave it untested in silence.
  const strategy = { groups: [{ id: 'suppliers-01', area: 'suppliers', title: 'S', inputs: ['PRD P3', 'SUP-1'], test_types: ['regression'], why: 'w' }], excluded: [{ input: 'SUP-2', why: 'w' }] };
  const placed = (value: unknown): string[] => (checkStrategyGate(value, inventoryOf(ws), [], [], validProfile(rawProfile())).errors ?? []).filter((error) => error.includes(A1));
  assert.match(placed(strategy).join('\n'), /owner answer OWNER-ANS A1 is neither in a strategy group nor in excluded/);
  assert.deepEqual(placed({ ...strategy, excluded: [...strategy.excluded, { input: A1, why: 'next release' }] }), []);

  const second = await run(project);
  assert.equal(second.outcome.status, 'completed', second.outcome.message);
  assert.match(second.prompts.get('analyst')!, /owner-answers\.json holds the owner's approved requirements/);
  assert.deepEqual(loadRunState(controlDir).jobs['analyst:suppliers']!.ownerAnswerHashes, { [A1]: entry.sha256 });
  assert.deepEqual(inspectOnboardingQuestions(ws).open.map((open) => open.sources), [['PRD P6']]);
  assert.equal(exitOf(ws, second.outcome, true).code, 2, 'one question is still open');

  answerOnboardingQuestion(ws, 'suppliers:C2', NOT_NOW);
  const third = await run(project);
  assert.equal(third.outcome.status, 'completed', third.outcome.message);
  const queue = loadOnboardingQuestionsFailClosed(ws).items;
  assert.deepEqual(queue.map((candidate) => [candidate.status, candidate.answer_id]), [['answered', A1], ['answered', A2]], 'the question the area still asks stays answered');
  assert.deepEqual(exitOf(ws, third.outcome, true), { code: 0, reason: 'completed', policy: 'all', blockingDecisions: [], nonBlockingDecisions: [] });
  assert.deepEqual(publishable(ws), [SPEC_REL]);
});

/** Both questions answered, the area analysed again, every spec verified and publishable. */
async function answeredProject(): Promise<Workspace> {
  const project = await analysedProject();
  answerOnboardingQuestion(project.ws, questionAbout(project.ws, 'PRD P4').id, SAVED);
  answerOnboardingQuestion(project.ws, questionAbout(project.ws, 'PRD P6').id, NOT_NOW);
  const { outcome } = await run(project);
  assert.equal(outcome.status, 'completed', outcome.message);
  assert.deepEqual(publishable(project.ws), [SPEC_REL]);
  return project;
}

test('editing an answer makes the cases that cite it stale until the Analyst has read it', async () => {
  const project = await answeredProject();
  const { ws, controlDir } = project;
  const edited = 'After "Save supplier" is pressed the page shows the message "Saved".';
  assert.throws(() => editOwnerAnswer(ws, A1, SAVED), /already says exactly this/);
  assert.throws(() => editOwnerAnswer(ws, 'A1', edited), /is no owner answer id/);
  assert.throws(() => editOwnerAnswer(ws, 'OWNER-ANS A9', edited), /unknown owner answer/);
  const entry = editOwnerAnswer(ws, A1, edited, { by: 'human:lead' });
  assert.deepEqual([entry.id, entry.answer, entry.sha256, entry.approved_by], [A1, edited, answerSha256(edited), 'human:lead']);
  assert.equal(inventoryOf(ws).find((statement) => statement.id === A1)!.text, edited);
  assert.equal(inspectOnboardingQuestions(ws).open.length, 0, 'the question keeps its answer');

  assert.equal(fs.existsSync(path.join(controlDir, 'verify-stamp.json')), false);
  assert.throws(() => publishable(ws), /verify/i);
  assert.throws(() => publishable(ws, false), /case suppliers-001 is stale: owner answer\(s\) OWNER-ANS A1 changed/);
  assert.equal(buildRunReport(ws).onboarding.verified_against_requirement, 0);

  const limited = await run(project, { engine: { fromStage: 'automation' } });
  assert.equal(limited.outcome.status, 'failed');
  assert.deepEqual(limited.calls, [], 'nothing runs on stale cases');
  const stale = limited.outcome.staleInputs!.find((report) => report.changedSources.includes(A1))!;
  assert.deepEqual([stale.stage, stale.jobId, stale.changedSources], ['analyst', 'analyst:suppliers', [A1]]);
  assert.match(stale.reason, /changed or revoked since: OWNER-ANS A1/);
  assert.deepEqual([exitOf(ws, limited.outcome).code, exitOf(ws, limited.outcome).reason], [3, 'stale_inputs']);

  const full = await run(project);
  assert.equal(full.outcome.status, 'completed', full.outcome.message);
  assert.ok(full.calls.includes('analyst:suppliers'));
  assert.deepEqual(publishable(ws), [SPEC_REL]);
});

test('the answer hash alone keeps a case stale, even when every file hash was refreshed', async () => {
  const project = await answeredProject();
  const { ws, controlDir } = project;
  const before = loadRunState(controlDir);
  editOwnerAnswer(ws, A1, 'After "Save supplier" is pressed the page shows the message "Saved".');
  // Pretend the documents did not change since the Analyst ran.
  const state = loadRunState(controlDir);
  const job = state.jobs['analyst:suppliers']!;
  for (const file of Object.keys(job.sourceHashes!)) {
    const abs = path.join(ws, file);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) job.sourceHashes![file] = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
  }
  saveRunState(controlDir, state);
  assert.deepEqual(job.ownerAnswerHashes, before.jobs['analyst:suppliers']!.ownerAnswerHashes);
  const limited = await run(project, { engine: { fromStage: 'automation' } });
  assert.ok(limited.outcome.staleInputs!.some((report) => report.changedSources.includes(A1)));
  assert.throws(() => publishable(ws, false), /OWNER-ANS A1 changed/);
});

test('revoking an answer withdraws the requirement, reopens its question and refuses every citation', async () => {
  const project = await answeredProject();
  const { ws, controlDir } = project;
  const id = questionAbout(ws, 'PRD P6').id;
  const { entry, reopened } = revokeOwnerAnswer(ws, A2);
  assert.deepEqual([entry.status, reopened], ['revoked', [id]]);
  assert.equal(loadOnboardingQuestionsFailClosed(ws).items.find((question) => question.id === id)!.status, 'open');
  assert.equal(inventoryOf(ws).some((statement) => statement.id === A2), false);
  assert.deepEqual(runConnectorTool('source_get', { workspaceDir: ws } as BrokerJob, { id: A2 }), { __toolError: 'statement not found' });
  assert.throws(() => revokeOwnerAnswer(ws, A2), /is revoked/);
  assert.throws(() => editOwnerAnswer(ws, A2, NOT_NOW), /is revoked/);

  revokeOwnerAnswer(ws, A1);
  assert.equal(fs.existsSync(path.join(controlDir, 'verify-stamp.json')), false);
  assert.throws(() => publishable(ws, false), /case suppliers-001 is stale: owner answer\(s\) OWNER-ANS A1/);
  const limited = await run(project, { engine: { fromStage: 'automation' } });
  assert.ok(limited.outcome.staleInputs!.some((report) => report.changedSources.includes(A1)));

  // An Analyst that still cites the revoked answer is refused.
  const statements = inventoryOf(ws);
  const area = readJson<AreaCasesOutput>(path.join(ws, 'work', 'cases', 'suppliers.json'));
  const gate = checkAreaCasesGate(area, [], statements, new Set(['SUP-1']), { profile: validProfile(rawProfile()) });
  assert.match((gate.errors ?? []).join('\n'), /OWNER-ANS A1/);
  // The next answer gets a new number, never the revoked one.
  assert.equal(answerOnboardingQuestion(ws, id, NOT_NOW).entry.id, 'OWNER-ANS A3');
});

test('an answers file changed behind the tool stops a run and a later intake rebuilds the inventory', async () => {
  const project = await answeredProject();
  const { ws } = project;
  const answers = loadOwnerAnswersFailClosed(ws)!;
  writeJson(answersFile(ws), { version: 1, entries: answers.entries.map((entry) => (entry.id === A1 ? { ...entry, status: 'revoked' } : entry)) });
  await assert.rejects(run(project), /disagree.*OWNER-ANS A1 is no active owner answer/);
  intakeRequirements(ws, {});
  assert.deepEqual(inventoryOf(ws).filter((statement) => statement.id.startsWith('OWNER-ANS')).map((statement) => statement.id), [A2], 'an intake keeps the active answers');
  assert.doesNotThrow(() => assertOwnerAnswerInventory(ws, inventoryOf(ws)));
});

test('an answers file deleted or replaced by hand refuses every change, so no id is reused and no answer is lost', async () => {
  const project = await analysedProject();
  const { ws, controlDir } = project;
  const speed = questionAbout(ws, 'PRD P4').id;
  const who = questionAbout(ws, 'PRD P6').id;
  answerOnboardingQuestion(ws, speed, SAVED);
  const good = fs.readFileSync(answersFile(ws), 'utf8');
  const [entry] = loadOwnerAnswersFailClosed(ws)!.entries;
  const inventoryFile = path.join(ws, 'inputs', 'statement-inventory.json');
  const goodInventory = fs.readFileSync(inventoryFile, 'utf8');
  const other = 'Anybody signed in may delete a supplier.';
  const damages: Array<[string, () => void, RegExp]> = [
    ['deleted', () => fs.unlinkSync(answersFile(ws)), /OWNER-ANS A1 is no active owner answer/],
    ['emptied', () => writeJson(answersFile(ws), { version: 1, entries: [] }), /OWNER-ANS A1 is no active owner answer/],
    ['replaced', () => writeJson(answersFile(ws), { version: 1, entries: [{ ...entry, answer: other, sha256: answerSha256(other) }] }), /OWNER-ANS A1 differs from/],
    ['revoked by hand', () => writeJson(answersFile(ws), { version: 1, entries: [{ ...entry, status: 'revoked' }] }), /OWNER-ANS A1 is no active owner answer/],
    ['extended', () => writeJson(answersFile(ws), { version: 1, entries: [entry, { ...entry, id: A2 }] }), /OWNER-ANS A2 is missing from the inventory/],
    ['dropped from the inventory', () => writeJson(inventoryFile, { statements: inventoryOf(ws).filter((statement) => statement.id !== A1) }), /OWNER-ANS A1 is missing from the inventory/],
  ];
  const files = [answersFile(ws), inventoryFile, queueFile(controlDir), path.join(controlDir, 'meta.json')];
  const bytes = (): Array<string | null> => files.map((file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null));
  for (const [label, damage, message] of damages) {
    damage();
    const before = bytes();
    const changes: Array<[string, () => unknown]> = [
      ['answer', () => answerOnboardingQuestion(ws, who, NOT_NOW)],
      ['answer again', () => answerOnboardingQuestion(ws, speed, SAVED)],
      ['add', () => addOwnerAnswer(ws, { origin: 'discovery', originRef: 'disc-001', question: 'q', answer: NOT_NOW })],
      ['edit', () => editOwnerAnswer(ws, A1, NOT_NOW)],
      ['revoke', () => revokeOwnerAnswer(ws, A1)],
    ];
    for (const [change, apply] of changes) {
      assert.throws(apply, (error: Error) => /disagree \(fail-closed\).*run intake-requirements/.test(error.message) && message.test(error.message), `${label}: ${change}`);
    }
    for (const argv of [
      ['answer-question', '--workspace', ws, '--id', who, '--answer', NOT_NOW],
      ['owner-answers', '--workspace', ws, '--edit', A1, '--answer', NOT_NOW],
      ['owner-answers', '--workspace', ws, '--revoke', A1],
    ]) {
      const result = await cli(argv);
      assert.equal(result.code, 3, `${label}: ${argv[0]}`);
      assert.match(result.err, /run intake-requirements/);
    }
    assert.deepEqual(bytes(), before, `${label}: nothing is written`);
    fs.writeFileSync(answersFile(ws), good);
    fs.writeFileSync(inventoryFile, goodInventory);
  }
  fs.unlinkSync(inventoryFile);
  assert.throws(() => answerOnboardingQuestion(ws, who, NOT_NOW), /statement-inventory\.json is missing \(fail-closed\): run intake-requirements/);
  fs.writeFileSync(inventoryFile, goodInventory);

  // The rebuild the error asks for says which answers it dropped; an ordinary one says nothing.
  assert.doesNotMatch(intakeRequirements(ws, {}).warnings.join('\n'), /left the inventory/);
  fs.unlinkSync(answersFile(ws));
  assert.match(intakeRequirements(ws, {}).warnings.join('\n'), /OWNER-ANS A1 left the inventory.*restore that file/);
  fs.writeFileSync(answersFile(ws), good);
  intakeRequirements(ws, {});
  assert.deepEqual([answerOnboardingQuestion(ws, who, NOT_NOW).entry.id, inventoryOf(ws).at(-2)!.id], [A2, A1], 'after the repair the next id follows');
});

test('the source tools refuse a linked inventory and an owner answer that was changed or revoked by hand', async () => {
  const { ws } = await answeredProject();
  const job = { workspaceDir: ws } as BrokerJob;
  const get = (id: string) => runConnectorTool('source_get', job, { id }) as Record<string, unknown>;
  const search = (q: string) => runConnectorTool('source_search', job, { q }) as Record<string, unknown>;
  const refused = (message: RegExp, label: string): void => {
    for (const result of [get(A1), get('PRD P3'), search('supplier')]) {
      assert.match(String(result.__toolError), message, label);
      assert.equal('text' in result || 'matches' in result, false, label);
    }
  };
  assert.equal(get(A1).text, SAVED);

  const good = fs.readFileSync(answersFile(ws), 'utf8');
  const entries = loadOwnerAnswersFailClosed(ws)!.entries;
  writeJson(answersFile(ws), { version: 1, entries: entries.map((entry) => (entry.id === A1 ? { ...entry, status: 'revoked' } : entry)) });
  refused(/disagree.*OWNER-ANS A1 is no active owner answer/, 'revoked by hand');
  fs.unlinkSync(answersFile(ws));
  refused(/disagree.*OWNER-ANS A1 is no active owner answer/, 'deleted');
  fs.writeFileSync(answersFile(ws), '{');
  refused(/not valid JSON/, 'corrupt');
  fs.writeFileSync(answersFile(ws), good);
  assert.equal(get(A1).text, SAVED);

  // A link is refused in every segment, also one that stays inside the workspace.
  const inventoryFile = path.join(ws, 'inputs', 'statement-inventory.json');
  const inside = path.join(ws, 'inputs', 'real-inventory.json');
  fs.renameSync(inventoryFile, inside);
  refused(/source inventory is missing/, 'missing');
  fs.symlinkSync(inside, inventoryFile);
  refused(/a symlink in the path is refused/, 'linked file');
  fs.unlinkSync(inventoryFile);
  fs.renameSync(inside, inventoryFile);
  fs.renameSync(path.join(ws, 'inputs'), path.join(ws, 'real-inputs'));
  fs.symlinkSync(path.join(ws, 'real-inputs'), path.join(ws, 'inputs'));
  refused(/a symlink in the path is refused/, 'linked folder');
});

test('an answers file without active answers adds no instruction to a prompt', async () => {
  const project = await analysedProject();
  const { ws } = project;
  answerOnboardingQuestion(ws, questionAbout(ws, 'PRD P4').id, SAVED);
  revokeOwnerAnswer(ws, A1);
  assert.equal(loadOwnerAnswersFailClosed(ws)!.entries.length, 1, 'the revoked entry stays in the file');
  const { outcome, prompts } = await run(project);
  assert.equal(outcome.status, 'completed', outcome.message);
  for (const role of ['strategist', 'analyst']) {
    assert.doesNotMatch(prompts.get(role)!, /owner-answers\.json/, role);
    assert.equal(prompts.get(role), project.first.prompts.get(role), `${role}: the prompt is the one of a project without answers`);
  }
});

test('a change that fails half way restores every file, the stamp included', { skip: !canDenyWrites }, async () => {
  const { ws, controlDir } = await analysedProject();
  const files = [
    path.join(ws, 'inputs', 'statement-inventory.json'), queueFile(controlDir), path.join(controlDir, 'verify-stamp.json'),
    path.join(controlDir, 'meta.json'), path.join(controlDir, 'state.json'),
  ];
  const before = files.map((file) => fs.readFileSync(file, 'utf8'));
  const id = questionAbout(ws, 'PRD P4').id;
  // The answers file can be written, the inventory next to it cannot.
  fs.chmodSync(path.join(ws, 'inputs'), 0o555);
  try {
    assert.throws(() => answerOnboardingQuestion(ws, id, SAVED));
  } finally {
    fs.chmodSync(path.join(ws, 'inputs'), 0o755);
  }
  assert.deepEqual(files.map((file) => fs.readFileSync(file, 'utf8')), before);
  assert.equal(fs.existsSync(answersFile(ws)), false);
  assert.equal(answerOnboardingQuestion(ws, id, SAVED).entry.id, A1, 'the same answer can be given again');
});

test('a case suggestion that cites an answer is not accepted after the answer changed', async () => {
  const project = await answeredProject();
  const { ws, controlDir } = project;
  const suggestion = (): AreaCasesOutput => {
    const area = supplierArea(ws, [A1, A2]);
    const extra = JSON.parse(JSON.stringify(supplierCase(true)).replaceAll('suppliers-001', 'suppliers-002')) as TestCase;
    return { ...area, cases: [{ ...extra, title: 'A second supplier is saved', covers_rules: [ANSWER_RULE.rule_id] }], rules: [ANSWER_RULE], clarifications: [], statement_parts: area.statement_parts!.filter((part) => part.statement_id === A1) };
  };
  const fake = new FakeAdapter((req) => ({ status: 'ok', parsed: suggestion(), rawOutput: '', usage: EMPTY_USAGE('fake'), toolTrace: [], denials: [], provider: 'fake', model: 'fake', prompt: req.prompt }) as never);
  const { added } = await suggestCases(ws, { area: 'suppliers', adapters: { opencode: fake, fake } as AdapterRegistry, maxRetries: 0 });
  assert.equal(added.length, 1);
  assert.match(fake.calls[0]!.prompt, /holds the owner's approved requirements/);
  const hash = loadOwnerAnswersFailClosed(ws)!.entries[0]!.sha256;
  assert.deepEqual(loadCaseSuggestionsFailClosed(ws).items[0]!.owner_answer_hashes, { [A1]: hash });

  editOwnerAnswer(ws, A1, 'After "Save supplier" is pressed the page shows the message "Saved".');
  const accept = () => decideCaseSuggestion(ws, { id: added[0]!.id, status: 'accepted' });
  assert.throws(accept, /run the analyst for area suppliers again/, 'the area itself is out of date first');
  await run(project);
  assert.throws(accept, /rests on owner answer\(s\) OWNER-ANS A1/, 'the area is current again, the suggestion is not');
  editOwnerAnswer(ws, A1, SAVED);
  await run(project);
  accept();
  assert.equal(loadRunState(controlDir).jobs['analyst:suppliers']!.ownerAnswerHashes![A1], hash);
});

// ---------------------------------------------------------------- the three counts

test('observed items never raise the verified count, whatever they are', async () => {
  const project = await answeredProject();
  const { ws, controlDir } = project;
  const counts = () => buildRunReport(ws).onboarding;
  const base = counts();
  // PRD P4, SUP-1 P1 and OWNER-ANS A2 are informational parts.
  assert.deepEqual(base, {
    verified_against_requirement: 1, observed_only: 3, awaiting_owner_answer: 0,
    observed: { passing_cases: 0, testability_debt: 0, informational_parts: 3 },
  });

  // Testability debt of this execution.
  const executionId = loadRunState(controlDir).executionSummary!.executionId;
  writeJson(path.join(ws, TESTABILITY_DEBT_FILE), {
    schema_version: 1, execution_id: executionId, blocking: false,
    items: [{ id: 'debt-1', kind: 'unnamed-control', case_ids: ['suppliers-001'], evidence: 'a button without a name', evidence_refs: [], suggestion: 'Name it.' }],
  });
  assert.deepEqual(counts(), { ...base, observed_only: 4, observed: { ...base.observed, testability_debt: 1 } });
  fs.unlinkSync(path.join(ws, TESTABILITY_DEBT_FILE));

  // More informational parts.
  const casesFile = path.join(ws, 'work', 'cases', 'suppliers.json');
  const original = fs.readFileSync(casesFile, 'utf8');
  const change = (edit: (area: AreaCasesOutput) => void): void => {
    const area = JSON.parse(original) as AreaCasesOutput;
    edit(area);
    writeJson(casesFile, area);
  };
  change((area) => { area.statement_parts!.push({ statement_id: 'PRD P1', parts: [{ part_id: 'x', text: 'Notes', kind: 'informational', reason: 'heading' }] } as never); });
  assert.deepEqual([counts().verified_against_requirement, counts().observed_only], [1, 4]);

  // A passing case that is not ready, or whose sources are stale now, was only observed.
  change((area) => { area.cases[0]!.status = 'blocked'; });
  assert.deepEqual([counts().verified_against_requirement, counts().observed.passing_cases], [0, 1]);
  fs.writeFileSync(casesFile, original);
  const inventoryFile = path.join(ws, 'inputs', 'statement-inventory.json');
  const inventory = fs.readFileSync(inventoryFile, 'utf8');
  writeJson(inventoryFile, { statements: inventoryOf(ws).map((statement) => (statement.id === 'PRD P3' ? { ...statement, status: 'stale' } : statement)) });
  assert.deepEqual([counts().verified_against_requirement, counts().observed.passing_cases], [0, 1]);
  fs.writeFileSync(inventoryFile, inventory);

  // A failing case is neither.
  const state = loadRunState(controlDir);
  state.executionSummary!.caseOutcomes = { 'suppliers-001': 'failed' };
  saveRunState(controlDir, state);
  assert.deepEqual([counts().verified_against_requirement, counts().observed.passing_cases], [0, 0]);
});

test('a passing case on unconfirmed sources is observed, not verified, although the Analyst gate lets it run', async () => {
  const { ws } = await analysedProject();
  const casesFile = path.join(ws, 'work', 'cases', 'suppliers.json');
  const inventoryFile = path.join(ws, 'inputs', 'statement-inventory.json');
  const inventory = inventoryOf(ws);
  const design = inventory.find((statement) => statement.file === 'designs/DESIGN.md')!.id;
  const original = readJson<AreaCasesOutput>(casesFile);
  const profile = validProfile(rawProfile());
  /** Verified and observed cases, and the freshness findings of the gate, for these statuses and citations. */
  const counted = (statuses: Record<string, string>, sources: string[], edit: (area: AreaCasesOutput) => void = () => {}) => {
    const statements = inventory.map((statement) => (statuses[statement.id] ? { ...statement, status: statuses[statement.id] } : statement)) as StatementEntry[];
    writeJson(inventoryFile, { statements });
    const area = structuredClone(original);
    for (const step of area.cases[0]!.steps.filter((entry) => entry.kind === 'check')) {
      step.sources = sources;
      for (const check of step.items) check.sources = sources;
    }
    edit(area);
    writeJson(casesFile, area);
    const gate = checkAreaCasesGate(area, [], statements, new Set(['SUP-1', 'SUP-2']), { profile });
    const about = (texts: string[] | undefined): number => (texts ?? []).filter((text) => /stale|not confirmed current/.test(text)).length;
    const { verified_against_requirement: verified, observed } = buildRunReport(ws).onboarding;
    return { verified, observed: observed.passing_cases, errors: about(gate.errors), warnings: about(gate.warnings) };
  };
  assert.deepEqual(counted({}, ['PRD P3']), { verified: 1, observed: 0, errors: 0, warnings: 0 });
  assert.deepEqual(counted({ 'PRD P3': 'unknown' }, ['PRD P3']), { verified: 0, observed: 1, errors: 0, warnings: 2 }, 'unknown only');
  assert.deepEqual(counted({ 'PRD P3': 'unknown', [design]: 'stale' }, ['PRD P3', design]), { verified: 0, observed: 1, errors: 0, warnings: 2 }, 'stale and unknown');
  assert.deepEqual(counted({ 'PRD P3': 'unknown' }, ['PRD P3', 'SUP-1']), { verified: 1, observed: 0, errors: 0, warnings: 2 }, 'a ticket is a current source');
  // SUP-1 P1 is informational in this area, so it confirms nothing and rescues nothing.
  assert.deepEqual(counted({ 'PRD P3': 'unknown' }, ['PRD P3', 'SUP-1 P1']), { verified: 0, observed: 1, errors: 0, warnings: 2 });
  assert.deepEqual(counted({ [design]: 'stale' }, [design, 'SUP-1 P1']), { verified: 0, observed: 1, errors: 2, warnings: 0 });
  assert.match(renderRunReportMarkdown(buildRunReport(ws)), /1 passing case without a confirmed current, fully checked requirement/);
});

test('malformed case files never stop a report and never count as verified', async () => {
  const { ws } = await analysedProject();
  const casesFile = path.join(ws, 'work', 'cases', 'suppliers.json');
  const original = fs.readFileSync(casesFile, 'utf8');
  const counts = (edit: (area: any) => void): [number, number] => {
    const area = JSON.parse(original);
    edit(area);
    writeJson(casesFile, area);
    const report = buildRunReport(ws);
    assert.ok(renderRunReportMarkdown(report).includes('| Verified against a requirement |'));
    return [report.onboarding.verified_against_requirement, report.onboarding.observed.passing_cases];
  };
  assert.deepEqual(counts(() => {}), [1, 0]);
  assert.equal(buildRunReport(ws).design!.unreadable_areas, undefined);
  assert.deepEqual(counts((area) => { area.rules.push(null, 'x', 7, {}); area.cases.push(null, 'x', { id: 'suppliers-009' }); }), [1, 0], 'junk next to a good case');
  for (const [label, edit] of [
    ['no steps list', (area: any) => { area.cases[0].steps = {}; }],
    ['a null step', (area: any) => { area.cases[0].steps = [null]; }],
    ['a null item', (area: any) => { area.cases[0].steps[1].items = [null]; }],
    ['step sources no list', (area: any) => { area.cases[0].steps[1].sources = 7; }],
    ['the covered rule is null', (area: any) => { area.rules = [null]; }],
    ['rules named by no list', (area: any) => { area.cases[0].covers_rules = 7; }],
  ] as Array<[string, (area: any) => void]>) assert.deepEqual(counts(edit), [0, 1], label);
  assert.deepEqual(counts((area) => { area.statement_parts = [null, { statement_id: 'PRD P3', parts: null }, ...area.statement_parts]; }), [1, 0]);
  counts((area) => { area.rules = [null]; });
  const damaged = buildRunReport(ws);
  assert.equal(damaged.design!.unreadable_areas, 1);
  assert.match(renderRunReportMarkdown(damaged), /1 area\(s\) with a malformed case file not counted/);
  for (const content of ['null', '[]', '{}', '{']) {
    fs.writeFileSync(casesFile, content);
    assert.equal(buildRunReport(ws).onboarding.verified_against_requirement, 0, content);
  }
});

test('both reports show the three counts, and the analysis names the status of a source', async () => {
  const { ws } = await analysedProject('stale');
  const report = buildRunReport(ws);
  assert.deepEqual(report.onboarding, {
    verified_against_requirement: 1, observed_only: 1, awaiting_owner_answer: 2,
    observed: { passing_cases: 0, testability_debt: 0, informational_parts: 1 },
  });
  const markdown = renderRunReportMarkdown(report);
  assert.match(markdown, /## Onboarding coverage summary\n\n\| Count \| Value \| What it means \|/);
  assert.match(markdown, /\| Verified against a requirement \| 1 \| .*the only count that is coverage \|/);
  assert.match(markdown, /\| Observed only \| 1 \| 0 passing cases .* 1 informational document part; not coverage \|/);
  assert.match(markdown, /\| Awaiting owner answer \| 2 \|/);
  assert.equal(fs.readFileSync(path.join(ws, 'work', 'run-report.md'), 'utf8').includes('| Awaiting owner answer | 2 |'), true, 'the run itself wrote it');

  answerOnboardingQuestion(ws, questionAbout(ws, 'PRD P4').id, SAVED);
  const analysis = buildPrdAnalysis(ws);
  assert.equal(analysis.onboarding.awaiting_owner_answer, 1);
  const text = renderPrdAnalysisMarkdown(analysis);
  assert.match(text, /\| Awaiting owner answer \| 1 \|/);
  assert.match(text, /Source: `designs\/DESIGN\.md` \(stale\)/);
  assert.match(text, /Source: `docs\/owner-answers\.json` \(current, owner answer to a clarification\)/);
  assert.match(text, /Source: `docs\/PRD\.md`\n/);
});

test('a decision notification of a release never reads as resolved while a question is open', async () => {
  const { ws, first } = await analysedProject();
  assert.equal(first.outcome.stage, 'completed');
  const normal = buildDecisionNotification(ws);
  assert.equal(normal.onboarding!.open.length, 2);
  assert.equal(renderPrCheckPayload(normal).conclusion, 'success');
  assert.match(renderPrCheckPayload(normal).summary, /2 onboarding question\(s\) wait for an owner answer; this does not block the run, but it blocks a release/);
  const release = buildDecisionNotification(ws, { hardGate: true });
  const check = renderPrCheckPayload(release);
  assert.deepEqual([check.conclusion, check.title], ['action_required', 'QA release waits for owner answers']);
  assert.doesNotMatch(check.markdown, /All QA decisions are resolved/);
  assert.equal(renderChatPayload(release).severity, 'blocking');
  assert.match(renderTrackerPayload(release).commentMarkdown, /### QA release waits for owner answers/);

});

test('a notification calls an unreadable queue an infrastructure problem, not a question for the owner', async () => {
  const { ws, controlDir } = await analysedProject();
  fs.writeFileSync(queueFile(controlDir), '{');
  const texts = (hardGate: boolean): string[] => {
    const notification = buildDecisionNotification(ws, { hardGate });
    const chat = renderChatPayload(notification);
    return [renderPrCheckPayload(notification).markdown, `${chat.headline}\n${chat.text}`, renderTrackerPayload(notification).commentMarkdown];
  };
  const release = buildDecisionNotification(ws, { hardGate: true });
  const check = renderPrCheckPayload(release);
  assert.deepEqual([check.conclusion, check.title], ['failure', 'QA release blocked by an infrastructure problem: onboarding question queue unreadable']);
  assert.equal(renderChatPayload(release).severity, 'blocking');
  for (const text of texts(true)) {
    assert.match(text, /QA release blocked by an infrastructure problem: onboarding question queue unreadable/);
    assert.match(text, /queue cannot be read .*the release stays blocked.*not a question for the owner: repair the file it names/s);
    assert.doesNotMatch(text, /waits? for (owner|an owner)|answer-question|QA decisions resolved|All QA decisions are resolved/);
  }
  // A waiting decision is still listed, but the title follows the exit code (3 before 2).
  const both = { ...release, blockingIds: ['dec-1'] };
  assert.deepEqual([renderPrCheckPayload(both).conclusion, renderPrCheckPayload(both).title], ['failure', check.title]);
  assert.match(renderPrCheckPayload(both).summary, /1 blocking pending decision\(s\)/);
  assert.match(renderChatPayload(both).headline, /unreadable \(1 blocking, 0 non-blocking decisions\)/);
  assert.equal(renderTrackerPayload(both).title, renderTrackerPayload(release).title);

  // Without the hard gate the result of the run does not change; the note says what it means for a release.
  assert.equal(renderPrCheckPayload(buildDecisionNotification(ws)).conclusion, 'success');
  for (const text of texts(false)) assert.match(text, /queue cannot be read .*it blocks a release/s);
});

// ---------------------------------------------------------------- the command line

async function cli(argv: string[], deps: CliDeps = {}): Promise<{ code: number; out: string; err: string }> {
  const [out, err]: string[][] = [[], []];
  const { log, error } = console;
  const write = process.stdout.write;
  console.log = (...args: unknown[]) => { out!.push(args.map(String).join(' ')); };
  console.error = (...args: unknown[]) => { err!.push(args.map(String).join(' ')); };
  process.stdout.write = ((chunk: unknown) => { out!.push(String(chunk)); return true; }) as typeof process.stdout.write;
  try {
    return { code: await main(argv, deps), out: out!.join('\n'), err: err!.join('\n') };
  } finally {
    Object.assign(console, { log, error });
    process.stdout.write = write;
  }
}

test('the command line lists, answers, edits and revokes, and shows what blocks a release', async () => {
  const { ws, first } = await analysedProject();
  const list = async (status?: string) => JSON.parse((await cli(['onboarding-questions', '--workspace', ws, '--json', ...(status ? ['--status', status] : [])])).out) as { tracked: boolean; items: OnboardingQuestion[] };
  assert.deepEqual([(await list()).tracked, (await list()).items.length, (await list('open')).items.length, (await list('answered')).items.length], [true, 2, 2, 0]);
  assert.match((await cli(['onboarding-questions', '--workspace', ws])).out, /\| suppliers-q-[0-9a-f]{12} \| open \| suppliers:C1 \| vagueness \|/);

  const deps: CliDeps = { runPipeline: async () => first.outcome, createDefaultAdapters: () => ({}) as AdapterRegistry };
  const normal = await cli(['run', '--workspace', ws], deps);
  assert.equal(normal.code, 0, normal.err);
  assert.match(normal.out, /onboarding questions awaiting an owner answer \(they block a release\): 2: suppliers-q-/);
  const release = await cli(['run', '--workspace', ws, '--suite', 'release', '--block-on-decision', 'smoke-only'], deps);
  assert.equal(release.code, 2);
  assert.match(release.out, /exit code: 2 \(onboarding_questions_open\)/);

  const { id } = (await list('open')).items[0]!;
  const answered = await cli(['answer-question', '--workspace', ws, '--id', id, '--answer', SAVED, '--by', 'human:owner', '--json']);
  assert.equal(answered.code, 0, answered.err);
  assert.equal((JSON.parse(answered.out) as { entry: OwnerAnswerEntry }).entry.id, A1);
  assert.equal((await list('answered')).items[0]!.answer_id, A1);

  const edited = await cli(['owner-answers', '--workspace', ws, '--edit', A1, '--answer', 'The page shows "Saved".']);
  assert.equal(edited.code, 0, edited.err);
  assert.match(edited.out, /changed OWNER-ANS A1/);
  assert.match((await cli(['owner-answers', '--workspace', ws])).out, /\| OWNER-ANS A1 \| active \| clarification suppliers:C1 \|.*The page shows "Saved"\./);
  const revoked = await cli(['owner-answers', '--workspace', ws, '--revoke', A1]);
  assert.match(revoked.out, new RegExp(`revoked OWNER-ANS A1; open again: ${id}`));
  const entries = async (status: string) => (JSON.parse((await cli(['owner-answers', '--workspace', ws, '--status', status, '--json'])).out) as { entries: OwnerAnswerEntry[] }).entries.length;
  assert.deepEqual([await entries('active'), await entries('revoked'), await entries('all')], [0, 1, 1]);
  assert.equal((await list('open')).items.length, 2);

  // Broken invocations are infrastructure (3), and change nothing.
  for (const argv of [
    ['onboarding-questions', '--workspace', ws, '--status', 'closed'],
    ['onboarding-questions', '--workspace', path.join(ws, 'missing')],
    ['answer-question', '--workspace', ws, '--id', id],
    ['answer-question', '--workspace', ws, '--answer', SAVED],
    ['answer-question', '--workspace', ws, '--id', id, '--answer', 'a‮b'],
    ['answer-question', '--workspace', ws, '--id', id, '--answer', SAVED, '--by', 'agent:x'],
    ['owner-answers', '--workspace', ws, '--edit', A1],
    ['owner-answers', '--workspace', ws, '--answer', SAVED],
    ['owner-answers', '--workspace', ws, '--edit', A1, '--revoke', A1, '--answer', SAVED],
    ['owner-answers', '--workspace', ws, '--revoke', A1, '--status', 'all'],
    ['owner-answers', '--workspace', ws, '--delete', A1],
    ['owner-answers'],
    ['intake-requirements', '--workspace', ws, '--status', 'stale'],
    ['intake-requirements', '--workspace', ws, '--status', 'old'],
  ]) assert.equal((await cli(argv)).code, 3, argv.join(' '));
  assert.equal((await list('open')).items.length, 2);

  const design = path.join(tmpDir('design-'), 'DESIGN.md');
  fs.copyFileSync(path.join(FIXTURE, 'docs', 'DESIGN.md'), design);
  assert.equal((await cli(['intake-requirements', '--workspace', ws, '--design', design, '--status', 'stale'])).code, 0);
  assert.ok(inventoryOf(ws).filter((statement) => statement.file === 'designs/DESIGN.md').every((statement) => statement.status === 'stale'));
});
