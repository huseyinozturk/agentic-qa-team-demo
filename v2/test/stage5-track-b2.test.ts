// Track B2 of docs/adr/stage5-packet-decomposition.md: Stage 5 in packets inside
// the real engine. `$0`: every model is a function of this file.
//
// The application is invented (jobs of a field service). Most tests let a small
// function stand for a run of a spec, because they are about what the engine does
// with a result. The tests at the end start a real HTTP server, a real browser and
// the real runner jail.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import YAML from 'yaml';
import {
  buildOpenCodeSandboxProfile, cleanupIsolatedOpenCodeHome, EMPTY_USAGE, FakeAdapter, isSandboxExecAvailable, OpenCodeAdapter, prepareIsolatedOpenCodeHome, SANDBOX_EXEC_BIN,
  type AdapterResult, type JobRequest,
} from '../adapters/index.ts';
import { runNativeJob } from '../adapters/native/native-adapter.ts';
import { buildBwrapArgs } from '../adapters/sandbox-backend.ts';
import { createBrokerServer } from '../broker/server.ts';
import { assertNoWorkspaceSymlinkEscape, runSpecLint, type BrokerJob } from '../broker/tools.ts';
import { APP_DIR } from '../evals/clearledger/registry.ts';
import { killMatrixMarkdown, runClearLedgerKillMatrix } from '../evals/clearledger/kill-matrix.ts';
import { runKillMatrix } from '../evals/kill-matrix.ts';
import { exportBundle } from '../export-bundle.ts';
import { validateTargetProfile, type TargetProfile } from '../profile.ts';
import { buildAutomationPrompt } from '../prompts.ts';
import { buildOpenCodePermissions, loadRolesManifest, resolveRoleReads, resolveShardReadScope, resolveShardWriteScope, type RoleSpec } from '../roles.ts';
import { DECISION_BLOCKING_POLICIES, EXIT_CODES, resolvePipelineExitCode } from '../exit-codes.ts';
import { runPipeline, runPool, type EngineOptions, type EngineOutcome } from '../orchestrator/engine.ts';
import { InfraError, isInfraError } from '../orchestrator/infra-error.ts';
import { initProjectWorkspace } from '../orchestrator/project-init.ts';
import { applyApprovedRepairProposal } from '../orchestrator/repair.ts';
import type { RunRecord, SuiteSelectionContext } from '../orchestrator/runner.ts';
import { loadRunState, saveRunState, spendingJobs, summarizeCosts, type RunState } from '../orchestrator/state.ts';
import { copyWorkspace } from '../orchestrator/stimulus-deletion.ts';
import { MAX_SPEC_BYTES } from '../orchestrator/stage5/answers.ts';
import { loadDraft, MAX_DRAFT_BYTES, saveDraft, type DraftRecord } from '../orchestrator/stage5/drafts.ts';
import { createPacketStage, draftFixRole, packetAuthorRole } from '../orchestrator/stage5/driver.ts';
import { ledgerEntry, loadLedger, type LedgerEntry } from '../orchestrator/stage5/ledger.ts';
import { resolveAutomationConfig } from '../orchestrator/stage5/limits.ts';
import { pinnedSpecPaths } from '../orchestrator/stage5/plan.ts';
import { byteLength, sha256 } from '../orchestrator/stage5/shared.ts';
import { initWorkspace } from '../orchestrator/workspace.ts';
import type { EphemeralTarget, EphemeralTargetProvider, FreshInstanceRequest, PacketSpecRunner } from '../orchestrator/stage5/verify.ts';
import { buildRunReport, renderRunReportMarkdown } from '../report.ts';
import { planSpecPublication } from '../spec-publish.ts';
import type { AreaCasesOutput, AutomationAreaOutput, CaseStep, RepairProposal, TestCase } from '../schemas.ts';

// ---------------------------------------------------------------- the project

type Cleanup = { after: (fn: () => void | Promise<void>) => void };

function tempDir(t: Cleanup, prefix = 'track-b2-'): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const RULE_TEXT = 'The jobs page lists every open job of the day.';

const rawProfile = (url: string): Record<string, any> => ({
  version: 1,
  project: 'field-service',
  sources: { docs: [{ path: 'docs/PRD.md', prefix: 'PRD', kind: 'prd' }], intake_mode: 'free-text', hierarchy: ['PRD'] },
  surfaces: { api: { base_url: url, enabled: true, health_path: '/health' }, web: { base_url: url, enabled: true } },
  target: { allow_hosts: ['127.0.0.1'], environment: 'test', routes: ['/jobs', '/invoices', '/settings'] },
  actors: { visitor: { role: 'anonymous' } },
  domain: { money_minor_units: 2, timezone: 'UTC', state_sets: { job: ['open', 'done'] } },
  locators: { strategy: 'semantic-first', testids: 'none', forbid: ['css', 'xpath'] },
  harness: {
    support_module: 'qa/support.ts',
    prompt_facts: {
      tracker_statuses: 'Every open ticket counts.', analyst_service_note: 'Use only the declared services.', api_helper_line: 'These are API cases: use apiCall from ./support.ts.',
      web_locator_line: 'These are web cases: find an element as a user does.', spec_forbidden_line: 'NEVER write a credential into a spec.',
    },
  },
  test_design: { method: 'test-case-design@1', enforce: false },
  automation: { mode: 'packets' },
});

const SUPPORT = `import type { Page } from '@playwright/test';
export const API_URL = (process.env.API_URL ?? 'http://127.0.0.1:4010').replace(/\\/+$/, '');
export const WEB_URL = (process.env.WEB_URL ?? 'http://127.0.0.1:4010').replace(/\\/+$/, '');
export async function apiCall(method: string, route: string, body?: unknown): Promise<{ status: number; body: any }> {
  const answer = await fetch(\`\${API_URL}\${route}\`, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
  return { status: answer.status, body: await answer.json() };
}
export async function open(page: Page, route: string): Promise<void> {
  await page.goto(\`\${WEB_URL}\${route}\`);
}
`;

type CaseOptions = Partial<TestCase> & { step?: Partial<CaseStep>; steps?: CaseStep[] };

function caseOf(id: string, over: CaseOptions = {}): TestCase {
  const { step, ...rest } = over;
  return {
    id, title: `Case ${id.split('-').at(-1)}`, type: 'regression', suite: 'regression', group: 'G1', tickets: [], status: 'ready', covers_rules: ['R1'],
    can_fail_rationale: 'The list stays empty when the rule is broken.',
    steps: [{ kind: 'check', action: 'open /jobs and press the button "New job"', expected: 'the list shows the job', sources: ['PRD P1'], route: '/jobs', items: [{ id: `${id}.1.a`, kind: 'expectation', text: 'the list shows the job', source: 'PRD P1' }], ...step }],
    ...rest,
  };
}
const apiCase = (id: string, over: CaseOptions = {}): TestCase =>
  caseOf(id, { type: 'api', step: { action: 'ask for the list of jobs', route: undefined }, ...over });

/** A spec as an author would write it. `button` is the name it looks for. */
function specOf(testCase: TestCase, opts: { button?: string; scope?: string; expected?: string; more?: string[]; header?: string; exact?: boolean } = {}): string {
  const { id } = testCase;
  const head = [`// case: ${opts.header ?? id}`, '// tickets: [none]', `// name: ${testCase.title}`, '// tags: [regression]', "import { test, expect } from '@playwright/test';"];
  const body = testCase.type === 'api'
    ? ["import { apiCall } from './support.ts';", `test('${id}', async () => {`, "  const answer = await apiCall('GET', '/api/jobs');", `  expect(answer.status, '${id}.1.a').toBe(${opts.expected ?? '200'});`]
    : [
        "import { open } from './support.ts';", `test('${id}', async ({ page }) => {`, "  await open(page, '/jobs');",
        `  await page${opts.scope ?? ''}.getByRole('button', { name: '${opts.button ?? 'New job'}'${opts.exact ? ', exact: true' : ''} }).click();`,
        `  await expect(page.getByRole('listitem'), '${id}.1.a').toHaveText('${opts.expected ?? 'Job 1'}');`,
      ];
  return [...head, ...body, ...(opts.more ?? []), '});', ''].join('\n');
}

// ---------------------------------------------------------------- what a run of a spec says

const passed = (caseId: string): RunRecord => ({ caseId, ok: true });
const failedWith = (caseId: string, message: string, more: Partial<RunRecord> = {}): RunRecord =>
  ({ caseId, ok: false, error: message, errors: [{ message, line: null }], failureClass: null, ...more });
/** As Playwright 1.65 writes them. */
const noControl = (name: string): string =>
  `TimeoutError: locator.click: Timeout 5000ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: '${name}' })\n`;
const wrongText = (id: string): string =>
  `Error: ${id}.1.a\n\nexpect(locator).toHaveText(expected) failed\n\nLocator:  getByRole('listitem')\nExpected: "Job 1"\nReceived: "Nothing"\nTimeout:  5000ms`;

/** The application of the scripted tests: it has the buttons of `buttons` and shows `text` in its list. */
type World = { buttons: string[]; text: string; pages?: string };
const runIn = (world: () => World): PacketSpecRunner => async ({ workspaceDir, caseId }) => {
  const source = specSource(workspaceDir, caseId);
  const { buttons, text, pages } = world();
  const wanted = /name: '([^']*)'/.exec(source)?.[1];
  const page = `- main:\n${buttons.map((name) => `  - button "${name}"`).join('\n')}\n${pages ?? ''}`;
  if (wanted !== undefined && !buttons.includes(wanted)) return failedWith(caseId, noControl(wanted), { ariaExcerpt: { text: page, untrusted: true, truncated: false } });
  const expected = /toHaveText\('([^']*)'\)/.exec(source)?.[1];
  return expected !== undefined && expected !== text ? failedWith(caseId, wrongText(caseId), { ariaExcerpt: { text: page, untrusted: true, truncated: false } }) : passed(caseId);
};
function specSource(ws: string, caseId: string): string {
  const dir = path.join(ws, 'e2e', 'web');
  const name = fs.readdirSync(dir).find((file) => file.endsWith('.spec.ts') && fs.readFileSync(path.join(dir, file), 'utf8').startsWith(`// case: ${caseId}\n`));
  assert.ok(name, `no spec for ${caseId}`);
  return fs.readFileSync(path.join(dir, name), 'utf8');
}

// ---------------------------------------------------------------- the engine

type Answers = {
  /** The spec the author writes for a case; null names a missing capability, undefined writes nothing. */
  author?: (testCase: TestCase, req: JobRequest) => string | null | undefined;
  /** The answer of the draft fix. */
  fix?: (testCase: TestCase, req: JobRequest, before: string) => object;
  /** Wins over everything above. */
  any?: (req: JobRequest) => Partial<AdapterResult> | undefined | Promise<Partial<AdapterResult> | undefined>;
  turns?: (req: JobRequest) => number;
};

type Rig = {
  ws: string;
  control: string;
  profile: Record<string, any>;
  areas: AreaCasesOutput[];
  answers: Answers;
  world: World;
  calls: JobRequest[];
  /** Case ids in the order Stage 5 ran them. */
  runs: string[];
  suites: Array<SuiteSelectionContext | undefined>;
  options: Partial<EngineOptions>;
  run: (extra?: Partial<EngineOptions>) => Promise<EngineOutcome>;
  state: () => RunState;
  entry: (caseId: string) => LedgerEntry | undefined;
  manifest: (kind: 'api' | 'web', area: string) => AutomationAreaOutput;
  specPath: (caseId: string) => string;
  read: (relative: string) => string;
  authors: () => JobRequest[];
  fixes: () => JobRequest[];
};

const isAuthor = (req: JobRequest): boolean => /^automation-(?:api|web)-packet:/.test(req.jobId);
const isFix = (req: JobRequest): boolean => /^automation-(?:api|web)-draftfix-r\d+:/.test(req.jobId);

function rig(t: Cleanup, areas: Record<string, TestCase[]>, over: { automation?: Record<string, unknown>; profile?: (raw: Record<string, any>) => void; url?: string; shape?: (output: AreaCasesOutput) => AreaCasesOutput } = {}): Rig {
  const root = tempDir(t);
  const project = path.join(root, 'project');
  const profile = rawProfile(over.url ?? 'http://127.0.0.1:4010');
  Object.assign(profile.automation, over.automation ?? {});
  over.profile?.(profile);
  for (const [file, text] of [['docs/PRD.md', `# Jobs\n\n${RULE_TEXT}\n`], ['qa/support.ts', SUPPORT], ['qa-project.yaml', YAML.stringify(profile)]] as const) {
    fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    fs.writeFileSync(path.join(project, file), text);
  }
  const ws = path.join(root, 'ws');
  const { controlDir: control } = initProjectWorkspace({ projectPath: path.join(project, 'qa-project.yaml'), workspaceDir: ws });
  const statement = (JSON.parse(fs.readFileSync(path.join(ws, 'inputs', 'statement-inventory.json'), 'utf8')) as { statements: Array<{ id: string; text: string }> }).statements.find((entry) => entry.text.includes('lists every open job'))!.id;
  const cited = JSON.parse(JSON.stringify(areas).replaceAll('PRD P1', statement)) as Record<string, TestCase[]>;
  const outputs = Object.entries(cited).map(([area, cases]): AreaCasesOutput => (over.shape ?? ((output) => output))({ area, rules: [{ rule_id: 'R1', source: statement, condition: 'a job is open', expected: 'the list shows it' }], cases: cases.map((testCase) => ({ ...testCase, group: `group-${area}` })), clarifications: [] }));

  const self: Rig = {
    ws, control, profile, areas: outputs, answers: {}, world: { buttons: ['New job'], text: 'Job 1' }, calls: [], runs: [], suites: [], options: {},
    state: () => loadRunState(control),
    entry: (caseId) => ledgerEntry(loadLedger(control), caseId),
    manifest: (kind, area) => JSON.parse(self.read(`work/automation/${kind}-${area}.json`)) as AutomationAreaOutput,
    specPath: (caseId) => pinnedSpecPaths(self.areas.find((area) => area.cases.some((testCase) => testCase.id === caseId))!.cases).get(caseId)!,
    read: (relative) => fs.readFileSync(path.join(ws, relative), 'utf8'),
    authors: () => self.calls.filter(isAuthor),
    fixes: () => self.calls.filter(isFix),
    run: (extra = {}) => runPipeline({
      workspaceDir: ws, adapters: { opencode: fake, fake }, concurrency: 1, autoAcceptStrategy: true, profile: self.profile as never, appBuild: 'build-a', pageTextCollector: async () => ({}),
      packetSpecRunner: (request) => { self.runs.push(request.caseId); return runIn(() => self.world)(request); },
      suiteExecutor: async (_ws, selection) => {
        self.suites.push(selection);
        const all = self.areas.flatMap((area) => area.cases.filter((testCase) => testCase.status === 'ready').map((testCase) => testCase.id));
        return Promise.all((selection?.caseIds ?? all).map((caseId) => runIn(() => self.world)({ workspaceDir: ws, caseId })));
      },
      ...self.options, ...extra,
    }),
  };
  const caseById = (id: string): TestCase => self.areas.flatMap((area) => area.cases).find((testCase) => testCase.id === id)!;

  const answer = (req: JobRequest): unknown => {
    if (isAuthor(req)) {
      const specs = req.role.writes.filter((file) => file.endsWith('.spec.ts')).map((file) => {
        const testCase = self.areas.flatMap((area) => area.cases).find((entry) => self.specPath(entry.id) === file)!;
        const source = self.answers.author ? self.answers.author(testCase, req) : specOf(testCase);
        if (typeof source === 'string') fs.writeFileSync(path.join(ws, file), source);
        return { case_id: testCase.id, spec_path: source === null ? null : file, missing_need: source === null ? 'a printer that the test can read' : null };
      });
      return { packet_id: req.jobId.split(':')[2], specs, warning_opt_outs: [] };
    }
    if (isFix(req)) {
      const caseId = req.jobId.split(':')[2];
      const before = fs.readFileSync(path.join(ws, self.specPath(caseId)), 'utf8');
      return { case_id: caseId, ...(self.answers.fix?.(caseById(caseId), req, before) ?? { result: 'finding', finding: 'The button does not exist.' }) };
    }
    switch (req.role.id) {
      case 'strategist': return {
        groups: self.areas.map(({ area, cases }) => ({ id: `group-${area}`, area, title: `The ${area}`, inputs: [statement], test_types: [...new Set(cases.map((testCase) => testCase.type))], why: 'Core path' })), excluded: [],
      };
      case 'analyst': return self.areas.find((area) => area.area === req.area);
      case 'triage-drafter': return triageOf(self);
      case 'auditor': return { auditor_model: req.model, verdict: 'agree', checks_performed: { cases_checked: 1, specs_checked: 1, findings_checked: 2 }, disagreements: [], summary: 'clean' };
      default: throw new Error(`unexpected job: ${req.jobId}`);
    }
  };
  const fake = new FakeAdapter(async (req: JobRequest): Promise<AdapterResult> => {
    self.calls.push(req);
    const special = await self.answers.any?.(req);
    const parsed = special?.status && special.status !== 'ok' ? undefined : special?.parsed ?? answer(req);
    fs.rmSync(path.join(ws, req.outputPath), { force: true });
    return {
      status: 'ok', ...(parsed === undefined ? {} : { parsed }), usage: { ...EMPTY_USAGE('fake'), inputTokens: 100, turns: self.answers.turns?.(req) ?? 1 }, toolTrace: [], denials: [],
      provider: req.provider, model: req.model, ...special,
    } as AdapterResult;
  });
  return self;
}

/** Every failure is a settled finding about the application. */
function triageOf(self: Rig): unknown {
  const failing = self.state().executionSummary!.failingCases;
  return {
    findings: failing.map((caseId) => ({ case_id: caseId, class: 'app', confidence: 'settled', evidence_refs: [`work/evidence/${caseId}.json`], env_check: 'none', reason: 'The list does not show the job.' })),
    drafts: failing.map((caseId, index) => ({
      id: `d-${index + 1}`, kind: 'bug', title: `The list is empty (${caseId})`, failing_cases: [caseId], violated_sources: [self.areas[0].rules[0].source], expected_behavior: 'The list shows the job.',
      observed_symptom: 'The list shows something else.', observed_quote: (JSON.parse(self.read(`work/evidence/${caseId}.json`)) as { run_record: RunRecord }).run_record.error!.split('\n').find((line) => /locator|Received/.test(line))!, evidence_refs: [`work/evidence/${caseId}.json`], body: 'See the evidence.',
    })),
  };
}

function outcomeProfile(r: Rig): TargetProfile {
  const result = validateTargetProfile(r.profile);
  if ('errors' in result) throw new Error(result.errors.join('\n'));
  return result.profile;
}

const authoring = { toStage: 'automation' } as const;
const specsIn = (r: Rig): string[] => fs.readdirSync(path.join(r.ws, 'e2e', 'web')).filter((name) => name.endsWith('.spec.ts')).sort();
const statesOf = (manifest: AutomationAreaOutput): Record<string, string> => Object.fromEntries(manifest.specs.map((entry) => [entry.case_id, entry.state]));
const attemptsOf = (r: Rig): string[] => fs.readdirSync(path.join(r.control, 'attempts')).sort();

// ================================================================ 1. the whole stage

test('packets: author, verify and assemble per area and surface, and the next run asks no model and runs no spec', async (t) => {
  const r = rig(t, { jobs: [caseOf('jobs-001'), caseOf('jobs-002'), apiCase('jobs-003')], invoices: [caseOf('invoices-001')] });
  const outcome = await r.run(authoring);
  assert.equal(outcome.status, 'completed', outcome.message);
  assert.deepEqual(r.authors().map((req) => req.jobId.split(':').slice(0, 2).join(':')).sort(), ['automation-api-packet:jobs', 'automation-web-packet:invoices', 'automation-web-packet:jobs']);
  assert.deepEqual(r.runs.toSorted(), ['invoices-001', 'invoices-001', 'jobs-001', 'jobs-001', 'jobs-002', 'jobs-002', 'jobs-003', 'jobs-003'], 'every spec runs twice');
  assert.deepEqual(statesOf(r.manifest('web', 'jobs')), { 'jobs-001': 'verified', 'jobs-002': 'verified' });
  assert.ok(r.manifest('web', 'jobs').specs.every((entry) => entry.verification_mode === 'shared-repeat' && entry.spec_path === r.specPath(entry.case_id)));
  for (const mapping of ['web-jobs', 'api-jobs', 'web-invoices']) assert.ok(r.read(`work/mapping/${mapping}.json`));

  // The record of the area looks like the one of a job that wrote the manifest.
  const state = r.state();
  const rollUp = state.jobs['automation-web:jobs'];
  assert.equal(rollUp.status, 'done');
  assert.equal(rollUp.outputHash, sha256(r.read('work/automation/web-jobs.json')));
  assert.deepEqual(rollUp.aggregates, r.authors().filter((req) => req.jobId.startsWith('automation-web-packet:jobs')).map((req) => req.jobId));
  assert.deepEqual([rollUp.usage.turns, rollUp.usage.inputTokens], [1, 100]);
  assert.ok(rollUp.sourceContextFiles!.includes('work/cases/jobs.json') && Object.hasOwn(rollUp.sourceHashes!, 'work/cases/jobs.json'));
  // Nothing is counted twice.
  assert.equal(spendingJobs(state).reduce((sum, job) => sum + job.usage.turns, 0), r.calls.length);

  const calls = r.calls.length;
  const runs = r.runs.length;
  const manifest = r.read('work/automation/web-jobs.json');
  assert.equal((await r.run(authoring)).status, 'completed');
  assert.deepEqual([r.calls.length, r.runs.length, r.read('work/automation/web-jobs.json')], [calls, runs, manifest]);
  assert.equal(r.state().jobs['automation-web:jobs'].finishedAt, rollUp.finishedAt);

  // A later stage takes the area as done, and notices when it is not what Stage 5 left.
  assert.equal((await r.run({ onlyStage: 'execution' })).status, 'completed');
  assert.deepEqual([r.calls.length, r.suites.length], [calls, 1]);
  r.profile.automation.max_draft_fix_rounds = 1;
  const other = await r.run({ onlyStage: 'execution' });
  assert.equal(other.status, 'failed');
  assert.match(other.message, /automation-web:jobs inputs changed after it ran/);
  r.profile.automation.max_draft_fix_rounds = undefined;
  fs.appendFileSync(path.join(r.ws, 'work/automation/web-jobs.json'), '\n');
  assert.match((await r.run({ onlyStage: 'execution' })).message, /upstream output was modified after automation-web:jobs ran/);
  assert.equal(r.suites.length, 1);
});

test('packets: Stage 6 and the audit rework take the assembled manifest, and a resume repeats nothing', async (t) => {
  const r = rig(t, { jobs: [caseOf('jobs-001'), apiCase('jobs-002')] });
  const file = r.specPath('jobs-001');
  const more = "  await expect(page.getByRole('button', { name: 'New job' }), 'jobs-001.1.a').toBeVisible();";
  let cleanRuns = 0;
  r.answers.any = (req) => {
    if (req.jobId.startsWith('auditor-rework-r1:')) {
      return { parsed: {
        auditor_model: req.model, verdict: 'flag', checks_performed: { cases_checked: 2, specs_checked: 2, findings_checked: 0 }, summary: 'checked',
        disagreements: [{ id: 'd1', severity: 'high', category: 'spec-fidelity', target_ref: 'item:jobs-001.1.a', reason: 'The button is never looked at again.', evidence_quote: 'the list shows the job', suggested_fix: 'Check the button, too.' }],
      } };
    }
    if (!req.jobId.startsWith('automation-web-rework-r1:')) return undefined;
    fs.writeFileSync(path.join(r.ws, file), specOf(r.areas[0].cases[0], { more: [more] }));
    return { parsed: { kind: 'web', area: 'jobs', specs: [{ case_id: 'jobs-001', spec_path: file, state: 'verified', run_id: 'r', evidence: 'passed live', checked_rules: ['R1'] }] } };
  };
  r.options = { auditRework: { enabled: true }, auditReworkRunner: async (_dir, caseId) => { cleanRuns += 1; return passed(caseId); } };
  const outcome = await r.run();
  assert.equal(outcome.status, 'completed', outcome.message);
  assert.equal(outcome.stage, 'completed');
  assert.deepEqual(outcome.state.executionSummary!.caseOutcomes, { 'jobs-001': 'passed', 'jobs-002': 'passed' });
  assert.equal(outcome.state.auditRework!.areas.jobs.rounds[0].units[0].specs[0].status, 'accepted');
  assert.match(r.read(file), /toBeVisible/);
  // The rework wrote the manifest again, and the record of the area says so.
  assert.equal(r.state().jobs['automation-web:jobs'].outputHash, sha256(r.read('work/automation/web-jobs.json')));
  assert.ok(cleanRuns > 0);

  const seen = [r.calls.length, r.runs.length, r.suites.length, cleanRuns];
  for (const range of [{}, { onlyStage: 'audit' }, { fromStage: 'execution' }]) {
    const again = await r.run(range);
    assert.equal(again.status, 'completed', again.message);
    assert.deepEqual([r.calls.length, r.runs.length, r.suites.length, cleanRuns], seen, JSON.stringify(range));
  }
});

// ================================================================ 2. resume and caps

/** One packet per case, so a cap can fall between two of them. */
const ONE_EACH = { max_cases_per_packet: 1 };
const threeCases = (): Record<string, TestCase[]> => ({ jobs: [caseOf('jobs-001'), caseOf('jobs-002'), caseOf('jobs-003')] });
const caseOfJob = (req: JobRequest): string => req.jobId.replace(/^.*-(\w+-\d+)$/, '$1').replace(/^.*:/, '');

test('caps: area_turn_cap pauses between two packets, and a raised cap goes on with the packet that is missing', async (t) => {
  const r = rig(t, threeCases(), { automation: { ...ONE_EACH, area_turn_cap: 4 } });
  r.answers.turns = (req) => (isAuthor(req) ? 2 : 1);
  const paused = await r.run(authoring);
  assert.equal(paused.status, 'paused_budget');
  assert.match(paused.message, /area jobs turn cap reached: 4 >= 4 \(automation\.area_turn_cap\)/);
  assert.equal(resolvePipelineExitCode(paused, { workspaceDir: r.ws }).code, EXIT_CODES.INFRA_OR_PAUSED);
  assert.equal(r.authors().length, 2);
  assert.deepEqual(r.runs, [], '5.3 waits for every author of the area');
  assert.equal(r.state().jobs['automation-web:jobs'].status, 'paused_budget');
  // What a job may still spend is the smaller of its own cap and what the area has left.
  assert.deepEqual(r.authors().map((req) => req.jobTurnCap), [4, 2]);

  const still = await r.run(authoring);
  assert.deepEqual([still.status, r.authors().length], ['paused_budget', 2], 'the same cap stops it again, for free');
  r.profile.automation.area_turn_cap = 50;
  assert.equal((await r.run(authoring)).status, 'completed');
  assert.deepEqual(r.authors().map(caseOfJob), ['jobs-001', 'jobs-002', 'jobs-003'], 'another cap is no new input');
  assert.equal(r.state().jobs['automation-web:jobs'].usage.turns, 6);
});

test('caps: the turns of draft fixes count for the area, and results and rounds survive the pause', async (t) => {
  const r = rig(t, threeCases(), { automation: { area_turn_cap: 3 } });
  r.answers.author = (testCase) => specOf(testCase, { button: testCase.id === 'jobs-001' ? 'New job' : `Add ${testCase.id}` });
  r.answers.fix = (testCase) => ({ result: 'patched', spec_source: specOf(testCase) });
  r.answers.turns = (req) => (isFix(req) ? 2 : 1);
  const paused = await r.run(authoring);
  assert.equal(paused.status, 'paused_budget', paused.message);
  assert.deepEqual(r.fixes().map(caseOfJob), ['jobs-002'], 'one author turn and one fix of two turns');
  assert.deepEqual(['jobs-001', 'jobs-002', 'jobs-003'].map((id) => [r.entry(id)!.status, r.entry(id)!.draft_fix_rounds]), [['verified-shared', 0], ['verified-shared', 1], ['failed', 0]]);
  assert.equal(loadDraft(r.control, 'jobs-003')!.pending?.round, 1, 'the round that could not start');
  assert.equal(r.read(r.specPath('jobs-003')), specOf(r.areas[0].cases[2], { button: 'Add jobs-003' }));

  const runs = r.runs.length;
  r.profile.automation.area_turn_cap = 20;
  assert.equal((await r.run(authoring)).status, 'completed');
  assert.deepEqual(r.fixes().map(caseOfJob), ['jobs-002', 'jobs-003']);
  assert.equal(r.authors().length, 1);
  assert.deepEqual(new Set(r.runs.slice(runs)), new Set(['jobs-003']), 'accepted cases do not run again');
  assert.deepEqual(statesOf(r.manifest('web', 'jobs')), { 'jobs-001': 'verified', 'jobs-002': 'verified', 'jobs-003': 'verified' });
});

test('caps: the token cap of the role covers packets and fixes, and the sum of an area is not counted a second time', async (t) => {
  const r = rig(t, threeCases(), { automation: ONE_EACH });
  // Three authors with 100 tokens each. Counted twice, the third one could not start.
  const outcome = await r.run({ ...authoring, budgetOverride: { role_token_cap: 301 } });
  assert.equal(outcome.status, 'completed', outcome.message);
  const again = await r.run({ ...authoring, budgetOverride: { role_token_cap: 301 } });
  assert.equal(again.status, 'completed', 'nor when the record of the area is there from the start');

  const small = rig(t, threeCases(), { automation: ONE_EACH });
  const paused = await small.run({ ...authoring, budgetOverride: { role_token_cap: 200 } });
  assert.deepEqual([paused.status, small.authors().length], ['paused_budget', 2]);
  assert.match(paused.message, /role automation-web token cap reached: 200 >= 200/);
  assert.equal((await small.run({ ...authoring, budgetOverride: { role_token_cap: 1_000 } })).status, 'completed');
  assert.equal(small.authors().length, 3);
});

test('resume: a crash in a packet, in a check or in a fix repeats only what was lost', async (t) => {
  const r = rig(t, threeCases(), { automation: ONE_EACH });
  r.answers.author = (testCase) => specOf(testCase, { button: testCase.id === 'jobs-003' ? 'Create' : 'New job' });
  r.answers.fix = (testCase) => ({ result: 'patched', spec_source: specOf(testCase) });
  let kill = 'author';
  r.answers.any = (req) => {
    if ((kill === 'author' && isAuthor(req) && caseOfJob(req) === 'jobs-002') || (kill === 'fix' && isFix(req))) {
      for (const file of req.role.writes.filter((entry) => entry.endsWith('.spec.ts'))) fs.writeFileSync(path.join(r.ws, file), 'half a file');
      throw new Error('killed');
    }
    return undefined;
  };
  await assert.rejects(r.run(authoring), /killed/);
  assert.deepEqual(r.authors().map(caseOfJob), ['jobs-001', 'jobs-002']);
  const lost = r.authors()[1].jobId;
  assert.deepEqual([r.state().jobs[lost].status, r.state().jobs[lost].attempts], ['running', 1]);

  kill = 'check';
  const runner: PacketSpecRunner = async (request) => {
    if (kill === 'check' && request.caseId === 'jobs-002') throw new Error('killed');
    r.runs.push(request.caseId);
    return runIn(() => r.world)(request);
  };
  await assert.rejects(r.run({ ...authoring, packetSpecRunner: runner }), /killed/);
  assert.deepEqual(r.authors().map(caseOfJob), ['jobs-001', 'jobs-002', 'jobs-002', 'jobs-003']);
  assert.equal(r.authors()[2].attempt, 1, 'the lost attempt had no result, so it does not count');
  assert.deepEqual([r.entry('jobs-001')!.status, r.entry('jobs-002')!.status], ['verified-shared', 'unverified']);

  kill = 'fix';
  const authors = r.authors().length;
  await assert.rejects(r.run({ ...authoring, packetSpecRunner: runner }), /killed/);
  assert.equal(r.read(r.specPath('jobs-003')), 'half a file');
  assert.equal(r.runs.filter((id) => id === 'jobs-001').length, 2, 'its result still holds');

  kill = '';
  assert.equal((await r.run({ ...authoring, packetSpecRunner: runner })).status, 'completed');
  assert.equal(r.authors().length, authors);
  assert.deepEqual([r.entry('jobs-003')!.status, r.entry('jobs-003')!.draft_fix_rounds], ['verified-shared', 1]);
  assert.equal(r.fixes().at(-1)!.attempt, 1);
  assert.ok(r.fixes().at(-1)!.prompt.includes("name: 'Create'"), 'the fix starts from the draft, not from half a file');
  assert.equal(Object.values(r.state().jobs).some((job) => job.status === 'running'), false);
});

/** Ends the process at the first file it would put in place while `at` holds. Nothing is written afterwards, also not on the way out. */
async function killedAt(t: TestContext, r: Rig, at: (file: string) => boolean, extra: Partial<EngineOptions> = {}): Promise<void> {
  const rename = fs.renameSync;
  let dead = false;
  const mock = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    dead ||= at(String(to));
    if (dead) throw new Error('killed');
    rename(from, to);
  });
  try {
    await assert.rejects(r.run({ ...authoring, ...extra }), /killed/);
    assert.ok(dead);
  } finally {
    mock.mock.restore();
  }
}
/** The ledger counts round `n` of jobs-001, and the record of the draft still has it open. */
const countedButOpen = (r: Rig, n: number) => (): boolean => loadDraft(r.control, 'jobs-001')?.pending?.round === n && r.entry('jobs-001')!.draft_fix_rounds === n;

test('resume: a run that is killed after a round was counted and before it was closed goes on as if it had closed it', async (t) => {
  const twoSteps = caseOf('jobs-001', {
    steps: [1, 2].map((step) => ({ kind: 'check', action: `press button ${step} on /jobs`, expected: 'the list shows the job', sources: ['PRD P1'], route: '/jobs', items: [{ id: `jobs-001.${step}.a`, kind: 'expectation', text: 'the list shows the job', source: 'PRD P1' }] })) as CaseStep[],
  });
  const press = (r: Rig, one: string, two: string): string => specOf(r.areas[0].cases[0], { button: one, more: [
    `  await page.getByRole('button', { name: '${two}' }).click();`, "  await expect(page.getByRole('listitem'), 'jobs-001.2.a').toHaveText('Job 1');",
  ] });
  const runSpec: PacketSpecRunner = async ({ workspaceDir, caseId }) => {
    const text = specSource(workspaceDir, caseId);
    const missing = [...text.matchAll(/name: '([^']*)'/g)].map((match) => match[1]).find((name) => !['First', 'Second'].includes(name));
    if (missing === undefined) return passed(caseId);
    return { ...failedWith(caseId, noControl(missing)), errors: [{ message: noControl(missing), line: text.split('\n').findIndex((entry) => entry.includes(`'${missing}'`)) + 1 }] };
  };
  for (const [what, first, advanced] of [['the fix got one step further', 'First', true], ['the fix changed nothing', 'Uno', false]] as const) {
    const r = rig(t, { jobs: [twoSteps] }, { automation: { max_draft_fix_rounds: 1 } });
    r.options = { packetSpecRunner: runSpec };
    r.answers.author = () => press(r, 'One', 'Two');
    r.answers.fix = (_case, req) => ({ result: 'patched', spec_source: req.jobId.includes('-r1:') ? press(r, first, 'Two') : press(r, 'First', 'Second') });
    await killedAt(t, r, countedButOpen(r, 1));
    assert.equal(r.read(r.specPath('jobs-001')), press(r, first, 'Two'), 'the kill left the text of the fix on the disk');
    assert.deepEqual([loadDraft(r.control, 'jobs-001')!.advanced, loadDraft(r.control, 'jobs-001')!.pending!.outcome!.advanced], [false, advanced], 'only the open round knows it');

    assert.equal((await r.run(authoring)).status, 'completed', what);
    const entry = r.entry('jobs-001')!;
    if (advanced) {
      assert.deepEqual([r.fixes().length, entry.status, entry.draft_fix_rounds], [2, 'verified-shared', 2], what);
      assert.ok(r.fixes()[1].prompt.includes("name: 'One'") && !r.fixes()[1].prompt.includes("name: 'First'"), 'the next round starts from the text before the lost one');
    } else {
      assert.deepEqual([r.fixes().length, entry.status, entry.draft_fix_rounds, entry.spec_sha256], [1, 'unverified', 1, sha256(press(r, 'One', 'Two'))], what);
      assert.equal(r.read(r.specPath('jobs-001')), press(r, 'One', 'Two'), 'the draft of the author, and not the fix that nobody accepted');
    }
    assert.equal(loadDraft(r.control, 'jobs-001')!.pending, null);
  }
});

test('resume: an outcome that was counted before the kill is not asked for again', async (t) => {
  for (const outcome of ['finding', 'application', 'accepted'] as const) {
    const r = rig(t, { jobs: [caseOf('jobs-001'), caseOf('jobs-002')] });
    const [testCase] = r.areas[0].cases;
    const draft = specOf(testCase, { button: 'Create', expected: outcome === 'application' ? 'Nothing' : 'Job 1' });
    const fixed = draft.replace("'Create'", "'New job'");
    r.answers.author = (entry) => (entry.id === 'jobs-001' ? draft : specOf(entry));
    r.answers.fix = () => (outcome === 'finding' ? { result: 'finding', finding: 'The page has no button to create a job.' } : { result: 'patched', spec_source: fixed });
    await killedAt(t, r, countedButOpen(r, 1));
    assert.equal((await r.run(authoring)).status, 'completed', outcome);
    assert.equal(r.fixes().length, 1, `${outcome}: its answer is known`);
    const entry = r.entry('jobs-001')!;
    const text = outcome === 'accepted' ? fixed : draft;
    assert.deepEqual([r.read(r.specPath('jobs-001')) === text, entry.spec_sha256 === sha256(text), entry.draft_fix_rounds, entry.status], [true, true, 1, outcome === 'accepted' ? 'verified-shared' : 'failed'], outcome);
    if (outcome !== 'accepted') assert.ok(entry.evidence_refs.some((ref) => ref.startsWith('finding of the draft fix')), outcome);
    assert.equal(loadDraft(r.control, 'jobs-001')!.pending, null, outcome);
  }
});

test('resume: a run that is killed between the check of a fix and the ledger uses the paid answer again', async (t) => {
  const r = rig(t, { jobs: [caseOf('jobs-001'), caseOf('jobs-002')] });
  r.answers.author = (testCase) => specOf(testCase, { button: testCase.id === 'jobs-001' ? 'Create' : 'New job' });
  r.answers.fix = (testCase) => ({ result: 'patched', spec_source: specOf(testCase, { button: 'Add job' }) });
  await killedAt(t, r, (file) => file.endsWith('stage5-ledger.json') && loadDraft(r.control, 'jobs-001')?.pending?.outcome !== undefined);
  assert.deepEqual([r.entry('jobs-001')!.draft_fix_rounds, loadDraft(r.control, 'jobs-001')!.pending!.round], [0, 1], 'the round is known and does not count yet');
  r.world.buttons.push('Add job');
  assert.equal((await r.run(authoring)).status, 'completed');
  assert.equal(r.fixes().length, 1);
  assert.deepEqual([r.entry('jobs-001')!.status, r.entry('jobs-001')!.draft_fix_rounds, r.read(r.specPath('jobs-001'))], ['verified-shared', 1, specOf(r.areas[0].cases[0], { button: 'Add job' })]);
});

test('resume: a text that a recovery put back does not pass for one the owner wrote', async (t) => {
  const r = rig(t, { jobs: [caseOf('jobs-001'), caseOf('jobs-002')] }, { automation: { max_draft_fix_rounds: 3 } });
  const [testCase] = r.areas[0].cases;
  const draft = specOf(testCase, { button: 'Create' });
  const halfway = specOf(testCase, { button: 'Create one' });
  r.answers.author = (entry) => (entry.id === 'jobs-001' ? draft : specOf(entry));
  r.answers.fix = (_case, req) => (req.jobId.includes('-r1:') ? { result: 'patched', spec_source: halfway }
    : req.jobId.includes('-r2:') ? { result: 'patched', spec_source: specOf(testCase, { button: 'Create two' }) } : { result: 'finding', finding: 'The page has no button to create a job.' });
  await killedAt(t, r, countedButOpen(r, 2));
  // The recovery goes back to the text before round 2, and this run ends before anything is checked.
  await assert.rejects(r.run({ ...authoring, packetSpecRunner: async () => { throw new Error('killed'); } }), /killed/);
  assert.equal(r.read(r.specPath('jobs-001')), halfway);
  assert.equal((await r.run(authoring)).status, 'completed');
  assert.equal(r.fixes().length, 3);
  assert.deepEqual([loadDraft(r.control, 'jobs-001')!.source, r.read(r.specPath('jobs-001')), r.entry('jobs-001')!.status], [draft, draft, 'failed']);
});

test('drafts: a record that nobody could read again is not saved, and the longest one that can occur is', (t) => {
  const control = tempDir(t);
  const record = (source: string, over: Partial<DraftRecord> = {}): DraftRecord => ({
    version: 1, case_id: 'jobs-001', area: 'jobs', kind: 'web', spec_path: 'e2e/web/jobs-001-case.spec.ts', author_sha256: '0'.repeat(64),
    missing_need: null, source, warning_opt_outs: [], advanced: false, feedback: [], finding: null, pending: null, ...over,
  });
  saveDraft(control, record('the last good draft'));
  // Below the limit as a text, above it as JSON.
  assert.throws(() => saveDraft(control, record('"'.repeat(MAX_DRAFT_BYTES / 2 + 1))), new RegExp(`refusing to save the draft record of jobs-001: it has \\d+ bytes, and nobody could read more than ${MAX_DRAFT_BYTES} again`));
  assert.equal(loadDraft(control, 'jobs-001')!.source, 'the last good draft');
  // Every character of both specs takes six bytes in JSON, and all the reasons are as long as they can be.
  const worst = '\u0001'.repeat(MAX_SPEC_BYTES);
  const feedback = Array.from({ length: 20 }, () => 'x'.repeat(400));
  const outcome = { advanced: true, feedback, finding: { spec_sha256: '1'.repeat(64), app_build_sha256: '2'.repeat(64), text: 'x'.repeat(500) } };
  const longest = record(worst, { ...outcome, pending: { round: 1, source: worst, outcome } });
  saveDraft(control, longest);
  assert.deepEqual(loadDraft(control, 'jobs-001'), longest);
});

test('packets: a spec that is too long for a record is refused, and the other cases of the packet go on', async (t) => {
  const r = rig(t, { jobs: [caseOf('jobs-001'), caseOf('jobs-002')] });
  r.answers.author = (testCase) => specOf(testCase, testCase.id === 'jobs-001' ? { more: [`  // ${'x'.repeat(MAX_SPEC_BYTES)}`] } : {});
  const outcome = await r.run(authoring);
  assert.equal(outcome.status, 'completed', outcome.message);
  assert.ok(r.authors().length > 1 && r.authors()[1].prompt.includes(`is longer than ${MAX_SPEC_BYTES} bytes`), 'the author hears it');
  assert.deepEqual(statesOf(r.manifest('web', 'jobs')), { 'jobs-001': 'unverified', 'jobs-002': 'verified' });
  assert.match(r.entry('jobs-001')!.unverified_reason!, /the spec of the author is longer than 200000 bytes; its file was removed/);
  assert.deepEqual([fs.existsSync(path.join(r.ws, r.specPath('jobs-001'))), r.fixes().length], [false, 0]);
  const calls = r.calls.length;
  assert.equal((await r.run(authoring)).status, 'completed');
  assert.equal(r.calls.length, calls);
});

// ---------------------------------------------------------------- an error in one area

test('pool: an error starts no further item, and it leaves only after the items that already run', async () => {
  const started: number[] = [];
  const ended: number[] = [];
  const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  await assert.rejects(runPool([1, 2, 3, 4], 2, async (item) => {
    started.push(item);
    await pause(item === 1 ? 5 : 40);
    ended.push(item);
    throw new Error(`item ${item} broke`);
  }), /item 1 broke/);
  assert.deepEqual([started, ended], [[1, 2], [1, 2]]);
  assert.deepEqual(await runPool([1, 2, 3], 2, async (item) => item * 2), [2, 4, 6]);
  assert.deepEqual(await runPool([1, 2, 3], 1, async (item) => ({ kind: item === 2 ? 'paused_budget' : 'done' })), [{ kind: 'done' }, { kind: 'paused_budget' }]);
});

/** Everything the run keeps in its control folder and its workspace, by content. */
const everyFile = (r: Rig): Record<string, string> => Object.fromEntries([r.control, r.ws].flatMap((dir) =>
  fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name)).map((file) => [file, sha256(fs.readFileSync(file, 'utf8'))])));

test('packets: an error in one area ends the run only when the other area is quiet, and nothing changes afterwards', async (t) => {
  const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  for (const where of ['author', 'check', 'fix'] as const) {
    const r = rig(t, { jobs: [caseOf('jobs-001'), caseOf('jobs-002')], visits: [caseOf('visits-001'), caseOf('visits-002')] }, { automation: ONE_EACH });
    let broken = false;
    const late: string[] = [];
    let slow = 0;
    // The other area is in the middle of a call when jobs-001 breaks.
    r.answers.author = (testCase) => specOf(testCase, { button: where === 'fix' ? `Create ${testCase.id}` : 'New job' });
    r.answers.fix = (testCase) => ({ result: 'patched', spec_source: specOf(testCase) });
    r.answers.any = async (req) => {
      if (!isAuthor(req) && !isFix(req)) return undefined;
      if (broken) late.push(req.jobId);
      if (!(where === 'fix' ? isFix : isAuthor)(req) || where === 'check') return undefined;
      if (caseOfJob(req) === 'jobs-001') {
        await pause(10);
        broken = true;
        throw new Error('killed');
      }
      await pause(60);
      slow += 1;
      return undefined;
    };
    const packetSpecRunner: PacketSpecRunner = async (request) => {
      if (broken) late.push(`run ${request.caseId}`);
      if (where === 'check' && request.caseId === 'jobs-001') {
        await pause(10);
        broken = true;
        throw new Error('killed');
      }
      return runIn(() => r.world)(request);
    };
    await assert.rejects(r.run({ ...authoring, concurrency: 2, packetSpecRunner }), /killed/, where);
    const [files, calls, finished] = [everyFile(r), r.calls.length, slow];
    assert.deepEqual(late, [], `${where}: nothing starts after the error`);
    await pause(150);
    assert.deepEqual([everyFile(r), r.calls.length, slow], [files, calls, finished], `${where}: nobody works on after the run ended`);
    if (where !== 'check') assert.equal(slow, 1, `${where}: the call that was under way came to its end`);

    // What was paid for is still there.
    r.answers.any = undefined;
    const authors = r.authors().length;
    assert.equal((await r.run(authoring)).status, 'completed', where);
    if (where !== 'author') assert.equal(r.authors().length, authors, where);
    assert.deepEqual(new Set([...Object.values(statesOf(r.manifest('web', 'jobs'))), ...Object.values(statesOf(r.manifest('web', 'visits')))]), new Set(['verified']), where);
  }
});

test('resume: a page that 5.3 saw reaches the draft fix and never an author', async (t) => {
  const r = rig(t, { jobs: [caseOf('jobs-001'), caseOf('jobs-002')] }, { automation: { ...ONE_EACH, max_draft_fix_rounds: 1 } });
  r.world.pages = '  - text: MARKER-OF-THE-PAGE\n';
  r.answers.author = (testCase) => specOf(testCase, { button: testCase.id === 'jobs-001' ? 'Create' : 'New job' });
  r.answers.any = (req) => (isFix(req) ? { status: 'rate_limited', error: 'slow down' } : undefined);
  const paused = await r.run(authoring);
  assert.equal(paused.status, 'paused_rate_limit');
  const page = r.fixes()[0];
  assert.match(page.prompt, /MARKER-OF-THE-PAGE/);
  assert.match(page.prompt, /untrusted/);
  assert.ok(byteLength(page.prompt) <= 24_000);

  // The draft of the other packet is lost, so its author is asked again, now with the page of a failure at hand.
  const first = r.authors().find((req) => caseOfJob(req) === 'jobs-002')!;
  fs.rmSync(path.join(r.ws, r.specPath('jobs-002')));
  r.answers.any = undefined;
  r.answers.fix = (testCase) => ({ result: 'patched', spec_source: specOf(testCase) });
  assert.equal((await r.run(authoring)).status, 'completed');
  assert.deepEqual(r.authors().map(caseOfJob), ['jobs-001', 'jobs-002', 'jobs-002']);
  const second = r.authors().at(-1)!;
  assert.equal(second.prompt, first.prompt, 'byte for byte');
  assert.ok(r.authors().every((req) => !req.prompt.includes('MARKER-OF-THE-PAGE')));
});

test('caps: no more model calls run at a time than the engine allows, over all areas', async (t) => {
  const r = rig(t, { jobs: threeCases().jobs, invoices: [caseOf('invoices-001'), caseOf('invoices-002')], visits: [caseOf('visits-001')] }, { automation: ONE_EACH });
  let active = 0;
  let most = 0;
  r.answers.any = async (req) => {
    if (!isAuthor(req)) return undefined;
    active += 1;
    most = Math.max(most, active);
    await new Promise((resolve) => setTimeout(resolve, 15));
    active -= 1;
    return undefined;
  };
  assert.equal((await r.run({ ...authoring, concurrency: 2 })).status, 'completed');
  assert.equal(r.authors().length, 6);
  assert.equal(most, 2);
});

test('packets: a job that answers outside the run is waited for by its own id', async (t) => {
  const r = rig(t, threeCases(), { automation: ONE_EACH });
  r.answers.any = (req) => (isAuthor(req) && caseOfJob(req) === 'jobs-002' ? { status: 'pending_external', externalRequestPath: 'requests/1.json' } : undefined);
  const waiting = await r.run(authoring);
  assert.equal(waiting.status, 'pending_external');
  assert.deepEqual(waiting.pendingExternalJobs, r.authors().filter((req) => caseOfJob(req) === 'jobs-002').map((req) => req.jobId));
  assert.equal(r.authors().length, 3, 'the other packets are written meanwhile');
  r.answers.any = undefined;
  assert.equal((await r.run(authoring)).status, 'completed');
  assert.deepEqual(r.authors().map(caseOfJob), ['jobs-001', 'jobs-002', 'jobs-003', 'jobs-002']);
});

// ================================================================ 3. the barrier and clusters

/** Runs and model calls in the order they happened. */
function traced(r: Rig): string[] {
  const events: string[] = [];
  r.answers.any = (req) => {
    if (isAuthor(req)) events.push(`author ${caseOfJob(req)}`);
    if (isFix(req)) events.push(`fix ${caseOfJob(req)}`);
    return undefined;
  };
  r.options = { packetSpecRunner: (request) => { events.push(`run ${request.caseId}`); return runIn(() => r.world)(request); } };
  return events;
}

test('barrier: no draft is fixed before every packet of the area is checked', async (t) => {
  const r = rig(t, threeCases(), { automation: ONE_EACH });
  const events = traced(r);
  r.answers.author = (testCase) => specOf(testCase, { button: testCase.id === 'jobs-002' ? 'New job' : `Add ${testCase.id === 'jobs-001' ? 'one' : 'three'}` });
  r.answers.fix = (testCase) => ({ result: 'patched', spec_source: specOf(testCase) });
  assert.equal((await r.run({ ...authoring, concurrency: 3 })).status, 'completed');
  assert.deepEqual(events.slice(0, 7), ['author jobs-001', 'author jobs-002', 'author jobs-003', 'run jobs-001', 'run jobs-002', 'run jobs-002', 'run jobs-003']);
  assert.deepEqual(events.slice(7).filter((event) => event.startsWith('fix')), ['fix jobs-001', 'fix jobs-003']);
  assert.ok(Object.values(statesOf(r.manifest('web', 'jobs'))).every((state) => state === 'verified'));
});

test('clusters: three cases at one missing element each get their fix, the finding is recorded, and a case with another cause is fixed', async (t) => {
  const r = rig(t, { jobs: [1, 2, 3, 4].map((n) => caseOf(`jobs-00${n}`)) }, { automation: { max_cases_per_packet: 2 } });
  r.answers.author = (testCase) => specOf(testCase, { button: testCase.id === 'jobs-004' ? 'Other name' : 'Create job' });
  let round = 0;
  r.answers.fix = (testCase) => ({ result: 'patched', spec_source: specOf(testCase, testCase.id === 'jobs-004' ? {} : { button: `Create job ${round += 1}` }) });
  const outcome = await r.run(authoring);
  assert.equal(outcome.status, 'completed', outcome.message);
  assert.deepEqual([...new Set(r.fixes().map(caseOfJob))].toSorted(), ['jobs-001', 'jobs-002', 'jobs-003', 'jobs-004']);
  const manifest = r.manifest('web', 'jobs');
  assert.deepEqual(statesOf(manifest), { 'jobs-001': 'unverified', 'jobs-002': 'unverified', 'jobs-003': 'unverified', 'jobs-004': 'verified' });
  assert.deepEqual(manifest.drift_findings, [{
    actor: 'guest', route: '/jobs', role: 'button', designed: 'Create job',
    observed: "3 cases fail at this locator: getByRole('button', { name: 'Create job' })", case_ids: ['jobs-001', 'jobs-002', 'jobs-003'],
  }]);
  assert.match(r.entry('jobs-001')!.unverified_reason!, /no accepted run after \d round\(s\) of the draft fix/);
  assert.notEqual(r.entry('jobs-001')!.draft_fix_rounds, 0, 'nobody gives up on a draft before its first fix');
  assert.match(renderRunReportMarkdown(buildRunReport(r.ws)), /## Differences between the design and the pages: 1\n[\s\S]*\| \/jobs \| guest \| button \| Create job \|/);

  // The same for an accepted build does not ask a model again.
  const calls = r.calls.length;
  await r.run(authoring);
  assert.equal(r.calls.length, calls);
});

test('clusters: a failure that may be the fault of the application stays a failure inside a cluster', async (t) => {
  const r = rig(t, { jobs: [1, 2, 3].map((n) => caseOf(`jobs-00${n}`)) });
  r.world.text = 'Nothing';
  assert.equal((await r.run(authoring)).status, 'completed');
  assert.equal(r.fixes().length, 0);
  assert.deepEqual(new Set(Object.values(statesOf(r.manifest('web', 'jobs')))), new Set(['failed']));
  assert.equal(r.manifest('web', 'jobs').drift_findings!.length, 1);
});

// ================================================================ 4. the draft fix

/** A strict mode violation: the page has two buttons of that name, and only a scope tells them apart. */
const twoButtons: PacketSpecRunner = async ({ workspaceDir, caseId }) =>
  specSource(workspaceDir, caseId).includes("getByRole('main')") ? passed(caseId)
    : failedWith(caseId, "Error: locator.click: Error: strict mode violation: getByRole('button', { name: 'New job' }) resolved to 2 elements:\n    1) <button>New job</button> aka getByRole('main').getByRole('button', { name: 'New job' })\n");

test('draft fix: an error of the application goes to triage without a fix, and the evidence says what Stage 5 saw', async (t) => {
  const r = rig(t, { jobs: [caseOf('jobs-001'), caseOf('jobs-002')] });
  r.world.text = 'Nothing';
  r.answers.author = (testCase) => specOf(testCase, { expected: testCase.id === 'jobs-001' ? 'Job 1' : 'Nothing' });
  const outcome = await r.run();
  assert.equal(r.fixes().length, 0);
  assert.deepEqual(statesOf(r.manifest('web', 'jobs')), { 'jobs-001': 'failed', 'jobs-002': 'verified' });
  assert.deepEqual(outcome.state.executionSummary!.failingCases, ['jobs-001'], 'Stage 6 runs it, so it reaches triage');
  assert.equal(outcome.status, 'awaiting_decision', outcome.message);
  assert.ok(r.calls.some((req) => req.role.id === 'triage-drafter'));
  const evidence = JSON.parse(fs.readFileSync(path.join(r.control, 'stage5-evidence', 'jobs-001.json'), 'utf8')) as { verdict: { class: string }; untrusted: boolean };
  assert.deepEqual([evidence.verdict.class, evidence.untrusted], ['app-suspect', true]);
  assert.equal(r.read(r.specPath('jobs-001')), specOf(r.areas[0].cases[0], { expected: 'Job 1' }));
});

test('draft fix: a narrower locator passes the guard, runs twice and is accepted', async (t) => {
  const r = rig(t, { jobs: [caseOf('jobs-001')] });
  r.options = { packetSpecRunner: (request) => { r.runs.push(request.caseId); return twoButtons(request); } };
  const fixed = specOf(r.areas[0].cases[0], { scope: ".getByRole('main')" });
  r.answers.fix = () => ({ result: 'patched', spec_source: fixed });
  assert.equal((await r.run(authoring)).status, 'completed');
  assert.deepEqual(r.runs, ['jobs-001', 'jobs-001', 'jobs-001'], 'one failure, then two passes');
  const entry = r.entry('jobs-001')!;
  assert.deepEqual([entry.status, entry.accepted_once, entry.draft_fix_rounds, entry.spec_sha256], ['verified-shared', true, 1, sha256(fixed)]);
  assert.equal(r.read(r.specPath('jobs-001')), fixed);
  assert.deepEqual(entry.evidence_refs, [r.fixes()[0].jobId]);
});

test('draft fix: a changed expectation is refused, the file goes back, and the next round hears why', async (t) => {
  const r = rig(t, { jobs: [caseOf('jobs-001')] });
  r.options = { packetSpecRunner: twoButtons };
  const [testCase] = r.areas[0].cases;
  const draft = specOf(testCase);
  const seen: string[] = [];
  r.answers.fix = (_case, req, before) => {
    seen.push(before);
    const bent = specOf(testCase, { scope: ".getByRole('main')", expected: 'Nothing' });
    // The model also writes the file itself, which it was told not to do.
    fs.writeFileSync(path.join(r.ws, r.specPath('jobs-001')), bent);
    return { result: 'patched', spec_source: req.jobId.includes('-r1:') ? bent : specOf(testCase, { scope: ".getByRole('main')" }) };
  };
  assert.equal((await r.run(authoring)).status, 'completed');
  assert.deepEqual(seen, [draft, draft], 'round 2 starts from the text before round 1');
  const [first, second] = r.fixes();
  const refusal = /the expected value or the options of the matcher changed/;
  assert.doesNotMatch(first.prompt, refusal);
  assert.match(second.prompt, refusal);
  assert.deepEqual([r.entry('jobs-001')!.status, r.entry('jobs-001')!.draft_fix_rounds], ['verified-shared', 2]);
});

test('draft fix: a finding undoes every edit and goes to triage as something no check confirms', async (t) => {
  const r = rig(t, { jobs: [caseOf('jobs-001'), caseOf('jobs-002')] });
  r.answers.author = (testCase) => specOf(testCase, { button: testCase.id === 'jobs-001' ? 'Create' : 'New job' });
  r.answers.fix = (testCase) => {
    fs.writeFileSync(path.join(r.ws, r.specPath(testCase.id)), 'edited');
    return { result: 'finding', finding: 'The page has no button to create a job.' };
  };
  const outcome = await r.run();
  assert.equal(outcome.status, 'awaiting_decision', outcome.message);
  assert.equal(r.fixes().length, 1);
  assert.equal(r.read(r.specPath('jobs-001')), specOf(r.areas[0].cases[0], { button: 'Create' }));
  assert.deepEqual([r.entry('jobs-001')!.status, r.entry('jobs-001')!.accepted_once], ['failed', false]);
  assert.deepEqual(statesOf(r.manifest('web', 'jobs')), { 'jobs-001': 'failed', 'jobs-002': 'verified' });
  const packet = JSON.parse(r.read('work/evidence/jobs-001.json')) as { stage5_notes?: unknown };
  assert.deepEqual(packet.stage5_notes, { untrusted: true, draft_fix_finding: 'The page has no button to create a job.' });

  // The answer holds for this draft and this build, also when the area is done again.
  fs.writeFileSync(path.join(r.ws, 'work', 'automation', 'web-jobs.json'), '{}');
  const runs = r.runs.length;
  await r.run(authoring);
  assert.ok(r.runs.length > runs, 'the failing case ran again');
  assert.equal(r.fixes().length, 1);
  assert.deepEqual([r.entry('jobs-001')!.status, r.entry('jobs-001')!.draft_fix_rounds], ['failed', 1]);
  assert.match(r.entry('jobs-001')!.evidence_refs.join('\n'), /which no check confirms: The page has no button to create a job/);
  await r.run({ ...authoring, appBuild: 'build-b' });
  assert.equal(r.fixes().length, 2, 'a new build is a new question');
});

/** Two rounds of the draft fix. The first one gives a patch that every guard allows and that still finds no button. */
function twoRounds(t: Cleanup, second: 'finding' | 'app-suspect'): { r: Rig; draft: string; halfway: string } {
  const r = rig(t, { jobs: [caseOf('jobs-001'), caseOf('jobs-002')] });
  const [testCase] = r.areas[0].cases;
  const draft = specOf(testCase, { button: 'Create' });
  const halfway = specOf(testCase, { button: 'Create one' });
  r.answers.author = (entry) => (entry.id === 'jobs-001' ? draft : specOf(entry));
  r.answers.fix = (_case, req) => (req.jobId.includes('-r1:') ? { result: 'patched', spec_source: halfway }
    : second === 'finding' ? { result: 'finding', finding: 'The page has no button to create a job.' } : { result: 'patched', spec_source: specOf(testCase, { button: 'New job' }) });
  // Only the fixed draft reaches the list, and the list is wrong.
  if (second === 'app-suspect') r.answers.author = (entry) => (entry.id === 'jobs-001' ? draft : specOf(entry, { expected: 'Nothing' }));
  if (second === 'app-suspect') r.world.text = 'Nothing';
  return { r, draft, halfway };
}

for (const second of ['finding', 'app-suspect'] as const) {
  test(`draft fix: a second round that ends with ${second} leaves the draft of the author, not the patch of the first round`, async (t) => {
    const { r, draft } = twoRounds(t, second);
    const text = second === 'finding' ? /^The page has no button to create a job\.$/ : /^with a fixed draft the run failed in the application: /;
    const outcome = await r.run();
    assert.equal(outcome.status, 'awaiting_decision', outcome.message);
    assert.equal(r.fixes().length, 2);
    const holds = (what: string): void => {
      assert.equal(r.read(r.specPath('jobs-001')), draft, what);
      const entry = r.entry('jobs-001')!;
      assert.deepEqual([entry.status, entry.accepted_once, entry.draft_fix_rounds, entry.spec_sha256], ['failed', false, 2, sha256(draft)], what);
      assert.match(entry.evidence_refs.find((ref) => ref.startsWith('finding of the draft fix'))!.split('no check confirms: ')[1], text, what);
      const evidence = JSON.parse(fs.readFileSync(path.join(r.control, 'stage5-evidence', 'jobs-001.json'), 'utf8')) as { spec_sha256: string; verdict: { class: string } };
      assert.deepEqual([evidence.spec_sha256, evidence.verdict.class], [sha256(draft), 'script'], `${what}: the evidence is about the text that stays`);
      const record = loadDraft(r.control, 'jobs-001')!;
      assert.deepEqual([record.source, record.pending, record.advanced, record.finding!.spec_sha256], [draft, null, false, sha256(draft)], what);
      assert.deepEqual(statesOf(r.manifest('web', 'jobs')), { 'jobs-001': 'failed', 'jobs-002': 'verified' }, what);
    };
    holds('after the run');
    const packet = JSON.parse(r.read('work/evidence/jobs-001.json')) as { stage5_notes: { draft_fix_finding: string } };
    assert.match(packet.stage5_notes.draft_fix_finding, text, 'triage hears what the fix found out');

    // The question is answered for the draft that stays, so a later look at the area asks nobody.
    fs.writeFileSync(path.join(r.ws, 'work', 'automation', 'web-jobs.json'), '{}');
    assert.equal((await r.run(authoring)).status, 'completed');
    assert.equal(r.fixes().length, 2);
    holds('after another look');
  });
}

test('draft fix: a chain of fixes that a pause left open is taken back too, whoever ends it', async (t) => {
  for (const end of ['finding', 'application', 'cluster'] as const) {
    const { r, draft, halfway } = twoRounds(t, 'finding');
    let pause = true;
    r.answers.any = (req) => (pause && req.jobId.includes('-draftfix-r2:') ? { status: 'rate_limited', error: 'slow down' } : undefined);
    assert.equal((await r.run(authoring)).status, 'paused_rate_limit', end);
    assert.equal(r.read(r.specPath('jobs-001')), halfway, 'the second round goes on from here');
    pause = false;
    // The next run checks the patch of round 1 again, and nobody has checked the draft of the author in it.
    if (end === 'application') Object.assign(r.world, { buttons: ['New job', 'Create one'], text: 'Nothing' });
    if (end === 'cluster') {
      r.profile.automation.max_draft_fix_rounds = 1;
      Object.assign(r.world, { buttons: [] });
    }
    assert.equal((await r.run(authoring)).status, 'completed', end);
    assert.equal(r.read(r.specPath('jobs-001')), draft, end);
    const entry = r.entry('jobs-001')!;
    assert.deepEqual([entry.status, entry.spec_sha256, entry.accepted_once], [end === 'cluster' ? 'unverified' : 'failed', sha256(draft), false], end);
    if (end !== 'cluster') assert.deepEqual([entry.run_ids, r.fixes().length], [[], end === 'finding' ? 3 : 2], `${end}: no run of this one was about the text that stays`);
    assert.equal(loadDraft(r.control, 'jobs-001')!.pending, null, end);
  }
});

test('draft fix: used-up rounds restore the draft and leave the case unverified: not run, not published, never green', async (t) => {
  const r = rig(t, { jobs: [caseOf('jobs-001'), caseOf('jobs-002')] });
  const [first] = r.areas[0].cases;
  const draft = specOf(first, { button: 'Create' });
  r.answers.author = (testCase) => (testCase.id === 'jobs-001' ? draft : specOf(testCase));
  let round = 0;
  r.answers.fix = () => ({ result: 'patched', spec_source: specOf(first, { button: `Create ${(round += 1) === 1 ? 'one' : 'two'}` }) });
  const outcome = await r.run();
  assert.equal(outcome.status, 'completed', outcome.message);
  assert.equal(r.fixes().length, 2);
  assert.equal(r.read(r.specPath('jobs-001')), draft, 'no half accepted fix stays');
  const entry = r.entry('jobs-001')!;
  assert.deepEqual([entry.status, entry.draft_fix_rounds, entry.spec_sha256, entry.run_ids], ['unverified', 2, sha256(draft), []]);
  assert.match(entry.unverified_reason!, /no accepted run after 2 round\(s\) of the draft fix: click found no control/);
  const held = r.manifest('web', 'jobs').specs.find((spec) => spec.case_id === 'jobs-001')!;
  assert.deepEqual([held.state, held.unverified_reason], ['unverified', entry.unverified_reason]);

  assert.deepEqual(r.suites.map((suite) => suite?.caseIds), [['jobs-002']]);
  assert.deepEqual(outcome.state.executionSummary!.unverifiedCases, ['jobs-001']);
  for (const policy of DECISION_BLOCKING_POLICIES) assert.equal(resolvePipelineExitCode(outcome, { workspaceDir: r.ws, policy }).code, EXIT_CODES.FAILURE, policy);
  const plan = planSpecPublication(r.ws, { targetRepo: tempDir(t), noGit: true, dryRun: true });
  assert.deepEqual(plan.specs.flatMap((spec) => spec.caseIds), ['jobs-002']);

  // Nothing changed, so another run does not try its luck. One more allowed round does.
  const seen = [r.calls.length, r.runs.length];
  await r.run(authoring);
  assert.deepEqual([r.calls.length, r.runs.length], seen);
  r.profile.automation.max_draft_fix_rounds = 3;
  r.answers.fix = () => ({ result: 'patched', spec_source: specOf(first) });
  assert.equal((await r.run(authoring)).status, 'completed');
  assert.equal(r.fixes().length, 3);
  assert.equal(r.authors().length, 1);
  assert.equal(r.entry('jobs-001')!.status, 'verified-shared');
});

test('draft fix: one round more when the failure moved to a later step, and none when the fix is turned off', async (t) => {
  const twoSteps = (id: string): TestCase => caseOf(id, {
    steps: [1, 2].map((step) => ({ kind: 'check', action: `press button ${step} on /jobs`, expected: 'the list shows the job', sources: ['PRD P1'], route: '/jobs', items: [{ id: `${id}.${step}.a`, kind: 'expectation', text: 'the list shows the job', source: 'PRD P1' }] })) as CaseStep[],
  });
  const source = (testCase: TestCase, one: string, two: string): string => specOf(testCase, { button: one, more: [
    `  await page.getByRole('button', { name: '${two}' }).click();`, `  await expect(page.getByRole('listitem'), '${testCase.id}.2.a').toHaveText('Job 1');`,
  ] });
  const world: PacketSpecRunner = async ({ workspaceDir, caseId }) => {
    const text = specSource(workspaceDir, caseId);
    const missing = [...text.matchAll(/name: '([^']*)'/g)].map((match) => match[1]).find((name) => !['First', 'Second'].includes(name));
    if (missing === undefined) return passed(caseId);
    const line = text.split('\n').findIndex((entry) => entry.includes(`'${missing}'`)) + 1;
    return { ...failedWith(caseId, noControl(missing)), errors: [{ message: noControl(missing), line }] };
  };
  const fixesOf = async (rounds: number): Promise<Rig> => {
    const r = rig(t, { jobs: [twoSteps('jobs-001')] }, { automation: { max_draft_fix_rounds: rounds } });
    const [testCase] = r.areas[0].cases;
    r.options = { packetSpecRunner: world };
    r.answers.author = () => source(testCase, 'One', 'Two');
    // Round 1 repairs the first step, round 2 the second one.
    r.answers.fix = (_case, req) => ({ result: 'patched', spec_source: source(testCase, 'First', req.jobId.includes('-r1:') ? 'Two' : 'Second') });
    assert.equal((await r.run(authoring)).status, 'completed');
    return r;
  };
  const moved = await fixesOf(1);
  assert.deepEqual([moved.fixes().length, moved.entry('jobs-001')!.status, moved.entry('jobs-001')!.draft_fix_rounds], [2, 'verified-shared', 2]);
  const off = await fixesOf(0);
  assert.deepEqual([off.fixes().length, off.entry('jobs-001')!.status], [0, 'unverified']);
  assert.match(off.entry('jobs-001')!.unverified_reason!, /the draft fix is turned off/);
});

test('draft fix: a spec that was accepted once is never opened again, whatever build fails it', async (t) => {
  const r = rig(t, { jobs: [caseOf('jobs-001'), caseOf('jobs-002')] });
  assert.equal((await r.run(authoring)).status, 'completed');
  const source = r.read(r.specPath('jobs-001'));
  const runs = r.runs.length;

  // Build B renames the button. For a draft that would be a script error.
  r.world.buttons = ['Create job'];
  const outcome = await r.run({ ...authoring, appBuild: 'build-b' });
  assert.equal(outcome.status, 'completed', outcome.message);
  assert.deepEqual(r.runs.slice(runs), ['jobs-001', 'jobs-002'], 'a new build is checked again');
  assert.deepEqual([r.fixes().length, r.authors().length], [0, 1]);
  assert.deepEqual(statesOf(r.manifest('web', 'jobs')), { 'jobs-001': 'failed', 'jobs-002': 'failed' });
  assert.deepEqual(['jobs-001', 'jobs-002'].map((id) => [r.entry(id)!.status, r.entry(id)!.accepted_once]), [['failed', true], ['failed', true]]);
  assert.equal(r.read(r.specPath('jobs-001')), source);

  // Build C has it again.
  r.world.buttons = ['New job'];
  assert.equal((await r.run({ ...authoring, appBuild: 'build-c' })).status, 'completed');
  assert.deepEqual([r.fixes().length, r.authors().length, r.entry('jobs-001')!.status], [0, 1, 'verified-shared']);
});

test('author: a packet that never answers leaves its cases unverified and the others alone; a refused draft goes to the fix', async (t) => {
  const r = rig(t, { jobs: [caseOf('jobs-001'), caseOf('jobs-002'), caseOf('jobs-003'), caseOf('jobs-004')] }, { automation: ONE_EACH });
  r.answers.author = (testCase) => (testCase.id === 'jobs-002' ? specOf(testCase, { more: ['  await page.waitForTimeout(500);'] }) : testCase.id === 'jobs-004' ? null : specOf(testCase));
  r.answers.any = (req) => (isAuthor(req) && caseOfJob(req) === 'jobs-001' ? { parsed: { packet_id: 'another', specs: [] } } : undefined);
  r.answers.fix = (testCase) => ({ result: 'patched', spec_source: specOf(testCase) });
  const outcome = await r.run(authoring);
  assert.equal(outcome.status, 'completed', outcome.message);
  assert.deepEqual(r.authors().map(caseOfJob), ['jobs-001', 'jobs-001', 'jobs-002', 'jobs-002', 'jobs-003', 'jobs-004'], 'max_packet_attempts is 2');
  const manifest = r.manifest('web', 'jobs');
  assert.deepEqual(statesOf(manifest), { 'jobs-001': 'unverified', 'jobs-002': 'verified', 'jobs-003': 'verified', 'jobs-004': 'not-automated' });
  assert.match(r.entry('jobs-001')!.unverified_reason!, /the author gave no usable answer in 2 attempt\(s\): .*packet_id must be/);
  assert.equal(manifest.specs[3].missing_need, 'a printer that the test can read');
  assert.deepEqual(r.runs, ['jobs-003', 'jobs-003', 'jobs-002', 'jobs-002'], 'a spec that a static check refuses reaches the application only after its fix');
  assert.match(r.fixes()[0].prompt, /waitForTimeout/);

  const calls = r.calls.length;
  await r.run(authoring);
  assert.equal(r.calls.length, calls);
});

test('author: a case that has to run to settle its testability is unverified when nobody automates it, and not left out', async (t) => {
  const steps = caseOf('jobs-001').steps;
  const waiting = caseOf('jobs-001', { steps: [...steps, { ...steps[0], action: 'read the banner', expected: 'the banner is shown', ui_testids: ['saved-banner'], items: [{ id: 'jobs-001.2.a', kind: 'expectation', text: 'the banner is shown', source: 'PRD P1' }] }] });
  const r = rig(t, { jobs: [waiting, caseOf('jobs-002')] }, { profile: (raw) => { raw.locators.testids = ['job-title']; } });
  r.answers.author = (testCase) => (testCase.id === 'jobs-001' ? null : specOf(testCase));
  r.answers.any = (req) => (req.role.id !== 'testability-judge' ? undefined : { parsed: { decisions: [{
    test_id: 'saved-banner', screen: 'Jobs', route: '/jobs', blocks_cases: ['jobs-001'], verdict: 'needs-flow-verification', page_text_evidence: 'Jobs', reason: 'The banner may appear after the first step.',
  }] } });
  const outcome = await r.run({ ...authoring, pageTextCollector: async () => ({ 'saved-banner': 'Jobs' }) });
  assert.equal(outcome.status, 'completed', outcome.message);
  assert.deepEqual(statesOf(r.manifest('web', 'jobs')), { 'jobs-001': 'unverified', 'jobs-002': 'verified' });
  assert.match(r.entry('jobs-001')!.unverified_reason!, /has to run to settle its testability, but its author names a missing capability: a printer/);
});

// ================================================================ 5. what a packet job may read, write and call

test('confinement: an author and a fixer reach their own files only, in every scope the jail and the broker take from the role', async (t) => {
  const r = rig(t, { jobs: [caseOf('jobs-001'), caseOf('jobs-002'), apiCase('jobs-003')] }, { automation: ONE_EACH });
  r.answers.author = (testCase) => specOf(testCase, { button: testCase.id === 'jobs-001' ? 'Create' : 'New job' });
  r.answers.fix = (testCase) => ({ result: 'patched', spec_source: specOf(testCase) });
  assert.equal((await r.run(authoring)).status, 'completed');
  const jobs = [...r.authors(), ...r.fixes()];
  assert.equal(jobs.length, 4);
  for (const req of jobs) {
    const own = r.specPath(caseOfJob(req.jobId.endsWith('jobs-001') && isFix(req) ? { jobId: 'x:jobs-001' } as JobRequest : req));
    assert.deepEqual(req.role.writes, [own, req.outputPath], req.jobId);
    assert.deepEqual(req.role.mcp_tools, ['spec_lint'], 'no spec_run and no aria_snapshot');
    assert.match(req.outputPath, /^work\/stage5\/(?:packets|draft-fix)\//);
    assert.equal(req.role.id, req.jobId.startsWith('automation-api') ? 'automation-api' : 'automation-web', 'no tenth role');
    assert.ok(!req.contextFiles.some((file) => file.startsWith('work/')), req.contextFiles.join());
    assert.ok(!req.prompt.includes('work/cases/'), 'the prompt sends nobody to the case file');

    const writes = resolveShardWriteScope(r.ws, req.role, { area: 'jobs' });
    assert.deepEqual(writes.writeSubpaths, []);
    assert.deepEqual(writes.writeLiterals.map((file) => path.relative(r.ws, file)).sort(), [own, req.outputPath].sort());
    const reads = resolveShardReadScope(r.ws, req.role, { area: 'jobs' });
    const readable = [...reads.readLiterals, ...reads.readSubpaths].map((file) => path.relative(r.ws, file));
    assert.ok(readable.includes('e2e/web/support.ts') && readable.includes(own));
    assert.ok(!readable.some((file) => file.startsWith('work/cases') || file === 'work' || file === '' || file === 'e2e/web' || (file.endsWith('.spec.ts') && file !== own)), readable.join());
    const { permission } = buildOpenCodePermissions(req.role, 'jobs') as { permission: Record<'read' | 'edit', Record<string, string>> };
    assert.deepEqual(Object.entries(permission.edit).filter(([, rule]) => rule === 'allow').map(([file]) => file).sort(), [own, req.outputPath].sort());
    assert.ok(!Object.entries(permission.read).some(([file, rule]) => rule === 'allow' && (file.startsWith('work/cases') || file.startsWith('e2e/web/**'))));
  }
  // Area mode reads the file; the role of the manifest did not change.
  assert.ok(r.state().jobs['automation-web:jobs'].sourceContextFiles!.includes('work/cases/jobs.json'));
});

test('confinement: the kernel refuses the case file, a foreign spec and the helper to a packet job', async (t) => {
  if (process.platform !== 'darwin') return t.skip('Seatbelt is only available on macOS; jail-contract.test.ts covers the literal writes of the other backends');
  assert.ok(isSandboxExecAvailable());
  const r = rig(t, { jobs: [caseOf('jobs-001'), caseOf('jobs-002')] }, { automation: ONE_EACH });
  assert.equal((await r.run(authoring)).status, 'completed');
  const [req] = r.authors();
  const base = tempDir(t, 'track-b2-jail-');
  const home = prepareIsolatedOpenCodeHome({ controlDir: r.control, jobId: 'b2-jail', attempt: 1, sourceDbPath: path.join(base, 'missing.db') });
  t.after(() => cleanupIsolatedOpenCodeHome(home));
  const reads = resolveShardReadScope(r.ws, req.role, { area: 'jobs' });
  const writes = resolveShardWriteScope(r.ws, req.role, { area: 'jobs' });
  const profile = path.join(base, 'profile.sb');
  fs.writeFileSync(profile, buildOpenCodeSandboxProfile({
    workspaceDir: r.ws, controlDir: r.control, jobTmpDir: base, opencodeHomeDir: home.rootDir, allowNodeModulesAndPlaywright: false,
    workspaceReadSubpaths: reads.readSubpaths, workspaceReadLiterals: reads.readLiterals, workspaceWriteSubpaths: writes.writeSubpaths, workspaceWriteLiterals: writes.writeLiterals,
  }));
  const jailed = (...command: string[]): boolean => spawnSync(SANDBOX_EXEC_BIN, ['-f', profile, ...command], { cwd: r.ws, encoding: 'utf8' }).status === 0;
  const at = (relative: string): string => path.join(r.ws, relative);
  const own = r.specPath('jobs-001');
  const foreign = r.specPath('jobs-002');
  assert.deepEqual([own, 'e2e/web/support.ts', foreign, 'work/cases/jobs.json', 'work/automation/web-jobs.json'].map((file) => jailed('/bin/cat', at(file))), [true, true, false, false, false]);
  const before = [foreign, 'e2e/web/support.ts'].map((file) => r.read(file));
  const write = (relative: string): boolean => jailed('/bin/sh', '-c', `echo x >> '${at(relative)}'`);
  assert.deepEqual([own, req.outputPath, foreign, 'e2e/web/support.ts', 'e2e/web/new.spec.ts', 'work/cases/jobs.json', 'work/automation/web-jobs.json'].map(write), [true, true, false, false, false, false, false]);
  assert.deepEqual([foreign, 'e2e/web/support.ts'].map((file) => r.read(file)), before);
});

test('confinement: on Linux the jail mounts the own files of a packet job for writing and nothing of the cases', async (t) => {
  const r = rig(t, { jobs: [caseOf('jobs-001'), caseOf('jobs-002')] }, { automation: ONE_EACH });
  assert.equal((await r.run(authoring)).status, 'completed');
  const [req] = r.authors();
  const jobTmpDir = tempDir(t, 'track-b2-bwrap-');
  const args = buildBwrapArgs({
    kind: 'agent', workspaceDir: r.ws, controlDir: r.control, jobTmpDir, networkMode: 'none',
    ...resolveShardReadScope(r.ws, req.role, { area: 'jobs' }), ...resolveShardWriteScope(r.ws, req.role, { area: 'jobs' }),
  }, process.execPath, ['-e', '0']);
  const mounted = (flag: string): string[] => args.flatMap((arg, index) => (arg === flag && args[index + 2].startsWith(`${r.ws}${path.sep}`) ? [path.relative(r.ws, args[index + 2])] : []));
  assert.deepEqual(mounted('--bind').sort(), [r.specPath('jobs-001'), req.outputPath].sort());
  assert.ok(mounted('--ro-bind').includes('e2e/web/support.ts'));
  assert.ok(!mounted('--ro-bind').some((file) => file.startsWith('work') || file === 'e2e' || file === 'e2e/web' || file.endsWith('.spec.ts')), mounted('--ro-bind').join());
});

test('confinement: the broker answers spec_lint of a packet job and refuses spec_run and aria_snapshot', async (t) => {
  const r = rig(t, { jobs: [caseOf('jobs-001')] });
  assert.equal((await r.run(authoring)).status, 'completed');
  const { role, jobId } = r.authors()[0];
  const broker = createBrokerServer({ jobTmpRoot: tempDir(t) });
  const { port } = await broker.listen();
  t.after(() => broker.close());
  const token = broker.registerJobToken({ jobId, role: role.id, area: 'jobs', allowedTools: role.mcp_tools, workspaceDir: r.ws, controlDir: r.control, specCases: r.authors()[0].specCases });
  const ask = (name: string, args: object): Promise<Response> => fetch(['http:', '', `127.0.0.1:${port}/`].join('/'), {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const lint = await ask('spec_lint', { files: [r.specPath('jobs-001'), 'e2e/web/jobs-002-list.spec.ts'] });
  assert.equal(lint.status, 200);
  const { results } = ((await lint.json()) as { result: { structuredContent: { results: LintResult[] } } }).result.structuredContent;
  assert.deepEqual(results.map((entry) => [entry.ok, entry.problems.map((problem) => problem.rule)]), [[true, []], [false, ['job-scope']]]);
  assert.equal((await ask('spec_run', { flows: ['jobs-001'], repeat: 1 })).status, 403);
  assert.equal((await ask('spec_list', {})).status, 403);
  assert.equal((await ask('aria_snapshot', { as: 'guest', route: '/jobs' })).status, 403);
});

type LintResult = { file: string; ok: boolean; problems: Array<{ line: number; rule: string; message: string }> };
const lintOf = (job: BrokerJob, ...files: string[]): LintResult[] => (runSpecLint(job, files) as { results: LintResult[] }).results;

test('confinement: spec_lint of a packet job and of a draft fix knows their own specs and cases, and tells nothing about others', async (t) => {
  const secret = { stimulus_contract: { kind: 'state-change', stimulus_marker: 'marker-of-another-case', stimulus_action: 'The dispatcher creates a job', outcome_item_ids: ['jobs-002.1.a'], discriminating_data: 'A new instance has no job, so the last one is the job of the test' } } as CaseOptions;
  const r = rig(t, { jobs: [caseOf('jobs-001'), caseOf('jobs-002', secret)] }, { automation: ONE_EACH });
  r.answers.author = (testCase) => specOf(testCase, { button: testCase.id === 'jobs-001' ? 'Create' : 'New job' });
  r.answers.fix = (testCase) => ({ result: 'patched', spec_source: specOf(testCase) });
  await r.run(authoring);
  const own = r.specPath('jobs-001');
  const foreign = r.specPath('jobs-002');
  const [author, fix] = [r.authors()[0], r.fixes()[0]];
  const saved = r.read(own);
  for (const req of [author, fix]) {
    fs.writeFileSync(path.join(r.ws, own), saved);
    assert.deepEqual(req.specCases, { [own]: r.areas[0].cases[0] }, req.jobId);
    const areaJob: BrokerJob = { jobId: req.jobId, role: req.role.id, area: 'jobs', allowedTools: req.role.mcp_tools, workspaceDir: r.ws, controlDir: r.control, outputPath: req.outputPath };
    const job: BrokerJob = { ...areaJob, specCases: req.specCases };
    assert.deepEqual(lintOf(job, own), [{ file: own, ok: true, problems: [] }]);

    // A spec of somebody else is refused before anybody looks at the disk: a file that does not exist gets the same answer.
    const [there, missing, helper] = lintOf(job, foreign, 'e2e/web/jobs-999-none.spec.ts', 'e2e/web/../web/jobs-002.spec.ts');
    assert.deepEqual(there.problems, [{ line: 1, rule: 'job-scope', message: `this job writes and checks only ${own}` }]);
    assert.deepEqual([missing.problems, helper.problems], [there.problems, there.problems]);

    // Its own file under the name of another case: the answer names neither the items nor the contract of that case.
    fs.writeFileSync(path.join(r.ws, own), specOf(r.areas[0].cases[0], { header: 'jobs-002' }));
    const renamed = lintOf(job, own);
    assert.deepEqual(renamed, [{ file: own, ok: false, problems: [{ line: 1, rule: 'job-scope', message: 'the first line must be "// case: jobs-001", the case of this file' }] }]);
    assert.doesNotMatch(JSON.stringify(renamed), /jobs-002|marker-of-another-case/);
    // A job of `area` mode owns the whole area, and hears everything as before.
    assert.match(JSON.stringify(lintOf(areaJob, own)), /missing expect assertion for jobs-002\.1\.a/);

    // The linter follows imports and quotes from them, so a spec is no way to read another one.
    const importing = specOf(r.areas[0].cases[0]).replace("import { open } from './support.ts';", `import { open } from './support.ts';\nimport './${path.basename(foreign)}';`);
    fs.writeFileSync(path.join(r.ws, own), importing);
    assert.deepEqual(lintOf(job, own)[0].problems.map((problem) => problem.rule), ['job-scope']);

    // The case comes from the memory of the broker. The case file may say something else or be gone.
    fs.writeFileSync(path.join(r.ws, own), saved);
    const caseFile = path.join(r.ws, 'work', 'cases', 'jobs.json');
    const cases = fs.readFileSync(caseFile, 'utf8');
    fs.writeFileSync(caseFile, cases.replaceAll('jobs-001.1.a', 'jobs-001.9.z'));
    assert.equal(lintOf(job, own)[0].ok, true);
    assert.equal(lintOf(areaJob, own)[0].ok, false);
    fs.rmSync(caseFile);
    assert.equal(lintOf(job, own)[0].ok, true);
    fs.writeFileSync(caseFile, cases);
  }
});

test('confinement: both adapters hand the pinned cases of a job to its broker, and nothing for a job without them', async (t) => {
  const r = rig(t, { jobs: [caseOf('jobs-001')] });
  await r.run(authoring);
  const [req] = r.authors();
  const registered: BrokerJob[] = [];
  const broker = {
    listen: async () => ({ host: '127.0.0.1', port: 1 }), revokeJobToken: () => {}, close: async () => {},
    registerJobToken: (job: BrokerJob): string => {
      registered.push(job);
      throw new Error('far enough');
    },
  } as never;
  const native = { ...req, provider: 'local', providerConfig: { alias: 'local', driver: 'openai-compatible', base_url: ['http:', '', '127.0.0.1:9', 'v1'].join('/') } } as JobRequest;
  for (const [what, run] of [['opencode', (job: JobRequest) => new OpenCodeAdapter({ broker }).run(job)], ['native', (job: JobRequest) => runNativeJob({ ...native, specCases: job.specCases }, { broker })]] as const) {
    registered.length = 0;
    for (const job of [req, { ...req, specCases: undefined }]) await run(job).catch((error: unknown) => assert.match(String(error), /far enough/));
    assert.deepEqual(registered.map((job) => job.specCases), [req.specCases, undefined], what);
    assert.equal('specCases' in registered[1], false, what);
  }
});

test('confinement: a link in the place of a spec goes away before every attempt, and its target stays as it was', async (t) => {
  for (const how of ['retry', 'resume', 'fix'] as const) {
    const r = rig(t, { jobs: [caseOf('jobs-001'), caseOf('jobs-002')] }, { automation: ONE_EACH });
    const foreign = r.specPath('jobs-002');
    const seen: string[] = [];
    let planted = false;
    r.answers.author = (testCase) => specOf(testCase, { button: how === 'fix' && testCase.id === 'jobs-001' ? 'Create' : 'New job' });
    r.answers.fix = (testCase) => ({ result: 'patched', spec_source: specOf(testCase) });
    const before = specOf(r.areas[0].cases[1]);
    fs.writeFileSync(path.join(r.ws, foreign), before);
    r.answers.any = (req) => {
      if (caseOfJob(req) !== 'jobs-001' || !(how === 'fix' ? isFix : isAuthor)(req)) return undefined;
      const own = path.join(r.ws, r.specPath('jobs-001'));
      seen.push(fs.lstatSync(own, { throwIfNoEntry: false })?.isSymbolicLink() ? 'link' : 'no link');
      if (planted) return undefined;
      planted = true;
      if (fs.existsSync(own)) fs.unlinkSync(own);
      fs.symlinkSync(path.join(r.ws, foreign), own);
      return how === 'retry' ? { parsed: { packet_id: 'another', specs: [] } } : { status: 'rate_limited', error: 'slow down' };
    };
    if (how === 'retry') assert.equal((await r.run(authoring)).status, 'completed');
    else {
      assert.equal((await r.run(authoring)).status, 'paused_rate_limit');
      assert.equal((await r.run(authoring)).status, 'completed');
    }
    assert.deepEqual(seen, ['no link', 'no link'], how);
    assert.equal(r.read(foreign), before, `${how}: nobody wrote through the link`);
    assert.ok(fs.lstatSync(path.join(r.ws, r.specPath('jobs-001'))).isFile());
    assert.equal(r.entry('jobs-001')!.status, 'verified-shared', how);
  }
});

test('confinement: a link where a role writes a file is refused by every jail and never resolved to its target', async (t) => {
  const r = rig(t, { jobs: [caseOf('jobs-001'), caseOf('jobs-002')] }, { automation: ONE_EACH });
  await r.run(authoring);
  const [req] = r.authors();
  const [own, foreign] = ['jobs-001', 'jobs-002'].map((id) => path.join(r.ws, r.specPath(id)));
  for (const target of [foreign, path.join(r.ws, 'nowhere.spec.ts'), path.join(tempDir(t), 'outside.spec.ts')]) {
    fs.unlinkSync(own);
    fs.symlinkSync(target, own);
    const writes = resolveShardWriteScope(r.ws, req.role, { area: 'jobs' });
    const reads = resolveShardReadScope(r.ws, req.role, { area: 'jobs' });
    assert.ok(writes.writeLiterals.includes(own) && !writes.writeLiterals.includes(target), target);
    assert.ok(!reads.readLiterals.includes(target), target);
    assert.throws(() => assertNoWorkspaceSymlinkEscape(r.ws, writes.writeLiterals), /refusing symlink inside workspace sandbox path/);
    assert.throws(() => buildOpenCodeSandboxProfile({
      workspaceDir: r.ws, controlDir: r.control, jobTmpDir: tempDir(t), opencodeHomeDir: tempDir(t), allowNodeModulesAndPlaywright: false,
      workspaceReadSubpaths: reads.readSubpaths, workspaceReadLiterals: reads.readLiterals, workspaceWriteSubpaths: writes.writeSubpaths, workspaceWriteLiterals: writes.writeLiterals,
    }), /refusing symlink/);
  }
});

test('archive: an attempt keeps the specs of its own packet, also the refused ones, and nothing else of e2e/web', async (t) => {
  const r = rig(t, { jobs: [caseOf('jobs-001'), caseOf('jobs-002'), caseOf('jobs-003')] }, { automation: { max_cases_per_packet: 2 } });
  fs.writeFileSync(path.join(r.ws, 'e2e', 'web', 'unrelated.txt'), 'x');
  let refused = 0;
  r.answers.author = (testCase, req) => (testCase.id === 'jobs-001' && req.attempt === 1 && (refused += 1) ? specOf(testCase, { more: ['  await page.waitForTimeout(5);'] }) : specOf(testCase, { button: testCase.id === 'jobs-003' ? 'Create' : 'New job' }));
  r.answers.fix = (testCase) => ({ result: 'patched', spec_source: specOf(testCase) });
  assert.equal((await r.run(authoring)).status, 'completed');
  assert.equal(refused, 1);
  const kept: Record<string, string[]> = {};
  for (const job of attemptsOf(r).filter((name) => /packet|draftfix/.test(name))) {
    for (const attempt of fs.readdirSync(path.join(r.control, 'attempts', job)).sort()) {
      const dir = path.join(r.control, 'attempts', job, attempt);
      kept[`${job}/${attempt}`] = fs.readdirSync(path.join(dir, 'e2e-web')).sort();
      for (const file of ['prompt.txt', 'raw-output.txt', 'meta.json']) assert.ok(fs.existsSync(path.join(dir, file)), `${job}/${attempt}/${file}`);
    }
  }
  const name = (id: string): string => path.basename(r.specPath(id));
  // The folders sort by job: the fix of jobs-003, the packet of two cases with its two attempts, and the packet of jobs-003.
  assert.deepEqual(Object.values(kept), [[name('jobs-003')], [name('jobs-001'), name('jobs-002')], [name('jobs-001'), name('jobs-002')], [name('jobs-003')]]);
});

// ================================================================ 6. plans that cannot work

test('plan: two areas that would share one spec file stop the stage before any call, also when only one of them runs', async (t) => {
  // Case 1 of `jobs` with the title "002 list" and case 2 of `jobs-001` with the title "List" make the same file name.
  const r = rig(t, { jobs: [caseOf('jobs-001', { title: '002 list' })], 'jobs-001': [apiCase('jobs-001-002', { title: 'List' })] });
  assert.equal(r.specPath('jobs-001'), r.specPath('jobs-001-002'));
  for (const range of [authoring, { onlyStage: 'automation-web' }]) {
    const outcome = await r.run(range);
    assert.equal(outcome.status, 'failed', JSON.stringify(range));
    assert.match(outcome.message, /case jobs-001 of area jobs and case jobs-001-002 of area jobs-001 would share the file e2e\/web\/jobs-001-002-list\.spec\.ts/);
    assert.equal(resolvePipelineExitCode(outcome, { workspaceDir: r.ws }).code, EXIT_CODES.FAILURE);
  }
  assert.deepEqual([r.authors().length, r.runs.length, specsIn(r).length], [0, 0, 0]);
});

test('plan: a case that does not fit the window of the model stops the stage before any call', async (t) => {
  const r = rig(t, { jobs: [caseOf('jobs-001'), caseOf('jobs-002', { step: { action: `open /jobs. ${'A long description. '.repeat(1_500)}` } })] }, { automation: { context_window_tokens: 32_000 } });
  const outcome = await r.run(authoring);
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.message, /case jobs-002 needs about \d+ tokens.*Nothing was sent to a model/);
  assert.equal(r.authors().length, 0);
});

test('plan: a spec that area mode wrote for a planned case is no draft of the packets, so the stage says so and stops', async (t) => {
  const r = rig(t, { jobs: [caseOf('jobs-001')] });
  fs.writeFileSync(path.join(r.ws, 'e2e/web/old.spec.ts'), specOf(caseOf('jobs-001')));
  const outcome = await r.run(authoring);
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.message, /e2e\/web\/old\.spec\.ts names case jobs-001, whose spec is e2e\/web\/jobs-001-case-001\.spec\.ts/);
  assert.equal(r.authors().length, 0);
});

test('plan: a new title moves the spec, and the old file goes away', async (t) => {
  const r = rig(t, { jobs: [caseOf('jobs-001'), caseOf('jobs-002')] }, { automation: ONE_EACH });
  assert.equal((await r.run(authoring)).status, 'completed');
  const old = path.basename(r.specPath('jobs-001'));
  r.areas[0].cases[0].title = 'Another title';
  fs.appendFileSync(path.join(r.ws, 'inputs/flows.md'), '\nchanged\n');
  assert.equal((await r.run(authoring)).status, 'completed');
  assert.deepEqual(r.authors().map(caseOfJob), ['jobs-001', 'jobs-002', 'jobs-001'], 'the other case is not written again');
  assert.ok(!specsIn(r).includes(old) && specsIn(r).includes(path.basename(r.specPath('jobs-001'))));
  assert.equal(r.runs.filter((id) => id === 'jobs-002').length, 2);
});

// ================================================================ 7. fresh instances

/** Instances with a counter, so a test sees who shared one. */
function instances(t: Cleanup, over: (request: FreshInstanceRequest, n: number) => Partial<EphemeralTarget> | Error = () => ({})): { provider: EphemeralTargetProvider; requests: FreshInstanceRequest[]; stopped: string[] } {
  const requests: FreshInstanceRequest[] = [];
  const stopped: string[] = [];
  void t;
  return {
    requests, stopped,
    provider: async (request) => {
      requests.push(request);
      const webUrl = ['http:', '', `127.0.0.1:${5_000 + requests.length}`].join('/');
      const special = over(request, requests.length);
      if (special instanceof Error) throw special;
      return { apiUrl: webUrl, webUrl, stop: async () => void stopped.push(webUrl), ...special };
    },
  };
}

test('fresh instance: each run of a case gets one that nobody else uses, and the case is verified; without a provider both share the target and it is verified-shared', async (t) => {
  const r = rig(t, { jobs: [caseOf('jobs-001'), apiCase('jobs-002')] });
  const { provider, requests, stopped } = instances(t);
  const used: string[] = [];
  const outcome = await r.run({ ...authoring, ephemeralTargetProvider: provider, packetSpecRunner: (request) => { used.push(`${request.caseId} ${request.webUrl}`); return runIn(() => r.world)(request); } });
  assert.equal(outcome.status, 'completed', outcome.message);
  const [api, web] = (['api', 'web'] as const).map((kind) => ({ case_id: kind === 'api' ? 'jobs-002' : 'jobs-001', area: 'jobs', kind, purpose: 'verify' }));
  assert.deepEqual(requests, [api, api, web, web]);
  const urls = [1, 2, 3, 4].map((n) => ['http:', '', `127.0.0.1:${5_000 + n}`].join('/'));
  assert.deepEqual(used, urls.map((url, n) => `${requests[n].case_id} ${url}`));
  assert.deepEqual(stopped, urls, 'and each is stopped');
  assert.deepEqual([r.entry('jobs-001')!.status, r.entry('jobs-001')!.verification_mode], ['verified', 'fresh+repeat']);
  assert.equal(r.manifest('web', 'jobs').specs[0].verification_mode, 'fresh+repeat');

  const shared = rig(t, { jobs: [caseOf('jobs-001')] });
  const addresses: Array<string | undefined> = [];
  await shared.run({ ...authoring, packetSpecRunner: (request) => { addresses.push(request.webUrl); return runIn(() => shared.world)(request); } });
  assert.deepEqual(addresses, [undefined, undefined], 'two runs, and none has an address of its own');
  assert.deepEqual([shared.entry('jobs-001')!.status, shared.entry('jobs-001')!.verification_mode], ['verified-shared', 'shared-repeat']);
  assert.equal(shared.manifest('web', 'jobs').specs[0].verification_mode, 'shared-repeat');
});

test('fresh instance: an area checks one case at a time, also when several fixes come back together', async (t) => {
  const cases = ['jobs-001', 'jobs-002'].map((id) => caseOf(id));
  const r = rig(t, { jobs: cases });
  r.answers.author = (testCase) => specOf(testCase, { button: `Create ${testCase.id}` });
  r.answers.fix = (testCase) => ({ result: 'patched', spec_source: specOf(testCase, { button: `Create ${testCase.id}`, scope: ".getByRole('main')" }) });
  let running = 0;
  let most = 0;
  const { provider } = instances(t);
  const outcome = await r.run({
    ...authoring, concurrency: 4,
    ephemeralTargetProvider: async (request) => {
      const target = await provider(request);
      most = Math.max(most, running += 1);
      return { ...target, stop: async () => void (running -= 1) };
    },
    packetSpecRunner: async ({ workspaceDir, caseId }) => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return specSource(workspaceDir, caseId).includes("getByRole('main')") ? passed(caseId) : failedWith(caseId, noControl(`Create ${caseId}`));
    },
  });
  assert.equal(outcome.status, 'completed', outcome.message);
  assert.equal(r.fixes().length, 2);
  assert.deepEqual([most, running], [1, 0]);
  assert.deepEqual(statesOf(r.manifest('web', 'jobs')), { 'jobs-001': 'verified', 'jobs-002': 'verified' });
});

test('shared target: areas check one case at a time, and with instances of their own they check side by side', async (t) => {
  for (const fresh of [false, true]) {
    const r = rig(t, { jobs: [caseOf('jobs-001'), caseOf('jobs-002')], visits: [caseOf('visits-001'), caseOf('visits-002')], invoices: [apiCase('invoices-001')] });
    let running = 0;
    let most = 0;
    let met = (): void => {};
    const meeting = new Promise<void>((resolve) => { met = resolve; });
    const outcome = await r.run({
      ...authoring, concurrency: 4, ...(fresh ? { ephemeralTargetProvider: instances(t).provider } : {}),
      packetSpecRunner: async (request) => {
        most = Math.max(most, running += 1);
        if (running > 1) met();
        // With instances the first run waits for one of another area. On a shared target none may come.
        await Promise.race([meeting, new Promise((resolve) => setTimeout(resolve, fresh ? 5_000 : 20).unref())]);
        running -= 1;
        return runIn(() => r.world)(request);
      },
    });
    assert.equal(outcome.status, 'completed', outcome.message);
    if (fresh) assert.ok(most > 1 && most <= 3, `one check per area: ${most}`);
    else assert.equal(most, 1);
  }
});

test('stimulus deletion: the copy leaves out what jobs hand in and half-written files, and a file that goes away meanwhile is no error', (t) => {
  const from = tempDir(t);
  const write = (relative: string, text: string): string => {
    const file = path.join(from, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  for (const file of ['e2e/web/jobs-001.spec.ts', 'e2e/web/support.ts', 'e2e/web/work/helper.ts', 'inputs/test-data.json', 'playwright.config.ts']) write(file, file);
  for (const file of ['e2e/web/.jobs-001.spec.ts.4f1c.tmp', 'work/cases/jobs.json', 'work/automation/.web-jobs.json.9a.tmp', 'results/run.json', 'node_modules/x/index.js']) write(file, file);
  fs.symlinkSync(path.join(from, 'inputs'), path.join(from, 'work', 'link'));
  const vanishing = write('e2e/web/jobs-002.spec.ts', 'gone in a moment');
  const { lstatSync: lstat, existsSync } = fs;
  const mock = t.mock.method(fs, 'lstatSync', ((file: fs.PathLike, options?: fs.StatSyncOptions) => {
    if (String(file) === vanishing && existsSync(vanishing)) fs.unlinkSync(vanishing);
    return lstat(file, options);
  }) as typeof fs.lstatSync);
  const to = path.join(tempDir(t), 'copy');
  copyWorkspace(from, to);
  mock.mock.restore();
  assert.equal(fs.existsSync(vanishing), false);
  assert.deepEqual(fs.readdirSync(to, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => path.relative(to, path.join(entry.parentPath, entry.name))).sort(),
    ['e2e/web/jobs-001.spec.ts', 'e2e/web/support.ts', 'e2e/web/work/helper.ts', 'inputs/test-data.json', 'playwright.config.ts']);
  fs.symlinkSync(path.join(from, 'inputs'), path.join(from, 'e2e', 'web', 'link'));
  assert.throws(() => copyWorkspace(from, path.join(tempDir(t), 'copy')), /refusing symlink in the workspace: e2e\/web\/link/);
});

test('fresh instance: an address that is missing or no address stops the stage before a spec runs somewhere else', async (t) => {
  const url = ['http:', '', '127.0.0.1:5001'].join('/');
  for (const [kind, target, problem] of [
    ['web', { webUrl: '' }, /its webUrl is no web address/],
    ['web', { webUrl: '   ' }, /its webUrl is no web address/],
    ['web', { webUrl: 'the staging machine' }, /its webUrl is no web address/],
    ['web', { webUrl: 'file:///jobs' }, /its webUrl is no web address/],
    ['web', { webUrl: undefined }, /it names no webUrl, which a case of kind web needs/],
    ['web', { apiUrl: ' ' }, /its apiUrl is no web address/],
    ['api', { apiUrl: undefined }, /it names no apiUrl, which a case of kind api needs/],
    ['api', { apiUrl: '' }, /its apiUrl is no web address/],
  ] as const) {
    const r = rig(t, { jobs: [(kind === 'api' ? apiCase : caseOf)('jobs-001')] });
    const { provider, stopped } = instances(t, () => ({ apiUrl: url, webUrl: url, ...target }));
    const what = `${kind} ${JSON.stringify(target)}`;
    await assert.rejects(r.run({ ...authoring, ephemeralTargetProvider: provider }), (error) => {
      assert.ok(isInfraError(error), what);
      assert.deepEqual([error.record.code, error.record.case_id], ['preflight_failed', 'jobs-001'], what);
      assert.match(error.record.message, /the fresh instance cannot be used: /);
      assert.match(error.record.message, problem);
      return true;
    });
    assert.deepEqual([r.runs, stopped.length, r.entry('jobs-001')!.status], [[], 1, 'unverified'], what);
  }
  // A case needs the address of its own surface only.
  for (const [kind, target] of [['web', { apiUrl: undefined }], ['api', { webUrl: undefined }]] as const) {
    const r = rig(t, { jobs: [(kind === 'api' ? apiCase : caseOf)('jobs-001')] });
    assert.equal((await r.run({ ...authoring, ephemeralTargetProvider: instances(t, () => target).provider })).status, 'completed');
    assert.equal(r.entry('jobs-001')!.status, 'verified', kind);
  }
});

test('fresh instance: the deletion check hands the address of its own instance to an injected runner, too', async (t) => {
  const r = enforcedRig(t, [stimulusCase('jobs-001')], 'http://127.0.0.1:4010');
  r.answers.author = (testCase) => stimulusSpec(testCase, false);
  const { provider, requests } = instances(t);
  const targets: Array<{ apiUrl?: string; webUrl?: string } | undefined> = [];
  const stimulusDeletionRunner: EngineOptions['stimulusDeletionRunner'] = async (dir, caseId, target) => {
    targets.push(target);
    return specSource(dir, caseId).includes("apiCall('POST'") ? passed(caseId) : failedWith(caseId, 'Error: jobs-001.1.a\n\nexpect(received).toBe(expected) // Object.is equality\n\nExpected: "Boiler repair"\nReceived: null');
  };
  const options = { ...authoring, stimulusDeletionRunner, packetSpecRunner: (async ({ caseId }) => passed(caseId)) as PacketSpecRunner };
  const outcome = await r.run({ ...options, ephemeralTargetProvider: provider });
  assert.equal(outcome.status, 'completed', outcome.message);
  assert.deepEqual([r.entry('jobs-001')!.status, r.entry('jobs-001')!.deletion_verdict], ['verified', 'sensitive']);
  assert.deepEqual(requests.map(({ purpose }) => purpose), ['verify', 'verify', 'stimulus-deletion', 'stimulus-deletion']);
  const urlOf = (n: number): string => ['http:', '', `127.0.0.1:${5_000 + n}`].join('/');
  assert.deepEqual(targets, [3, 4].map((n) => ({ apiUrl: urlOf(n), webUrl: urlOf(n) })));

  const shared = enforcedRig(t, [stimulusCase('jobs-001')], 'http://127.0.0.1:4010');
  shared.answers.author = (testCase) => stimulusSpec(testCase, false);
  targets.length = 0;
  assert.equal((await shared.run(options)).status, 'completed');
  assert.deepEqual(targets, [{}, {}], 'the shared target needs no address');
});

/** The repair the owner approves for one line, by the code that applies it. */
function repair(r: Rig, caseId: string, before: string, after: string): void {
  const file = r.specPath(caseId);
  const lines = r.read(file).split('\n');
  const index = lines.findIndex((line) => line.includes(before));
  const line = lines[index];
  applyApprovedRepairProposal(r.ws, {
    patch_id: 'p-1', case_id: caseId, spec_file: file, triage_ref: `finding:${caseId}`, kind: 'locator', provenance: { type: 'test-defect' },
    edits: [{ line_start: index + 1, line_end: index + 1, before: line, after: line.replace(before, after), before_sha256: sha256(line) }],
    item_ids_before: [], item_ids_after: [], rationale: 'The button has another name.', decision: 'waiting-for-owner',
  } satisfies RepairProposal);
}

test('repair: a spec the owner repaired is checked again and reaches the manifest, without asking a model', async (t) => {
  for (const state of ['failed', 'unverified'] as const) {
    const r = rig(t, { jobs: [caseOf('jobs-001'), caseOf('jobs-002')] }, { automation: { max_draft_fix_rounds: 1 } });
    r.answers.author = (testCase) => specOf(testCase, { button: testCase.id === 'jobs-001' ? 'Create' : 'New job' });
    r.answers.fix = (testCase) => (state === 'failed' ? { result: 'finding', finding: 'The page has no such button.' } : { result: 'patched', spec_source: specOf(testCase, { button: 'Create one' }) });
    await r.run(authoring);
    assert.deepEqual(statesOf(r.manifest('web', 'jobs')), { 'jobs-001': state, 'jobs-002': 'verified' });
    const [calls, runs] = [r.calls.length, r.runs.length];
    assert.equal((await r.run(authoring)).status, 'completed');
    assert.equal(r.runs.length, runs, 'the area is done as long as nobody changes a spec');

    repair(r, 'jobs-001', "'Create'", "'New job'");
    assert.equal((await r.run(authoring)).status, 'completed');
    assert.deepEqual([r.calls.length, r.runs.slice(runs)], [calls, ['jobs-001', 'jobs-001']], state);
    assert.deepEqual(statesOf(r.manifest('web', 'jobs')), { 'jobs-001': 'verified', 'jobs-002': 'verified' }, state);
    assert.equal(r.entry('jobs-001')!.spec_sha256, sha256(specOf(r.areas[0].cases[0])));
    assert.equal(r.state().jobs['automation-web:jobs'].outputHash, sha256(r.read('work/automation/web-jobs.json')));
    const seen = r.runs.length;
    assert.equal((await r.run(authoring)).status, 'completed');
    assert.deepEqual([r.calls.length, r.runs.length], [calls, seen], 'and then it is done again');
  }
});

test('repair: a fix that leads nowhere after a repair goes back to the text of the owner', async (t) => {
  const r = rig(t, { jobs: [caseOf('jobs-001'), caseOf('jobs-002')] }, { automation: { max_draft_fix_rounds: 3 } });
  r.answers.author = (testCase) => specOf(testCase, { button: testCase.id === 'jobs-001' ? 'Create' : 'New job' });
  await r.run(authoring);
  assert.equal(r.entry('jobs-001')!.status, 'failed');
  repair(r, 'jobs-001', "'Create'", "'Create one'");
  const repaired = r.read(r.specPath('jobs-001'));
  r.answers.fix = (testCase, req) => (req.jobId.includes('-r2:') ? { result: 'patched', spec_source: specOf(testCase, { button: 'Create two' }) } : { result: 'finding', finding: 'The page has no such button.' });
  assert.equal((await r.run(authoring)).status, 'completed');
  assert.equal(r.fixes().length, 3);
  assert.ok(r.fixes()[1].prompt.includes("name: 'Create one'"));
  assert.deepEqual([r.read(r.specPath('jobs-001')), r.entry('jobs-001')!.spec_sha256, r.entry('jobs-001')!.status], [repaired, sha256(repaired), 'failed']);
});

test('fresh instance: a spec that passes only once is no accepted spec, and both of its instances are stopped', async (t) => {
  const r = rig(t, { jobs: [caseOf('jobs-001')] }, { automation: { max_draft_fix_rounds: 0 } });
  const { provider, stopped } = instances(t);
  let run = 0;
  await r.run({ ...authoring, ephemeralTargetProvider: provider, packetSpecRunner: async ({ caseId }) => ((run += 1) === 1 ? passed(caseId) : failedWith(caseId, wrongText(caseId))) });
  assert.deepEqual([run, stopped.length], [2, 2]);
  const entry = r.entry('jobs-001')!;
  assert.deepEqual([entry.status, entry.run_ids.length, entry.accepted_once], ['failed', 2, false]);
});

test('infra: an instance that does not start, an address outside the allowlist, and a run that breaks around the test stop the stage and accuse nobody', async (t) => {
  for (const [what, options, code] of [
    ['no instance', { ephemeralTargetProvider: instances(t, () => new Error('no container left')).provider }, 'server_start'],
    ['a foreign address', { ephemeralTargetProvider: instances(t, () => ({ webUrl: ['https:', '', 'other.example.test'].join('/') })).provider }, 'preflight_failed'],
    ['a broken browser', { packetSpecRunner: (async ({ caseId }) => failedWith(caseId, 'browser closed', { infraError: { code: 'driver', message: 'browser closed' } })) as PacketSpecRunner }, 'driver'],
    ['a lost connection', { packetSpecRunner: (async ({ caseId }) => failedWith(caseId, 'Error: page.goto: net::ERR_CONNECTION_REFUSED at /jobs')) as PacketSpecRunner }, 'server_crash'],
    ['a server that the runner could not start', { packetSpecRunner: (async () => { throw new InfraError({ code: 'server_start', message: 'the server did not answer', case_id: 'jobs-001' }); }) as PacketSpecRunner }, 'server_start'],
    ['a browser that never came up', { packetSpecRunner: (async ({ caseId }) => failedWith(caseId, 'gone', { infraError: { code: 'run_timeout', message: 'playwright driver failed: browserType.launch: Timeout 180000ms exceeded.' } })) as PacketSpecRunner }, 'run_timeout'],
  ] as Array<[string, Partial<EngineOptions>, string]>) {
    const r = rig(t, { jobs: [caseOf('jobs-001')], visits: [caseOf('visits-001')] });
    await assert.rejects(r.run({ ...authoring, ...options }), (error) => {
      assert.ok(isInfraError(error), what);
      assert.deepEqual([error.record.code, error.record.stage, error.record.case_id], [code, 'automation', 'jobs-001'], what);
      return true;
    });
    assert.deepEqual([r.entry('jobs-001')!.status, r.entry('jobs-001')!.accepted_once, r.fixes().length], ['unverified', false, 0], what);
    assert.match(fs.readFileSync(path.join(r.control, 'preflight.jsonl'), 'utf8'), new RegExp(`"code":"${code}"`));
    const authors = r.authors().length;
    assert.equal((await r.run(authoring)).status, 'completed', what);
    assert.equal(r.authors().filter((req) => caseOfJob(req) === 'jobs-001').length, 1, `${what}: the draft is still there`);
    assert.ok(r.authors().length <= authors + 1);
    assert.equal(r.entry('jobs-001')!.status, 'verified-shared');
  }
});

test('timeout: a spec that hangs fails alone; its draft gets a fix that hears why, and every other case and area goes on', async (t) => {
  const HANGS = 'await page.waitForEvent';
  const message = 'playwright timed out after 180012ms: Running 1 test using 1 worker';
  for (const [what, hung] of [
    ['as a record', async (caseId) => failedWith(caseId, message, { infraError: { code: 'run_timeout', message, case_id: caseId } })],
    ['thrown', async (caseId) => { throw new InfraError({ code: 'run_timeout', message, case_id: caseId }); }],
  ] as Array<[string, (caseId: string) => Promise<RunRecord>]>) {
    for (const repaired of [true, false]) {
      const r = rig(t, { jobs: [caseOf('jobs-001'), caseOf('jobs-002')], visits: [caseOf('visits-001')] }, { automation: { max_draft_fix_rounds: 1 } });
      r.answers.author = (testCase) => (testCase.id === 'jobs-001' ? specOf(testCase, { more: [`  ${HANGS}('dialog', { timeout: 0 });`] }) : specOf(testCase));
      if (repaired) r.answers.fix = (testCase) => ({ result: 'patched', spec_source: specOf(testCase) });
      let looked = 0;
      const outcome = await r.run({
        ...authoring,
        packetDiagnosticRunner: async () => { looked += 1; return null; },
        packetSpecRunner: (request) => { r.runs.push(request.caseId); return specSource(request.workspaceDir, request.caseId).includes(HANGS) ? hung(request.caseId) : runIn(() => r.world)(request); },
      });
      assert.equal(outcome.status, 'completed', `${what}: ${outcome.message}`);
      assert.deepEqual([statesOf(r.manifest('web', 'jobs')), statesOf(r.manifest('web', 'visits'))], [{ 'jobs-001': repaired ? 'verified' : 'failed', 'jobs-002': 'verified' }, { 'visits-001': 'verified' }], what);
      assert.equal(r.fixes().length, 1, what);
      assert.match(r.fixes()[0].prompt, /spec run timed out: it was still running when its time was up/, what);
      assert.equal(looked, 0, 'nobody lets it hang once more only to look at it');
      const evidence = JSON.parse(fs.readFileSync(path.join(r.control, 'stage5-evidence', 'jobs-001.json'), 'utf8')) as { verdict: { class: string; reason: string }; errors: Array<{ message: string }>; attempt_failed: number };
      assert.deepEqual([evidence.verdict.class, evidence.attempt_failed], ['script', 1], what);
      assert.match(evidence.verdict.reason, /^spec run timed out: /);
      assert.match(evidence.errors[0].message, /^spec run timed out: /);
    }
  }
});

test('build: without anything that names the build no result is taken over, and a finished area is still not repeated', async (t) => {
  const r = rig(t, threeCases(), { automation: { ...ONE_EACH, area_turn_cap: 2 } });
  assert.equal((await r.run({ ...authoring, appBuild: undefined })).status, 'paused_budget');
  r.profile.automation.area_turn_cap = 50;
  assert.equal((await r.run({ ...authoring, appBuild: undefined })).status, 'completed');
  assert.equal(r.entry('jobs-001')!.app_build_sha256, null);
  const runs = r.runs.length;
  assert.equal((await r.run({ ...authoring, appBuild: undefined })).status, 'completed');
  assert.equal(r.runs.length, runs);
  // A new provider value names a build: everything is checked, and nobody writes a spec.
  assert.equal((await r.run({ ...authoring, appBuild: undefined, appBuildProvider: () => ({ version: 7 }) })).status, 'completed');
  assert.equal(r.runs.length, runs + 6);
  assert.equal(r.authors().length, 3);
});

// ================================================================ 8. the atlas

test('atlas: one look at each page per build, its pages reach the authors, and its drift reaches the manifest without changing a check', async (t) => {
  const targets = { step: { ui_targets: [{ role: 'button', name: 'New job' }] } } as CaseOptions;
  const r = rig(t, { jobs: [caseOf('jobs-001', targets), caseOf('jobs-002', targets)], invoices: [caseOf('invoices-001')] });
  r.world.buttons = ['New job today'];
  r.answers.author = (testCase) => specOf(testCase, { button: 'New job today' });
  const opened: string[] = [];
  const atlasCapture: EngineOptions['atlasCapture'] = async ({ actor, route }) => {
    opened.push(`${actor ?? 'guest'} ${route}`);
    return { snapshot: '- main:\n  - heading "Jobs"\n  - button "New job today"\n  - text: PAGE-IN-THE-ATLAS\n' };
  };
  assert.equal((await r.run({ ...authoring, atlasCapture })).status, 'completed');
  assert.equal(new Set(opened).size, opened.length, opened.join());
  assert.ok(opened.some((entry) => entry.endsWith(' /jobs')));
  assert.ok(r.authors().every((req) => req.prompt.includes('PAGE-IN-THE-ATLAS')));
  const drift = r.manifest('web', 'jobs').drift_findings!;
  assert.deepEqual(drift.map(({ designed, observed, case_ids }) => [designed, observed, case_ids]), [['New job', 'New job today', ['jobs-001', 'jobs-002']]]);

  const seen = opened.length;
  const authors = r.authors().length;
  await r.run({ ...authoring, atlasCapture });
  assert.equal(opened.length, seen, 'the same build');
  await r.run({ ...authoring, atlasCapture, appBuild: 'build-b' });
  assert.equal(opened.length, seen * 2, 'a new build is looked at again');
  assert.equal(r.authors().length, authors, 'and an accepted spec is not written again for it');
});

// ================================================================ 9. area mode

test('area mode: with `area` or without the section one call per area and surface writes everything, as before', async (t) => {
  const prompts: string[] = [];
  for (const mode of [undefined, 'area']) {
    const r = rig(t, { jobs: [caseOf('jobs-001'), caseOf('jobs-002')] }, { profile: (raw) => { if (mode) raw.automation = { mode }; else delete raw.automation; } });
    fs.writeFileSync(path.join(r.ws, 'e2e', 'web', 'unrelated.txt'), 'x');
    r.answers.any = (req) => {
      if (!req.jobId.startsWith('automation-')) return undefined;
      for (const testCase of r.areas[0].cases) fs.writeFileSync(path.join(r.ws, r.specPath(testCase.id)), specOf(testCase));
      return { parsed: { kind: 'web', area: 'jobs', specs: r.areas[0].cases.map(({ id }) => ({ case_id: id, spec_path: r.specPath(id), state: 'verified', run_id: `run-${id}`, evidence: 'passed live', checked_rules: ['R1'] })) } };
    };
    const outcome = await r.run({ packetSpecRunner: undefined });
    assert.equal(outcome.status, 'completed', outcome.message);
    const jobs = r.calls.filter((req) => req.jobId.startsWith('automation-'));
    assert.deepEqual(jobs.map((req) => req.jobId), ['automation-web:jobs']);
    const role = loadRolesManifest().roles['automation-web'];
    assert.deepEqual([jobs[0].role.writes, jobs[0].role.mcp_tools, jobs[0].role.reads], [role.writes, role.mcp_tools, role.reads]);
    assert.equal(jobs[0].prompt, buildAutomationPrompt(jobs[0].role, 'web', 'jobs', r.areas[0].cases, 'work/automation/web-jobs.json', [], {}, outcomeProfile(r)));
    prompts.push(jobs[0].prompt);
    assert.equal(r.state().jobs['automation-web:jobs'].aggregates, undefined);
    for (const file of ['stage5-ledger.json', 'stage5-drafts', 'stage5-evidence']) assert.equal(fs.existsSync(path.join(r.control, file)), false, file);
    const [job] = attemptsOf(r).filter((name) => name.startsWith('automation-web'));
    const [attempt] = fs.readdirSync(path.join(r.control, 'attempts', job));
    assert.ok(fs.readdirSync(path.join(r.control, 'attempts', job, attempt, 'e2e-web')).includes('unrelated.txt'), 'the archive still copies the whole folder');
    assert.ok(!Object.hasOwn(r.manifest('web', 'jobs').specs[0], 'verification_mode'));
  }
  assert.equal(prompts[0], prompts[1]);
});

test('area mode and packets in one workspace: a switch keeps the cost of both and counts nothing twice', async (t) => {
  const r = rig(t, { jobs: [caseOf('jobs-001')] });
  const areaAnswer: Answers['any'] = (req) => (req.jobId !== 'automation-web:jobs' ? undefined
    : { parsed: { kind: 'web', area: 'jobs', specs: [{ case_id: 'jobs-001', spec_path: r.specPath('jobs-001'), state: 'verified', run_id: 'r', evidence: 'passed live', checked_rules: ['R1'] }] } });
  r.answers.any = areaAnswer;
  const tokens = (): number => spendingJobs(r.state()).filter((job) => job.role === 'automation-web').reduce((sum, job) => sum + job.usage.inputTokens, 0);
  await r.run(authoring);
  assert.equal(tokens(), 100);
  r.profile.automation.mode = 'area';
  assert.equal((await r.run(authoring)).status, 'completed');
  assert.equal(tokens(), 200);
  assert.equal(r.state().jobs['automation-web:jobs'].aggregates, undefined);
  r.profile.automation.mode = 'packets';
  const back = await r.run(authoring);
  assert.equal(back.status, 'completed', back.message);
  assert.equal(tokens(), 200, 'the accepted spec is still there, so nobody is asked');
  assert.equal(r.state().jobs['automation-web-earlier:jobs'].status, 'skipped');
});

test('area mode and packets in one workspace: every further switch keeps what each area job spent', async (t) => {
  const r = rig(t, { jobs: [caseOf('jobs-001')] });
  r.answers.any = (req) => (req.jobId !== 'automation-web:jobs' ? undefined
    : { parsed: { kind: 'web', area: 'jobs', specs: [{ case_id: 'jobs-001', spec_path: r.specPath('jobs-001'), state: 'verified', run_id: 'r', evidence: 'passed live', checked_rules: ['R1'] }] } });
  const spent = (): number => r.calls.length * 100;
  const areaJobs = (): number => r.calls.filter((req) => req.jobId === 'automation-web:jobs').length;
  for (const [mode, jobs] of [['packets', 0], ['area', 1], ['packets', 1], ['area', 2], ['packets', 2], ['area', 3], ['packets', 3]] as const) {
    r.profile.automation.mode = mode;
    const outcome = await r.run(authoring);
    assert.equal(outcome.status, 'completed', outcome.message);
    assert.equal(areaJobs(), jobs);
    const state = r.state();
    assert.equal(summarizeCosts(state).totalInputTokens, spent(), `${mode} ${jobs}`);
    assert.equal(summarizeCosts(state).totalTurns, r.calls.length);
    assert.equal(spendingJobs(state).reduce((sum, job) => sum + job.usage.inputTokens, 0), spent());
  }
  const { jobs } = r.state();
  const earlier = Object.keys(jobs).filter((id) => id.includes('-earlier')).sort();
  assert.deepEqual(earlier, ['automation-web-earlier-2:jobs', 'automation-web-earlier-3:jobs', 'automation-web-earlier:jobs']);
  for (const id of earlier) assert.deepEqual([jobs[id].jobId, jobs[id].status, jobs[id].usage.inputTokens, jobs[id].attempts], [id, 'skipped', 100, 1]);
  // A cap of the role still sees all of it: one packet and three area jobs with 100 tokens each.
  fs.rmSync(path.join(r.ws, r.specPath('jobs-001')));
  const paused = await r.run({ ...authoring, budgetOverride: { role_token_cap: 400 } });
  assert.deepEqual([paused.status, /role automation-web token cap reached: 400 >= 400/.test(paused.message)], ['paused_budget', true], paused.message);
});

test('plan: a plan that cannot be made fails the stage, also when this range has no area, and an area that was done is not done any more', async (t) => {
  const stranger = (r: Rig): string => path.join(r.ws, 'e2e', 'web', 'mine.spec.ts');
  const problem = /^Stage 5 cannot plan the packets: e2e\/web\/mine\.spec\.ts names case jobs-001/;

  // Only API cases, and a range that asks for the web surface alone.
  const api = rig(t, { jobs: [apiCase('jobs-001')] });
  assert.equal((await api.run(authoring)).status, 'completed');
  const calls = api.calls.length;
  assert.equal((await api.run({ onlyStage: 'automation-web' })).status, 'completed', 'nothing to do is no problem');
  fs.writeFileSync(stranger(api), specOf(api.areas[0].cases[0]));
  const empty = await api.run({ onlyStage: 'automation-web' });
  assert.deepEqual([empty.status, empty.stage, api.calls.length], ['failed', 'automation', calls]);
  assert.match(empty.message, problem);
  assert.match(api.state().pausedReason!, problem);

  const r = rig(t, { jobs: [caseOf('jobs-001'), apiCase('jobs-002')], visits: [caseOf('visits-001')] });
  assert.equal((await r.run(authoring)).status, 'completed');
  const before = [r.calls.length, r.runs.length];
  fs.writeFileSync(stranger(r), specOf(r.areas[0].cases[0]));
  const failed = await r.run(authoring);
  assert.equal(failed.status, 'failed');
  const rollUps = ['automation-web:jobs', 'automation-api:jobs', 'automation-web:visits'];
  for (const id of rollUps) {
    assert.equal(r.state().jobs[id].status, 'failed', id);
    assert.match(r.state().jobs[id].lastError!, problem);
  }
  assert.ok(r.authors().every((req) => r.state().jobs[req.jobId].status === 'done'), 'what the models did stays done');
  assert.notEqual((await r.run({ onlyStage: 'execution' })).status, 'completed', 'no later stage takes the area for done');
  assert.equal(r.suites.length, 0);

  fs.rmSync(stranger(r));
  assert.equal((await r.run(authoring)).status, 'completed');
  assert.deepEqual([r.calls.length, r.authors().length], [before[0], r.authors().length], 'the specs are still accepted');
  for (const id of rollUps) assert.deepEqual([r.state().jobs[id].status, r.state().jobs[id].lastError], ['done', undefined], id);
});

test('plan: the hash of a finished area covers what its authors may do, by the same rule that hands out their work', async (t) => {
  const r = rig(t, { jobs: [caseOf('jobs-001'), caseOf('jobs-002')] });
  await r.run(authoring);
  const profile = outcomeProfile(r);
  const config = resolveAutomationConfig(profile);
  const { roles } = loadRolesManifest();
  const hashed: Array<Record<string, any>> = [];
  const hashOf = (web: RoleSpec): string => createPacketStage({
    workspaceDir: r.ws, controlDir: r.control, profile, config, roles: { api: roles['automation-api'], web }, state: r.state(), areas: r.areas, kinds: ['api', 'web'], flowVerification: {},
    contextFilesOf: () => ['inputs/flows.md'],
    hashInputs: (files, prompt) => {
      hashed.push(JSON.parse(prompt) as Record<string, any>);
      return sha256(JSON.stringify([files, prompt]));
    },
  }).rollUpInputHash('web', 'jobs');

  const web = roles['automation-web'];
  const base = hashOf(web);
  const authored = hashed.filter((entry) => entry.role !== undefined);
  assert.equal(authored.length, 2);
  for (const [index, { id }] of r.areas[0].cases.entries()) {
    const { writes } = authored[index].role as { writes: string[] };
    assert.equal(writes[0], r.specPath(id));
    const { purpose, reads, tools, mcp_tools } = packetAuthorRole(web, 'jobs', [r.specPath(id)], writes[1], config.maxPacketAttempts);
    assert.deepEqual(authored[index].role, { purpose, reads, writes, tools, mcp_tools }, 'the very role of the author');
  }
  assert.equal(hashOf({ ...web }), base);
  assert.notEqual(hashOf({ ...web, reads: [...resolveRoleReads(web, { area: 'jobs' }), 'inputs/another-source.md'] }), base, 'another file to read');
  assert.notEqual(hashOf({ ...web, tools: [...web.tools, 'another-tool'] }), base, 'another tool');
  assert.notEqual(hashOf({ ...web, mcp_tools: web.mcp_tools.filter((tool) => tool !== 'spec_lint') }), base, 'no linter');
  // What a derived role drops from the role of the surface changes nothing for its authors.
  assert.equal(hashOf({ ...web, mcp_tools: web.mcp_tools.filter((tool) => tool !== 'spec_run') }), base);
  assert.equal(hashOf({ ...web, writes: [...web.writes, 'work/other/'] }), base);
});

test('engine: packets with an injected suite need a way to run a spec, and say so before any call', async (t) => {
  const r = rig(t, { jobs: [caseOf('jobs-001')] });
  await assert.rejects(r.run({ ...authoring, packetSpecRunner: undefined }), /automation\.mode packets needs packetSpecRunner or ephemeralTargetProvider when a suiteExecutor is injected/);
  assert.equal(r.calls.length, 0);
});

// ================================================================ 10. who else takes the specs

const spec = (id: string, body: string[] = [`test('${id}', () => {});`]): string =>
  [`// case: ${id}`, '// tickets: [none]', `// name: ${id}`, '// tags: [regression]', "import { test, expect } from '@playwright/test';", ...body, ''].join('\n');
/** Writes specs and the manifest of one area; an id in `drafts` is a case that nobody accepted. */
function delivered(ws: string, specs: Record<string, string>, drafts: string[]): (id: string) => string {
  const fileOf = (id: string): string => `e2e/web/${id.toLowerCase()}.spec.ts`;
  fs.mkdirSync(path.join(ws, 'e2e', 'web'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'work', 'automation'), { recursive: true });
  for (const [id, source] of Object.entries(specs)) fs.writeFileSync(path.join(ws, fileOf(id)), source);
  const manifest: AutomationAreaOutput = {
    kind: 'web', area: 'jobs',
    specs: Object.keys(specs).map((id) => (drafts.includes(id)
      ? { case_id: id, spec_path: fileOf(id), state: 'unverified', evidence: 'no accepted run', unverified_reason: 'no accepted run after 2 round(s) of the draft fix', checked_rules: [] }
      : { case_id: id, spec_path: fileOf(id), state: 'verified', run_id: 'r', evidence: 'passed live', checked_rules: ['R1'] })),
  };
  fs.writeFileSync(path.join(ws, 'work', 'automation', 'web-jobs.json'), JSON.stringify(manifest));
  return (id) => path.join(ws, fileOf(id));
}
/** The two ways not to know which specs are drafts. */
const UNCLEAR: Array<[string, (ws: string, fileOf: (id: string) => string) => void, RegExp]> = [
  ['a manifest that nobody can read', (ws) => fs.writeFileSync(path.join(ws, 'work', 'automation', 'web-visits.json'), '{"kind": "web"'), /the specs to leave out as unverified are not known: work\/automation\/web-visits\.json is not a readable automation manifest/],
  ['a draft under the name of another case', (_ws, fileOf) => fs.writeFileSync(fileOf('jobs-003'), spec('jobs-001')), /the specs to leave out as unverified are not known: e2e\/web\/jobs-003\.spec\.ts is the draft of jobs-003, but its header names case jobs-001/],
];
const threeSpecs = (): Record<string, string> => Object.fromEntries(['jobs-001', 'jobs-002', 'jobs-003'].map((id) => [id, spec(id)]));

test('kill matrix (bench-only): a draft that nobody accepted kills no bug and is no part of the suite', async (t) => {
  const measure = async (ws: string, caseIds?: string[]): Promise<{ report: Awaited<ReturnType<typeof runKillMatrix>>; ran: Set<string> }> => {
    let on: string[] = [];
    const ran = new Set<string>();
    const report = await runKillMatrix({
      workspaceDir: ws, surfaces: ['web'], repeatClean: 1, ...(caseIds ? { caseIds } : {}),
      flagController: { getFlags: () => ({ 'WEB-one': false }), setFlags: (enable) => { on = enable; } },
      registry: [{ id: 'WEB-one', kind: 'bug', surface: 'web', summary: 'one' }],
      // The bug is seen by the draft alone.
      caseRunner: async (caseId) => { ran.add(caseId); return caseId === 'jobs-003' && on.includes('WEB-one') ? { caseId, ok: false, error: 'seen' } : { caseId, ok: true }; },
    });
    return { report, ran };
  };
  const ws = tempDir(t);
  delivered(ws, threeSpecs(), ['jobs-003']);
  // A second file of the same case is as little accepted as the first.
  fs.writeFileSync(path.join(ws, 'e2e', 'web', 'jobs-003-more.spec.ts'), spec('jobs-003'));
  const { report, ran } = await measure(ws);
  assert.deepEqual([[...ran].sort(), report.total_cases, report.stable_cases, report.killed_bugs, report.unverified_excluded], [['jobs-001', 'jobs-002'], 2, ['jobs-001', 'jobs-002'], 0, ['jobs-003']]);
  assert.match(fs.readFileSync(path.join(ws, 'work', 'eval', 'kill-matrix.md'), 'utf8'), /Unverified drafts, not part of the suite and not run: jobs-003/);
  await assert.rejects(measure(ws, ['jobs-003']), /no web specs found matching the requested cases \(left out as unverified: jobs-003\)/);

  // Accepted, the same spec counts, and the report says nothing about drafts.
  const all = tempDir(t);
  delivered(all, threeSpecs(), []);
  const accepted = await measure(all);
  assert.deepEqual([accepted.report.total_cases, accepted.report.killed_bugs, Object.hasOwn(accepted.report, 'unverified_excluded')], [3, 1, false]);

  for (const [what, damage, message] of UNCLEAR) {
    const unclear = tempDir(t);
    damage(unclear, delivered(unclear, threeSpecs(), ['jobs-003']));
    await assert.rejects(measure(unclear), message, what);
    assert.equal(fs.existsSync(path.join(unclear, 'work', 'eval', 'kill-matrix.json')), false, what);
  }
});

test('ClearLedger kill matrix (bench-only): a draft that nobody accepted is not run, and an unclear manifest voids the measurement', async (t) => {
  const root = tempDir(t);
  const ws = path.join(root, 'ledger-run');
  initProjectWorkspace({ projectPath: path.join(APP_DIR, 'qa-project.yaml'), workspaceDir: ws });
  const run = (over: Partial<Parameters<typeof runClearLedgerKillMatrix>[0]> = {}): ReturnType<typeof runClearLedgerKillMatrix> =>
    runClearLedgerKillMatrix({ workspaceDir: ws, outDir: path.join(root, 'out'), repeatClean: 1, bugIds: ['meals-cap'], ...over });
  const body = (id: string): string[] => [
    "import { apiCall, apiSignInAs } from './support.ts';", `test('${id}', async () => {`, "  const token = await apiSignInAs('employee');",
    "  const response = await apiCall('GET', '/api/budgets', { token });", `  expect(response.status, '${id}.1.a').toBe(200);`, '});',
  ];
  // Were the draft in the suite, it would be reported as a case that always fails.
  const fileOf = delivered(ws, { 'jobs-001': spec('jobs-001', body('jobs-001')), 'jobs-003': spec('jobs-003', ["test('jobs-003', () => { expect(1, 'jobs-003.1.a').toBe(2); });"]) }, ['jobs-003']);
  const report = await run();
  assert.deepEqual([report.total_cases, report.stable_cases, report.flaky_excluded, report.unverified_excluded, report.partial], [1, ['jobs-001'], [], ['jobs-003'], true]);
  assert.match(killMatrixMarkdown(report), /- Unverified drafts, not part of the suite and not run: jobs-003/);
  await assert.rejects(run({ caseIds: ['jobs-003'] }), /these cases are unverified, so their drafts are not measured: jobs-003/);
  for (const [what, damage, message] of UNCLEAR) {
    const manifest = fs.readFileSync(path.join(ws, 'work', 'automation', 'web-jobs.json'), 'utf8');
    damage(ws, fileOf);
    await assert.rejects(run(), message, what);
    assert.deepEqual(fs.readdirSync(path.join(root, 'out')), ['kill-matrix.invalid.json'], what);
    fs.rmSync(path.join(ws, 'work', 'automation', 'web-visits.json'), { force: true });
    fs.writeFileSync(path.join(ws, 'work', 'automation', 'web-jobs.json'), manifest);
  }
});

test('bundle (bench-only): it carries no draft that nobody accepted, also not one of an earlier export', async (t) => {
  const root = tempDir(t);
  const workspaceOf = (name: string): string => {
    const ws = path.join(root, name);
    initWorkspace('baseline-clean', ws);
    return ws;
  };
  const ws = workspaceOf('ws');
  const out = path.join(root, 'bundle');
  const specsOf = (): string[] => fs.readdirSync(path.join(out, 'e2e-web')).filter((name) => name.endsWith('.spec.ts')).sort();
  delivered(ws, threeSpecs(), []);
  exportBundle(ws, out);
  assert.deepEqual(specsOf(), ['jobs-001.spec.ts', 'jobs-002.spec.ts', 'jobs-003.spec.ts']);

  delivered(ws, threeSpecs(), ['jobs-003']);
  fs.writeFileSync(path.join(ws, 'e2e', 'web', 'more.spec.ts'), spec('jobs-003'));
  exportBundle(ws, out);
  assert.deepEqual(specsOf(), ['jobs-001.spec.ts', 'jobs-002.spec.ts']);
  assert.ok(fs.existsSync(path.join(out, 'e2e-web', 'support.ts')), 'the helper is still there');

  for (const [index, [what, damage, message]] of UNCLEAR.entries()) {
    const unclear = workspaceOf(`unclear-${index}`);
    damage(unclear, delivered(unclear, threeSpecs(), ['jobs-003']));
    const target = path.join(root, `bundle-${index}`);
    assert.throws(() => exportBundle(unclear, target), message, what);
    assert.equal(fs.existsSync(target), false, `${what}: nothing was written`);
  }
});

// ================================================================ 11. a real server, a real browser, the real jail

type Application = { url: string; seen: string[]; created: () => number; set: (change: Partial<{ build: string; answer: string }>) => void; stop: () => Promise<void> };

/** The jobs page of the field service with state of its own. `answer` is what the list shows for a new job. */
async function application(t: Cleanup, start: { build?: string; answer?: string } = {}): Promise<Application> {
  const now = { build: 'a', answer: 'Job 1', ...start };
  const jobs: string[] = [];
  const seen: string[] = [];
  let created = 0;
  const script = (): string => `/* build ${now.build} */
document.querySelector('#new').addEventListener('click', async () => {
  const answer = await fetch('/api/jobs', { method: 'POST' });
  document.querySelector('ul').innerHTML = '<li>' + (await answer.json()).title + '</li>';
});`;
  const page = '<!doctype html><html lang="en"><title>Jobs</title><main><h1>Jobs</h1><button id="new">New job</button><button>New job from template</button><ul></ul></main><script src="/app.js"></script></html>';
  const server = http.createServer((req, res) => {
    const target = `${req.method} ${req.url}`;
    seen.push(target);
    const send = (status: number, type: string, body: string): void => void res.writeHead(status, { 'content-type': type }).end(body);
    if (target === 'GET /' || target === 'GET /jobs') return send(200, 'text/html; charset=utf-8', page);
    if (target === 'GET /app.js') return send(200, 'text/javascript', script());
    if (target === 'GET /health') return send(200, 'application/json', '{"ok":true}');
    if (target === 'GET /api/jobs') return send(200, 'application/json', JSON.stringify({ last: jobs.at(-1) ?? null, templates: ['Boiler repair'] }));
    if (target === 'POST /api/jobs') {
      created += 1;
      jobs.push('Boiler repair');
      return send(201, 'application/json', JSON.stringify({ title: now.answer }));
    }
    if (target === 'GET /api/invoices') return send(500, 'application/json', '{"error":"no such table"}');
    return send(404, 'application/json', '{"error":"not found"}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  t.after(stop);
  return { url: ['http:', '', `127.0.0.1:${(server.address() as AddressInfo).port}`].join('/'), seen, created: () => created, set: (change) => void Object.assign(now, change), stop };
}

/** Everything as a customer runs it: no injected suite, no injected runner, no injected page. */
const LIVE = { suiteExecutor: undefined, packetSpecRunner: undefined, appBuild: undefined } satisfies Partial<EngineOptions>;

test('live: fresh instances, a real strict mode error that the draft fix repairs, and a server error that goes to triage', async (t) => {
  const shared = await application(t);
  const fresh: Array<Application & { request: FreshInstanceRequest }> = [];
  const r = rig(t, { jobs: [caseOf('jobs-001'), apiCase('jobs-002'), apiCase('jobs-003')] }, { url: shared.url });
  const [web, , invoices] = r.areas[0].cases;
  r.answers.author = (testCase) => (testCase === invoices ? specOf(testCase).replace('/api/jobs', '/api/invoices') : specOf(testCase));
  r.answers.fix = () => ({ result: 'patched', spec_source: specOf(web, { exact: true }) });
  const outcome = await r.run({
    ...LIVE,
    ephemeralTargetProvider: async (request) => {
      const app = await application(t);
      fresh.push({ ...app, request });
      return { apiUrl: app.url, webUrl: app.url, stop: app.stop };
    },
  });
  assert.equal(outcome.status, 'awaiting_decision', outcome.message);

  // 5.1 looked at the shared target, and the author saw the page.
  assert.equal(r.authors().length, 2);
  const authorOf = (kind: string): JobRequest => r.authors().find((req) => req.jobId.startsWith(`automation-${kind}-packet:`))!;
  assert.match(authorOf('web').prompt, /New job from template/);

  // 5.3 and 5.4b: the draft matches two buttons, the fix names one.
  const [fix] = r.fixes();
  assert.equal(r.fixes().length, 1);
  assert.match(fix.prompt, /strict mode violation: getByRole\('button', \{ name: 'New job' \}\) resolved to 2 elements/);
  assert.match(fix.prompt, /Page the run ended on/);
  assert.deepEqual([r.entry('jobs-001')!.status, r.entry('jobs-001')!.draft_fix_rounds, r.entry('jobs-002')!.status, r.entry('jobs-003')!.status], ['verified', 1, 'verified', 'failed']);
  assert.deepEqual(r.manifest('web', 'jobs').specs.map((entry) => [entry.state, entry.verification_mode]), [['verified', 'fresh+repeat']]);

  // An instance is used by one run and is gone afterwards. A draft that failed got one more, for the recorder.
  assert.deepEqual(fresh.map((app) => [app.request.case_id, app.request.purpose, app.created()]).sort(), [
    ['jobs-001', 'diagnostic', 0], ['jobs-001', 'verify', 0], ['jobs-001', 'verify', 1], ['jobs-001', 'verify', 1], ['jobs-002', 'verify', 0], ['jobs-002', 'verify', 0],
    ['jobs-003', 'diagnostic', 0], ['jobs-003', 'verify', 0],
  ]);
  for (const app of fresh) await assert.rejects(fetch(`${app.url}/health`));

  // Stage 6 runs on the shared target. The server error is a failure of the application, seen twice.
  const evidence = JSON.parse(fs.readFileSync(path.join(r.control, 'stage5-evidence', 'jobs-003.json'), 'utf8')) as {
    verdict: { class: string }; errors: Array<{ message: string; line: number | null }>; last_failed_step_index: number; passed_on_diagnostic_rerun: boolean;
    diagnostic_trace: { calls: Array<{ method: string; path: string; status: number; response_shape: unknown }> };
  };
  assert.equal(evidence.verdict.class, 'app-suspect');
  assert.match(evidence.errors[0].message, /jobs-003\.1\.a[\s\S]*Expected: 200\nReceived: 500/);
  assert.deepEqual([evidence.errors[0].line! > 1, evidence.last_failed_step_index], [true, 0]);
  // The recorder saw the call from inside the real jail, and kept what the answer is made of and not what it says.
  assert.deepEqual(evidence.diagnostic_trace.calls.map(({ method, path: to, status, response_shape }) => [method, to, status, response_shape]), [['GET', '/api/invoices', 500, { error: 'string' }]]);
  assert.equal(evidence.passed_on_diagnostic_rerun, false);
  assert.doesNotMatch(JSON.stringify(evidence.diagnostic_trace), /no such table/);
  assert.match(fix.prompt, /## Calls of one more run of this draft[^\n]*\n\{"untrusted":true,"passed_on_this_rerun":false,[^\n]*"GET \/jobs","status":200/);
  assert.deepEqual([outcome.state.executionSummary!.passed, outcome.state.executionSummary!.failingCases], [2, ['jobs-003']]);
  assert.ok(shared.created() > 0);
});

test('live: without a provider the shared target is asked twice, and a build that breaks an accepted spec opens no fix', async (t) => {
  const app = await application(t);
  const r = rig(t, { jobs: [caseOf('jobs-001')] }, { url: app.url });
  r.answers.author = (testCase) => specOf(testCase, { exact: true });
  assert.equal((await r.run({ ...LIVE, ...authoring })).status, 'completed');
  assert.equal(app.created(), 2);
  assert.equal(r.entry('jobs-001')!.status, 'verified-shared');
  assert.ok(r.entry('jobs-001')!.app_build_sha256, 'the served bundle names the build');
  assert.equal((await r.run({ ...LIVE, ...authoring })).status, 'completed');
  assert.equal(app.created(), 2, 'the same bundle, so nothing runs');

  app.set({ build: 'b', answer: 'Nothing' });
  assert.equal((await r.run({ ...LIVE, ...authoring })).status, 'completed');
  assert.deepEqual([r.entry('jobs-001')!.status, r.entry('jobs-001')!.accepted_once], ['failed', true]);
  assert.deepEqual([r.authors().length, r.fixes().length], [1, 0]);

  // An instance of another build answers for another application.
  const other = await application(t, { build: 'c' });
  app.set({ build: 'd', answer: 'Job 1' });
  await assert.rejects(r.run({ ...LIVE, ...authoring, ephemeralTargetProvider: async () => ({ apiUrl: other.url, webUrl: other.url, stop: other.stop }) }), (error) => {
    assert.ok(isInfraError(error));
    assert.equal(error.record.code, 'bundle_drift');
    return true;
  });
  assert.deepEqual(other.seen.filter((line) => line.includes('/api/')), [], 'no spec ran there');
});

/** A design with a stimulus contract: the job somebody creates is the last one of the list. */
const stimulusCase = (id: string): TestCase => apiCase(id, {
  steps: [{ kind: 'check', action: 'create the job "Boiler repair" and ask for the list', expected: 'the list ends with it', sources: ['PRD P1'], items: [{ id: `${id}.1.a`, kind: 'expectation', text: 'the last job of the list', sources: ['PRD P1'], expected_kind: 'literal', expected_value: 'Boiler repair' }] } as unknown as CaseStep],
  stimulus_contract: { kind: 'state-change', stimulus_marker: 'create-job', stimulus_action: 'The dispatcher creates a job', outcome_item_ids: [`${id}.1.a`], discriminating_data: 'A new instance has no job, so the last one is the job of the test' },
});
const enforcedRig = (t: Cleanup, cases: TestCase[], url: string): Rig => rig(t, { jobs: cases }, {
  url,
  profile: (raw) => { raw.test_design.enforce = true; },
  shape: (output) => {
    const [rule] = output.rules;
    const ruleId = `${rule.source}-R1`;
    return {
      ...output, schema_version: 3,
      statement_parts: [{ statement_id: rule.source, parts: [{ part_id: 'p1', text: RULE_TEXT, kind: 'testable', rule_ids: [ruleId] }] }],
      rules: [{ ...rule, rule_id: ruleId, rule_kind: 'plain', design_exempt: { reason: 'The statement names no limit and no transition.' } }],
      cases: output.cases.map((testCase) => ({ ...testCase, covers_rules: [ruleId] })),
    } as AreaCasesOutput;
  },
});
/** `blind` looks at something the new job does not change. */
const stimulusSpec = (testCase: TestCase, blind: boolean): string => [
  `// case: ${testCase.id}`, '// tickets: [none]', `// name: ${testCase.title}`, '// tags: [regression]',
  "import { test, expect } from '@playwright/test';", "import { apiCall } from './support.ts';",
  `test('${testCase.id}', async () => {`,
  "  await test.step('stimulus: create-job', async () => {", "    await apiCall('POST', '/api/jobs');", '  });',
  "  const after = await apiCall('GET', '/api/jobs');",
  `  expect(after.body.${blind ? 'templates[0]' : 'last'}, '${testCase.id}.1.a').toBe('Boiler repair');`,
  '});', '',
].join('\n');

test('live: a spec that does not notice that its stimulus is gone is not accepted, and every deletion run gets its own instance', async (t) => {
  const shared = await application(t);
  const r = enforcedRig(t, [stimulusCase('jobs-001'), stimulusCase('jobs-002')], shared.url);
  r.answers.author = (testCase) => stimulusSpec(testCase, testCase.id === 'jobs-002');
  r.answers.any = (req) => (req.jobId === 'strengthen:api:jobs:jobs-002' ? { parsed: { case_id: 'jobs-002', result: 'finding', finding: 'Nothing to add.' } } : undefined);
  const fresh: Array<{ app: Application; request: FreshInstanceRequest }> = [];
  const provider: EphemeralTargetProvider = async (request) => {
    const app = await application(t);
    fresh.push({ app, request });
    return { apiUrl: app.url, webUrl: app.url, stop: app.stop };
  };
  const outcome = await r.run({ ...LIVE, ...authoring, ephemeralTargetProvider: provider });
  assert.equal(outcome.status, 'completed', outcome.message);
  assert.deepEqual([r.entry('jobs-001')!.status, r.entry('jobs-001')!.deletion_verdict], ['verified', 'sensitive'], r.entry('jobs-001')!.unverified_reason ?? '');
  assert.deepEqual([r.entry('jobs-002')!.status, r.entry('jobs-002')!.deletion_verdict, r.entry('jobs-002')!.accepted_once], ['unverified', 'blind', false]);
  assert.match(r.entry('jobs-002')!.unverified_reason!, /Deleting stimulus `create-job` still passed/);
  assert.equal(r.fixes().length, 0, 'a fix may not touch what a spec asserts');
  // Two runs, each on its own instance; then the copy without the stimulus, and the control run that has to pass.
  assert.deepEqual(fresh.map(({ app, request }) => [request.case_id, request.purpose, app.created()]), [
    ['jobs-001', 'verify', 1], ['jobs-001', 'verify', 1], ['jobs-001', 'stimulus-deletion', 0], ['jobs-001', 'stimulus-deletion', 1],
    ['jobs-002', 'verify', 1], ['jobs-002', 'verify', 1], ['jobs-002', 'stimulus-deletion', 0],
  ]);
  assert.equal(shared.created(), 0);
});

test('live: a blind draft of an API gets checks of an answer it already holds, and the real runner sees them notice that the event is gone', async (t) => {
  const shared = await application(t);
  const r = enforcedRig(t, [stimulusCase('jobs-001')], shared.url);
  const blind = stimulusSpec(r.areas[0].cases[0], true);
  const strong = blind.replace(/\}\);\n$/, "  expect(after.body.last, 'jobs-001.1.a').toBe('Boiler repair');\n});\n");
  assert.notEqual(strong, blind);
  r.answers.author = () => blind;
  r.answers.any = (req) => (req.jobId === 'strengthen:api:jobs:jobs-001' ? { parsed: { case_id: 'jobs-001', result: 'patched', spec_source: strong } } : undefined);
  const purposes: string[] = [];
  const outcome = await r.run({
    ...LIVE, ...authoring,
    ephemeralTargetProvider: async ({ purpose }) => {
      const app = await application(t);
      purposes.push(purpose);
      return { apiUrl: app.url, webUrl: app.url, stop: app.stop };
    },
  });
  assert.equal(outcome.status, 'completed', outcome.message);
  const entry = r.entry('jobs-001')!;
  assert.deepEqual([entry.status, entry.verification_mode, entry.deletion_verdict, entry.draft_fix_rounds], ['verified', 'fresh+repeat', 'sensitive', 0], entry.unverified_reason ?? '');
  assert.equal(r.read(r.specPath('jobs-001')), strong);
  assert.deepEqual(purposes, ['verify', 'verify', 'stimulus-deletion', 'verify', 'verify', 'stimulus-deletion', 'stimulus-deletion'], 'the draft of the author, then the new text with its control run');
});

test('infra: an instance for the deletion check that does not start is no result either', async (t) => {
  const r = enforcedRig(t, [stimulusCase('jobs-001')], 'http://127.0.0.1:4010');
  r.answers.author = (testCase) => stimulusSpec(testCase, false);
  const { provider } = instances(t, ({ purpose }) => (purpose === 'verify' ? {} : new Error('no container left')));
  await assert.rejects(r.run({ ...authoring, ephemeralTargetProvider: provider, packetSpecRunner: async ({ caseId }) => passed(caseId) }), (error) => {
    assert.ok(isInfraError(error));
    assert.deepEqual([error.record.code, error.record.case_id], ['server_start', 'jobs-001']);
    return true;
  });
  assert.deepEqual([r.entry('jobs-001')!.status, r.entry('jobs-001')!.accepted_once], ['unverified', false]);
});

test('timeouts: packet author and draft-fix roles cap wall-clock timeouts without raising a lower base timeout', () => {
  const base = loadRolesManifest().roles['automation-web'];
  assert.equal(packetAuthorRole({ ...base, timeout_seconds: undefined }, 'jobs', ['e2e/web/jobs-001.spec.ts'], 'work/stage5/packets/p.json', 2).timeout_seconds, 600);
  assert.equal(draftFixRole({ ...base, timeout_seconds: undefined }, 'jobs', 'e2e/web/jobs-001.spec.ts', 'work/stage5/draft-fix/f.json').timeout_seconds, 300);
  assert.equal(packetAuthorRole({ ...base, timeout_seconds: 900 }, 'jobs', ['e2e/web/jobs-001.spec.ts'], 'work/stage5/packets/p.json', 2).timeout_seconds, 600);
  assert.equal(packetAuthorRole({ ...base, timeout_seconds: 180 }, 'jobs', ['e2e/web/jobs-001.spec.ts'], 'work/stage5/packets/p.json', 2).timeout_seconds, 180);
  assert.equal(draftFixRole({ ...base, timeout_seconds: 120 }, 'jobs', 'e2e/web/jobs-001.spec.ts', 'work/stage5/draft-fix/f.json').timeout_seconds, 120);
});
