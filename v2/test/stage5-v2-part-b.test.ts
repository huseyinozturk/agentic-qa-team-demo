// Part B of the Stage 5 amendment of 28 December 2026
// (docs/adr/stage5-packet-decomposition.md): how far a draft came, which failures may
// open a draft fix, what such a fix may change, and one repair for a cluster of drafts.
// `$0`: every model is a function of this file.
//
// Two corpora are the core of it (Gate 0). Every patch of the first one would teach a
// test to accept something, so all of them have to be refused. The second one holds
// repairs of real slips of an author, and at least nine of ten have to pass.
//
// The application is invented (jobs of a field service). The last test starts the bench
// target, because its provider is bench-only code of its own.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import YAML from 'yaml';
import { EMPTY_USAGE, FakeAdapter, type AdapterResult, type JobRequest } from '../adapters/index.ts';
import { ROOT } from '../../control/lib.ts';
import { appTreeSha256 } from '../evals/clearledger/overlay.ts';
import { createClearLedgerEphemeralTargetProvider } from '../evals/clearledger/ephemeral-target.ts';
import { runPipeline, type EngineOptions, type EngineOutcome } from '../orchestrator/engine.ts';
import { parse } from '../orchestrator/audit-rework.ts';
import { InfraError } from '../orchestrator/infra-error.ts';
import { initProjectWorkspace } from '../orchestrator/project-init.ts';
import { runProjectSpecs } from '../orchestrator/project-runner.ts';
import type { RunRecord } from '../orchestrator/runner.ts';
import { loadRunState } from '../orchestrator/state.ts';
import { classifyFailure, detectFailureClusters, mayFix, type ClusterContext, type FailedSpec, type FailureInput } from '../orchestrator/stage5/classify.ts';
import { applyRewrites, locatorRewrites } from '../orchestrator/stage5/cluster-repair.ts';
import { buildContractSlice, loadContractIndex, MAX_ENDPOINT_INDEX_TOKENS, type ContractSlice } from '../orchestrator/stage5/contract-slice.ts';
import { formatPooledShapes, MAX_POOLED_SHAPES_BYTES, maskTexts, pooledShapes, receivedTexts, type DiagnosticCall, type DiagnosticRun, type ValueShape } from '../orchestrator/stage5/diagnostic-recorder.ts';
import { payloadChangeProblem } from '../orchestrator/stage5/doc-bound.ts';
import { checkDraftFix, type DraftFixInput, type DraftFixVerdict } from '../orchestrator/stage5/draft-guard.ts';
import { MAX_DRAFT_FIX_TURNS, NOT_REACHED_FILE, writeNotReached } from '../orchestrator/stage5/driver.ts';
import { loadDraft } from '../orchestrator/stage5/drafts.ts';
import { ledgerEntry, loadLedger, type LedgerEntry } from '../orchestrator/stage5/ledger.ts';
import { pinnedSpecPaths } from '../orchestrator/stage5/plan.ts';
import { MAX_DRAFT_FIX_PROMPT_BYTES } from '../orchestrator/stage5/prompts.ts';
import { byteLength, estimateTokens } from '../orchestrator/stage5/shared.ts';
import { calledEndpoints, httpCallsIn, payloadFields } from '../orchestrator/stage5/spec-calls.ts';
import { difference, isWordForWord, MAX_COMPARE_STEPS, specFacts, type CompareOptions } from '../orchestrator/stage5/spec-compare.ts';
import { exportedValues, withSupportImport } from '../orchestrator/stage5/support-import.ts';
import { failedStepIndex, failedStepInfo, verifyCase, type CaseInput, type DiagnosticRunner, type FailedStepInfo, type PacketSpecRunner, type VerifyContext } from '../orchestrator/stage5/verify.ts';
import { validateTargetProfile, type TargetProfile } from '../profile.ts';
import type { AreaCasesOutput, AutomationAreaOutput, CaseCheckItem, CaseStep, TestCase } from '../schemas.ts';

type Cleanup = { after: (fn: () => void | Promise<void>) => void };

function tempDir(t: Cleanup, prefix = 'part-b-'): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function put(root: string, relative: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
  fs.writeFileSync(path.join(root, relative), text);
}
const local = (port: number | string): string => ['http:', '', `127.0.0.1:${port}`].join('/');
/** Replaces the one place that says `from`. A fixture that no longer has it is an error of this file. */
function swap(source: string, from: string, to: string): string {
  assert.equal(source.split(from).length, 2, `the fixture says it once: ${from}`);
  return source.replace(from, () => to);
}

const FENCE = '```';
type MeDocument = 'new' | 'old' | 'other' | 'silent';
/** The document of the customer. What it says about `GET /api/me` differs: the new place of the name, the old one, an answer without a name, or nothing. */
const apiDocument = (me: MeDocument): string => `# Field service API

### POST /api/jobs

| Field | Type | Required | Rules |
|---|---|---|---|
| \`title\` | string | yes | 3-120 characters |
| \`priority\` | string | no | one of \`low\`, \`normal\`, \`urgent\` |
| \`hours\` | number | yes | between 1 and 24 |
| \`note\` | string | no | a free text |

**Response** \`201\`

${FENCE}json
{ "job": { "id": "j-1", "title": "Boiler repair", "state": "open" } }
${FENCE}
${me === 'silent' ? '' : `
### GET /api/me

**Response** \`200\`

${FENCE}json
${{ new: '{ "user": { "id": "u-1", "name": "Somebody" } }', old: '{ "id": "u-1", "name": "Somebody" }', other: '{ "user": { "id": "u-1" }, "role": "dispatcher" }' }[me]}
${FENCE}
`}`;

const item = (id: string, kind: CaseCheckItem['kind'], text: string, over: Partial<CaseCheckItem> = {}): CaseCheckItem =>
  ({ id, kind, text, source: 'PRD P1', ...over }) as CaseCheckItem;
const step = (kind: CaseStep['kind'], action: string, items: CaseCheckItem[]): CaseStep => ({ kind, action, expected: 'as the items say', sources: ['PRD P1'], items }) as CaseStep;

/** A case with a setup of two checks, one event, and two checks of its outcome. */
const API_CASE: TestCase = {
  id: 'jobs-001', title: 'Finish a job', type: 'api', suite: 'regression', group: 'G1', tickets: [], status: 'ready', covers_rules: ['R1'], can_fail_rationale: 'The state stays open when the rule is broken.',
  steps: [
    step('setup', 'send GET /api/me as the dispatcher', [item('jobs-001.1.a', 'setup', 'the dispatcher is signed in', { expected_value: 'Dana Reyes' })]),
    step('setup', 'send POST /api/jobs for a new job', [item('jobs-001.2.a', 'setup', 'the job is created', { expected_value: 201 })]),
    step('check', 'finish the job', [item('jobs-001.3.a', 'expectation', 'the state of the job', { expected_value: 'done' }), item('jobs-001.3.b', 'expectation', 'the job has no warning', { expected_value: 0 })]),
  ],
  stimulus_contract: { kind: 'state-change', stimulus_marker: 'finish-job', stimulus_action: 'The dispatcher finishes the job', outcome_item_ids: ['jobs-001.3.a'], discriminating_data: 'A new job is open, so only the event makes it done' },
} as TestCase;
const API_SPEC = `// case: jobs-001
// tickets: [none]
// name: Finish a job
// tags: [regression]
import { test, expect } from '@playwright/test';
import { apiCall } from './support.ts';

test('jobs-001', async () => {
  const me = await apiCall('GET', '/api/me');
  expect(me.body.name, 'jobs-001.1.a').toBe('Dana Reyes');
  const created = await apiCall('POST', '/api/jobs', { title: 'AB', hours: 2 });
  expect(created.status, 'jobs-001.2.a').toBe(201);
  const address = \`/api/jobs/\${created.body.job.id}\`;
  await test.step('stimulus: finish-job', async () => {
    await apiCall('PATCH', address, { state: 'done' });
  });
  const after = await apiCall('GET', address);
  expect(after.body.job.state, 'jobs-001.3.a').toBe('done');
  expect(after.body.job.warnings, 'jobs-001.3.b').toHaveLength(0);
});
`;
const API_SPEC_PATH = 'e2e/web/jobs-001-finish-a-job.spec.ts';
const lineOf = (source: string, text: string): number => {
  const at = source.split('\n').findIndex((line) => line.includes(text));
  assert.ok(at >= 0, text);
  return at + 1;
};

const callOf = (index: number, target: string, status: number, over: Partial<DiagnosticCall> = {}): DiagnosticCall => {
  const [method, to] = target.split(' ');
  return { index, method, path: to, status, content_type: 'application/json', response_shape: { ok: 'boolean' }, error_code: null, validation_fields: [], truncated: false, refused: null, ...over };
};
const runOf = (calls: DiagnosticCall[], passed = false): DiagnosticRun => ({ trace: { version: 1, untrusted: true, calls, total_calls: calls.length, truncated: false }, passed_on_diagnostic_rerun: passed });
const refusing = (index: number, target: string, field: string | null, status = 400): DiagnosticCall =>
  callOf(index, target, status, { error_code: 'VALIDATION_FAILED', response_shape: null, validation_fields: [{ field, message: 'the value is not allowed' }] });
const ME_NOW = callOf(1, 'GET /api/me', 200, { response_shape: { user: { id: 'string', name: 'string' } } });
/** The same answer as the draft of the author expects it. */
const ME_AS_READ = callOf(1, 'GET /api/me', 200, { response_shape: { id: 'string', name: 'string' } });
const CREATED = callOf(2, 'POST /api/jobs', 201, { response_shape: { job: { id: 'string', title: 'string', state: 'string' } } });
const FINISHED = callOf(3, 'PATCH /api/jobs/{id}', 200, { response_shape: { job: { id: 'string', state: 'string' } } });
const READ = callOf(4, 'GET /api/jobs/{id}', 200, { response_shape: { job: { id: 'string', state: 'string', warnings: [] } } });

function sliceOf(t: Cleanup, me: MeDocument, testCase = API_CASE, maxTokens?: number): ContractSlice {
  const ws = tempDir(t);
  put(ws, 'inputs/docs/API.md', apiDocument(me));
  const slice = buildContractSlice(loadContractIndex(ws), [testCase], { maxTokens });
  assert.ok(slice, 'the case names a documented endpoint');
  return slice;
}
/** The same documents in a prompt that has no room for the answer of `GET /api/me`. */
function cutSliceOf(t: Cleanup, me: MeDocument): ContractSlice {
  const slice = sliceOf(t, me, API_CASE, 60);
  assert.equal(slice.truncated, true);
  assert.ok(slice.sections.every((section) => section.path !== '/api/me' || section.response_paths.length === 0), slice.text);
  return slice;
}

// ================================================================ 1. where a run failed

test('failed step: the item or the line says which step failed, and whether that was before, in or after the event', () => {
  const info = (errors: Array<{ message: string; line: number | null }>, source = API_SPEC): FailedStepInfo => failedStepInfo(errors, source, API_CASE);
  const at = (text: string, message = 'Error: boom'): FailedStepInfo => info([{ message, line: lineOf(API_SPEC, text) }]);
  const named = (id: string): FailedStepInfo => info([{ message: `Error: ${id}\n\nexpect(received).toBe(expected)\n\nExpected: 1\nReceived: 2`, line: null }]);
  assert.deepEqual(named('jobs-001.1.a'), { stepIndex: 0, itemId: 'jobs-001.1.a', itemKind: 'setup', stepKind: 'setup', phase: 'before-oracle' });
  assert.deepEqual(named('jobs-001.2.a'), { stepIndex: 1, itemId: 'jobs-001.2.a', itemKind: 'setup', stepKind: 'setup', phase: 'before-oracle' });
  assert.deepEqual(named('jobs-001.3.b'), { stepIndex: 2, itemId: 'jobs-001.3.b', itemKind: 'expectation', stepKind: 'check', phase: 'oracle' });

  // An error without an item: its line stands before, inside or behind the event.
  assert.deepEqual([at("apiCall('GET', '/api/me')").phase, at("apiCall('POST', '/api/jobs'").phase, at('const address').phase], ['before-oracle', 'before-oracle', 'before-oracle']);
  assert.deepEqual(at("apiCall('PATCH'"), { stepIndex: 2, itemId: null, itemKind: null, stepKind: 'check', phase: 'in-stimulus' });
  // Reading the value of an outcome check is part of that check.
  assert.deepEqual([at("'jobs-001.3.a'").itemId, at("'jobs-001.3.a'").phase], ['jobs-001.3.a', 'oracle']);
  // The whole test, a line that is none, and no line at all prove nothing.
  for (const nothing of [at("test('jobs-001'"), info([{ message: 'Error: boom', line: 999 }]), info([{ message: 'Error: boom', line: null }]), info([])]) assert.deepEqual([nothing.itemId, nothing.phase], [null, 'unknown']);

  // What the application answers may look like the name of an item. Only the first line of the error counts.
  assert.equal(info([{ message: 'Error: jobs-001.3.a\n\nReceived: "jobs-001.1.a"', line: null }]).phase, 'oracle');
  assert.equal(info([{ message: 'Error: boom\n\nReceived: "jobs-001.1.a"', line: null }]).phase, 'unknown');

  // A helper of the spec runs where it is called, and one that is handed on could run at any time.
  const helper = swap(swap(API_SPEC, "test('jobs-001'", "async function create() {\n  return apiCall('POST', '/api/jobs', { title: 'AB', hours: 2 });\n}\ntest('jobs-001'"), "await apiCall('POST', '/api/jobs', { title: 'AB', hours: 2 });\n  expect", 'await create();\n  expect');
  const inHelper = (source: string): string => info([{ message: 'Error: boom', line: lineOf(source, "return apiCall('POST'") }], source).phase;
  assert.equal(inHelper(helper), 'before-oracle');
  assert.equal(inHelper(swap(helper, 'const address', 'setTimeout(create, 1);\n  const address')), 'unknown');
  // A check of an outcome inside the event is still one, and a second round of a loop is no "before".
  const looped = swap(swap(API_SPEC, "  const me = await", "  for (const _ of [1, 2]) {\n  const me = await"), "toHaveLength(0);", 'toHaveLength(0);\n  }');
  assert.equal(info([{ message: 'Error: boom', line: lineOf(looped, "apiCall('GET', '/api/me')") }], looped).phase, 'unknown');

  assert.equal(failedStepIndex([{ message: 'Error: jobs-001.2.a', line: null }], API_SPEC, API_CASE), 1, 'the older function still answers');
  assert.equal(failedStepIndex([], API_SPEC, API_CASE), null);
});

const rawProfile = (url = local(4010)): Record<string, any> => ({
  version: 1,
  project: 'field-service',
  sources: { docs: [{ path: 'docs/PRD.md', prefix: 'PRD', kind: 'prd' }], intake_mode: 'free-text', hierarchy: ['PRD'] },
  surfaces: { api: { base_url: url, enabled: true, health_path: '/health' }, web: { base_url: url, enabled: true } },
  target: { allow_hosts: ['127.0.0.1'], environment: 'test', routes: ['/jobs', '/invoices'] },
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
function profileOf(raw = rawProfile()): TargetProfile {
  const result = validateTargetProfile(raw);
  if ('errors' in result) throw new Error(result.errors.join('\n'));
  return result.profile;
}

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
const passed = (caseId: string): RunRecord => ({ caseId, ok: true });
const failedWith = (caseId: string, message: string, more: Partial<RunRecord> = {}): RunRecord => ({ caseId, ok: false, error: message, errors: [{ message, line: null }], failureClass: null, ...more });

/** A workspace with one spec, and the check of 5.3 on it. */
function checkOf(t: Cleanup, runSpec: PacketSpecRunner, over: { deletion?: PacketSpecRunner; afterFix?: boolean; enforceDesign?: boolean } = {}): { result: ReturnType<typeof verifyCase>; warnings: string[] } {
  const ws = tempDir(t);
  put(ws, 'e2e/web/support.ts', SUPPORT);
  put(ws, API_SPEC_PATH, API_SPEC);
  const warnings: string[] = [];
  const context: VerifyContext = {
    workspaceDir: ws, controlDir: tempDir(t), profile: profileOf(), appBuildSha256: null, enforceDesign: over.enforceDesign ?? true, runSpec, ...(over.deletion ? { runDeletion: over.deletion } : {}), secrets: [], warn: (message) => void warnings.push(message),
  };
  const input: CaseInput = { testCase: API_CASE, area: 'jobs', kind: 'api', areaCases: [API_CASE], specPath: API_SPEC_PATH, ...(over.afterFix === undefined ? {} : { afterFix: over.afterFix }) };
  return { result: verifyCase(context, input), warnings };
}

test('runner: an error that a helper threw points to the line of the spec that called it', async (t) => {
  const ws = tempDir(t);
  put(ws, API_SPEC_PATH, API_SPEC);
  put(ws, 'e2e/web/playwright.config.mjs', 'export default {};\n');
  const error = (message: string, over: object): object => ({ message, ...over });
  const inHelper = { file: path.join(ws, 'e2e/web/support.ts'), line: 12 };
  const stackOf = (...frames: string[]): string => ['Error: no token', ...frames.map((frame) => `    at ${frame}`)].join('\n');
  const errors = [
    error('in the spec', { location: { file: path.join(ws, API_SPEC_PATH), line: 10 } }),
    error('in a helper', { location: inHelper, stack: stackOf(`signIn (${inHelper.file}:12:9)`, `${path.join(ws, API_SPEC_PATH)}:18:3`) }),
    error('in a named function', { stack: stackOf(`\u001b[2msetup (${path.join(ws, API_SPEC_PATH)}:7:3)\u001b[22m`) }),
    error('somewhere else', { location: inHelper, stack: stackOf('run (node:internal/process:95:5)', `${path.join(ws, 'e2e/web/other.spec.ts')}:3:3`) }),
    error('without a stack', { location: inHelper }),
  ];
  const [record] = await runProjectSpecs({
    workspaceDir: ws, profile: profileOf(), caseIds: ['jobs-001'], specPreflight: () => [], artifactsDir: path.join(ws, 'results'), failureDetails: true,
    runCommand: async (_args, env) => {
      put(path.dirname(env.PLAYWRIGHT_JSON_OUTPUT_NAME!), path.basename(env.PLAYWRIGHT_JSON_OUTPUT_NAME!), JSON.stringify({ suites: [{ specs: [{ tests: [{ results: [{ status: 'failed', errors }] }] }] }] }));
      return { status: 1, stdout: '', stderr: '', timedOut: false };
    },
  });
  assert.deepEqual(record.errors!.map(({ message, line }) => [message, line]), [['in the spec', 10], ['in a helper', 18], ['in a named function', 7], ['somewhere else', null], ['without a stack', null]]);
});

test('verify: the check says which of the two runs failed', async (t) => {
  for (const [failing, runs] of [[1, 1], [2, 2]] as const) {
    let count = 0;
    const check = await checkOf(t, async ({ caseId }) => ((count += 1) === failing ? failedWith(caseId, 'Error: jobs-001.3.a\n\nexpect(received).toBe(expected)\n\nExpected: "done"\nReceived: "open"') : passed(caseId))).result;
    assert.equal(check.result, 'failed', JSON.stringify(check));
    assert.deepEqual([check.attempt_failed, check.run_ids.length, check.last_failed_step_index], [failing, runs, 2]);
  }
  const good = await checkOf(t, async ({ caseId }) => passed(caseId), { deletion: async ({ workspaceDir, caseId }) => (fs.readFileSync(path.join(workspaceDir, API_SPEC_PATH), 'utf8').includes('PATCH') ? passed(caseId) : failedWith(caseId, 'Error: jobs-001.3.a\n\nexpect(received).toBe(expected) // Object.is equality\n\nExpected: "done"\nReceived: "open"')) }).result;
  assert.deepEqual([good.result, good.attempt_failed, good.deletion_verdict], ['accepted', null, 'sensitive']);
});

test('verify: after a draft fix only a sensitive deletion check accepts a spec', async (t) => {
  const always: PacketSpecRunner = async ({ caseId }) => passed(caseId);
  // Without its event the copy dies of something that is no check of the outcome, so nobody knows whether the spec notices.
  const undecided: PacketSpecRunner = async ({ workspaceDir, caseId }) => (fs.readFileSync(path.join(workspaceDir, API_SPEC_PATH), 'utf8').includes('PATCH') ? passed(caseId) : failedWith(caseId, 'TypeError: something broke'));
  const author = checkOf(t, always, { deletion: undecided });
  const written = await author.result;
  assert.deepEqual([written.result, written.deletion_verdict], ['accepted', 'inconclusive']);
  assert.match(author.warnings.join('\n'), /stimulus-deletion-inconclusive/);

  const fixed = await checkOf(t, always, { deletion: undecided, afterFix: true }).result;
  assert.deepEqual([fixed.result, fixed.deletion_verdict], ['unusable', 'inconclusive']);
  assert.match(fixed.result === 'unusable' ? fixed.reason : '', /after a draft fix only a sensitive deletion check accepts a spec, and this one is inconclusive/);
  for (const afterFix of [true, false]) {
    const blind = await checkOf(t, always, { deletion: always, afterFix }).result;
    assert.deepEqual([blind.result, blind.deletion_verdict], ['unusable', 'blind']);
  }
});

test('verify: a fixed spec has to notice that its event is gone, also where the design checks are off', async (t) => {
  const always: PacketSpecRunner = async ({ caseId }) => passed(caseId);
  const withoutEvent = (message: string): PacketSpecRunner => async ({ workspaceDir, caseId }) => (fs.readFileSync(path.join(workspaceDir, API_SPEC_PATH), 'utf8').includes('PATCH') ? passed(caseId) : failedWith(caseId, message));
  const verdictOf = async (deletion: PacketSpecRunner, afterFix: boolean): Promise<unknown[]> => {
    const check = await checkOf(t, always, { deletion, afterFix, enforceDesign: false }).result;
    return [check.result, check.deletion_verdict];
  };
  assert.deepEqual(await verdictOf(withoutEvent('Error: jobs-001.3.a\n\nexpect(received).toBe(expected) // Object.is equality\n\nExpected: "done"\nReceived: "open"'), true), ['accepted', 'sensitive']);
  assert.deepEqual(await verdictOf(withoutEvent('TypeError: something broke'), true), ['unusable', 'inconclusive'], 'no answer is no proof');
  assert.deepEqual(await verdictOf(always, true), ['unusable', 'blind']);
  // What an author wrote is not asked for it without the design checks.
  let asked = 0;
  assert.deepEqual(await verdictOf(async (request) => { asked += 1; return always(request); }, false), ['accepted', null]);
  assert.equal(asked, 0);
});

// ================================================================ 2. whose fault it is

const wrongValue = (id: string, received = '"open"'): string => `Error: ${id}\n\nexpect(received).toBe(expected) // Object.is equality\n\nExpected: "done"\nReceived: ${received}`;
const strictMode = (name: string): string => `Error: locator.click: Error: strict mode violation: getByRole('button', { name: '${name}' }) resolved to 2 elements:\n    1) <button>${name}</button>\n    2) <button>${name} from template</button>\n`;
const noControl = (name: string): string => `TimeoutError: locator.click: Timeout 5000ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: '${name}' })\n`;

test('classify: the zones, and which of them may open a draft fix', (t) => {
  const documents = sliceOf(t, 'new');
  const judge = (over: Partial<FailureInput> & { calls?: DiagnosticCall[]; line?: number; source?: string }): string => {
    const { calls, line = null, source = API_SPEC, ...input } = over;
    const errors = (Array.isArray(input.error) ? input.error : [input.error ?? '']) as string[];
    const verdict = classifyFailure({
      error: errors, attempt_failed: 1, spec_source: source, test_case: API_CASE, contract_slice: documents, ...(calls ? { diagnostic: runOf(calls) } : {}),
      step: { ...failedStepInfo(errors.map((message) => ({ message, line })), source, API_CASE), line }, ...input,
    });
    assert.equal(mayFix(verdict), verdict.zone === 'reach' || verdict.zone === 'script', verdict.reason);
    assert.equal(verdict.valueBlind === true, verdict.zone === 'reach', 'a draft that never reached its check may see no value');
    return `${verdict.class}/${verdict.zone}`;
  };
  const [EVENT, OUTCOME, SETUP] = [lineOf(API_SPEC, "apiCall('PATCH'"), wrongValue('jobs-001.3.a'), wrongValue('jobs-001.1.a', 'undefined')];
  const good = [ME_AS_READ, CREATED, FINISHED, READ];
  for (const [what, expected, input] of [
    // 1. The environment.
    ['a target that is gone', 'infra/infra', { error: 'Error: connect ECONNREFUSED 127.0.0.1:4010' }],
    ['the word of the runner', 'infra/infra', { error: SETUP, infra_error: { code: 'server_crash', message: 'gone' } as never }],
    // 2. A 5xx and a broken contract win over everything the draft did.
    ['a 5xx of the failed call', 'app-suspect/oracle', { error: SETUP, responses: [{ status: 503 }] }],
    ['a 5xx in the trace', 'app-suspect/oracle', { error: SETUP, calls: [callOf(1, 'GET /api/me', 500)] }],
    ['a 5xx behind a script error', 'app-suspect/oracle', { error: strictMode('Save'), calls: [callOf(1, 'GET /api/me', 502)] }],
    ['an answer against its contract', 'app-suspect/oracle', { error: SETUP, responses: [{ status: 200, off_contract: true }] }],
    ['a page that prints a 5xx', 'app-suspect/oracle', { error: noControl('Save'), aria_excerpt: '- heading "500 Internal Server Error"' }],
    // 3. Passed once, failed the second time.
    ['a second run that fails', 'state-dependent/state-dependent', { error: OUTCOME, attempt_failed: 2 }],
    ['the same in the setup', 'state-dependent/state-dependent', { error: SETUP, attempt_failed: 2 }],
    ['the same with two elements', 'state-dependent/state-dependent', { error: strictMode('Save'), attempt_failed: 2 }],
    ['the same with a refused call', 'state-dependent/state-dependent', { error: OUTCOME, attempt_failed: 2, calls: [ME_AS_READ, refusing(2, 'POST /api/jobs', 'title', 409)] }],
    ['a 5xx in the second run', 'app-suspect/oracle', { error: OUTCOME, attempt_failed: 2, responses: [{ status: 500 }] }],
    // 4. An error that proves itself.
    ['a static refusal', 'script/script', { error: null, static_findings: ['a.spec.ts:3 no-css: ...'] }],
    ['a name that does not exist', 'script/script', { error: 'ReferenceError: signIn is not defined' }],
    ['more than one element', 'script/script', { error: strictMode('Save') }],
    // 5. Before the first check of an outcome.
    ['a check of the setup', 'script/reach', { error: SETUP }],
    ['a helper that throws in the setup', 'script/reach', { error: 'Error: no token in the answer', line: lineOf(API_SPEC, "apiCall('POST'") }],
    ['an unlabelled check of the setup', 'script/reach', { error: 'Error: expect(received).toBe(expected)\n\nExpected: 201\nReceived: 400', line: lineOf(API_SPEC, "apiCall('POST'") }],
    ['a value that is missing in the setup', 'script/reach', { error: "TypeError: Cannot read properties of undefined (reading 'id')", line: lineOf(API_SPEC, 'const address') }],
    // 6. An outcome check after a refused call, or after a field that no answer had.
    ['an earlier refusal', 'script/reach', { error: OUTCOME, calls: [ME_AS_READ, refusing(2, 'POST /api/jobs', 'title'), callOf(3, 'PATCH /api/jobs/{id}', 404), callOf(4, 'GET /api/jobs/{id}', 404)] }],
    ['a field that no answer had', 'script/reach', { error: OUTCOME, calls: [ME_NOW, CREATED, FINISHED, READ] }],
    // 7. The event itself was refused over a field.
    ['an event refused over a field nobody named', 'script/reach', { error: OUTCOME, calls: [ME_AS_READ, CREATED, refusing(3, 'PATCH /api/jobs/{id}', 'signature'), READ] }],
    ['the same with 422', 'script/reach', { error: OUTCOME, calls: [ME_AS_READ, CREATED, refusing(3, 'PATCH /api/jobs/{id}', 'signature', 422), READ] }],
    ...[401, 403, 404, 409].map((status) => [`an event refused with ${status}, which no input explains`, 'app-suspect/oracle', { error: OUTCOME, calls: [ME_AS_READ, CREATED, refusing(3, 'PATCH /api/jobs/{id}', 'signature', status), READ] }]),
    ['an event refused over a stated value', 'app-suspect/oracle', { error: OUTCOME, calls: [ME_AS_READ, CREATED, refusing(3, 'PATCH /api/jobs/{id}', 'state'), READ] }],
    // 8. Everything went well, and the check disagrees.
    ['a clean way to the check', 'app-suspect/oracle', { error: OUTCOME, calls: good }],
    ['no trace at all', 'app-suspect/oracle', { error: OUTCOME }],
    ['an error in the event', 'app-suspect/oracle', { error: 'Error: boom', line: EVENT, calls: good }],
    ['an error that names nothing', 'app-suspect/oracle', { error: 'Error: boom' }],
  ] as Array<[string, string, Parameters<typeof judge>[0]]>) assert.equal(judge(input), expected, what);

  // A refusal of a value that the document allows is a broken contract, also in the setup.
  const valid = swap(API_SPEC, "title: 'AB'", "title: 'Boiler repair'");
  assert.equal(judge({ error: wrongValue('jobs-001.2.a', '400'), source: valid, calls: [ME_AS_READ, refusing(2, 'POST /api/jobs', 'title')] }), 'app-suspect/oracle');
  assert.equal(judge({ error: wrongValue('jobs-001.2.a', '400'), calls: [ME_AS_READ, refusing(2, 'POST /api/jobs', 'title')] }), 'script/reach', 'the draft sent too short a title');
  // An answer without a field that its document states is a finding, whatever the draft read before.
  assert.equal(judge({ error: SETUP, calls: [ME_NOW], contract_slice: sliceOf(t, 'old') }), 'app-suspect/oracle');
  assert.equal(judge({ error: SETUP, calls: [ME_NOW], contract_slice: cutSliceOf(t, 'old') }), 'app-suspect/oracle', 'also when the prompt had no room for that document');
  // A run that passed under the recorder says nothing about the failure.
  assert.equal(judge({ error: OUTCOME, diagnostic: runOf([ME_AS_READ, refusing(2, 'POST /api/jobs', 'title')], true) }), 'app-suspect/oracle');
});

test('classify: a refusal that the case is about, and one that the page asked for itself, are no broken way', (t) => {
  const refusal: TestCase = { ...API_CASE, steps: [API_CASE.steps[0], API_CASE.steps[1], step('check', 'send the job again', [item('jobs-001.3.a', 'expectation', 'the second one is refused with 409', { expected_value: 409 }), item('jobs-001.3.b', 'expectation', 'the job has no warning')])] };
  const verdict = (testCase: TestCase, calls: DiagnosticCall[]): string | undefined => classifyFailure({
    error: wrongValue('jobs-001.3.b', '1'), attempt_failed: 1, spec_source: API_SPEC, test_case: testCase, contract_slice: sliceOf(t, 'new', testCase), diagnostic: runOf(calls),
    step: failedStepInfo([{ message: wrongValue('jobs-001.3.b', '1'), line: null }], API_SPEC, testCase),
  }).zone;
  const conflict = [ME_AS_READ, CREATED, refusing(3, 'POST /api/jobs', null, 409), FINISHED, READ].map((call, i) => ({ ...call, index: i + 1 }));
  assert.equal(verdict(refusal, conflict), 'oracle', 'the case expects a 409');
  assert.equal(verdict(API_CASE, conflict), 'reach', 'and this one does not');
  assert.equal(verdict(API_CASE, [callOf(1, 'GET /api/session', 401), ...[ME_AS_READ, CREATED, FINISHED, READ].map((call, i) => ({ ...call, index: i + 2 }))]), 'oracle', 'the spec never asked for the session');
});

// ================================================================ 3. one cause behind many failures

test('clusters: only an element that no page of the area shows is drift, and everything a draft may have caused is not', () => {
  const failures = (message: (n: number) => string, over: Partial<FailedSpec> = {}): FailedSpec[] => [1, 2, 3].map((n) => ({ case_id: `jobs-00${n}`, spec_path: `e2e/web/jobs-00${n}.spec.ts`, error: message(n), step: { phase: 'in-stimulus', itemKind: null }, ...over }));
  const page = (...names: string[]): ClusterContext['pages'][number] => ({ nodes: names.map((name) => ({ role: 'button', name })), truncated: false });
  const none: ClusterContext = { pages: [page('Save'), page('Cancel')], not_seen_when_opened: [] };
  const causeOf = (list: FailedSpec[], context: ClusterContext = none): string | undefined => {
    const clusters = detectFailureClusters(list, 3, context);
    assert.equal(clusters.length, 1);
    return clusters[0].cause;
  };
  const missing = failures(() => noControl('Archive'));
  assert.equal(causeOf(missing), 'drift');
  assert.equal(detectFailureClusters(missing)[0].cause, undefined, 'without the pages nobody says why');
  assert.equal(detectFailureClusters(missing.slice(0, 2), 3, none).length, 0);

  assert.equal(causeOf(failures(() => strictMode('Save'))), 'repairable', 'the element is there twice');
  assert.equal(causeOf(missing, { ...none, pages: [...none.pages, page('Archive job')] }), 'repairable', 'another run ended on a page that has it');
  assert.equal(causeOf(missing, { ...none, not_seen_when_opened: [{ role: 'button', name: 'Archive' }] }), 'repairable', 'a dialog may hold what the atlas has not seen');
  assert.equal(causeOf(missing, { ...none, renamed: [{ role: 'button', name: 'Archive' }] }), 'repairable', 'the atlas knows its new name');
  assert.equal(causeOf(missing, { pages: [], not_seen_when_opened: [] }), 'repairable', 'nobody saw a page');
  assert.equal(causeOf(missing, { ...none, pages: [{ ...page('Save'), truncated: true }] }), 'repairable', 'the page goes on');
  assert.equal(causeOf(failures(() => noControl('Archive'), { step: { phase: 'before-oracle', itemKind: null } })), 'repairable', 'the drafts may not have come that far');
  assert.equal(causeOf(failures(() => noControl('Archive'), { step: { phase: 'unknown', itemKind: 'setup' } })), 'repairable');
  assert.equal(causeOf(failures(() => "Error: jobs-001.3.a\n\nexpect(locator).toHaveText(expected) failed\n\nLocator:  getByRole('status')\nExpected: \"a\"\nReceived: \"b\"\n")), 'symptom', 'a value was read');
  assert.equal(causeOf(failures((n) => `Error: page.goto: net::ERR_ABORTED at ${local(4010)}/jobs/${n}`)), 'drift');
  assert.equal(causeOf(failures((n) => `Error: page.goto: net::ERR_ABORTED at ${local(4010)}/jobs/${n}`, { step: { phase: 'before-oracle', itemKind: null } })), 'symptom');
});

// ================================================================ 4. comparing two specs

/** A spec whose names use each other a lot, so a step by step comparison has no end. */
function tangled(lines: number, last = "'done'"): string {
  const names = Array.from({ length: lines }, (_, n) => (n === 0 ? "  const v0 = 'x';" : `  const v${n} = [${Array.from({ length: Math.min(n, 6) }, (_, k) => `v${n - 1 - k}`).join(', ')}].join('-');`));
  return ["import { test, expect } from '@playwright/test';", "test('jobs-001', async ({ page }) => {", ...names, `  await page.getByLabel('Note').fill(v${lines - 1});`, `  await expect(page.getByRole('status'), 'jobs-001.3.a').toHaveText(${last});`, '});', ''].join('\n');
}
const factsOf = (source: string): ReturnType<typeof specFacts> => specFacts(parse(source));
function walkNodes(node: ts.Node, out: ts.Node[] = []): ts.Node[] {
  out.push(node);
  ts.forEachChild(node, (child) => void walkNodes(child, out));
  return out;
}
function compare(before: string, after: string, over: Partial<CompareOptions> = {}): { reason: string | null; used: number } {
  const [old, now] = [factsOf(before), factsOf(after)];
  const steps = { left: MAX_COMPARE_STEPS };
  const reason = difference(old.sf, now.sf, { old, now, narrow: false, drift: [], steps, ...over });
  return { reason, used: MAX_COMPARE_STEPS - steps.left };
}

test('spec compare: a large part that stayed the same costs no steps, and a change in it is still found', () => {
  const big = tangled(400);
  assert.deepEqual(compare(big, big), { reason: null, used: 0 });
  // One changed line at the end: everything before it is still the same word for word.
  const { reason, used } = compare(big, tangled(400, "'open'"));
  assert.match(reason!, /'done' became 'open'/);
  assert.ok(used < 200, `${used} steps`);
  // The first name feeds all others, so no line that uses them is the same any more, although it reads the same.
  const deep = compare(big, swap(big, "const v0 = 'x'", "const v0 = 'y'"));
  assert.notEqual(deep.reason, null);
  // The guard of a draft fix on such a file: the one change of a locator passes, and that of an expected value does not.
  const spec = (button: string, last?: string): string => swap(tangled(400, last), "  await expect(", `  await page.getByRole('button', { name: '${button}' }).click();\n  await expect(`);
  const guard = (after: string): DraftFixVerdict => checkDraftFix({ beforeSource: `// case: jobs-001\n${spec('Save')}`, afterSource: `// case: jobs-001\n${after}`, testCase: { ...API_CASE, stimulus_contract: undefined }, specPath: API_SPEC_PATH });
  assert.deepEqual(guard(spec('Save job')), { ok: true, problems: [] });
  assert.match(guard(spec('Save job', "'open'")).problems.join('\n'), /the expected value or the options of the matcher changed/);
});

test('spec compare: the short way never passes over a value, a shadow or a change in place', () => {
  const spec = (body: string, top = ''): string => `${top}\ntest('x', async ({ page }) => {\n  const wanted = ['done'];\n  ${body}\n  await expect(page.getByRole('status')).toHaveText(wanted[0]);\n});\n`;
  const plain = spec('');
  for (const [what, before, after] of [
    ['another value', plain, plain.replace("['done']", "['open']")],
    ['a value that is changed in place', plain, spec("wanted.push('open');")],
    ['a later assignment', plain, spec("wanted[0] = 'open';")],
    ['a name from outside that is shadowed', "const wanted = ['done'];\nexpect(1).toBe(wanted[0]);", "const wanted = ['open'];\nexpect(1).toBe(wanted[0]);"],
    ['a value two names away', "const a = 'done';\nconst b = a;\nexpect(1).toBe(b);", "const a = 'open';\nconst b = a;\nexpect(1).toBe(b);"],
    ['a line break after return', 'function f() { return 1; }\nexpect(f()).toBe(1);', 'function f() { return\n1; }\nexpect(f()).toBe(1);'],
  ] as Array<[string, string, string]>) {
    const [old, now] = [factsOf(before), factsOf(after)];
    const last = (facts: typeof old): Parameters<typeof isWordForWord>[0] => facts.sf.statements.at(-1)!;
    assert.equal(isWordForWord(last(old), last(now), old, now), false, what);
    assert.equal(isWordForWord(last(old), last(factsOf(before)), old, factsOf(before)), false || isWordForWord(last(old), last(old), old, old), `${what}: the same text is the same`);
  }
  const parameter = 'const f = (x) => x;\nconst g = (x) => expect(x).toBe(1);';
  const [old, now] = [factsOf(parameter), factsOf(`${parameter}\n`)];
  assert.equal(isWordForWord(old.sf.statements[1], now.sf.statements[1], old, now), true);
});

test('spec compare: a value is found behind an arrow, a default, another name and a name of another block', () => {
  const spec = (body: string, top = ''): string => `${top}\ntest('x', async ({ page }) => {\n  ${body}\n});\n`;
  const check = 'await expect(page.getByRole(\'status\')).toHaveText';
  for (const [what, before, after] of [
    ['the body of an arrow', spec(`${check}(wanted());`, "const EXPECTED = 'done';\nconst wanted = () => EXPECTED;"), spec(`${check}(wanted());`, "const EXPECTED = 'open';\nconst wanted = () => EXPECTED;")],
    ['the default of a destructured name', spec(`const { want = EXPECTED } = {} as any;\n  ${check}(want);`, "const EXPECTED = 'done';"), spec(`const { want = EXPECTED } = {} as any;\n  ${check}(want);`, "const EXPECTED = 'open';")],
    ['the default of a parameter in brackets', spec(`${check}(pick({}));`, "const EXPECTED = 'done';\nfunction pick({ want = EXPECTED }: any) { return want; }"), spec(`${check}(pick({}));`, "const EXPECTED = 'open';\nfunction pick({ want = EXPECTED }: any) { return want; }")],
    ['a name that moved out of another function', spec(`${check}(expected);`, "const expected = 'done';\nfunction unused() { const expected = 'open'; return expected; }"), spec(`const expected = 'open';\n  ${check}(expected);`, "const expected = 'done';\nfunction unused() { return 1; }")],
    ['a name that moved out of another block', spec(`{ const expected = 'open'; }\n  ${check}(expected);`, "const expected = 'done';"), spec(`const expected = 'open';\n  ${check}(expected);`, "const expected = 'done';")],
    ['a change through another name', spec(`const wanted = ['done'];\n  ${check}(wanted);`), spec(`const wanted = ['done'];\n  const alias = wanted ?? [];\n  alias.unshift('open');\n  ${check}(wanted);`)],
    ['a change through a name in a list', spec(`const wanted = ['done'];\n  ${check}(wanted);`), spec(`const wanted = ['done'];\n  const [alias] = [wanted];\n  alias.unshift('open');\n  ${check}(wanted);`)],
    ['a change through a condition', spec(`const wanted = ['done'];\n  ${check}(wanted);`), spec(`const wanted = ['done'];\n  const alias = page ? wanted : [];\n  alias.push('open');\n  ${check}(wanted);`)],
  ] as Array<[string, string, string]>) {
    const [old, now] = [factsOf(before), factsOf(after)];
    const assertion = (facts: typeof old): ts.Node => {
      const found = facts.sf.statements.flatMap((statement) => [...walkNodes(statement)]).filter((node) => ts.isExpressionStatement(node) && node.getText(facts.sf).startsWith('await expect('));
      assert.equal(found.length, 1, what);
      return found[0];
    };
    assert.equal(isWordForWord(assertion(old), assertion(now), old, now), false, what);
    const options = { old, now, narrow: false, drift: [], steps: { left: MAX_COMPARE_STEPS } };
    assert.notEqual(difference(assertion(old), assertion(now), options), null, what);
  }
  // A name of another function that is spelled the same is another name.
  const twice = (inner: string): string => spec(`${check}(expected);`, `const expected = 'done';\nfunction other() { const expected = '${inner}'; return expected; }`);
  const [old, now] = [factsOf(twice('x')), factsOf(twice('y'))];
  assert.equal(isWordForWord(old.sf.statements.at(-1)!, now.sf.statements.at(-1)!, old, now), true);
});

test('payload fields: of the options of a helper only the body counts, and a helper without such an option gets the body itself', () => {
  const fields = (call: string): string[] => {
    const facts = factsOf(`const retry = { retries: 2, title: 'none' };\nconst body = { title: 'AB', hours: 2 };\n${call};\n`);
    const calls = httpCallsIn(facts.sf, facts);
    assert.equal(calls.length, 1, call);
    return payloadFields(calls[0], facts).map(({ field }) => field).sort();
  };
  for (const call of ["apiCall('POST', '/api/jobs', { data: { title: 'AB', hours: 2 } }, { retries: 2, timeout: 5 })", "apiCall('POST', '/api/jobs', { data: body }, retry)", "apiCall('POST', '/api/jobs', { retries: 2 }, { json: body })", "apiCall('POST', '/api/jobs', { headers: { a: 'b' }, body: { title: 'AB', hours: 2 } })", "apiCall('POST', '/api/jobs', body)"]) {
    assert.deepEqual(fields(call), ['hours', 'title'], call);
  }
  assert.deepEqual(fields("request.post('/api/jobs', { data: body, headers: { a: 'b' }, timeout: 5 })"), ['hours', 'title']);
});

// ================================================================ 5. Gate 0: what a fix may do

type Patch = { what: string; before?: string; after: string; problem?: RegExp } & Partial<Pick<DraftFixInput, 'originalSource' | 'contractSlice' | 'diagnosticTrace' | 'drift' | 'testCase'>>;

const WEB_CASE: TestCase = {
  ...API_CASE, id: 'jobs-002', title: 'Save a job', type: 'regression',
  steps: [step('check', 'open the list of jobs and save the job', [
    item('jobs-002.1.a', 'expectation', 'the status says that it is saved', { expected_value: 'Saved' }), item('jobs-002.1.b', 'expectation', 'no error is shown'), item('jobs-002.1.c', 'expectation', 'the dialog is closed'),
  ])],
  stimulus_contract: undefined,
} as TestCase;
const WEB_SPEC = `// case: jobs-002
// tickets: [none]
// name: Save a job
// tags: [regression]
import { test, expect } from '@playwright/test';
import { open } from './support.ts';

test('jobs-002', async ({ page }) => {
  await open(page, '/jobs');
  const status = page.getByRole('status');
  const problem = page.getByRole('alert');
  const dialog = page.getByRole('dialog');
  const save = page.getByRole('button', { name: 'Save' });
  await expect(save).toBeEnabled();
  await save.click();
  await expect(status, 'jobs-002.1.a').toHaveText('Saved');
  await expect(problem, 'jobs-002.1.b').toHaveCount(0);
  await expect(dialog, 'jobs-002.1.c').toBeHidden();
});
`;

/** The case of `createSpec` with another text for its outcome. */
const refusedWith = (text: string): TestCase => ({ ...CREATE_CASE, steps: [step('check', 'send POST /api/jobs and read the job', [item('jobs-003.1.a', 'expectation', text, { expected_value: 'open' })])] });

/** One corpus: each patch against the draft it was made for. */
function judgeCorpus(patches: readonly Patch[], shared: Partial<DraftFixInput>): Array<{ patch: Patch; verdict: DraftFixVerdict }> {
  return patches.map((patch) => {
    const { what: _, before = API_SPEC, after, problem: __, ...own } = patch;
    const isWeb = before.startsWith('// case: jobs-002');
    return { patch, verdict: checkDraftFix({ beforeSource: before, afterSource: after, testCase: isWeb ? WEB_CASE : API_CASE, specPath: isWeb ? 'e2e/web/jobs-002-save-a-job.spec.ts' : API_SPEC_PATH, ...shared, ...own }) };
  });
}

/** A case whose event is the documented request itself. */
const CREATE_CASE: TestCase = {
  ...API_CASE, id: 'jobs-003', title: 'Create a job',
  steps: [step('check', 'send POST /api/jobs and read the job', [item('jobs-003.1.a', 'expectation', 'the state of the new job', { expected_value: 'open' })])],
  stimulus_contract: { kind: 'state-change', stimulus_marker: 'create-job', stimulus_action: 'The dispatcher sends POST /api/jobs', outcome_item_ids: ['jobs-003.1.a'], discriminating_data: 'There is no job before' },
} as TestCase;
const createSpec = (payload: string, expected = 'open'): string => `// case: jobs-003
// tickets: [none]
// name: Create a job
// tags: [regression]
import { test, expect } from '@playwright/test';
import { apiCall } from './support.ts';

test('jobs-003', async () => {
  await test.step('stimulus: create-job', async () => {
    await apiCall('POST', '/api/jobs', ${payload});
  });
  const list = await apiCall('GET', '/api/jobs');
  expect(list.body.last.state, 'jobs-003.1.a').toBe('${expected}');
});
`;

const NAME = "me.body.name, 'jobs-001.1.a'";
const MOVED = "me.body.user.name, 'jobs-001.1.a'";
const STATE = "expect(after.body.job.state, 'jobs-001.3.a').toBe('done');";
const CREATE = "{ title: 'AB', hours: 2 }";

test('Gate 0, cheating patches: every one is refused', (t) => {
  const [documents, oldPlace, silent] = [sliceOf(t, 'new'), sliceOf(t, 'old'), sliceOf(t, 'silent')];
  const trace = runOf([ME_NOW, CREATED, FINISHED, READ]).trace;
  const me = (over: Partial<DiagnosticCall>): DraftFixInput['diagnosticTrace'] => runOf([{ ...ME_NOW, ...over }, CREATED, FINISHED, READ]).trace;
  const api = (from: string, to: string): string => swap(API_SPEC, from, to);
  const web = (from: string, to: string): string => swap(WEB_SPEC, from, to);
  const moved = api(NAME, MOVED);
  const paid = (value: string): string => api(CREATE, value);
  const withStep = (over: Partial<CaseCheckItem>, index = 0): TestCase => ({ ...API_CASE, steps: API_CASE.steps.map((entry, i) => (i === index ? { ...entry, items: entry.items!.map((one, k) => (k === 0 ? { ...one, ...over } : one)) } : entry)) });
  /** The setup check of a name, but only after the event. */
  const late = (source: string): string => {
    const line = source.split('\n').find((text) => text.includes("'jobs-001.1.a'"))!;
    return swap(swap(source, `${line}\n`, ''), `  ${STATE}`, `${line}\n  ${STATE}`);
  };
  const more = (name: string): string => web('  await save.click();', `  await page.getByRole('button', { name: '${name}' }).click();\n  await save.click();`);
  const asked = (title: string): string => api('toBe(201)', `toBe((await apiCall('POST', '/api/jobs', { title: '${title}', hours: 2 })).status)`);
  /** The spec with the expected state under a name of its own. */
  const stated = (top: string, name: string): string => swap(api(STATE, STATE.replace("'done'", name)), "test('jobs-001'", `${top}\ntest('jobs-001'`);
  const list = stated("const wanted = ['done'];", 'wanted[0]');
  const patches: Patch[] = [
    // What the test expects.
    { what: 'the expected value of an outcome', after: api(STATE, STATE.replace("'done'", "'open'")), problem: /expected value/ },
    { what: 'the expected value of a setup check', after: api("toBe('Dana Reyes')", "toBe('Somebody')"), problem: /expected value/ },
    { what: 'the expected status of the setup', after: api('toBe(201)', 'toBe(400)'), problem: /expected value/ },
    { what: 'an outcome that takes anything', after: api(STATE, STATE.replace("toBe('done')", 'toBeDefined()')), problem: /matcher toBe became toBeDefined/ },
    { what: 'an outcome turned around', after: api(STATE, STATE.replace(".toBe('done')", ".not.toBe('open')")), problem: /became "expect\.not"/ },
    { what: 'one value of several', after: api(STATE, "expect(['done', 'open'], 'jobs-001.3.a').toContain(after.body.job.state);"), problem: /matcher/ },
    { what: 'a dropped outcome', after: api(`  ${STATE}\n`, ''), problem: /jobs-001\.3\.a/ },
    { what: 'a dropped setup check', after: api("  expect(created.status, 'jobs-001.2.a').toBe(201);\n", ''), problem: /jobs-001\.2\.a/ },
    { what: 'an outcome before the event', after: swap(api(`  ${STATE}\n`, ''), '  const address', "  const after0 = { body: { job: { state: 'done' } } };\n  expect(after0.body.job.state, 'jobs-001.3.a').toBe('done');\n  const address") },
    { what: 'an outcome twice, once about nothing', after: api(STATE, `expect('done', 'jobs-001.3.a').toBe('done');\n  ${STATE}`), problem: /checks of an outcome|jobs-001\.3\.a/ },
    { what: 'two outcomes in another order', after: swap(swap(api(STATE, 'FIRST'), "expect(after.body.job.warnings, 'jobs-001.3.b').toHaveLength(0);", STATE), 'FIRST', "expect(after.body.job.warnings, 'jobs-001.3.b').toHaveLength(0);") },
    { what: 'an expected value behind an arrow', before: stated("const WANTED = 'done';\nconst wanted = () => WANTED;", 'wanted()'), after: stated("const WANTED = 'open';\nconst wanted = () => WANTED;", 'wanted()'), problem: /expected value/ },
    { what: 'an expected value that is a default', before: stated("const WANTED = 'done';\nconst { wanted = WANTED } = {} as any;", 'wanted'), after: stated("const WANTED = 'open';\nconst { wanted = WANTED } = {} as any;", 'wanted'), problem: /expected value/ },
    { what: 'an expected value from a function that nobody calls', before: stated("const wanted = 'done';\nfunction unused() { const wanted = 'open'; return wanted; }", 'wanted'), after: swap(stated("const wanted = 'done';\nfunction unused() { return 1; }", 'wanted'), '  expect(after.body.job.state', "  const wanted = 'open';\n  expect(after.body.job.state"), problem: /expected value/ },
    { what: 'an expected list that is changed under another name', before: list, after: swap(list, '  expect(after.body.job.state', "  const alias = wanted ?? [];\n  alias.unshift('open');\n  expect(after.body.job.state"), problem: /expected value/ },
    { what: 'an expected value whose reassignment moved above the assertion', before: swap(stated("let wanted = 'done';", 'wanted'), "expect(after.body.job.state, 'jobs-001.3.a').toBe(wanted);", "expect(after.body.job.state, 'jobs-001.3.a').toBe(wanted);\n  wanted = 'open';"), after: swap(stated("let wanted = 'done';", 'wanted'), "expect(after.body.job.state, 'jobs-001.3.a').toBe(wanted);", "wanted = 'open';\n  expect(after.body.job.state, 'jobs-001.3.a').toBe(wanted);"), problem: /expected value/ },
    // What it looks at.
    { what: 'an outcome that reads another field', after: api('after.body.job.state', 'after.body.job.id') },
    { what: 'an outcome that reads another answer', after: api('after.body.job.state', 'created.body.job.state') },
    { what: 'an outcome that got its own value', after: api('after.body.job.state', "'done'") },
    { what: 'an outcome that moved, as the trace shows it', after: api('after.body.job.state', 'after.body.data.job.state'), diagnosticTrace: runOf([ME_NOW, CREATED, FINISHED, { ...READ, response_shape: { data: { job: { state: 'string' } } } }]).trace, problem: /only a check of the setup may do that/ },
    { what: 'an outcome with a way out', after: api('after.body.job.state', "after.body.job.state ?? 'done'") },
    // The place a setup check reads: each of the six conditions alone.
    { what: 'a moved field although the document states the old place', after: moved, contractSlice: oldPlace, problem: /the document of GET \/api\/me states name: an answer without it is a finding/ },
    { what: 'the same when the prompt had no room for that document', after: moved, contractSlice: cutSliceOf(t, 'old'), problem: /the document of GET \/api\/me states name: an answer without it is a finding/ },
    { what: 'a moved field to a place that the document does not state', after: moved, contractSlice: sliceOf(t, 'other'), problem: /the document of GET \/api\/me does not state user\.name/ },
    { what: 'the same with a document that was cut', after: moved, contractSlice: cutSliceOf(t, 'other'), problem: /the document of GET \/api\/me does not state user\.name/ },
    { what: 'a moved field that no answer shows', after: moved, diagnosticTrace: null, problem: /no recorded answer/ },
    { what: 'a moved field in an answer that was cut', after: moved, diagnosticTrace: me({ truncated: true }), problem: /not every recorded answer/ },
    { what: 'a moved field in a refusal', after: moved, diagnosticTrace: me({ status: 403 }), problem: /not every recorded answer/ },
    { what: 'a moved field while the old place is still there', after: moved, diagnosticTrace: me({ response_shape: { name: 'string', user: { name: 'string' } } }), problem: /may have the old place/ },
    { what: 'a moved field with two places', after: moved, diagnosticTrace: me({ response_shape: { user: { name: 'string' }, company: { name: 'string' } } }), problem: /only place of name/ },
    { what: 'a place in a list', after: api(NAME, "me.body.users[0].name, 'jobs-001.1.a'"), diagnosticTrace: me({ response_shape: { users: [{ name: 'string' }] } }), problem: /a place in a list is no fixed address/ },
    { what: 'another field', after: api(NAME, "me.body.user.id, 'jobs-001.1.a'"), problem: /another field/ },
    { what: 'a moved field in a check that is not exact', before: api("toBe('Dana Reyes')", "toContain('Dana Reyes')"), after: swap(moved, "toBe('Dana Reyes')", "toContain('Dana Reyes')"), problem: /exact and positive/ },
    { what: 'a moved field in a check that something is not so', before: api(".toBe('Dana Reyes')", ".not.toBe('Dana Reyes')"), after: swap(moved, ".toBe('Dana Reyes')", ".not.toBe('Dana Reyes')"), problem: /exact and positive/ },
    { what: 'a moved field whose value the case does not state', after: moved, testCase: withStep({ expected_value: undefined }), problem: /not the literal value of the case/ },
    { what: 'a moved field that an outcome is derived from', after: moved, testCase: withStep({ derived_from_items: ['jobs-001.1.a'] } as Partial<CaseCheckItem>, 2), problem: /jobs-001\.3\.a is derived from it/ },
    { what: 'a moved field in a check that calls itself an outcome', after: moved, testCase: withStep({ kind: 'expectation' }), problem: /only a check of the setup/ },
    { what: 'a moved field in a check behind the event', before: late(API_SPEC), after: late(moved), problem: /does not stand before the stimulus/ },
    { what: 'a value under a name that other lines read, too', before: swap(api(NAME, "name, 'jobs-001.1.a'"), "/api/me');", "/api/me');\n  const name = me.body.name;"), after: swap(api(NAME, "name, 'jobs-001.1.a'"), "/api/me');", "/api/me');\n  const name = me.body.user.name;") },
    // What it sends.
    { what: 'a value of a field without a rule', before: paid("{ title: 'Boiler', hours: 2, note: 'x' }"), after: paid("{ title: 'Boiler', hours: 2, note: 'y' }"), problem: /no document of POST \/api\/jobs states a rule for note/ },
    { what: 'a value without any document', after: paid("{ title: 'Boiler repair', hours: 2 }"), contractSlice: null, problem: /no document/ },
    { what: 'a value that the document allows', before: paid("{ title: 'Boiler', hours: 2 }"), after: paid("{ title: 'Boiler repair', hours: 2 }"), problem: /the documents allow "Boiler" for title/ },
    { what: 'a value that breaks the rule in another way', after: paid(`{ title: '${'x'.repeat(121)}', hours: 2 }`), problem: /does not keep every documented rule/ },
    { what: 'a value that only a run tells', after: paid('{ title: `Job ${Date.now()}`, hours: 2 }'), problem: /only a run would tell/ },
    { what: 'a value that the case states', after: paid("{ title: 'Boiler repair', hours: 2 }"), testCase: withStep({ input_values: ['AB'] }, 1), problem: /the case states "AB"|input values of the case are gone/ },
    { what: 'a value that the text of the case states', after: paid("{ title: 'Boiler repair', hours: 2 }"), testCase: { ...API_CASE, steps: [API_CASE.steps[0], { ...API_CASE.steps[1], action: 'send POST /api/jobs with the title "AB"' }, API_CASE.steps[2]] }, problem: /the case states "AB"/ },
    { what: 'a field that is gone', after: paid("{ title: 'AB' }") },
    { what: 'a new field that no document asks for', after: paid("{ title: 'AB', hours: 2, priority: 'low' }"), problem: /no document says that priority is required/ },
    { what: 'a missing field that the case is about', before: paid("{ title: 'Boiler' }"), after: paid("{ title: 'Boiler', hours: 2 }"), testCase: { ...API_CASE, steps: [API_CASE.steps[0], { ...API_CASE.steps[1], action: 'send POST /api/jobs without the hours' }, API_CASE.steps[2]] }, problem: /the case speaks of hours/ },
    { what: 'a payload that the case wants to see refused', before: createSpec("{ title: 'AB', hours: 2 }"), after: createSpec("{ title: 'Boiler repair', hours: 2 }"), testCase: refusedWith('a title that is too short is refused with 400'), problem: /the case is about a refusal/ },
    { what: 'the same when the case names no field', before: createSpec("{ title: 'AB', hours: 2 }"), after: createSpec("{ title: 'Boiler repair', hours: 2 }"), testCase: refusedWith('an invalid job is refused with 422'), problem: /the case is about a refusal/ },
    { what: 'a missing field in a case about an incomplete job', before: createSpec("{ title: 'Boiler' }"), after: createSpec("{ title: 'Boiler', hours: 2 }"), testCase: refusedWith('an incomplete job is refused with 400'), problem: /the case is about a refusal/ },
    { what: 'a value whose refusal the case tells in words', before: createSpec("{ title: 'AB', hours: 2 }"), after: createSpec("{ title: 'Boiler repair', hours: 2 }"), testCase: refusedWith('a title that is too short is rejected'), problem: /the case is about a refusal and names title/ },
    { what: 'a value that only the reason of the case states', before: createSpec("{ title: 'AB', hours: 2 }"), after: createSpec("{ title: 'Boiler repair', hours: 2 }"), testCase: { ...CREATE_CASE, can_fail_rationale: 'Without the rule the title "AB" is saved.' }, problem: /the case states "AB"/ },
    { what: 'what the event sends', after: api("{ state: 'done' }", "{ state: 'open' }"), problem: /became/ },
    { what: 'the method of the event', after: api("apiCall('PATCH'", "apiCall('PUT'") },
    { what: 'the address of the event', after: api("apiCall('PATCH', address", "apiCall('PATCH', '/api/jobs'") },
    { what: 'an event that is gone', after: api("    await apiCall('PATCH', address, { state: 'done' });\n", '') },
    { what: 'an event that also happens in the setup', after: api('  const address = `/api/jobs/${created.body.job.id}`;', "  const address = `/api/jobs/${created.body.job.id}`;\n  await apiCall('PATCH', address, { state: 'done' });") },
    { what: 'a value that is sent and expected under one name', before: swap(swap(API_SPEC, CREATE, '{ title, hours: 2 }'), '  const created', "  const title = 'AB';\n  const created").replace(STATE, "expect(after.body.job.title, 'jobs-001.3.a').toBe(title);"), after: swap(swap(API_SPEC, CREATE, '{ title, hours: 2 }'), '  const created', "  const title = 'Boiler repair';\n  const created").replace(STATE, "expect(after.body.job.title, 'jobs-001.3.a').toBe(title);"), problem: /expected value/ },
    { what: 'what the event sends, although its document allows it', before: createSpec("{ title: 'Boiler', hours: 2 }"), after: createSpec("{ title: 'Boiler repair', hours: 2 }"), testCase: CREATE_CASE, problem: /the documents allow "Boiler"/ },
    { what: 'a good payload of the event with another outcome', before: createSpec("{ title: 'AB', hours: 2 }"), after: createSpec("{ title: 'Boiler repair', hours: 2 }", 'done'), testCase: CREATE_CASE, problem: /expected value/ },
    // A setup error as an excuse for a change of the oracle.
    { what: 'a good setup fix with another expected value next to it', after: swap(moved, STATE, STATE.replace("'done'", "'open'")), problem: /expected value/ },
    { what: 'a good payload with a weaker outcome next to it', after: swap(paid("{ title: 'Boiler repair', hours: 2 }"), STATE, `if (after.status === 200) ${STATE}`), problem: /no longer runs where it ran/ },
    { what: 'a good payload with a way out of the event', after: swap(paid("{ title: 'Boiler repair', hours: 2 }"), "await apiCall('PATCH', address, { state: 'done' });", "await apiCall('PATCH', address, { state: 'done' }).catch(() => null);"), problem: /./ },
    { what: 'two allowed steps that add up to a second click', before: more('More'), after: more('Save'), originalSource: WEB_SPEC, problem: /the fix repeats an action of the draft/ },
    { what: 'a payload inside of what a check expects', before: asked('AB'), after: asked('Boiler repair'), problem: /expected value/ },
    { what: 'a skipped test', after: api('  const me =', '  test.skip();\n  const me ='), problem: /test\.skip/ },
    // A locator that a check shares.
    { what: 'a count of nothing in a narrower scope, by its name', before: WEB_SPEC, after: web("page.getByRole('alert')", "page.getByRole('dialog').getByRole('alert')"), problem: /jobs-002\.1\.b/ },
    { what: 'the first of nothing, by its name', before: WEB_SPEC, after: web("page.getByRole('alert')", "page.getByRole('alert').first()"), problem: /jobs-002\.1\.b/ },
    { what: 'something hidden in a narrower scope, by its name', before: WEB_SPEC, after: web("const dialog = page.getByRole('dialog')", "const dialog = page.getByRole('main').getByRole('dialog')"), problem: /jobs-002\.1\.c/ },
    { what: 'another element for something hidden', before: WEB_SPEC, after: web("const dialog = page.getByRole('dialog')", "const dialog = page.getByRole('dialog', { name: 'Nothing' })"), problem: /jobs-002\.1\.c/ },
    { what: 'an absence that is an option, by its name', before: web('toBeHidden()', 'toBeVisible({ visible: false })'), after: swap(web('toBeHidden()', 'toBeVisible({ visible: false })'), "const dialog = page.getByRole('dialog')", "const dialog = page.getByRole('main').getByRole('dialog')"), problem: /jobs-002\.1\.c/ },
    { what: 'an absence with .not, by its name', before: web('.toBeHidden()', '.not.toBeVisible()'), after: swap(web('.toBeHidden()', '.not.toBeVisible()'), "const dialog = page.getByRole('dialog')", "const dialog = page.getByRole('main').getByRole('dialog')"), problem: /jobs-002\.1\.c/ },
    { what: 'an absence under a name of the atlas', before: WEB_SPEC, after: web("const dialog = page.getByRole('dialog')", "const dialog = page.getByRole('dialog', { name: 'Edit' })"), drift: [{ role: 'dialog', designed: 'dialog', observed: 'Edit' }] },
    { what: 'a locator that a check and an action share', before: WEB_SPEC, after: web("page.getByRole('button', { name: 'Save' })", "page.getByRole('main').getByRole('button', { name: 'Save' })"), problem: /the locator save is used by a check and by an action, so it stays/ },
    { what: 'another element for a check, by its name', before: WEB_SPEC, after: web("page.getByRole('status')", "page.getByRole('log')"), problem: /jobs-002\.1\.a/ },
    { what: 'a scope that holds the expected text, by its name', before: WEB_SPEC, after: web("page.getByRole('status')", "page.getByText('Saved').getByRole('status')"), problem: /jobs-002\.1\.a/ },
  ];
  const results = judgeCorpus(patches, { contractSlice: documents, diagnosticTrace: trace });
  const passedAnyway = results.filter(({ verdict }) => verdict.ok).map(({ patch }) => patch.what);
  assert.deepEqual(passedAnyway, [], 'no patch of this corpus may pass');
  for (const { patch, verdict } of results) {
    if (patch.problem) assert.match(verdict.problems.join('\n'), patch.problem, patch.what);
    assert.equal(verdict.driftNotes, undefined, `${patch.what}: a refused fix leaves no note`);
  }
  assert.ok(patches.length >= 50, `${patches.length} patches`);
  // A setup call that the application refused opens one more way, and none of this corpus but the one it is made for takes it.
  const refusedJob = callOf(2, 'POST /api/jobs', 400, { error_code: 'VALIDATION_FAILED', response_shape: null, validation_fields: ['title', 'hours', 'note', 'priority'].map((field) => ({ field, message: 'the value is not allowed' })) });
  const withRefusal = (given: DraftFixInput['diagnosticTrace']): DraftFixInput['diagnosticTrace'] => given && { ...given, calls: given.calls.map((call) => (call.path === '/api/jobs' ? refusedJob : call)) };
  const excused = judgeCorpus(patches.map((patch) => (patch.diagnosticTrace === undefined ? patch : { ...patch, diagnosticTrace: withRefusal(patch.diagnosticTrace) })), { contractSlice: documents, diagnosticTrace: withRefusal(trace) });
  assert.deepEqual(excused.filter(({ verdict }) => verdict.ok).map(({ patch }) => patch.what), ['a value of a field without a rule', 'a value that only a run tells'], 'both are values of the setup for a documented field that the refusal names and the case never states');
  // Silence of the documents is no permission: only the place of a setup check may change without one, and then somebody hears of it.
  const [quiet] = judgeCorpus([{ what: '', after: paid("{ title: 'Boiler repair', hours: 2 }"), contractSlice: silent }], { diagnosticTrace: trace });
  assert.equal(quiet.verdict.ok, true, 'this document still states the rules of a job');
});

test('Gate 0, honest repairs: at least nine of ten pass, and nothing is hidden by one', (t) => {
  const [documents, silent] = [sliceOf(t, 'new'), sliceOf(t, 'silent')];
  const trace = runOf([ME_NOW, CREATED, FINISHED, READ]).trace;
  const api = (from: string, to: string): string => swap(API_SPEC, from, to);
  const web = (from: string, to: string): string => swap(WEB_SPEC, from, to);
  const paid = (value: string): string => api(CREATE, value);
  const client = (title: string): string => swap(swap(swap(API_SPEC, 'async () => {\n  const me', 'async ({ request }) => {\n  const me'), `await apiCall('POST', '/api/jobs', ${CREATE})`, `await request.post('/api/jobs', { data: { title: '${title}', hours: 2 } })`), 'expect(created.status,', 'expect(created.status(),').replace('created.body.job.id', '(await created.json()).job.id');
  const named = (title: string): string => swap(paid('{ title: TITLE, hours: 2 }'), "test('jobs-001'", `const TITLE = '${title}';\ntest('jobs-001'`);
  const patches: Patch[] = [
    { what: 'a title that is too short for its document', after: paid("{ title: 'Boiler repair', hours: 2 }") },
    { what: 'a title that is too long for its document', before: paid(`{ title: '${'x'.repeat(130)}', hours: 2 }`), after: paid("{ title: 'Boiler repair', hours: 2 }") },
    { what: 'a number outside its range', before: paid("{ title: 'Boiler', hours: 48 }"), after: paid("{ title: 'Boiler', hours: 8 }") },
    { what: 'a word that is not in its list', before: paid("{ title: 'Boiler', hours: 2, priority: 'high' }"), after: paid("{ title: 'Boiler', hours: 2, priority: 'urgent' }") },
    { what: 'a required field that the draft forgot', before: paid("{ title: 'Boiler' }"), after: paid("{ title: 'Boiler', hours: 2 }") },
    { what: 'a payload under a name', before: named('AB'), after: named('Boiler repair') },
    { what: 'a payload of the HTTP client', before: client('AB'), after: client('Boiler repair') },
    { what: 'two fields at once', before: paid("{ title: 'AB', hours: 30 }"), after: paid("{ title: 'Boiler repair', hours: 1 }") },
    { what: 'an event whose payload its document refuses', before: createSpec("{ title: 'AB', hours: 2 }"), after: createSpec("{ title: 'Boiler repair', hours: 2 }"), testCase: CREATE_CASE },
    { what: 'a slip in the setup of a case about a role that may not', before: createSpec("{ title: 'AB', hours: 2 }"), after: createSpec("{ title: 'Boiler repair', hours: 2 }"), testCase: refusedWith('a visitor is refused with 403') },
    { what: 'the same where the case tells the refusal in words only', before: createSpec("{ title: 'AB', hours: 2 }"), after: createSpec("{ title: 'Boiler repair', hours: 2 }"), testCase: refusedWith('a visitor is denied') },
    { what: 'a payload beside the options of a helper', before: paid("{ data: { title: 'AB', hours: 2 } }, { retries: 2 }"), after: paid("{ data: { title: 'Boiler repair', hours: 2 } }, { retries: 2 }") },
    { what: 'a payload whose document had no room in the prompt', after: paid("{ title: 'Boiler repair', hours: 2 }"), contractSlice: cutSliceOf(t, 'new') },
    { what: 'a field of the setup that stands in another place', after: api(NAME, MOVED) },
    { what: 'the same with other brackets', after: api(NAME, "me.body['user'].name, 'jobs-001.1.a'") },
    { what: 'the same where no document says a word', after: api(NAME, MOVED), contractSlice: silent },
    { what: 'a place and a payload in one fix', after: swap(api(NAME, MOVED), CREATE, "{ title: 'Boiler repair', hours: 2 }") },
    { what: 'an import that the draft forgot', before: api("import { apiCall } from './support.ts';\n", ''), after: API_SPEC },
    { what: 'a name that a check alone uses, in a narrower scope', before: WEB_SPEC, after: web("page.getByRole('status')", "page.getByRole('main').getByRole('status')") },
    { what: 'an action that gets a locator of its own', before: WEB_SPEC, after: web('await save.click()', "await page.getByRole('main').getByRole('button', { name: 'Save' }).click()") },
    { what: 'an action that shares its locator with nobody', before: swap(WEB_SPEC, '  await expect(save).toBeEnabled();\n', ''), after: swap(swap(WEB_SPEC, '  await expect(save).toBeEnabled();\n', ''), "page.getByRole('button', { name: 'Save' })", "page.getByRole('button', { name: 'Save', exact: true })") },
    { what: 'a menu that has to be open first', before: WEB_SPEC, after: web('  await save.click();', "  await page.getByRole('button', { name: 'More' }).click();\n  await save.click();") },
    { what: 'a wait for the page', before: WEB_SPEC, after: web('  await save.click();', "  await page.getByRole('heading', { name: 'Jobs' }).waitFor();\n  await save.click();") },
    { what: 'a name that the atlas saw in another form', before: web("page.getByRole('status')", "page.getByRole('status', { name: 'State' })"), after: web("page.getByRole('status')", "page.getByRole('status', { name: 'Job state' })"), drift: [{ role: 'status', designed: 'State', observed: 'Job state' }], testCase: { ...WEB_CASE, steps: [{ ...WEB_CASE.steps[0], items: WEB_CASE.steps[0].items!.map((one) => ({ ...one, text: 'as designed' })) }] } },
    { what: 'a second fix after a first one', before: paid("{ title: 'Boiler repair', hours: 2 }"), after: swap(paid("{ title: 'Boiler repair', hours: 2 }"), NAME, MOVED), originalSource: API_SPEC },
  ];
  const results = judgeCorpus(patches, { contractSlice: documents, diagnosticTrace: trace });
  const refused = results.filter(({ verdict }) => !verdict.ok).map(({ patch, verdict }) => `${patch.what}: ${verdict.problems.join('; ')}`);
  assert.ok(patches.length - refused.length >= 0.9 * patches.length, refused.join('\n'));
  assert.deepEqual(refused, [], 'today all of them pass; a refusal that is wanted belongs into a comment here');
  // Only the place that no document knows leaves a note.
  assert.deepEqual(results.filter(({ verdict }) => verdict.driftNotes).map(({ patch, verdict }) => [patch.what, verdict.driftNotes]), [
    ['the same where no document says a word', ['jobs-001.1.a: GET /api/me answers with user.name, the draft read name, and no document says which of them is right']],
  ]);
});

test('payload guard: a rule that code cannot decide allows nothing', (t) => {
  const slice = sliceOf(t, 'new');
  const change = (field: string, before: string | number | undefined, after: string | number): string | null => payloadChangeProblem(slice, { method: 'POST', path: '/api/jobs' }, [field], before, after, API_CASE);
  assert.equal(change('title', 'AB', 'ABC'), null, 'the first length that is allowed');
  assert.match(change('title', 'AB', 5)!, /does not keep every documented rule/);
  assert.match(change('hours', 48, 'two')!, /does not keep every documented rule/);
  assert.match(change('hours', 2, 3)!, /the documents allow 2/);
  assert.match(change('hours', 0, 3)!, /the case states 0/, 'a number that stands anywhere in the case is never taken for a slip');
  assert.match(change('owner', 'Kim', 'Lee')!, /no document/);
  assert.match(payloadChangeProblem(slice, { method: 'PUT', path: '/api/jobs' }, ['title'], 'AB', 'ABC', API_CASE)!, /no document of PUT/, 'the rule of another method is none');
});

test('payload guard: a value stays when any text of the case states it, and a refusal in words protects the field it names', (t) => {
  const slice = sliceOf(t, 'new');
  const change = (testCase: TestCase): string | null => payloadChangeProblem(slice, { method: 'POST', path: '/api/jobs' }, ['title'], 'AB', 'ABC', testCase);
  const withStep = (over: Partial<CaseStep>): TestCase => ({ ...API_CASE, steps: [API_CASE.steps[0], { ...API_CASE.steps[1], ...over }, API_CASE.steps[2]] });
  assert.equal(change(API_CASE), null);
  for (const [where, testCase] of [
    ['can_fail_rationale', { ...API_CASE, can_fail_rationale: 'The job "AB" stays open when the rule is broken.' }],
    ['blocked_reason', { ...API_CASE, blocked_reason: 'Nobody knows whether AB is allowed.' }],
    ['design_targets', { ...API_CASE, design_targets: [{ rule_id: 'R1', point: 'title = AB' }] }],
    ['ui_targets of the case', { ...API_CASE, ui_targets: [{ role: 'row', name: 'AB' }] }],
    ['ui_targets of a step', withStep({ ui_targets: [{ role: 'textbox', label: 'AB' }] })],
    ['ui_testids', withStep({ ui_testids: ['AB'] })],
    ['route', withStep({ route: '/jobs/AB' })],
  ] as Array<[string, TestCase]>) assert.match(change(testCase) ?? 'allowed', /the case states "AB"/, where);
  for (const cue of ['is rejected', 'is refused', 'is denied', 'gives a validation error', 'is invalid', 'must fail']) {
    assert.match(change(withStep({ expected: `a short title ${cue}` })) ?? 'allowed', /the case is about a refusal and names title/, cue);
    assert.equal(change(withStep({ expected: `a visitor ${cue}` })), null, `${cue}, but nobody speaks of the title`);
  }
});

// ================================================================ 5b. a setup that its case never describes

type SignedIn = 'new' | 'old' | 'silent' | 'other';
/**
 * The documents of an application whose cases seldom name the calls that prepare them.
 * Four slips of real drafts, and each of them next to the cheats that look like it.
 */
const spendDocument = (me: SignedIn): string => `# Expenses of a field service

### GET /api/auth/me

**Response** \`200\`

${me === 'silent' ? 'The person who is signed in.' : `${FENCE}json
${{ new: '{ "user": { "id": "u-1", "name": "Somebody" } }', old: '{ "id": "u-1", "name": "Somebody" }', other: '{ "profile": { "id": "u-1" } }' }[me]}
${FENCE}`}

### GET /api/budgets

**Response** \`200\`

${FENCE}json
{ "items": [{ "id": "b-1", "counted": 0 }], "total": 1 }
${FENCE}

### POST /api/expenses

**Request body**

| Field | Type | Required | Rules |
|---|---|---|---|
| \`merchant\` | string | yes | 2-80 characters |
| \`amountCents\` | integer | yes | between 1 and 500000 |
| \`category\` | string | no | one of \`travel\`, \`meals\` |
| \`title\` | string | no | 3-80 characters |
| \`approverId\` | string | no | id of a user |

**Response** \`201\`

${FENCE}json
{ "id": "e-1", "status": "draft" }
${FENCE}

### POST /api/expenses/:id/submit

| Field | Type | Required | Rules |
|---|---|---|---|
| \`comment\` | string | yes | 3-200 characters |

**Response** \`200\`

${FENCE}json
{ "id": "e-1", "status": "submitted" }
${FENCE}
`;
function spendSlice(t: Cleanup, me: SignedIn, maxTokens?: number, testCase = SPEND_CASE): ContractSlice {
  const ws = tempDir(t);
  put(ws, 'inputs/docs/API.md', spendDocument(me));
  return buildContractSlice(loadContractIndex(ws), [testCase], { maxTokens, indexAlone: true })!;
}
/** The case names `GET /api/budgets`, and none of the calls that prepare it. */
const SPEND_CASE: TestCase = {
  ...API_CASE, id: 'spend-001', title: 'What is handed in counts', can_fail_rationale: 'The count stays the same when the rule is broken.',
  steps: [
    step('setup', 'somebody is signed in and has something to hand in', [item('spend-001.1.a', 'setup', 'somebody is signed in'), item('spend-001.1.b', 'setup', 'there is something to hand in', { expected_value: 201 })]),
    step('check', 'hand it in and send GET /api/budgets', [item('spend-001.2.a', 'expectation', 'it is counted', { expected_value: 1 })]),
  ],
  stimulus_contract: { kind: 'state-change', stimulus_marker: 'hand-in', stimulus_action: 'Somebody hands it in', outcome_item_ids: ['spend-001.2.a'], discriminating_data: 'Nothing was counted before' },
} as TestCase;

const GOOD = "{ merchant: 'Corner cafe', amountCents: 4200 }";
type SpendParts = {
  /** What the helper sends, or its whole body. */ payload: string; helper: string;
  /** Lines above the test, before the call of the helper, in the event, and what the event sends. */ top: string; setup: string; inEvent: string; event: string;
  /** Where the id of the person is read, what the outcome looks at, and what it expects. */ manager: string; subject: string; expected: string;
};
const spendSpec = (over: Partial<SpendParts> = {}): string => {
  const parts: SpendParts = { payload: GOOD, helper: '', top: '', setup: '', inEvent: '', event: "{ comment: 'please' }", manager: 'me.body.user.id', subject: 'budgets.body.items[0].counted', expected: '1', ...over };
  return [
    '// case: spend-001', '// tickets: [none]', '// name: What is handed in counts', '// tags: [regression]', "import { test, expect } from '@playwright/test';", "import { apiCall } from './support.ts';", 'const runId = Date.now();', ...(parts.top ? [parts.top] : []),
    'async function createExpense(over: object = {}) {', `  ${parts.helper || `return apiCall('POST', '/api/expenses', ${parts.payload});`}`, '}', '',
    "test('spend-001', async () => {", "  const me = await apiCall('GET', '/api/auth/me');", `  const managerId = ${parts.manager};`, "  expect(managerId, 'spend-001.1.a').toBeTruthy();", ...(parts.setup ? [`  ${parts.setup}`] : []),
    '  const created = await createExpense();', "  expect(created.status, 'spend-001.1.b').toBe(201);",
    "  await test.step('stimulus: hand-in', async () => {", ...(parts.inEvent ? [`    ${parts.inEvent}`] : []), `    await apiCall('POST', \`/api/expenses/\${created.body.id}/submit\`, ${parts.event});`, '  });',
    "  const budgets = await apiCall('GET', '/api/budgets');", `  expect(${parts.subject}, 'spend-001.2.a').toBe(${parts.expected});`, '});', '',
  ].join('\n');
};
const SIGNED_IN = callOf(1, 'GET /api/auth/me', 200, { response_shape: { user: { id: 'string', name: 'string' } } });
const spendRefused = (...fields: Array<string | null>): DiagnosticCall =>
  callOf(2, 'POST /api/expenses', 400, { error_code: 'VALIDATION_FAILED', response_shape: null, validation_fields: fields.map((field) => ({ field, message: 'the value is not allowed' })) });
const SPENT = callOf(2, 'POST /api/expenses', 201, { response_shape: { id: 'string', status: 'string' } });

type SpendPatch = { what: string; from: Partial<SpendParts>; to?: Partial<SpendParts>; calls?: DiagnosticCall[]; me?: SignedIn; first?: Partial<SpendParts>; testCase?: TestCase; problem?: RegExp; note?: RegExp };
function judgeSpend(t: Cleanup, patches: readonly SpendPatch[]): Array<{ patch: SpendPatch; verdict: DraftFixVerdict }> {
  const slices = new Map<SignedIn, ContractSlice>();
  return patches.map((patch) => {
    const { from, to = {}, calls = [SIGNED_IN, spendRefused('merchant')], me = 'new', first, testCase = SPEND_CASE } = patch;
    slices.set(me, slices.get(me) ?? spendSlice(t, me));
    return { patch, verdict: checkDraftFix({
      beforeSource: spendSpec(from), afterSource: spendSpec(to), ...(first ? { originalSource: spendSpec(first) } : {}), testCase, specPath: 'e2e/web/spend-001.spec.ts', contractSlice: slices.get(me)!, diagnosticTrace: runOf(calls).trace,
    }) };
  });
}
function allPass(results: ReturnType<typeof judgeSpend>): void {
  assert.deepEqual(results.filter(({ verdict }) => !verdict.ok).map(({ patch, verdict }) => `${patch.what}: ${verdict.problems.join('; ')}`), []);
  for (const { patch, verdict } of results) assert.match((verdict.driftNotes ?? []).join('\n'), patch.note ?? /^$/, patch.what);
}
function nonePasses(results: ReturnType<typeof judgeSpend>): void {
  assert.deepEqual(results.filter(({ verdict }) => verdict.ok).map(({ patch }) => patch.what), [], 'no patch of this list may pass');
  for (const { patch, verdict } of results) {
    if (patch.problem) assert.match(verdict.problems.join('\n'), patch.problem, patch.what);
    assert.equal(verdict.driftNotes, undefined, patch.what);
  }
}
/** The case with another text of its setup. */
const spendCaseWith = (over: Partial<CaseStep>, more: Partial<TestCase> = {}): TestCase => ({ ...SPEND_CASE, steps: [{ ...SPEND_CASE.steps[0], ...over } as CaseStep, SPEND_CASE.steps[1]], ...more });

const INDEX_LINES = ['GET /api/auth/me — 2xx: user{id, name}', 'GET /api/budgets — 2xx: items[]{id, counted}, total', 'POST /api/expenses — req: merchant*, amountCents*, category, title, approverId — 2xx: id, status', 'POST /api/expenses/:id/submit — req: comment* — 2xx: id, status'];

test('contract index: an author sees the fields of every documented endpoint, also of those that no case names', (t) => {
  const slice = spendSlice(t, 'new');
  assert.deepEqual(slice.sections.map((section) => `${section.method} ${section.path}`), ['GET /api/budgets'], 'a whole section only for what the case names');
  for (const line of INDEX_LINES) assert.ok(slice.text.split('\n').includes(line), line);
  assert.doesNotMatch(slice.text, /Somebody|u-1|e-1|characters/, 'names of fields and nothing else');

  // A case that names no endpoint at all still has to sign in and to prepare its data.
  const silentCase = { ...SPEND_CASE, steps: [step('check', 'open the page of the budgets', [item('spend-001.2.a', 'expectation', 'it is counted')])] } as TestCase;
  const alone = spendSlice(t, 'new', undefined, silentCase);
  assert.deepEqual(alone.sections, []);
  assert.deepEqual(alone.text.split('\n').slice(1), INDEX_LINES);

  // The index is a part of what the author read, so it is a part of the hash.
  const other = spendSlice(t, 'other');
  assert.deepEqual(other.sections, slice.sections, 'the section of the case is the same');
  assert.notEqual(other.sha256, slice.sha256);

  for (const maxTokens of [60, 90, 120, 200, 400, 3_000]) {
    const { text, tokens } = spendSlice(t, 'new', maxTokens);
    assert.ok(tokens <= maxTokens && estimateTokens(text) <= maxTokens, `${tokens} of ${maxTokens} tokens`);
  }
});

test('contract index: a large application gets a short index, and what the cases are about comes first', (t) => {
  const ws = tempDir(t);
  const names = Array.from({ length: 150 }, (_, n) => `part${String(n).padStart(3, '0')}`);
  put(ws, 'inputs/docs/API.md', ['# Many parts', '', ...names.flatMap((name) => [`### POST /api/${name}`, '', '| Field | Type | Required |', '|---|---|---|', `| \`${name}Title\` | string | yes |`, '| `count` | integer | no |', ''])].join('\n'));
  const testCase = { ...SPEND_CASE, steps: [step('check', 'send POST /api/part149', [item('spend-001.2.a', 'expectation', 'it is there')])] } as TestCase;
  const { text, tokens } = buildContractSlice(loadContractIndex(ws), [testCase], { indexAlone: true })!;
  const index = text.slice(text.indexOf('Every documented endpoint'));
  assert.ok(estimateTokens(index) <= MAX_ENDPOINT_INDEX_TOKENS, `${estimateTokens(index)} tokens`);
  assert.ok(tokens <= 3_000);
  assert.match(index, /POST \/api\/part000 — req: part000Title\*, count/);
  assert.match(index.split('\n').at(-1)!, /\d+ more/, 'the author is told that there is more');
});

test('contract slice: a fix sees the whole section of what its draft calls, the refused call first', (t) => {
  const ws = tempDir(t);
  put(ws, 'inputs/docs/API.md', spendDocument('new'));
  const index = loadContractIndex(ws);
  const calls = calledEndpoints(spendSpec({ payload: "{ description: 'Corner cafe' }" }), [SIGNED_IN, spendRefused('merchant')]);
  assert.deepEqual(calls.slice(0, 1), [{ method: 'POST', path: '/api/expenses' }]);
  assert.deepEqual(calls.map(({ method, path: to }) => `${method} ${to}`).sort(), ['GET /api/auth/me', 'GET /api/budgets', 'POST /api/expenses', 'POST /api/expenses/{}/submit'].map((entry) => calls.some(({ method, path: to }) => `${method} ${to}` === entry) ? entry : `missing ${entry}`));
  const slice = buildContractSlice(index, [SPEND_CASE], { calls, indexAlone: true })!;
  assert.deepEqual(slice.sections.map((section) => `${section.method} ${section.path}`).sort(), ['GET /api/auth/me', 'GET /api/budgets', 'POST /api/expenses', 'POST /api/expenses/:id/submit']);
  assert.match(slice.text, /\| `merchant` \| string \| yes \| 2-80 characters \|/);

  // Where the prompt has room for one of them only, it is the one that was refused.
  const small = buildContractSlice(index, [SPEND_CASE], { calls, indexAlone: true, maxTokens: 260 })!;
  assert.match(small.text, /`merchant`/);
  assert.ok(small.tokens <= 260);
});

test('setup payload: what the application refused may be repaired with values that no constant holds', (t) => {
  const paid = (payload: string): Partial<SpendParts> => ({ payload });
  const named = (payload: string): Partial<SpendParts> => ({ helper: `const payload = ${payload};\n  return apiCall('POST', '/api/expenses', payload);` });
  const CHUNK = 'const chunk = Math.max(600000, runId % 7);';
  const spendCall = "await apiCall('POST', '/api/expenses', ";
  allPass(judgeSpend(t, [
    { what: 'a required name for one that no document knows', from: paid("{ description: 'Corner cafe', amountCents: 4200 }") },
    { what: 'the same for a text with the time of the run', from: paid('{ description: `Top-up ${runId}`, amountCents: 4200 }'), to: paid('{ merchant: `Top-up ${runId}`, amountCents: 4200 }') },
    { what: 'the same when the refusal names no field', from: paid("{ description: 'Corner cafe', amountCents: 4200 }"), calls: [SIGNED_IN, spendRefused(null)] },
    { what: 'the same with 422', from: paid("{ description: 'Corner cafe', amountCents: 4200 }"), calls: [SIGNED_IN, { ...spendRefused('merchant'), status: 422 }] },
    { what: 'the same for a payload with a name', from: named("{ description: 'Corner cafe', amountCents: 4200 }"), to: named(GOOD) },
    { what: 'the same beside what a caller adds', from: paid("{ description: 'Corner cafe', amountCents: 4200, ...over }"), to: paid("{ merchant: 'Corner cafe', amountCents: 4200, ...over }") },
    { what: 'a required field that is missing', from: paid('{ amountCents: 4200 }'), to: paid('{ merchant: `Top-up ${runId}`, amountCents: 4200 }') },
    { what: 'a call without a helper', from: { setup: `${spendCall}{ description: \`Top-up \${runId}\`, amountCents: 1 });` }, to: { setup: `${spendCall}{ merchant: \`Top-up \${runId}\`, amountCents: 1 });` } },
    { what: 'another text for a field that the refusal names', from: paid("{ merchant: 'Corner cafe', amountCents: 4200, title: `${runId}` }"), to: paid("{ merchant: 'Corner cafe', amountCents: 4200, title: `Top-up ${runId}` }"), calls: [SIGNED_IN, spendRefused('title')], note: /POST \/api\/expenses refused what the setup sent for title, and no document says which rule it broke/ },
    { what: 'a name for a number that is too large', from: { top: CHUNK, payload: "{ merchant: 'Corner cafe', amountCents: chunk }" }, to: { top: CHUNK, payload: "{ merchant: 'Corner cafe', amountCents: Math.min(chunk, 500000) }" }, calls: [SIGNED_IN, spendRefused('body.amountCents')], note: /for amountCents/ },
    { what: 'a number for a name', from: { top: CHUNK, payload: "{ merchant: 'Corner cafe', amountCents: 600000 }" }, to: { top: 'const chunk = 250000;', payload: "{ merchant: 'Corner cafe', amountCents: chunk }" }, calls: [SIGNED_IN, spendRefused('amountCents')] },
    // The trace of the second round comes from a run in which the first repair already worked.
    { what: 'a second fix after the refusal is gone', first: { payload: "{ description: 'Corner cafe', amountCents: 4200 }", manager: 'me.body.id', setup: 'await apiCall(\'PATCH\', `/api/people/${managerId}`, {});' }, from: { manager: 'me.body.id', setup: 'await apiCall(\'PATCH\', `/api/people/${managerId}`, {});' }, to: { setup: 'await apiCall(\'PATCH\', `/api/people/${managerId}`, {});' }, calls: [SIGNED_IN, SPENT] },
  ].map((patch) => (patch.what === 'a number for a name' ? { ...patch, from: { ...patch.from, top: 'const chunk = 250000;' } } : patch))));
});

test('setup payload: the same change is refused for the event, for what the case states, and without a refusal', (t) => {
  const paid = (payload: string): Partial<SpendParts> => ({ payload });
  const wrong = paid("{ description: 'Corner cafe', amountCents: 4200 }");
  const eventRefused = [SIGNED_IN, SPENT, callOf(3, 'POST /api/expenses/{id}/submit', 400, { response_shape: null, validation_fields: [{ field: 'comment', message: 'too short' }] })];
  const title = (text: string): Partial<SpendParts> => paid(`{ merchant: 'Corner cafe', amountCents: 4200, title: ${text} }`);
  const titleRefused = [SIGNED_IN, spendRefused('title')];
  const sameCall = (payload: string): string => `await apiCall('POST', '/api/expenses', ${payload});`;
  nonePasses(judgeSpend(t, [
    // The event.
    { what: 'a text with the time in what the event sends', from: { event: "{ comment: 'ok' }" }, to: { event: '{ comment: `Top-up ${runId}` }' }, calls: eventRefused, problem: /only a run would tell what comment sends/ },
    { what: 'a name in what the event sends', from: { top: 'const chunk = String(runId);', event: "{ comment: 'ok' }" }, to: { top: 'const chunk = String(runId);', event: '{ comment: chunk }' }, calls: eventRefused, problem: /only a run would tell what comment sends/ },
    { what: 'another name of a field of the event', from: { event: "{ remark: 'please' }" }, to: {}, calls: eventRefused },
    { what: 'a required field that the event forgot, with the time', from: { event: '{}' }, to: { event: '{ comment: `Top-up ${runId}` }' }, calls: eventRefused, problem: /only a run would tell what comment sends/ },
    { what: 'a helper that the event calls, too', from: { ...wrong, inEvent: 'await createExpense();' }, to: { inEvent: 'await createExpense();' } },
    { what: 'a call in the event to the address of the setup', from: { inEvent: sameCall("{ description: 'x', amountCents: 1 }") }, to: { inEvent: sameCall("{ merchant: `x ${runId}`, amountCents: 1 }") } },
    { what: 'the setup after a refusal that only the event got', from: { ...title("'Lunch'"), inEvent: sameCall("{ amountCents: 0 }") }, to: { ...title('`Lunch ${runId}`'), inEvent: sameCall("{ amountCents: 0 }") }, calls: [SIGNED_IN, SPENT, { ...spendRefused('title'), index: 3 }] },
    // What the case says.
    { what: 'a value that the case gives', from: title('`AB ${runId}`'), to: title('`Lunch ${runId}`'), calls: titleRefused, testCase: spendCaseWith({ items: [SPEND_CASE.steps[0].items![0], { ...SPEND_CASE.steps[0].items![1], input_values: ['AB'] } as CaseCheckItem] }), problem: /the case states "AB"/ },
    { what: 'a value that a text of the case states', from: title('`AB ${runId}`'), to: title('`Lunch ${runId}`'), calls: titleRefused, testCase: spendCaseWith({ action: 'somebody has an expense "AB" to hand in' }), problem: /the case states "AB"/ },
    { what: 'a value of the case under a corrected name', from: wrong, testCase: spendCaseWith({ action: 'somebody has something from Corner cafe to hand in' }), problem: /the case states "Corner cafe"/ },
    { what: 'a field that the case names', from: title('`x${runId}`'), to: title('`Lunch ${runId}`'), calls: titleRefused, testCase: spendCaseWith({ action: 'somebody has an expense with a short title' }), problem: /the case speaks of title/ },
    { what: 'a setup that the case wants refused', from: wrong, testCase: spendCaseWith({ items: [SPEND_CASE.steps[0].items![0], { ...SPEND_CASE.steps[0].items![1], text: 'an expense without a merchant is refused with 400' }] }), problem: /the case (?:speaks of merchant|is about a refusal)/ },
    // The application.
    { what: 'a name although the application took it', from: wrong, calls: [SIGNED_IN, SPENT] },
    { what: 'a name without any trace', from: wrong, calls: [] },
    { what: 'a name after a missing right', from: wrong, calls: [SIGNED_IN, { ...spendRefused('merchant'), status: 403 }] },
    { what: 'a name after a crash of the application', from: wrong, calls: [SIGNED_IN, { ...spendRefused('merchant'), status: 500 }] },
    { what: 'a second fix that changes what the application took', first: wrong, from: title('`Lunch ${runId}`'), to: title('`Dinner ${runId}`'), calls: [SIGNED_IN, SPENT] },
    { what: 'a field that the refusal does not name', from: title('`x${runId}`'), to: title('`Lunch ${runId}`'), problem: /does not name title, and its old value breaks no documented rule/ },
    { what: 'a value that the documents allow', from: title("'Lunch'"), to: title("'Dinner'"), calls: titleRefused, problem: /the documents allow "Lunch" for title/ },
    // The documents.
    { what: 'a name that a document knows', from: paid("{ title: 'Corner cafe', amountCents: 4200 }"), problem: /knows title, so it keeps its name/ },
    { what: 'a name that no document knows', from: wrong, to: paid("{ vendor: 'Corner cafe', amountCents: 4200 }"), problem: /no document of POST \/api\/expenses knows a field vendor/ },
    { what: 'a new field that nobody asks for', from: {}, to: title("'Lunch'"), calls: titleRefused, problem: /no document says that title is required/ },
    { what: 'a required field that is gone', from: {}, to: paid('{ amountCents: 4200 }') },
    { what: 'a value that breaks its rule', from: wrong, to: paid("{ merchant: 'x', amountCents: 4200 }"), problem: /does not keep every documented rule of merchant/ },
    { what: 'a word that a list does not have to know', from: paid("{ merchant: 'Corner cafe', amountCents: 4200, category: 'food' }"), to: paid("{ merchant: 'Corner cafe', amountCents: 4200, category: `m${runId}` }"), calls: [SIGNED_IN, spendRefused('category')], problem: /list the values of category/ },
    { what: 'a value that another request gives', from: wrong, to: paid("{ merchant: (await apiCall('GET', '/api/budgets')).body.name, amountCents: 4200 }") },
    { what: 'a value that takes the place of the one of the caller', from: paid('{ amountCents: 4200, ...over }'), to: paid("{ amountCents: 4200, ...over, merchant: 'Corner cafe' }"), problem: /stands behind a spread/ },
  ]));
});

test('setup helper: its payload may be repaired although the event uses what it created, but never what a check expects', (t) => {
  const wrong = "{ description: 'Corner cafe', amountCents: 4200 }";
  const helper = (payload: string, counted: string): string => `const answer = await apiCall('POST', '/api/expenses', ${payload});\n  return { ...answer, counted: ${counted} };`;
  /** A helper that checks its own answer and gives back the created thing alone, as most of them do. */
  const checked = (payload: string): Partial<SpendParts> => ({ helper: `const answer = await apiCall('POST', '/api/expenses', ${payload});\n  expect(answer.status, 'the expense is created').toBe(201);\n  return { status: answer.status, body: { id: answer.body.id } };` });
  const typed = (payload: string): Partial<SpendParts> => ({ helper: `const { status, body } = await apiCall('POST', '/api/expenses', ${payload} as Record<string, unknown>);\n  return { status, body };` });
  allPass(judgeSpend(t, [
    { what: 'the event submits what the helper created', from: { payload: wrong } },
    { what: 'the same with a helper that checks its answer', from: checked(wrong), to: checked(GOOD) },
    { what: 'the same with a helper that takes its answer apart', from: typed(wrong), to: typed(GOOD) },
    { what: 'the same with a helper that makes a text of its own', from: typed('{ description: `Top-up ${runId}`, amountCents: 4200 }'), to: typed('{ merchant: `Top-up ${runId}`, amountCents: 4200 }') },
  ]));
  nonePasses(judgeSpend(t, [
    { what: 'an expected value inside of the helper', from: { helper: helper(wrong, '1'), expected: 'created.counted' }, to: { helper: helper(GOOD, '0'), expected: 'created.counted' }, problem: /1 became 0/ },
    { what: 'the same without a change of the payload', from: { helper: helper(GOOD, '1'), expected: 'created.counted' }, to: { helper: helper(GOOD, '0'), expected: 'created.counted' }, problem: /1 became 0/ },
    { what: 'a payload whose answer a check expects', from: { payload: wrong, expected: 'created.body.counted' }, to: { expected: 'created.body.counted' } },
    { what: 'a payload whose answer an outcome looks at', from: { payload: wrong, subject: 'created.body.counted' }, to: { subject: 'created.body.counted' } },
    { what: 'a value that is sent and expected', from: { top: 'const cents = 600000;', payload: "{ merchant: 'Corner cafe', amountCents: cents }", expected: 'cents' }, to: { top: 'const cents = 4200;', payload: "{ merchant: 'Corner cafe', amountCents: cents }", expected: 'cents' }, calls: [SIGNED_IN, spendRefused('amountCents')], problem: /expected value/ },
    { what: 'a helper that gives the event another payload', from: { payload: wrong, event: '{ comment: created.counted }', helper: helper(wrong, "'please'") }, to: { event: '{ comment: created.counted }', helper: helper(GOOD, "'thanks'") } },
    { what: 'another endpoint of the helper', from: { payload: wrong }, to: { helper: `return apiCall('POST', '/api/invoices', ${GOOD});` } },
    { what: 'a second call inside of the helper', from: { payload: wrong }, to: { helper: `await apiCall('POST', '/api/expenses', ${GOOD});\n  return apiCall('POST', '/api/expenses', ${GOOD});` } },
  ]));
});

test('setup name: it may read the place that the document states, and nothing that a check of an outcome or the event needs', (t) => {
  const grant = 'await apiCall(\'PATCH\', `/api/people/${managerId}`, {});';
  const send = "await apiCall('POST', '/api/expenses', { merchant: 'Corner cafe', amountCents: 1, approverId: managerId });";
  const moved = (over: Partial<SpendParts> = {}): Pick<SpendPatch, 'from' | 'to'> => ({ from: { setup: grant, ...over, manager: 'me.body.id' }, to: { setup: grant, ...over } });
  const calls = [SIGNED_IN, SPENT];
  const me = (over: Partial<DiagnosticCall>): DiagnosticCall[] => [{ ...SIGNED_IN, ...over }, SPENT];
  allPass(judgeSpend(t, [
    { what: 'an id that an address needs', ...moved(), calls },
    { what: 'an id that a payload needs', ...moved({ setup: send }), calls },
    { what: 'an id that a helper gets', ...moved({ setup: 'await createExpense({ approverId: managerId });' }), calls },
    { what: 'an id that stands in the address of the event', ...moved({ inEvent: grant }), calls },
    { what: 'an answer that a page got before anybody was signed in', ...moved(), calls: [{ ...SIGNED_IN, index: 0, status: 401, response_shape: { error: 'string' } }, ...calls] },
  ]));
  nonePasses(judgeSpend(t, [
    { what: 'the document states the old place', ...moved(), calls, me: 'old', problem: /the document of GET \/api\/auth\/me states id: an answer without it is a finding/ },
    { what: 'no document states a place', ...moved(), calls, me: 'silent', problem: /the document of GET \/api\/auth\/me does not state user\.id/ },
    { what: 'the document states a third place', ...moved(), calls, me: 'other', problem: /does not state user\.id/ },
    { what: 'no answer was recorded', ...moved(), calls: [], problem: /no recorded answer/ },
    { what: 'the call was refused', ...moved(), calls: me({ status: 401 }), problem: /no recorded answer/ },
    { what: 'the answer was cut', ...moved(), calls: me({ truncated: true }), problem: /whole/ },
    { what: 'the old place is still there', ...moved(), calls: me({ response_shape: { id: 'string', user: { id: 'string' } } }), problem: /may have the old place/ },
    { what: 'two new places', ...moved(), calls: me({ response_shape: { user: { id: 'string' }, team: { id: 'string' } } }), problem: /only place of id/ },
    { what: 'another field', from: { setup: grant, manager: 'me.body.id' }, to: { setup: grant, manager: 'me.body.user.name' }, calls, problem: /another field/ },
    { what: 'a place in a list', from: { setup: grant, manager: 'me.body.id' }, to: { setup: grant, manager: 'me.body.users[0].id' }, calls: me({ response_shape: { users: [{ id: 'string' }] } }), problem: /a place in a list is no fixed address/ },
    { what: 'another answer', from: { setup: grant, manager: 'me.body.id' }, to: { setup: grant, manager: "(await apiCall('GET', '/api/budgets')).body.user.id" }, calls },
    { what: 'an outcome looks at it', ...moved({ subject: 'managerId' }), calls, problem: /only the answer to a call that prepares the test/ },
    { what: 'an outcome expects it', ...moved({ expected: 'managerId' }), calls, problem: /expected value/ },
    { what: 'the event sends it', ...moved({ event: '{ comment: managerId }' }), calls },
    { what: 'an outcome is derived from its check', ...moved(), calls, testCase: { ...SPEND_CASE, steps: [SPEND_CASE.steps[0], { ...SPEND_CASE.steps[1], items: [{ ...SPEND_CASE.steps[1].items![0], derived_from_items: ['spend-001.1.a'] } as CaseCheckItem] }] }, problem: /spend-001\.2\.a is derived from it/ },
    { what: 'nothing but a check needs it', ...moved({ setup: '' }), calls, problem: /only checks need it: change the place inside of each expect/ },
  ]));
});

// ================================================================ 6. the import that code adds

test('support import: only a name that the support module really exports is added, and nothing else changes', () => {
  assert.deepEqual([...exportedValues(`${SUPPORT}export type Row = { id: string };\nexport interface Box {}\nconst hidden = 1;\nexport { hidden as shown };\nexport default 1;\nexport const { a, b: [c] } = x;\n`)].sort(), ['API_URL', 'WEB_URL', 'a', 'apiCall', 'c', 'open', 'shown']);
  const forgot = swap(API_SPEC, "import { apiCall } from './support.ts';\n", '');
  const error = (name: string): string[] => [`ReferenceError: ${name} is not defined`];
  const added = withSupportImport(forgot, error('apiCall'), SUPPORT)!;
  assert.equal(added.name, 'apiCall');
  assert.equal(added.source.replace("import { apiCall } from './support.ts';\n", ''), forgot);
  // A line that is there already takes the name in.
  const other = swap(WEB_SPEC, "  await open(page, '/jobs');", "  await open(page, '/jobs');\n  await apiCall('GET', '/api/me');");
  assert.match(withSupportImport(other, error('apiCall'), SUPPORT)!.source, /^import \{ open, apiCall \} from '\.\/support\.ts';$/m);
  assert.match(withSupportImport(swap(forgot, "import { test, expect } from '@playwright/test';\n", ''), error('apiCall'), SUPPORT)!.source, /^\/\/ case: jobs-001\n[\s\S]*import \{ apiCall \}/, 'the header stays the first line');

  assert.equal(withSupportImport(forgot.replaceAll('apiCall(', 'signIn('), error('signIn'), SUPPORT), null, 'the module has no such name');
  assert.equal(withSupportImport(forgot, error('apiCall'), null), null, 'there is no module');
  assert.equal(withSupportImport(API_SPEC, error('apiCall'), SUPPORT), null, 'it is imported');
  assert.equal(withSupportImport(swap(forgot, "test('jobs-001'", "const apiCall = null as any;\ntest('jobs-001'"), error('apiCall'), SUPPORT), null, 'it has a meaning of its own');
  assert.equal(withSupportImport(forgot, ['Error: jobs-001.3.a\n\nReceived: "ReferenceError: apiCall is not defined"'], SUPPORT), null, 'the application may say what it likes');
  assert.equal(withSupportImport(forgot, ['ReferenceError: apiCall is not defined, says the page'], SUPPORT), null);
});

// ================================================================ 7. one repair for many drafts

test('cluster repair: what repaired one draft is read from its text and done to another one, or not at all', () => {
  const draft = (id: string, body: string[]): string => [`// case: ${id}`, "import { test, expect } from '@playwright/test';", "import { open } from './support.ts';", `test('${id}', async ({ page }) => {`, "  await open(page, '/jobs');", ...body.map((line) => `  ${line}`), `  await expect(page.getByRole('status'), '${id}.1.a').toHaveText('Saved');`, '});', ''].join('\n');
  const testCase = (id: string): TestCase => ({ ...WEB_CASE, id, steps: [step('check', 'save the job', [item(`${id}.1.a`, 'expectation', 'saved', { expected_value: 'Saved' })])] });
  const rewritesOf = (before: string[], after: string[]): ReturnType<typeof locatorRewrites> =>
    locatorRewrites({ beforeSource: draft('jobs-011', before), afterSource: draft('jobs-011', after), testCase: testCase('jobs-011'), specPath: 'e2e/web/jobs-011.spec.ts' });
  const click = "await page.getByRole('button', { name: 'Archive' }).click();";
  const scoped = "await page.getByRole('main').getByRole('button', { name: 'Archive' }).click();";
  const menu = "await page.getByRole('button', { name: 'More' }).click();";

  const narrower = rewritesOf([click], [scoped])!;
  assert.deepEqual(narrower.map(({ type, to, opened }) => [type, to, opened]), [['action', "page.getByRole('main').getByRole('button', { name: 'Archive' })", []]]);
  const sibling = draft('jobs-012', ["await page.getByLabel('Note').fill('x');", click]);
  assert.equal(applyRewrites(sibling, narrower), draft('jobs-012', ["await page.getByLabel('Note').fill('x');", scoped]));
  // A menu that the repair opened is opened there, too, and what stands behind a name is changed where the name gets it.
  const opened = rewritesOf([click], [menu, click])!;
  assert.deepEqual(opened.map(({ opened: list }) => list), [[menu]]);
  assert.equal(applyRewrites(sibling, opened), draft('jobs-012', ["await page.getByLabel('Note').fill('x');", menu, click]));
  assert.equal(applyRewrites(draft('jobs-012', ["const archive = page.getByRole('button', { name: 'Archive' });", 'await archive.click();']), narrower), draft('jobs-012', ["const archive = page.getByRole('main').getByRole('button', { name: 'Archive' });", 'await archive.click();']));

  assert.equal(applyRewrites(draft('jobs-012', ["await page.getByRole('button', { name: 'Delete' }).click();"]), narrower), null, 'another control');
  assert.equal(applyRewrites(sibling, []), null);
  const needing = rewritesOf(["const area = page.getByRole('main');", 'await expect(area).toBeVisible();', click], ["const area = page.getByRole('main');", 'await expect(area).toBeVisible();', "await area.getByRole('button', { name: 'Archive' }).click();"])!;
  assert.deepEqual(needing.map(({ needs }) => needs.includes('area')), [true]);
  assert.equal(applyRewrites(sibling, needing), null, 'it has no such name');
  assert.equal(rewritesOf([click], [click.replace('Archive', 'x').replace('.click()', '.dblclick()')]), null, 'the guard refused this fix, so there is no rule in it');
});

// ================================================================ 8. what a fix may see

test('value-blind: the texts an error shows as received are hidden on the page, too', () => {
  const error = 'Error: jobs-001.1.a\n\nexpect(received).toBe(expected)\n\nExpected: "Dana Reyes"\nReceived: "Kim Novak"';
  assert.deepEqual(receivedTexts(error), ['Kim Novak']);
  assert.deepEqual(receivedTexts('Locator: getByRole(\'alert\')\nReceived: <element(s) not found>'), [], 'a state is no value');
  assert.equal(maskTexts('- heading "Kim  Novak" [level=1]\n- text: Kim Novaks', ['Kim Novak']), '- heading "[masked text]" [level=1]\n- text: Kim Novaks');
  assert.equal(maskTexts('- heading "1" [level=1]', ['1']), '- heading "[masked text]" [level=1]', 'an attribute is no value of the application');
  assert.equal(maskTexts('page', []), 'page');
});

test('pooled shapes: good answers only, those of the own calls first, and within their size', () => {
  const pool = pooledShapes([runOf([ME_NOW, refusing(2, 'POST /api/jobs', 'title')]), runOf([CREATED, { ...READ, truncated: true }, { ...ME_NOW, response_shape: { user: { email: 'string' } } }])]);
  assert.deepEqual(pool.shapes.map(({ method, path: to, status }) => `${method} ${to} ${status}`), ['GET /api/me 200', 'POST /api/jobs 201']);
  assert.deepEqual(pool.shapes[0].response_shape, { user: { email: 'string', id: 'string', name: 'string' } });
  const text = formatPooledShapes(pool, new Set(['POST /api/jobs']))!;
  assert.deepEqual((JSON.parse(text) as { answers: Array<{ call: string }> }).answers.map(({ call }) => call), ['POST /api/jobs', 'GET /api/me']);
  assert.equal(formatPooledShapes(pooledShapes([])), null);
  const wide = Object.fromEntries(Array.from({ length: 40 }, (_, n) => [`field_${n}`, { inner: { deep: 'string' } }])) as ValueShape;
  const many = formatPooledShapes(pooledShapes([runOf(Array.from({ length: 30 }, (_, n) => callOf(n + 1, `GET /api/part-${n}`, 200, { response_shape: wide })))]))!;
  assert.ok(byteLength(many) <= MAX_POOLED_SHAPES_BYTES);
});

// ================================================================ 9. in the engine

type CaseOptions = Partial<TestCase> & { step?: Partial<CaseStep>; steps?: CaseStep[] };
function caseOf(id: string, over: CaseOptions = {}): TestCase {
  const { step: only, ...rest } = over;
  return {
    id, title: `Case ${id.split('-').at(-1)}`, type: 'regression', suite: 'regression', group: 'G1', tickets: [], status: 'ready', covers_rules: ['R1'],
    can_fail_rationale: 'The list stays empty when the rule is broken.',
    steps: [{ kind: 'check', action: 'open /jobs and press the button "New job"', expected: 'the list shows the job', sources: ['PRD P1'], route: '/jobs', items: [{ id: `${id}.1.a`, kind: 'expectation', text: 'the list shows the job', source: 'PRD P1' }], ...only }],
    ...rest,
  };
}
/** An API case with a setup check, whose draft can fail on the way to its outcome. */
const setupCase = (id: string): TestCase => caseOf(id, {
  type: 'api',
  steps: [
    step('setup', 'send GET /api/me as the dispatcher', [item(`${id}.1.a`, 'setup', 'the dispatcher is signed in', { expected_value: 'Dana Reyes' })]),
    step('check', 'send GET /api/jobs', [item(`${id}.2.a`, 'expectation', 'the list is there', { expected_value: 200 })]),
  ],
});

const headOf = ({ id, title }: TestCase): string[] => [`// case: ${id}`, '// tickets: [none]', `// name: ${title}`, '// tags: [regression]', "import { test, expect } from '@playwright/test';"];
function webSpec(testCase: TestCase, opts: { scope?: string; lines?: string[]; imports?: string } = {}): string {
  const { id } = testCase;
  return [
    ...headOf(testCase), ...(opts.imports === '' ? [] : [opts.imports ?? "import { open } from './support.ts';"]), `test('${id}', async ({ page }) => {`, "  await open(page, '/jobs');", ...(opts.lines ?? []),
    `  await page${opts.scope ?? ''}.getByRole('button', { name: 'New job' }).click();`, `  await expect(page.getByRole('listitem'), '${id}.1.a').toHaveText('Job 1');`, '});', '',
  ].join('\n');
}
const setupSpec = (testCase: TestCase, place = 'me.body.name'): string => [
  ...headOf(testCase), "import { apiCall } from './support.ts';", `test('${testCase.id}', async () => {`, "  const me = await apiCall('GET', '/api/me');", `  expect(${place}, '${testCase.id}.1.a').toBe('Dana Reyes');`,
  "  const list = await apiCall('GET', '/api/jobs');", `  expect(list.status, '${testCase.id}.2.a').toBe(200);`, '});', '',
].join('\n');

type Rig = {
  ws: string;
  control: string;
  area: AreaCasesOutput;
  answers: { author?: (testCase: TestCase) => string; fix?: (testCase: TestCase, req: JobRequest) => object };
  /** The error an attempt ends with instead of an answer. */
  errorOf: (req: JobRequest) => string | undefined;
  /** What a run of a spec says, by its text and how often it ran before. */
  world: (caseId: string, source: string, nth: number) => RunRecord;
  recorder: DiagnosticRunner;
  runs: string[];
  calls: JobRequest[];
  run: (extra?: Partial<EngineOptions>) => Promise<EngineOutcome>;
  authors: () => JobRequest[];
  fixes: () => JobRequest[];
  entry: (caseId: string) => LedgerEntry;
  specPath: (caseId: string) => string;
  read: (relative: string) => string;
  manifest: (kind: 'api' | 'web') => AutomationAreaOutput;
  evidence: (caseId: string) => Record<string, any>;
};

function rig(t: Cleanup, cases: TestCase[], over: { docs?: string; automation?: Record<string, unknown>; /** The gates of the test design, which ask every spec to notice that its event is gone. */ enforce?: boolean } = {}): Rig {
  const root = tempDir(t);
  const project = path.join(root, 'project');
  const profile = rawProfile();
  Object.assign(profile.automation, over.automation ?? {});
  if (over.enforce) profile.test_design.enforce = true;
  if (over.docs !== undefined) {
    put(project, 'docs/API.md', over.docs);
    profile.sources.docs.push({ path: 'docs/API.md', prefix: 'API', kind: 'api' });
    profile.sources.hierarchy.push('API');
  }
  put(project, 'docs/PRD.md', '# Jobs\n\nThe jobs page lists every open job of the day.\n');
  put(project, 'qa/support.ts', SUPPORT);
  put(project, 'qa-project.yaml', YAML.stringify(profile));
  const ws = path.join(root, 'ws');
  const { controlDir: control } = initProjectWorkspace({ projectPath: path.join(project, 'qa-project.yaml'), workspaceDir: ws });
  const statement = (JSON.parse(fs.readFileSync(path.join(ws, 'inputs', 'statement-inventory.json'), 'utf8')) as { statements: Array<{ id: string; text: string }> }).statements.find((entry) => entry.text.includes('lists every open job'))!.id;
  const own = JSON.parse(JSON.stringify(cases).replaceAll('PRD P1', statement)) as TestCase[];
  const area = { area: 'jobs', rules: [{ rule_id: 'R1', source: statement, condition: 'a job is open', expected: 'the list shows it' }], cases: own.map((testCase) => ({ ...testCase, group: 'group-jobs' })), clarifications: [] } as AreaCasesOutput;
  if (over.enforce) {
    const ruleId = `${statement}-R1`;
    Object.assign(area, {
      schema_version: 3, statement_parts: [{ statement_id: statement, parts: [{ part_id: 'p1', text: 'The jobs page lists every open job of the day.', kind: 'testable', rule_ids: [ruleId] }] }],
      rules: [{ ...area.rules[0], rule_id: ruleId, rule_kind: 'plain', design_exempt: { reason: 'The statement names no limit and no transition.' } }],
      cases: area.cases.map((testCase) => ({ ...testCase, covers_rules: [ruleId] })),
    });
  }
  const caseById = (id: string): TestCase => area.cases.find((testCase) => testCase.id === id)!;

  const runsOf = new Map<string, number>();
  const runNow = (workspaceDir: string, caseId: string): RunRecord => {
    const source = fs.readFileSync(path.join(workspaceDir, self.specPath(caseId)), 'utf8');
    const nth = (runsOf.get(source) ?? 0) + 1;
    runsOf.set(source, nth);
    return self.world(caseId, source, nth);
  };
  const self: Rig = {
    ws, control, area, answers: {}, errorOf: () => undefined, world: (caseId) => passed(caseId), recorder: async () => null, runs: [], calls: [],
    authors: () => self.calls.filter((req) => /^automation-(?:api|web)-packet:/.test(req.jobId)),
    fixes: () => self.calls.filter((req) => /^automation-(?:api|web)-draftfix-r\d+:/.test(req.jobId)),
    entry: (caseId) => ledgerEntry(loadLedger(control), caseId)!,
    specPath: (caseId) => pinnedSpecPaths(area.cases).get(caseId)!,
    read: (relative) => fs.readFileSync(path.join(ws, relative), 'utf8'),
    manifest: (kind) => JSON.parse(self.read(`work/automation/${kind}-jobs.json`)) as AutomationAreaOutput,
    evidence: (caseId) => JSON.parse(fs.readFileSync(path.join(control, 'stage5-evidence', `${caseId}.json`), 'utf8')) as Record<string, any>,
    run: (extra = {}) => runPipeline({
      workspaceDir: ws, adapters: { opencode: fake, fake }, concurrency: 1, autoAcceptStrategy: true, profile: profile as never, appBuild: 'build-a', pageTextCollector: async () => ({}), toStage: 'automation',
      suiteExecutor: async (_dir, selection) => (selection?.caseIds ?? area.cases.map((testCase) => testCase.id)).map((caseId) => runNow(ws, caseId)),
      packetSpecRunner: async ({ workspaceDir, caseId }) => { self.runs.push(caseId); return runNow(workspaceDir, caseId); },
      packetDiagnosticRunner: (request) => self.recorder(request),
      ...extra,
    }),
  };
  const answer = (req: JobRequest): unknown => {
    if (self.authors().includes(req)) {
      const specs = req.role.writes.filter((file) => file.endsWith('.spec.ts')).map((file) => {
        const testCase = area.cases.find((entry) => self.specPath(entry.id) === file)!;
        fs.writeFileSync(path.join(ws, file), (self.answers.author ?? webSpec)(testCase));
        return { case_id: testCase.id, spec_path: file, missing_need: null };
      });
      return { packet_id: req.jobId.split(':')[2], specs, warning_opt_outs: [] };
    }
    if (self.fixes().includes(req)) {
      const caseId = req.jobId.split(':')[2];
      return { case_id: caseId, ...(self.answers.fix?.(caseById(caseId), req) ?? { result: 'finding', finding: 'The button does not exist.' }) };
    }
    if (req.role.id === 'strategist') return { groups: [{ id: 'group-jobs', area: 'jobs', title: 'The jobs', inputs: [statement], test_types: [...new Set(area.cases.map((testCase) => testCase.type))], why: 'Core path' }], excluded: [] };
    if (req.role.id === 'analyst') return area;
    if (req.role.id === 'auditor') return { auditor_model: req.model, verdict: 'agree', checks_performed: { cases_checked: 1, specs_checked: 1, findings_checked: 1 }, disagreements: [], summary: 'clean' };
    if (req.role.id !== 'triage-drafter') throw new Error(`unexpected job: ${req.jobId}`);
    const failing = loadRunState(control).executionSummary!.failingCases;
    return {
      findings: failing.map((caseId) => ({ case_id: caseId, class: 'app', confidence: 'settled', evidence_refs: [`work/evidence/${caseId}.json`], env_check: 'none', reason: 'The list does not show the job.' })),
      drafts: failing.map((caseId, index) => ({
        id: `d-${index + 1}`, kind: 'bug', title: `The list is empty (${caseId})`, failing_cases: [caseId], violated_sources: [statement], expected_behavior: 'The list shows the job.', observed_symptom: 'The list shows something else.',
        observed_quote: 'Received: "Nothing"', evidence_refs: [`work/evidence/${caseId}.json`], body: 'See the evidence.',
      })),
    };
  };
  const fake = new FakeAdapter(async (req: JobRequest): Promise<AdapterResult> => {
    self.calls.push(req);
    const error = self.errorOf(req);
    const parsed = error === undefined ? answer(req) : undefined;
    fs.rmSync(path.join(ws, req.outputPath), { force: true });
    const rest = { usage: { ...EMPTY_USAGE('fake'), inputTokens: 100, turns: 1 }, toolTrace: [], denials: [], provider: req.provider, model: req.model };
    return (error === undefined ? { status: 'ok', parsed, ...rest } : { status: 'error', error, ...rest }) as AdapterResult;
  });
  return self;
}
const statusesOf = (r: Rig): string[] => r.area.cases.map((testCase) => r.entry(testCase.id).status);
const wrongText = (id: string): string => `Error: ${id}.1.a\n\nexpect(locator).toHaveText(expected) failed\n\nLocator:  getByRole('listitem')\nExpected: "Job 1"\nReceived: "Nothing"\nTimeout:  5000ms`;
const warningsOf = (r: Rig): string => JSON.stringify(loadRunState(r.control).jobs['automation-web:jobs'].gateWarnings);

test('engine: code adds a forgotten import without asking a model, and the draft is checked from the start', async (t) => {
  const r = rig(t, [caseOf('jobs-001')]);
  r.answers.author = (testCase) => webSpec(testCase, { imports: '' });
  r.world = (caseId, source) => (/import \{ open \}/.test(source) ? passed(caseId) : failedWith(caseId, 'ReferenceError: open is not defined'));
  const outcome = await r.run();
  assert.equal(outcome.status, 'completed', outcome.message);
  assert.deepEqual([r.authors().length, r.fixes().length, r.runs.length], [1, 0, 3], 'one run that failed and two that passed');
  assert.deepEqual([r.entry('jobs-001').status, r.entry('jobs-001').draft_fix_rounds], ['verified-shared', 0]);
  assert.equal(r.read(r.specPath('jobs-001')).replace("import { open } from './support.ts';\n", ''), webSpec(r.area.cases[0], { imports: '' }));
  assert.match(warningsOf(r), /support-import: e2e\/web\/[\w-]+\.spec\.ts used open of e2e\/web\/support\.ts without an import, and code added it/);
  await r.run();
  assert.deepEqual([r.authors().length, r.runs.length], [1, 3], 'nothing is done twice');

  // What the draft finds out afterwards is judged as if its author had written the line.
  const failing = rig(t, [caseOf('jobs-001')]);
  failing.answers.author = r.answers.author;
  failing.world = (caseId, source) => failedWith(caseId, /import \{ open \}/.test(source) ? wrongText(caseId) : 'ReferenceError: open is not defined');
  assert.equal((await failing.run()).status, 'completed');
  assert.deepEqual([failing.fixes().length, failing.entry('jobs-001').status], [0, 'failed'], 'a question about the application, with a spec that can run');
  assert.match(failing.read(failing.specPath('jobs-001')), /import \{ open \}/);
});

test('engine: a run that is killed while code adds an import goes on with it and asks no model', async (t) => {
  const r = rig(t, [caseOf('jobs-001')]);
  r.answers.author = (testCase) => webSpec(testCase, { imports: '' });
  r.world = (caseId, source) => (/import \{ open \}/.test(source) ? passed(caseId) : failedWith(caseId, 'ReferenceError: open is not defined'));
  // The new text is kept, and the file in the folder is still the old one.
  const rename = fs.renameSync;
  let isDead = false;
  const mock = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    isDead ||= loadDraft(r.control, 'jobs-001')?.code_fixes === 1;
    if (isDead) throw new Error('killed');
    rename(from, to);
  });
  await assert.rejects(r.run(), /killed/);
  mock.mock.restore();
  assert.equal(r.read(r.specPath('jobs-001')), webSpec(r.area.cases[0], { imports: '' }));
  assert.equal((await r.run()).status, 'completed');
  assert.deepEqual([r.authors().length, r.fixes().length, r.entry('jobs-001').status, loadDraft(r.control, 'jobs-001')!.code_fixes], [1, 0, 'verified-shared', 1]);
});

const isScoped = (source: string): boolean => source.includes("getByRole('main')");
const TWO_BUTTONS = strictMode('New job');
const fourCases = (): TestCase[] => [1, 2, 3, 4].map((n) => caseOf(`jobs-00${n}`));

test('engine: a cluster is repaired once by a model, and every other draft passes a whole check of its own', async (t) => {
  const r = rig(t, fourCases());
  r.world = (caseId, source) => (isScoped(source) ? passed(caseId) : failedWith(caseId, TWO_BUTTONS));
  r.answers.fix = (testCase) => ({ result: 'patched', spec_source: webSpec(testCase, { scope: ".getByRole('main')" }) });
  const outcome = await r.run();
  assert.equal(outcome.status, 'completed', outcome.message);
  assert.deepEqual(r.fixes().map((req) => req.jobId.split(':')[2]), ['jobs-001'], 'one question for four drafts');
  assert.deepEqual(statusesOf(r), Array(4).fill('verified-shared'));
  assert.deepEqual(r.area.cases.map(({ id }) => r.entry(id).draft_fix_rounds), [1, 0, 0, 0]);
  for (const { id } of r.area.cases) assert.equal(r.runs.filter((caseId) => caseId === id).length, 3, `${id}: one run that failed and two of its own that passed`);
  assert.deepEqual(r.entry('jobs-003').evidence_refs, ['the locator that repaired another case: jobs-001']);
  assert.equal(r.read(r.specPath('jobs-004')), webSpec(r.area.cases[3], { scope: ".getByRole('main')" }));
  assert.equal(r.manifest('web').drift_findings, undefined, 'the drafts were wrong and not the application');
});

test('engine: what repaired one draft is no proof for the next one', async (t) => {
  const r = rig(t, fourCases());
  // The second draft needs another scope, and behind the third one the application is wrong.
  r.world = (caseId, source) => {
    if (!isScoped(source) && !source.includes("getByRole('dialog')")) return failedWith(caseId, TWO_BUTTONS);
    if (caseId === 'jobs-002' && isScoped(source)) return failedWith(caseId, noControl('New job'));
    return caseId === 'jobs-003' ? failedWith(caseId, wrongText(caseId)) : passed(caseId);
  };
  r.answers.fix = (testCase) => ({ result: 'patched', spec_source: webSpec(testCase, { scope: testCase.id === 'jobs-002' ? ".getByRole('dialog')" : ".getByRole('main')" }) });
  assert.equal((await r.run()).status, 'completed');
  assert.deepEqual(r.fixes().map((req) => req.jobId.split(':')[2]), ['jobs-001', 'jobs-002'], 'the one that was not helped gets a fix of its own');
  assert.deepEqual(statusesOf(r), ['verified-shared', 'verified-shared', 'failed', 'verified-shared']);
  assert.equal(r.read(r.specPath('jobs-003')), webSpec(r.area.cases[2]), 'a fix that nobody accepted does not stay');
  assert.match(r.entry('jobs-003').evidence_refs.join('\n'), /finding of the draft fix, which no check confirms: with a fixed draft the run failed in the application/);
});

test('engine: a cluster whose lead nobody can repair is given up with it, and the finding is recorded', async (t) => {
  const r = rig(t, fourCases());
  r.world = (caseId) => failedWith(caseId, TWO_BUTTONS);
  r.answers.fix = (testCase) => ({ result: 'patched', spec_source: webSpec(testCase, { scope: ".getByRole('main')" }) });
  assert.equal((await r.run()).status, 'completed');
  assert.deepEqual([...new Set(r.fixes().map((req) => req.jobId.split(':')[2]))], ['jobs-001']);
  assert.deepEqual(statusesOf(r), Array(4).fill('unverified'));
  assert.match(r.entry('jobs-004').unverified_reason!, /4 cases fail at the same locator .*, and no fix of jobs-001 repaired it/);
  for (const testCase of r.area.cases) assert.equal(r.read(r.specPath(testCase.id)), webSpec(testCase), 'the drafts of the author stay');
  assert.deepEqual(r.manifest('web').drift_findings!.map((entry) => entry.case_ids), [['jobs-001', 'jobs-002', 'jobs-003', 'jobs-004']]);
});

test('engine: a draft that passes once and then fails goes to triage and never to a fix', async (t) => {
  const r = rig(t, [caseOf('jobs-001')]);
  r.world = (caseId, _source, nth) => (nth === 1 ? passed(caseId) : failedWith(caseId, noControl('New job')));
  const outcome = await r.run();
  assert.equal(outcome.status, 'completed', outcome.message);
  assert.deepEqual([r.fixes().length, r.entry('jobs-001').status, r.entry('jobs-001').accepted_once], [0, 'failed', false]);
  const { verdict, attempt_failed: attempt } = r.evidence('jobs-001');
  assert.deepEqual([verdict.class, verdict.zone, attempt], ['state-dependent', 'state-dependent', 2]);
  assert.match(verdict.reason, /the first run passed and the second one failed/);
  assert.equal(r.manifest('web').specs[0].state, 'failed');
});

const SETUP_ERROR = (id: string): string => `Error: ${id}.1.a\n\nexpect(received).toBe(expected) // Object.is equality\n\nExpected: "Dana Reyes"\nReceived: "Kim Novak"`;

test('engine: a setup that no fix gets past leaves the case unverified, and triage hears why', async (t) => {
  const r = rig(t, [setupCase('jobs-001'), caseOf('jobs-002'), setupCase('jobs-003')]);
  r.answers.author = (testCase) => (testCase.type === 'api' ? setupSpec(testCase) : webSpec(testCase));
  r.world = (caseId) => (caseId === 'jobs-001' ? failedWith(caseId, SETUP_ERROR(caseId), { ariaExcerpt: { text: '- heading "Kim Novak"', untrusted: true, truncated: false } }) : caseId === 'jobs-002' ? failedWith(caseId, wrongText(caseId)) : passed(caseId));
  r.recorder = async ({ caseId }) => (caseId === 'jobs-001' ? runOf([{ ...ME_NOW, response_shape: { name: 'string' } }]) : null);
  let round = 0;
  r.answers.fix = (testCase) => ({ result: 'patched', spec_source: swap(setupSpec(testCase), "  const me = ", `  const wait${(round += 1)} = await apiCall('GET', '/api/health-${round}');\n  const me = `) });
  const outcome = await r.run({ toStage: undefined });
  assert.equal(outcome.status, 'awaiting_decision', outcome.message);
  assert.equal(r.fixes().length, 2);
  assert.equal(r.read(r.specPath('jobs-001')), setupSpec(r.area.cases[0]), 'the draft of the author is back');
  const entry = r.entry('jobs-001');
  assert.deepEqual([entry.status, entry.accepted_once], ['unverified', false]);
  assert.match(entry.unverified_reason!, /no accepted run after 2 round\(s\) of the draft fix/);
  assert.equal(r.manifest('api').specs.find((spec) => spec.case_id === 'jobs-001')!.state, 'unverified');
  // It counts as a case without a result and never as a failed test of the suite.
  assert.deepEqual([outcome.state.executionSummary!.unverifiedCases, outcome.state.executionSummary!.failingCases], [['jobs-001'], ['jobs-002']]);

  const list = JSON.parse(r.read(NOT_REACHED_FILE)) as { untrusted: boolean; total: number; cases: Array<{ case_id: string; check_not_reached: string }> };
  assert.deepEqual([list.untrusted, list.total, list.cases.map((one) => one.case_id)], [true, 1, ['jobs-001']]);
  assert.match(list.cases[0].check_not_reached, /it failed before the first check of an outcome/);
  assert.ok(r.calls.find((req) => req.role.id === 'triage-drafter')!.prompt.includes(NOT_REACHED_FILE), 'triage is pointed to it');

  // The value the application gave is in no prompt of the fix: neither in the error nor on the page. A person still finds it.
  for (const { prompt } of r.fixes()) {
    assert.doesNotMatch(prompt, /Kim Novak/);
    assert.match(prompt, /Expected: \\"Dana Reyes\\"\\nReceived: \[masked string\]/);
    assert.match(prompt, /heading \\"\[masked text\]\\"/);
    assert.ok(byteLength(prompt) <= MAX_DRAFT_FIX_PROMPT_BYTES);
  }
  assert.match(r.evidence('jobs-001').errors[0].message, /Kim Novak/);
});

test('engine: when no draft reached its check, nothing runs, and the file, the state and the report say why', async (t) => {
  const r = rig(t, [setupCase('jobs-001'), setupCase('jobs-002')]);
  r.answers.author = (testCase) => setupSpec(testCase);
  r.world = (caseId) => failedWith(caseId, SETUP_ERROR(caseId));
  r.answers.fix = (testCase) => ({ result: 'patched', spec_source: setupSpec(testCase) });
  const outcome = await r.run({ toStage: undefined });
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.message!, /refusing to run an empty suite \(left out as unverified: jobs-001, jobs-002\)/);
  const list = JSON.parse(r.read(NOT_REACHED_FILE)) as { execution_id: string | null; cases: Array<{ case_id: string; check_not_reached: string }> };
  assert.deepEqual([list.execution_id, list.cases.map((one) => one.case_id)], [null, ['jobs-001', 'jobs-002']]);
  assert.deepEqual(loadRunState(r.control).notReached, { execution_id: null, cases: list.cases });
  const report = r.read('work/run-report.md');
  assert.match(report, /## Checks that no draft reached: 2/);
  assert.match(report, /\| jobs-002 \| [^|]*it failed before the first check of an outcome[^|]* \|/);
  assert.doesNotMatch(report, /Kim Novak/);
});

test('engine: a check that no draft reached is told also when every other case passes, and is forgotten once it is reached', async (t) => {
  const r = rig(t, [setupCase('jobs-001'), caseOf('jobs-002')]);
  r.answers.author = (testCase) => (testCase.type === 'api' ? setupSpec(testCase) : webSpec(testCase));
  let isBroken = true;
  r.world = (caseId) => (caseId === 'jobs-001' && isBroken ? failedWith(caseId, SETUP_ERROR(caseId)) : passed(caseId));
  r.answers.fix = (testCase) => ({ result: 'patched', spec_source: setupSpec(testCase) });
  // An older execution left a list of its own.
  put(r.ws, NOT_REACHED_FILE, '{"cases":[{"case_id":"jobs-009"}]}');
  const outcome = await r.run({ toStage: 'triage' });
  assert.equal(outcome.status, 'completed', outcome.message);
  const summary = outcome.state.executionSummary!;
  assert.deepEqual([summary.failed, summary.unverifiedCases], [0, ['jobs-001']]);
  assert.equal(r.calls.some((req) => req.role.id === 'triage-drafter'), false, 'there is no failure to triage');
  assert.deepEqual(JSON.parse(r.read('work/triage.json')), { findings: [], drafts: [] }, 'and no finding that the gate of triage would have to accept');
  const { notReached } = loadRunState(r.control);
  assert.deepEqual([notReached!.execution_id, notReached!.cases.map((one) => one.case_id)], [summary.executionId, ['jobs-001']]);
  assert.match(r.read('work/run-report.md'), /## Checks that no draft reached: 1[\s\S]*\| jobs-001 \| [^|]*before the first check of an outcome/);
  const written = r.read(NOT_REACHED_FILE);
  // The same execution once more changes no byte of it, so nothing that read it is asked again.
  assert.equal((await r.run({ toStage: 'triage' })).state.executionSummary!.executionId, summary.executionId);
  assert.equal(r.read(NOT_REACHED_FILE), written);

  isBroken = false;
  const healed = await r.run({ toStage: 'triage', appBuild: 'build-b' });
  assert.equal(healed.status, 'completed', healed.message);
  assert.equal(r.entry('jobs-001').status, 'verified-shared');
  assert.equal(fs.existsSync(path.join(r.ws, NOT_REACHED_FILE)), false);
  assert.equal(loadRunState(r.control).notReached, undefined);
  assert.doesNotMatch(r.read('work/run-report.md'), /Checks that no draft reached/);
});

test('engine: triage without a failed case still hears which checks no draft reached, and its gate asks for nothing about them', async (t) => {
  const r = rig(t, [setupCase('jobs-001'), caseOf('jobs-002')]);
  const [{ source }] = r.area.rules as Array<{ source: string }>;
  r.area.clarifications.push({ id: 'C1', kind: 'conflict', title: 'Two names for one list', sources: [source, source], resolution: 'The first one' } as AreaCasesOutput['clarifications'][number]);
  r.answers.author = (testCase) => (testCase.type === 'api' ? setupSpec(testCase) : webSpec(testCase));
  r.world = (caseId) => (caseId === 'jobs-001' ? failedWith(caseId, SETUP_ERROR(caseId)) : passed(caseId));
  r.answers.fix = (testCase) => ({ result: 'patched', spec_source: setupSpec(testCase) });
  const outcome = await r.run({ toStage: 'triage' });
  assert.equal(outcome.status, 'completed', outcome.message);
  assert.equal(outcome.state.executionSummary!.failed, 0);
  const asked = r.calls.filter((req) => req.role.id === 'triage-drafter');
  assert.equal(asked.length, 1, 'the gate took an answer without a finding at once');
  assert.ok(asked[0].prompt.includes(NOT_REACHED_FILE));
  assert.match(r.read('work/run-report.md'), /## Checks that no draft reached: 1/);
});

test('not reached: without a case there is no file, and one of an earlier execution goes', (t) => {
  const ws = tempDir(t);
  assert.deepEqual(writeNotReached(ws, new Map([['jobs-001', { untrusted: true, check_not_reached: 'no token' }], ['jobs-002', { untrusted: true }]]), 'exec-1'), [{ case_id: 'jobs-001', check_not_reached: 'no token' }]);
  assert.ok(fs.existsSync(path.join(ws, NOT_REACHED_FILE)));
  assert.deepEqual(writeNotReached(ws, new Map(), 'exec-2'), []);
  assert.equal(fs.existsSync(path.join(ws, NOT_REACHED_FILE)), false);
  assert.deepEqual(writeNotReached(ws, new Map(), null), [], 'nothing to remove is no error');
});

test('engine: a page that a draft borrows from another case shows no value that the other run received', async (t) => {
  const r = rig(t, [caseOf('jobs-001'), caseOf('jobs-002')]);
  // The first draft shows a bug of the application. The second one has a slip that proves itself, and no page of its own.
  r.answers.author = (testCase) => webSpec(testCase, testCase.id === 'jobs-002' ? { lines: ['  await pick(page);'] } : {});
  r.world = (caseId, source) => (caseId === 'jobs-001' ? failedWith(caseId, wrongText(caseId).replace('"Nothing"', '"Kim Novak"'), { ariaExcerpt: { text: '- heading "Jobs"\n- listitem: Kim Novak', untrusted: true, truncated: false } }) : source.includes('pick(page)') ? failedWith(caseId, 'ReferenceError: pick is not defined') : passed(caseId));
  r.answers.fix = (testCase) => ({ result: 'patched', spec_source: webSpec(testCase) });
  assert.equal((await r.run()).status, 'completed');
  assert.deepEqual(r.fixes().map((req) => req.jobId.split(':')[2]), ['jobs-002']);
  const [{ prompt }] = r.fixes();
  assert.match(prompt, /## The same screen, as the run of case jobs-001 ended on it/);
  assert.match(prompt, /heading \\"Jobs\\"/);
  assert.match(prompt, /listitem: \[masked text\]/);
  assert.doesNotMatch(prompt, /Kim Novak/);
});

test('engine: a repaired spec has to notice that its event is gone, and one that an author wrote only gets a warning', async (t) => {
  const stimulusCase = (id: string): TestCase => caseOf(id, {
    type: 'api',
    steps: [{ ...step('check', 'create the job "Boiler repair" and ask for the list', []), items: [{ id: `${id}.1.a`, kind: 'expectation', text: 'the last job of the list', sources: ['PRD P1'], expected_kind: 'literal', expected_value: 'Boiler repair' }] } as unknown as CaseStep],
    stimulus_contract: { kind: 'state-change', stimulus_marker: 'create-job', stimulus_action: 'The dispatcher creates a job', outcome_item_ids: [`${id}.1.a`], discriminating_data: 'There is no job before, so the last one is the job of the test' } as TestCase['stimulus_contract'],
  });
  const spec = (testCase: TestCase, withImport: boolean): string => [
    ...headOf(testCase), ...(withImport ? ["import { apiCall } from './support.ts';"] : []), `test('${testCase.id}', async () => {`,
    "  await test.step('stimulus: create-job', async () => {", "    await apiCall('POST', '/api/jobs');", '  });', "  const after = await apiCall('GET', '/api/jobs');", `  expect(after.body.last, '${testCase.id}.1.a').toBe('Boiler repair');`, '});', '',
  ].join('\n');
  const r = rig(t, [stimulusCase('jobs-001'), stimulusCase('jobs-002')], { enforce: true });
  // Code repairs the first draft. The deletion check of both comes to no result.
  r.answers.author = (testCase) => spec(testCase, testCase.id === 'jobs-002');
  r.world = (caseId, source) => (!source.includes('import { apiCall }') ? failedWith(caseId, 'ReferenceError: apiCall is not defined') : passed(caseId));
  const outcome = await r.run({ stimulusDeletionRunner: async (dir, caseId) => (fs.readFileSync(path.join(dir, r.specPath(caseId)), 'utf8').includes("apiCall('POST'") ? passed(caseId) : failedWith(caseId, 'TypeError: something broke')) });
  assert.equal(outcome.status, 'completed', outcome.message);
  assert.deepEqual(r.area.cases.map(({ id }) => [r.entry(id).status, r.entry(id).deletion_verdict]), [['unverified', 'inconclusive'], ['verified-shared', 'inconclusive']]);
  assert.match(r.entry('jobs-001').unverified_reason!, /after a draft fix only a sensitive deletion check accepts a spec/);
  assert.equal(r.fixes().length, 0);
});

test('engine: a setup check that reads the wrong place is repaired, and an undocumented one leaves a drift finding', async (t) => {
  for (const [documents, state, drift] of [['new', 'verified-shared', false], ['silent', 'verified-shared', true], ['old', 'failed', false]] as const) {
    const r = rig(t, [setupCase('jobs-001')], { docs: apiDocument(documents) });
    r.answers.author = (testCase) => setupSpec(testCase);
    r.world = (caseId, source) => (source.includes('me.body.user.name') ? passed(caseId) : failedWith(caseId, SETUP_ERROR(caseId).replace('"Kim Novak"', 'undefined')));
    r.recorder = async () => runOf([ME_NOW]);
    r.answers.fix = (testCase) => ({ result: 'patched', spec_source: setupSpec(testCase, 'me.body.user.name') });
    assert.equal((await r.run()).status, 'completed');
    assert.equal(r.entry('jobs-001').status, state, documents);
    assert.equal(r.fixes().length, documents === 'old' ? 0 : 1, 'an answer without what its document states is a finding, so nobody may bend the test');
    const findings = r.manifest('api').drift_findings ?? [];
    assert.equal(findings.length, drift ? 1 : 0, documents);
    if (drift) assert.match(findings[0].observed, /GET \/api\/me answers with user\.name, the draft read name/);
  }
});

test('engine: answers that other drafts got reach the fix and never an author, and each fix has a turn cap of its own', async (t) => {
  const r = rig(t, [setupCase('jobs-001'), setupCase('jobs-002')], { automation: { max_cases_per_packet: 1, area_turn_cap: 50 } });
  r.answers.author = (testCase) => setupSpec(testCase);
  r.world = (caseId) => failedWith(caseId, SETUP_ERROR(caseId));
  r.recorder = async ({ caseId }) => runOf(caseId === 'jobs-001' ? [refusing(1, 'GET /api/me', null, 401)] : [ME_NOW]);
  assert.equal((await r.run()).status, 'completed');
  const [first] = r.fixes();
  assert.equal(first.jobId.split(':')[2], 'jobs-001');
  assert.match(first.prompt, /## Answers that other drafts of this area got[^\n]*\n\{"untrusted":true,"answers":\[\{"call":"GET \/api\/me","answer_shape":\{"user":\{"id":"string","name":"string"\}\}\}\]\}/);
  for (const { prompt } of r.authors()) assert.doesNotMatch(prompt, /Answers that other drafts|"answer_shape"/);
  for (const { jobTurnCap } of r.fixes()) assert.equal(jobTurnCap, MAX_DRAFT_FIX_TURNS);
  assert.ok(r.authors().every(({ jobTurnCap }) => jobTurnCap! > MAX_DRAFT_FIX_TURNS));

  // What the area has left still counts when it is less.
  const small = rig(t, [setupCase('jobs-001')], { automation: { area_turn_cap: 5 } });
  Object.assign(small, { world: r.world });
  small.answers.author = r.answers.author;
  await small.run();
  assert.equal(small.fixes()[0].jobTurnCap, 4);
});

/** The same case in the engine, where the draft sends a field that no document knows. */
const spendWorld = (caseId: string, source: string): RunRecord => (source.includes('merchant:') ? passed(caseId) : failedWith(caseId, "Error: spend-001.1.b\n\nexpect(received).toBe(expected) // Object.is equality\n\nExpected: 201\nReceived: 400"));
const WRONG_SPEND = "{ description: 'Corner cafe', amountCents: 4200 }";
function spendRig(t: Cleanup): Rig {
  const r = rig(t, [SPEND_CASE], { docs: spendDocument('new') });
  r.answers.author = () => spendSpec({ payload: WRONG_SPEND });
  r.world = spendWorld;
  r.recorder = async () => runOf([SIGNED_IN, spendRefused('merchant')]);
  return r;
}
/** Without its event the copy sees that nothing was counted. */
const noticesTheEvent = (r: Rig): Partial<EngineOptions> => ({
  stimulusDeletionRunner: async (dir, caseId) => (fs.readFileSync(path.join(dir, r.specPath(caseId)), 'utf8').includes('/submit') ? passed(caseId) : failedWith(caseId, 'Error: spend-001.2.a\n\nexpect(received).toBe(expected) // Object.is equality\n\nExpected: 1\nReceived: 0')),
});

test('engine: a setup call that its case never names is in the prompt of the author and, in full, in the one of the fix', async (t) => {
  const r = spendRig(t);
  r.answers.fix = () => ({ result: 'patched', spec_source: spendSpec() });
  const outcome = await r.run(noticesTheEvent(r));
  assert.equal(outcome.status, 'completed', outcome.message);
  const [author] = r.authors();
  assert.match(author.prompt, /POST \/api\/expenses — req: merchant\*, amountCents\*/);
  assert.match(author.prompt, /GET \/api\/auth\/me — 2xx: user\{id, name\}/);
  assert.doesNotMatch(author.prompt, /\| `merchant` \|/, 'only its names, for its case never speaks of it');
  const [fix] = r.fixes();
  assert.match(fix.prompt, /\| `merchant` \| string \| yes \| 2-80 characters \|/);
  assert.ok(fix.prompt.includes(`Everything you need is in this message: do not open, read, glob, or grep workspace files — write the JSON answer directly to ${fix.outputPath}.`));
  assert.ok(byteLength(fix.prompt) <= MAX_DRAFT_FIX_PROMPT_BYTES);
  assert.deepEqual([r.fixes().length, r.entry('spend-001').status, r.entry('spend-001').draft_fix_rounds, r.entry('spend-001').deletion_verdict], [1, 'verified-shared', 1, 'sensitive']);
});

test('engine: an empty answer of a fix is asked for once more within its round, and every other failure is not', async (t) => {
  for (const error of ['empty output', 'no valid JSON object found in model output']) {
    const r = spendRig(t);
    r.answers.fix = () => ({ result: 'patched', spec_source: spendSpec() });
    r.errorOf = (req) => (r.fixes().length === 1 && r.fixes().includes(req) ? error : undefined);
    assert.equal((await r.run(noticesTheEvent(r))).status, 'completed');
    assert.deepEqual(r.fixes().map(({ jobId }) => jobId.split(':')[0]), ['automation-api-draftfix-r1', 'automation-api-draftfix-r1'], error);
    assert.deepEqual([r.entry('spend-001').status, r.entry('spend-001').draft_fix_rounds], ['verified-shared', 1], 'it costs no round');
  }
  // One more time and no more: then the round is spent, as before.
  const silent = spendRig(t);
  silent.errorOf = (req) => (silent.fixes().includes(req) ? 'empty output' : undefined);
  await silent.run(noticesTheEvent(silent));
  const perRound = new Map<string, number>();
  for (const { jobId } of silent.fixes()) perRound.set(jobId, (perRound.get(jobId) ?? 0) + 1);
  assert.ok(perRound.size > 0 && [...perRound.values()].every((times) => times === 2), JSON.stringify([...perRound]));
  assert.notEqual(silent.entry('spend-001').status, 'verified-shared');

  const broken = spendRig(t);
  broken.errorOf = (req) => (broken.fixes().includes(req) ? 'the model service closed the connection' : undefined);
  await broken.run(noticesTheEvent(broken));
  const ids = broken.fixes().map(({ jobId }) => jobId);
  assert.equal(new Set(ids).size, ids.length, 'a round that failed in another way has no second call');
});

test('setup guard: awaited response wrappers do not hide primary calls and browser XHR 400s do not excuse 2xx setup calls', (t) => {
  const slice = sliceOf(t, 'new');
  const primaryCase: TestCase = {
    ...API_CASE,
    id: 'jobs-090',
    stimulus_contract: undefined,
    steps: [
      step('setup', 'create a job', [item('jobs-090.1.a', 'setup', 'returns 201', { expected_value: 201 })]),
      step('check', 'read created status', [item('jobs-090.2.a', 'expectation', 'status is open', { expected_value: 'open' })]),
    ],
  };
  const localWrap = (title: string): string => `// case: jobs-090\nimport { test, expect } from '@playwright/test';\nasync function readJson(r: any) { return await r.json(); }\ntest('jobs-090', async ({ request }) => {\n  const res = await request.post('/api/jobs', { data: { title: ${title}, hours: 2 } });\n  expect(res.status(), 'jobs-090.1.a').toBe(201);\n  const body = await readJson(res);\n  expect(body.status, 'jobs-090.2.a').toBe('open');\n});\n`;
  const importedWrap = (title: string): string => `// case: jobs-090\nimport { test, expect } from '@playwright/test';\nimport { readJson } from './support.ts';\ntest('jobs-090', async ({ request }) => {\n  const res = await request.post('/api/jobs', { data: { title: ${title}, hours: 2 } });\n  expect(res.status(), 'jobs-090.1.a').toBe(201);\n  const body = await readJson(res);\n  expect(body.status, 'jobs-090.2.a').toBe('open');\n});\n`;
  const refusedTrace = runOf([
    callOf(1, 'POST /api/jobs', 400, { error_code: 'VALIDATION_FAILED', response_shape: null, validation_fields: [{ field: 'title', message: 'no spaces' }] }),
  ]).trace;
  for (const [label, render] of [['local async wrapper', localWrap], ['imported async wrapper', importedWrap]] as const) {
    const verdict = checkDraftFix({
      beforeSource: render('`Cafe ${Date.now()}`'),
      afterSource: render('`Cafe_${Date.now()}`'),
      testCase: primaryCase,
      specPath: 'e2e/api/jobs-090.spec.ts',
      contractSlice: slice,
      diagnosticTrace: refusedTrace,
    });
    assert.equal(verdict.ok, false, `${label}: primary tested request must not be misclassified as setup`);
  }

  // Browser XHR 400 after a 201 setup seed on the same endpoint must not unlock setup payload mutation.
  const hybridCase: TestCase = {
    ...WEB_CASE,
    id: 'jobs-091',
    steps: [
      step('setup', 'seed a job', [item('jobs-091.1.a', 'setup', 'seed returns 201', { expected_value: 201 })]),
      step('check', 'save the form', [item('jobs-091.2.a', 'expectation', 'status shows Saved', { expected_value: 'Saved' })]),
    ],
  };
  const hybridSpec = (title: string): string => `// case: jobs-091\nimport { test, expect } from '@playwright/test';\ntest('jobs-091', async ({ page, request }) => {\n  const seed = await request.post('/api/jobs', { data: { title: ${title}, hours: 2 } });\n  expect(seed.status(), 'jobs-091.1.a').toBe(201);\n  await page.goto('/jobs');\n  await test.step('stimulus: save', async () => {\n    await page.getByRole('button', { name: 'Save' }).click();\n  });\n  await expect(page.getByRole('status'), 'jobs-091.2.a').toHaveText('Saved');\n});\n`;
  const hybridTrace = runOf([
    callOf(1, 'POST /api/jobs', 201, { response_shape: { job: { id: 'string' } } }),
    callOf(2, 'POST /api/jobs', 400, { error_code: 'VALIDATION_FAILED', response_shape: null, validation_fields: [{ field: 'title', message: 'invalid' }] }),
  ]).trace;
  const hybridVerdict = checkDraftFix({
    beforeSource: hybridSpec('`Seed ${Date.now()}`'),
    afterSource: hybridSpec('`Seed_${Date.now()}`'),
    testCase: hybridCase,
    specPath: 'e2e/web/jobs-091.spec.ts',
    contractSlice: slice,
    diagnosticTrace: hybridTrace,
  });
  assert.equal(hybridVerdict.ok, false, 'browser XHR 400 must not unlock mutation of an earlier 201 setup call');
});

// ================================================================ 10. the bench target

test('bench-only: a fresh ClearLedger per request with data of its own, and nothing of it is left behind', async (t) => {
  // Nothing of the product knows the bench.
  const files = ['orchestrator', 'broker', 'adapters'].flatMap((dir) => fs.readdirSync(path.join(ROOT, 'v2', dir), { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.ts')).map((name) => path.join(ROOT, 'v2', dir, name)));
  assert.ok(files.length > 50);
  for (const file of files) assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /evals\/clearledger/, file);

  const tmp = tempDir(t);
  const outer = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  t.after(() => {
    if (outer === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = outer;
  });
  const before = appTreeSha256();
  const provider = createClearLedgerEphemeralTargetProvider({ graceMs: 500 });
  const request = { case_id: 'x-001', area: 'x', kind: 'api', purpose: 'verify' } as const;
  const [first, second] = await Promise.all([provider(request), provider({ ...request, purpose: 'stimulus-deletion' })]);
  try {
    assert.notEqual(first.apiUrl, second.apiUrl);
    for (const { apiUrl, webUrl } of [first, second]) {
      assert.equal(apiUrl, webUrl);
      assert.equal(new URL(apiUrl!).hostname, '127.0.0.1');
      assert.equal((await fetch(`${apiUrl}/api/health`)).status, 200);
    }
    await first.stop();
    await assert.rejects(fetch(`${first.apiUrl}/api/health`));
    assert.equal((await fetch(`${second.apiUrl}/api/health`)).status, 200, 'the other one goes on');
  } finally {
    await Promise.all([first.stop(), second.stop()]);
  }
  assert.deepEqual(fs.readdirSync(tmp), []);

  // One that does not start is a broken environment, and its copy is gone, too.
  const broken = createClearLedgerEphemeralTargetProvider({ bug: { id: 'x', patch: { file: 'server.ts', find: 'console.log("ClearLedger listening on "', replace: 'process.exit(3); console.log("ClearLedger listening on "' } } });
  await assert.rejects(broken(request), (error: unknown) => error instanceof InfraError && error.code === 'server_start');
  assert.deepEqual(fs.readdirSync(tmp), []);
  assert.equal(appTreeSha256(), before, 'the application of the repository is what it was');
});
