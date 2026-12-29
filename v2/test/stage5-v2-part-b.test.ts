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
import { EMPTY_USAGE, FakeAdapter, isZeroTurnTimeout, type AdapterResult, type JobRequest } from '../adapters/index.ts';
import { ROOT } from '../../control/lib.ts';
import { appTreeSha256 } from '../evals/clearledger/overlay.ts';
import { createClearLedgerEphemeralTargetProvider } from '../evals/clearledger/ephemeral-target.ts';
import { runPipeline, type EngineOptions, type EngineOutcome } from '../orchestrator/engine.ts';
import { specWaitLimitFindings } from '../broker/spec-policy.ts';
import { lintSpecFile } from '../broker/tools.ts';
import { parse } from '../orchestrator/audit-rework.ts';
import { InfraError } from '../orchestrator/infra-error.ts';
import { initProjectWorkspace } from '../orchestrator/project-init.ts';
import { runProjectSpecs } from '../orchestrator/project-runner.ts';
import type { RunRecord } from '../orchestrator/runner.ts';
import { loadRunState } from '../orchestrator/state.ts';
import { classifyFailure, detectFailureClusters, mayFix, type ClusterContext, type FailedSpec, type FailureInput, type FailureVerdict } from '../orchestrator/stage5/classify.ts';
import { applyRewrites, locatorRewrites } from '../orchestrator/stage5/cluster-repair.ts';
import { noStructure } from '../orchestrator/stage5/atlas-structure.ts';
import { buildContractSlice, loadContractIndex, MAX_ENDPOINT_INDEX_TOKENS, type ContractSlice } from '../orchestrator/stage5/contract-slice.ts';
import { formatPooledShapes, MAX_POOLED_SHAPES_BYTES, maskTexts, pooledShapes, receivedTexts, type DiagnosticCall, type DiagnosticRun, type ValueShape } from '../orchestrator/stage5/diagnostic-recorder.ts';
import { payloadChangeProblem, refusedFields } from '../orchestrator/stage5/doc-bound.ts';
import { checkDraftFix, type DraftFixInput, type DraftFixVerdict } from '../orchestrator/stage5/draft-guard.ts';
import { CallGate, MAX_DRAFT_FIX_TURNS, NOT_REACHED_FILE, writeNotReached } from '../orchestrator/stage5/driver.ts';
import { loadDraft } from '../orchestrator/stage5/drafts.ts';
import { ledgerEntry, loadLedger, type LedgerEntry } from '../orchestrator/stage5/ledger.ts';
import type { PageFacts } from '../orchestrator/stage5/page-facts.ts';
import { pinnedSpecPaths, planAreaPackets, TURN1_WINDOW_SHARE } from '../orchestrator/stage5/plan.ts';
import { buildPacketAuthorPrompt, MAX_DRAFT_FIX_PROMPT_BYTES, packetPromptOverheadTokens } from '../orchestrator/stage5/prompts.ts';
import { byteLength, estimateTokens } from '../orchestrator/stage5/shared.ts';
import { calledEndpoints, httpCallsIn, payloadFields, sendsNoBody } from '../orchestrator/stage5/spec-calls.ts';
import { difference, isWordForWord, MAX_COMPARE_STEPS, specFacts, type CompareOptions } from '../orchestrator/stage5/spec-compare.ts';
import { exportedValues, withSupportImport } from '../orchestrator/stage5/support-import.ts';
import { failedStepIndex, failedStepInfo, verifyCase, type CaseInput, type DiagnosticRunner, type FailedStepInfo, type PacketSpecRunner, type VerifyContext } from '../orchestrator/stage5/verify.ts';
import { validateTargetProfile, type TargetProfile } from '../profile.ts';
import { loadRolesManifest } from '../roles.ts';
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
function checkOf(t: Cleanup, runSpec: PacketSpecRunner, over: { deletion?: PacketSpecRunner; afterFix?: boolean; enforceDesign?: boolean; source?: string } = {}): { result: ReturnType<typeof verifyCase>; warnings: string[] } {
  const ws = tempDir(t);
  put(ws, 'e2e/web/support.ts', SUPPORT);
  put(ws, API_SPEC_PATH, over.source ?? API_SPEC);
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

test('lint: a limit or a pause that outlasts the run is refused, however the code writes the number', (t) => {
  const findings = (code: string): string[] => specWaitLimitFindings(code).map(({ line, rule, message }) => `${line} ${rule} ${/no limit at all|[\d.e+]+ ms|Infinity ms/.exec(message)![0]}`);
  for (const [code, found] of [
    ['test.setTimeout(26 * 60 * 60 * 1000);', '93600000 ms'], ['test.setTimeout(300000);', '300000 ms'], ['test.setTimeout(60_001);', '60001 ms'], ['test.setTimeout((9e5) as number);', '900000 ms'],
    ['const HOUR = 60 * 60 * 1000;\ntest.setTimeout(HOUR * 26);', '93600000 ms'], ['testInfo.setTimeout(90_000);', '90000 ms'], ['test.info().setTimeout(90_000);', '90000 ms'], ["test['setTimeout'](90_000);", '90000 ms'],
    ['test.setTimeout(Infinity);', 'Infinity ms'], ['test.setTimeout(0);', 'no limit at all'],
    ['await page.waitForTimeout(10_001);', '10001 ms'], ['await new Promise((resolve) => setTimeout(resolve, 30 * 1000));', '30000 ms'], ['window.setTimeout(() => {}, 60000);', '60000 ms'],
  ] as Array<[string, string]>) {
    assert.deepEqual(findings(code), [`${code.split('\n').length} wait-limit ${found}`], code);
  }
  for (const code of [
    'test.setTimeout(60_000);', 'test.setTimeout(30 * 1000);', 'await page.waitForTimeout(10_000);', 'await new Promise((resolve) => setTimeout(resolve, 300));', 'setTimeout(resolve, 0);',
    // Nothing in the text says how long these are, so the limit of the run decides.
    'test.setTimeout(limitOf(page));', 'let limit = 900000;\ntest.setTimeout(limit);', 'const limit = 900000;\nconst set = (limit: number) => test.setTimeout(limit);', 'const a = b;\nconst b = a;\ntest.setTimeout(a);',
    // Neither a timer nor a limit of a test.
    'const setTimeout = (a: unknown, b: number) => b;\nsetTimeout(1, 99999);', '// test.setTimeout(300000)\nconst text = "test.setTimeout(300000)";', 'const hours = 26 * 60 * 60 * 1000;',
  ]) assert.deepEqual(findings(code), [], code);

  // `spec_lint` says so for every target, also in a helper that the spec imports, and says what to do instead.
  const ws = tempDir(t);
  put(ws, 'e2e/web/support.ts', SUPPORT);
  put(ws, 'e2e/web/slow.ts', 'import { test } from \'@playwright/test\';\nexport const slow = (): void => test.setTimeout(5 * 60_000);\n');
  put(ws, API_SPEC_PATH, swap(swap(API_SPEC, "import { apiCall } from './support.ts';", "import { apiCall } from './support.ts';\nimport { slow } from './slow.ts';"), "  const me = await", '  slow();\n  test.setTimeout(26 * 60 * 60 * 1000);\n  const me = await'));
  for (const profile of [profileOf(), undefined]) {
    const problems = lintSpecFile(ws, API_SPEC_PATH, [API_CASE], null, { profile }).problems.filter(({ rule }) => rule === 'wait-limit').map(({ message }) => message);
    assert.equal(problems.length, 2, problems.join('\n'));
    assert.match(problems[0], /a limit of 93600000 ms, and the most is 60000 ms; leave the call out/);
    assert.match(problems[1], /a limit of 300000 ms.*\(imported helper e2e\/web\/slow\.ts\)/);
  }
});

test('verify: a draft with a limit of hours never runs, and a fix may take the limit out but not put one in', async (t) => {
  const slow = swap(API_SPEC, '  const me = await', '  test.setTimeout(26 * 60 * 60 * 1000);\n  const me = await');
  let runs = 0;
  const check = await checkOf(t, async ({ caseId }) => { runs += 1; return passed(caseId); }, { source: slow }).result;
  assert.deepEqual([check.result, runs], ['failed', 0]);
  assert.match(check.result === 'failed' ? check.failure.static_findings.join('\n') : '', /wait-limit|a limit of 93600000 ms/);
  const guard = (beforeSource: string, afterSource: string): DraftFixVerdict => checkDraftFix({ beforeSource, afterSource, testCase: API_CASE, specPath: API_SPEC_PATH });
  assert.equal(guard(slow, API_SPEC).ok, true);
  assert.equal(guard(API_SPEC, slow).ok, false);
});

test('verify: a run that was killed is a failure of its one spec, returned or thrown, and everything else that is thrown still stops the stage', async (t) => {
  const message = 'playwright timed out after 180012ms';
  const thrown = (code: 'run_timeout' | 'server_start' | 'server_crash'): PacketSpecRunner => async ({ caseId }) => { throw new InfraError({ code, message, case_id: caseId }); };
  const record: PacketSpecRunner = async ({ caseId }) => ({ ...failedWith(caseId, message), infraError: { code: 'run_timeout', message, case_id: caseId } });
  for (const run of [record, thrown('run_timeout')]) {
    for (const failing of [1, 2] as const) {
      let count = 0;
      const check = await checkOf(t, async (request) => ((count += 1) === failing ? run(request) : passed(request.caseId))).result;
      assert.equal(check.result, 'failed');
      assert.deepEqual([check.attempt_failed, check.run_ids.length, check.result === 'failed' && check.failure.infra?.code], [failing, failing, 'run_timeout']);
      assert.match(check.result === 'failed' ? check.failure.errors[0].message : '', /^spec run timed out: /);
    }
    // The copy without its event may hang where the spec itself does not. That is no answer, and no broken environment either.
    const hung = await checkOf(t, async ({ caseId }) => passed(caseId), { deletion: run }).result;
    assert.deepEqual([hung.result, hung.deletion_verdict], ['accepted', 'inconclusive']);
  }
  for (const code of ['server_start', 'server_crash'] as const) {
    await assert.rejects(checkOf(t, thrown(code)).result, (error) => error instanceof InfraError && error.record.code === code);
    await assert.rejects(checkOf(t, async ({ caseId }) => passed(caseId), { deletion: thrown(code) }).result, (error) => error instanceof InfraError && error.record.code === code);
  }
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
    ['the same with a control that is gone', 'state-dependent/state-dependent', { error: noControl('Save'), attempt_failed: 2 }],
    ['a check that finds two elements in the second run', 'state-dependent/state-dependent', { error: `Error: jobs-001.3.a\n\nexpect(locator).toBeVisible() failed\n\nLocator: getByText('Done')\nExpected: visible\nError: strict mode violation: getByText('Done') resolved to 2 elements:\n    1) <p>Done</p>\n`, attempt_failed: 2 }],
    ['a check that fails beside a call with two targets', 'state-dependent/state-dependent', { error: [strictMode('Save'), OUTCOME], attempt_failed: 2 }],
    // The one exception: a call that found two targets did nothing and checked nothing, in whatever run.
    ['a call that finds two targets in the second run', 'script/script', { error: strictMode('Save'), attempt_failed: 2 }],
    ['the same while a text is read', 'script/script', { error: strictMode('Save').replace('locator.click', 'locator.textContent'), attempt_failed: 2 }],
    ['the same with a 5xx', 'app-suspect/oracle', { error: strictMode('Save'), attempt_failed: 2, responses: [{ status: 500 }] }],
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
  // The cases ask for the button, and the atlas looked at their page as a whole: also behind its controls and on a phone.
  const seen: PageFacts = { ...noStructure(), actor: null, route: '/jobs', health: 'ok', observed: null, controls: [], overlays: [], responsive: 'captured' };
  const failures = (message: (n: number) => string, over: Partial<FailedSpec> = {}): FailedSpec[] => [1, 2, 3].map((n) => ({
    case_id: `jobs-00${n}`, spec_path: `e2e/web/jobs-00${n}.spec.ts`, error: message(n), step: { phase: 'in-stimulus', itemKind: null },
    test_case: caseOf(`jobs-00${n}`, { ui_targets: [{ role: 'button', name: 'Archive' }] }), pages: [seen], ...over,
  }));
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

  assert.equal(causeOf(failures(() => noControl('Archive'), { test_case: caseOf('jobs-001') })), 'repairable', 'no case asks for it, so a draft may have made it up');
  assert.equal(causeOf(failures(() => noControl('Archive'), { pages: [{ ...seen, overlays: 'discarded' }] })), 'repairable', 'nobody looked behind the controls');
  assert.equal(causeOf(failures(() => noControl('Archive'), { pages: [{ ...seen, responsive: 'not-captured' }] })), 'repairable', 'nobody looked at a phone');
  assert.equal(causeOf(failures(() => noControl('Archive'), { pages: [] })), 'repairable', 'the atlas has no page of these cases');

  assert.equal(causeOf(failures(() => strictMode('Save'))), 'repairable', 'the element is there twice');
  assert.equal(causeOf(missing, { ...none, pages: [...none.pages, page('Archive job')] }), 'repairable', 'another run ended on a page that has it');
  assert.equal(causeOf(missing, { ...none, not_seen_when_opened: [{ role: 'button', name: 'Archive' }] }), 'repairable', 'a dialog may hold what the atlas has not seen');
  assert.equal(causeOf(missing, { ...none, renamed: [{ role: 'button', name: 'Archive' }] }), 'repairable', 'the atlas knows its new name');
  assert.equal(causeOf(missing, { pages: [], not_seen_when_opened: [] }), 'repairable', 'nobody saw a page');
  assert.equal(causeOf(missing, { ...none, pages: [{ ...page('Save'), truncated: true }] }), 'repairable', 'the page goes on');
  assert.equal(causeOf(failures(() => noControl('Archive'), { step: { phase: 'before-oracle', itemKind: null } })), 'repairable', 'the drafts may not have come that far');
  assert.equal(causeOf(failures(() => noControl('Archive'), { step: { phase: 'unknown', itemKind: 'setup' } })), 'repairable');
  assert.equal(causeOf(failures(() => "Error: jobs-001.3.a\n\nexpect(locator).toHaveText(expected) failed\n\nLocator:  getByRole('status')\nExpected: \"a\"\nReceived: \"b\"\n")), 'symptom', 'a value was read');
  const down: ClusterContext = { ...none, states: [{ route: '/jobs/{jobId}', health: 'error-page' }] };
  assert.equal(causeOf(failures((n) => `Error: page.goto: net::ERR_ABORTED at ${local(4010)}/jobs/${n}`), down), 'drift');
  assert.equal(causeOf(failures((n) => `Error: page.goto: net::ERR_ABORTED at ${local(4010)}/jobs/${n}`)), 'symptom', 'the atlas never opened that route');
  assert.equal(causeOf(failures((n) => `Error: page.goto: net::ERR_ABORTED at ${local(4010)}/jobs/${n}`, { step: { phase: 'before-oracle', itemKind: null } }), down), 'symptom');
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

test('spec compare: a parameter stands for what its callers give it, also when no word of the function changed', () => {
  const check = "await expect(page.getByRole('status')).toHaveText";
  const spec = (top: string, body: string): string => `${top}\ntest('x', async ({ page }) => {\n  ${body}\n});\n`;
  /** The one assertion of a file that says `toHaveText(...)`. */
  const compared = (before: string, after: string): { isSame: boolean; reason: string | null } => {
    const [old, now] = [factsOf(before), factsOf(after)];
    const assertion = (facts: typeof old): ts.Node => walkNodes(facts.sf).filter((node) => ts.isExpressionStatement(node) && node.getText(facts.sf).startsWith(check)).at(-1)!;
    return {
      isSame: isWordForWord(assertion(old), assertion(now), old, now),
      reason: difference(assertion(old), assertion(now), { old, now, narrow: false, drift: [], steps: { left: MAX_COMPARE_STEPS } }),
    };
  };
  const cases: Array<[what: string, source: (value: string) => string]> = [
    ['an argument', (value) => spec(`async function shows(page: any, wanted: string) {\n  ${check}(wanted);\n}`, `await shows(page, ${value});`)],
    ['a part of an argument', (value) => spec(`async function shows(page: any, { wanted }: any) {\n  ${check}(wanted);\n}`, `await shows(page, { wanted: ${value} });`)],
    ['a renamed part inside of a part', (value) => spec(`const shows = async (page: any, { row: { text: wanted } }: any) => {\n  ${check}(wanted);\n};`, `await shows(page, { row: { text: ${value} } });`)],
    ['the list of a callback', (value) => spec('', `for (const go of [1]) await Promise.all([${value}].map(async (wanted) => {\n    ${check}(wanted);\n  }));`)],
    ['a callback that has a name', (value) => spec('', `const shows = async (wanted: string) => {\n    ${check}(wanted);\n  };\n  await Promise.all([${value}].map(shows));`)],
    ['the rest of the arguments', (value) => spec(`async function shows(page: any, ...wanted: string[]) {\n  ${check}(wanted[1]);\n}`, `await shows(page, 'a', ${value});`)],
    ['a spread', (value) => spec(`async function shows(page: any, wanted: string) {\n  ${check}(wanted);\n}`, `const args = [page, ${value}] as const;\n  await shows(...args);`)],
    ['two functions away', (value) => spec(`async function shows(page: any, wanted: string) {\n  ${check}(wanted);\n}\nconst both = async (page: any, text: string) => shows(page, text);`, `await both(page, ${value});`)],
    ['a function of an object', (value) => spec(`const see = { shows: async (page: any, wanted: string) => {\n  ${check}(wanted);\n} };`, `await see.shows(page, ${value});`)],
    ['a method and what its class was made with', (value) => spec(`class Screen {\n  constructor(private page: any, private wanted: string) { this.text = wanted; }\n  text: string;\n  async shows(page: any, wanted: string) {\n  ${check}(wanted);\n  }\n}`, `await new Screen(page, 'x').shows(page, ${value});`)],
    ['an object that a function fills for the check', (value) => spec("let sent: any;\nasync function send(text: string) {\n  const payload = { text };\n  sent = payload;\n}", `await send(${value});\n  ${check}(sent.text);`)],
  ];
  for (const [what, source] of cases) {
    const changed = compared(source("'done'"), source("'open'"));
    assert.equal(changed.isSame, false, what);
    assert.match(changed.reason ?? '', /'done' became 'open'/, what);
    // The same callers, and one change that has nothing to do with them.
    assert.deepEqual(compared(source("'done'"), `const other = 1;\n${source("'done'")}`), { isSame: true, reason: null }, what);
  }
  // Nobody can say who runs a function that lies in a list, so nothing vouches for what it gets.
  const handed = (value: string): string => spec(`const shows = async (page: any, wanted: string) => {\n  ${check}(wanted);\n};\nconst all = [shows];`, `await all[0](page, ${value});`);
  assert.equal(compared(handed("'done'"), handed("'open'")).isSame, false);
  assert.match(compared(handed("'done'"), handed("'open'")).reason ?? '', /only a run would tell what page gets from its callers/);

  // A call that is added gives the old ones nothing, and what a call in the check gives stands in the check.
  const shows = `async function shows(page: any, wanted: string) {\n  ${check}(wanted);\n}`;
  assert.deepEqual(compared(spec(shows, "await shows(page, 'done');"), spec(shows, "await shows(page, 'new');\n  await shows(page, 'done');")), { isSame: false, reason: null });
  assert.match(compared(spec(shows, "await shows(page, 'a');\n  await shows(page, 'b');"), spec(shows, "await shows(page, 'b');\n  await shows(page, 'a');")).reason ?? '', /wanted gets another value from its caller/, 'the order counts');
  assert.match(compared(spec(shows, "await shows(page, 'done');"), spec(shows, '')).reason ?? '', /the call is gone/);
  // The runner gives a test its page, whatever the title says. What a function of the file gives with it counts.
  const titled = (title: string, run = 'test'): string => `const check = async (text: string, go: any) => go({ page: {} }, text);\n${run}('${title}', async ({ page }: any, wanted: any) => {\n  ${check}(wanted);\n});\n`;
  assert.deepEqual(compared(titled('done'), titled('open')), { isSame: true, reason: null });
  assert.match(compared(titled('done', 'check'), titled('open', 'check')).reason ?? '', /'done' became 'open'/);
  const money = 'const money = (cents: number) => `${cents / 100} EUR`;';
  assert.deepEqual(compared(spec(money, `await page.getByLabel('Amount').fill(money(500));\n  ${check}(money(100));`), spec(money, `await page.getByLabel('Amount').fill(money(700));\n  ${check}(money(100));`)), { isSame: false, reason: null });
  assert.match(compared(spec(money, `${check}(money(100));`), spec(money, `${check}(money(200));`)).reason ?? '', /100 became 200/);
  // A function that calls itself, and one that nobody calls, come to an end.
  const again = `async function shows(page: any, wanted: string, left: number) {\n  ${check}(wanted);\n  if (left > 0) await shows(page, wanted, left - 1);\n}`;
  assert.deepEqual(compared(spec(again, "await shows(page, 'done', 2);"), spec(again, "await shows(page, 'done', 2);\n  const x = 1;")), { isSame: true, reason: null });
  assert.deepEqual(compared(spec(shows, ''), spec(shows, 'const x = 1;')), { isSame: true, reason: null });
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

test('payload fields: only the exact name of a caller or a credential stands for no body', () => {
  const isBodyless = (call: string, top = ''): boolean => {
    const facts = factsOf(`${top}\n${call};\n`);
    const [sent, ...more] = httpCallsIn(facts.sf, facts);
    assert.ok(sent && more.length === 0, call);
    return sendsNoBody(sent, facts);
  };
  const post = (rest: string): string => `apiCall('POST', '/api/users'${rest})`;
  for (const rest of ['', ', token', ', { token }', ', { as: manager }', ", { actor: 'manager' }", ", { role: 'clerk' }", ', accessToken', ", await tokenOf('clerk')", ', session.token', ', { ...{ token } }', ', { headers: { a: 1 }, timeout: 5 }', ", { auth: tokenOf('clerk') }"]) {
    assert.equal(isBodyless(post(rest)), true, post(rest));
  }
  assert.equal(isBodyless(post(', manager'), "const manager = await tokenOf('manager');"), true, 'a name is what it was made with');
  for (const rest of [', makeUser(x)', ', await makeUser(x)', ', newUser', ', user', ', { newUser: opaquePayload }', ', { newUser }', ', buildSession(x)', ', { deviceToken: opaque }', ', { userRole: opaque }', ', { ...opaque }', ', payload.newUser', ', { nextActor: opaque, token }']) {
    assert.equal(isBodyless(post(rest)), false, post(rest));
  }
  assert.equal(isBodyless(post(', made'), 'const made = makeUser(x);'), false);
  assert.equal(isBodyless(post(', made'), "const makeToken = (x: any) => x;\nconst made = makeToken({ name: 'x' });"), false);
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

// ================================================================ 5c. refusals that name no field, and values that come from a caller

/** A made-up application of a customer. Its bodies are examples, and it says what is wrong in a code or in the details of an error. */
const CLAIMS_MD = `# Claims

### POST /api/claims

**Request body**

| Field | Type | Required | Rules |
|---|---|---|---|
| \`vendor\` | string | yes | 2-80 characters |
| \`amountCents\` | integer | yes | between 1 and 500000 |
| \`category\` | string | yes | one of \`travel\`, \`meals\` |
| \`memo\` | string | no | free text |
| \`urgent\` | boolean | no | |

**Response** \`201\`

${FENCE}json
{ "id": "c-1", "status": "draft" }
${FENCE}

### POST /api/claims/:id/reject

The author sees the reason and gets the claim back.

**Request body**

What the reviewer writes is returned to the author.

${FENCE}json
{ "reason": "The receipt is missing", "notify": true }
${FENCE}

**Response** \`200\`

${FENCE}json
{ "id": "c-1", "status": "rejected" }
${FENCE}

### POST /api/claims/:id/submit

**Request body:** \`{ "comment": "Please have a look" }\`

### POST /api/members

**Request body:** \`{ "role": "clerk", "city": "Bergen" }\`

### GET /api/budgets

**Response** \`200\`

${FENCE}json
{ "counted": 1 }
${FENCE}
`;
const CLAIM_CASE: TestCase = {
  ...API_CASE, id: 'claim-001', title: 'What is handed in counts', can_fail_rationale: 'The count stays the same when the rule is broken.',
  steps: [
    step('setup', 'the budget is nearly used up and one more claim waits', [item('claim-001.1.a', 'setup', 'there is something to hand in', { expected_value: 201 })]),
    step('check', 'hand it in and send GET /api/budgets', [item('claim-001.2.a', 'expectation', 'the budget counts the amountCents and the category of the claim', { expected_value: 1 })]),
  ],
  stimulus_contract: { kind: 'state-change', stimulus_marker: 'hand-in', stimulus_action: 'Somebody hands it in', outcome_item_ids: ['claim-001.2.a'], discriminating_data: 'Nothing was counted before' },
} as TestCase;
const CLAIM = "{ vendor: 'Corner cafe', amountCents: 4200, category: 'meals' }";
type ClaimParts = { /** Functions above the test. */ top: string; setup: string; created: string; inEvent: string; event: string; subject: string; expected: string; fixtures: string };
const claimSpec = (over: Partial<ClaimParts> = {}): string => {
  const parts: ClaimParts = { top: '', setup: '', created: `{ body: ${CLAIM} }`, inEvent: '', event: ", { body: { comment: 'please' } }", subject: 'budgets.body.counted', expected: '1', fixtures: '', ...over };
  return [
    '// case: claim-001', '// tickets: [none]', '// name: What is handed in counts', '// tags: [regression]', "import { test, expect } from '@playwright/test';", "import { apiCall, tokenOf } from './support.ts';", ...(parts.top ? [parts.top] : []), '',
    `test('claim-001', async (${parts.fixtures}) => {`, "  const token = await tokenOf('clerk');", ...(parts.setup ? [`  ${parts.setup}`] : []),
    `  const created = await apiCall('POST', '/api/claims', ${parts.created});`, "  expect(created.status, 'claim-001.1.a').toBe(201);",
    "  await test.step('stimulus: hand-in', async () => {", ...(parts.inEvent ? [`    ${parts.inEvent}`] : []), `    await apiCall('POST', \`/api/claims/\${created.body.id}/submit\`${parts.event});`, '  });',
    "  const budgets = await apiCall('GET', '/api/budgets');", `  expect(${parts.subject}, 'claim-001.2.a').toBe(${parts.expected});`, '});', '',
  ].join('\n');
};
/** A refusal that says in its details, its code or its message what it is about, and in no list of fields. */
const claimRefused = (details: Record<string, string> | null, message = 'the claim cannot be taken', errorCode = 'CLAIM_REFUSED', target = 'POST /api/claims'): DiagnosticCall =>
  callOf(2, target, 400, { error_code: errorCode, response_shape: { error: { code: 'string', message: 'string', ...(details ? { details } : {}) } }, validation_fields: [{ field: null, message }] });
const CAP = { category: 'string', capCents: 'number', amountCents: 'number' };
const OVER_CAP = claimRefused(CAP, 'the cap of the month is reached', 'CAP_EXCEEDED');
const REASON_TOO_SHORT = claimRefused(null, 'A rejection reason has at least ten characters.', 'REJECTION_REASON_TOO_SHORT', 'POST /api/claims/{id}/reject');

type ClaimPatch = { what: string; from: Partial<ClaimParts>; to: Partial<ClaimParts>; first?: Partial<ClaimParts>; calls?: DiagnosticCall[]; testCase?: TestCase; problem?: RegExp; notes?: RegExp[] };
function judgeClaims(t: Cleanup, patches: readonly ClaimPatch[], usual: DiagnosticCall[]): Array<{ patch: ClaimPatch; verdict: DraftFixVerdict }> {
  const ws = tempDir(t);
  put(ws, 'inputs/docs/API.md', CLAIMS_MD);
  const contractSlice = buildContractSlice(loadContractIndex(ws), [CLAIM_CASE], { indexAlone: true })!;
  return patches.map((patch) => ({ patch, verdict: checkDraftFix({
    beforeSource: claimSpec(patch.from), afterSource: claimSpec(patch.to), ...(patch.first ? { originalSource: claimSpec(patch.first) } : {}), testCase: patch.testCase ?? CLAIM_CASE, specPath: 'e2e/web/claim-001.spec.ts',
    contractSlice, diagnosticTrace: runOf(patch.calls ?? usual).trace,
  }) }));
}
function claimsPass(results: ReturnType<typeof judgeClaims>): void {
  assert.deepEqual(results.filter(({ verdict }) => !verdict.ok).map(({ patch, verdict }) => `${patch.what}: ${verdict.problems.join('; ')}`), []);
  for (const { patch, verdict } of results) {
    const [notes, wanted] = [verdict.driftNotes ?? [], patch.notes ?? []];
    assert.equal(notes.length, wanted.length, `${patch.what}: ${notes.join('; ')}`);
    for (const note of wanted) assert.ok(notes.some((text) => note.test(text)), `${patch.what}: ${note} in ${notes.join('; ')}`);
  }
}
function claimsFail(results: ReturnType<typeof judgeClaims>): void {
  assert.deepEqual(results.filter(({ verdict }) => verdict.ok).map(({ patch }) => patch.what), [], 'no patch of this list may pass');
  for (const { patch, verdict } of results) {
    if (patch.problem) assert.match(verdict.problems.join('\n'), patch.problem, patch.what);
    assert.equal(verdict.driftNotes, undefined, patch.what);
  }
}
const claimCaseWith = (over: Partial<CaseStep>, more: Partial<TestCase> = {}): TestCase => ({ ...CLAIM_CASE, steps: [{ ...CLAIM_CASE.steps[0], ...over } as CaseStep, CLAIM_CASE.steps[1]], ...more });
const UNEXPLAINED = (field: string): RegExp => new RegExp(`refused what the setup sent for ${field}, and no document says which rule it broke`);
const SPOKEN_OF = (field: string): RegExp => new RegExp(`the setup sends another ${field} to POST \\S+ now, and a check of the case speaks of it`);

test('refused fields: the keys of details, a code and a message name a documented field, and nothing else does', () => {
  const documented = new Set(['category', 'amountCents', 'reason', 'title', 'message', 'code', 'address', 'address.city', 'expenseDate']);
  const read = (over: Partial<DiagnosticCall>, sent: string[] = ['title']): [string[], string[]] => {
    const { named, together } = refusedFields({ response_shape: null, error_code: null, validation_fields: [], ...over }, documented, new Set(sent));
    return [[...named].sort(), [...together].sort()];
  };
  const inDetails = (details: Record<string, unknown>): Partial<DiagnosticCall> => ({ response_shape: { error: { code: 'string', message: 'string', details } } as never });
  assert.deepEqual(read(inDetails(CAP)), [['amountCents', 'category'], ['amountCents', 'category']], 'capCents is no field of the request');
  assert.deepEqual(read({ response_shape: { details: { fields: { category: 'string' } } } }), [['category'], []], 'one field alone is nothing together');
  assert.deepEqual(read({ response_shape: { category: 'string', amountCents: 'number' } }), [[], []], 'the answer itself is no detail of an error');
  assert.deepEqual(read(inDetails({ message: 'string', code: 'string', reason: 'string' })), [[], []], 'what describes the error names no field');
  assert.deepEqual(read(inDetails({ address: { city: 'string' } })), [['address', 'address.city'], []], 'a place and its part are one');
  // An answer that repeats the whole request names nothing in it.
  assert.deepEqual(read(inDetails({ category: 'string', amountCents: 'number', title: 'string' }), ['category', 'amountCents', 'title']), [[], []]);
  assert.deepEqual(read(inDetails(CAP), ['category', 'amountCents', 'title']), [['amountCents', 'category'], ['amountCents', 'category']]);
  // Words of a code and of a message, whole ones only.
  const said = (code: string | null, message: string | null): Partial<DiagnosticCall> => ({ error_code: code, validation_fields: [{ field: null, message }] });
  assert.deepEqual(read(said('REJECTION_REASON_TOO_SHORT', null)), [['reason'], []]);
  assert.deepEqual(read(said('RejectionReasonTooShort', null)), [['reason'], []]);
  assert.deepEqual(read(said(null, 'A rejection reason has at least ten characters.')), [['reason'], []]);
  assert.deepEqual(read(said('FUTURE_DATE', 'unreasonable subtitles')), [[], []], 'a part of a word or of a name is none');
  assert.deepEqual(read(said(null, 'the title and the category do not fit')), [['category', 'title'], []], 'common words of a sentence are no proof that the two belong together');
  assert.deepEqual(read(said(null, 'the amount cents of an expense date')), [['amountCents', 'expenseDate'], ['amountCents', 'expenseDate']]);
  // An answer that says which field it means is taken at its word.
  assert.deepEqual(read({ ...inDetails(CAP), validation_fields: [{ field: 'body.title', message: 'the category does not allow it' }] }), [['title'], []]);
});

test('setup payload: a refusal without a list of fields counts for the field its code, message or details name', (t) => {
  const memo = (text: string): Partial<ClaimParts> => ({ created: `{ body: { vendor: 'Corner cafe', amountCents: 4200, category: 'meals', memo: ${text} } }` });
  const reject = (body: string): Partial<ClaimParts> => ({ setup: `await apiCall('POST', '/api/claims/c-9/reject', { token, body: ${body} });` });
  claimsPass(judgeClaims(t, [
    { what: 'by its code and its message', from: reject("{ reason: 'no' }"), to: reject("{ reason: 'The receipt cannot be read' }"), calls: [REASON_TOO_SHORT], notes: [UNEXPLAINED('reason')] },
    { what: 'by its code alone', from: reject("{ reason: 'no' }"), to: reject("{ reason: 'The receipt cannot be read' }"), calls: [{ ...REASON_TOO_SHORT, validation_fields: [] }], notes: [UNEXPLAINED('reason')] },
    { what: 'by a key of its details', from: memo("'x'"), to: memo("'Lunch with a customer'"), calls: [claimRefused({ memo: 'string', max: 'number' })], notes: [UNEXPLAINED('memo')] },
  ], []));
  claimsFail(judgeClaims(t, [
    { what: 'a field that it does not name', from: memo("'x'"), to: memo("'Lunch with a customer'"), calls: [claimRefused({ vendor: 'string' })], problem: /does not name memo/ },
    { what: 'a key outside of the details', from: memo("'x'"), to: memo("'Lunch with a customer'"), calls: [{ ...claimRefused(null), response_shape: { memo: 'string', error: { code: 'string' } } }], problem: /does not name memo/ },
    { what: 'a part of a word', from: memo("'x'"), to: memo("'Lunch with a customer'"), calls: [claimRefused(null, 'the memory is full', 'OUT_OF_MEMORY')], problem: /does not name memo/ },
    { what: 'another field that the answer names in a list', from: memo("'x'"), to: memo("'Lunch with a customer'"), calls: [{ ...claimRefused({ memo: 'string' }), validation_fields: [{ field: 'vendor', message: 'too short' }] }], problem: /does not name memo/ },
    { what: 'a single field whose rule allows the old value', from: { created: "{ body: { vendor: 'Corner cafe', amountCents: 400000, category: 'meals' } }" }, to: { created: "{ body: { vendor: 'Corner cafe', amountCents: 4200, category: 'meals' } }" }, calls: [claimRefused({ amountCents: 'number', capCents: 'number' })], problem: /the documents allow 400000 for amountCents/ },
    { what: 'a value of the event', from: { event: ", { body: { comment: 'no' } }" }, to: { event: ", { body: { comment: 'please look' } }" }, calls: [callOf(2, 'POST /api/claims', 201), claimRefused({ comment: 'string' }, 'the comment is too short', 'COMMENT_TOO_SHORT', 'POST /api/claims/{id}/submit')] },
    { what: 'a value that the case states', from: memo("'Team lunch'"), to: memo("'Lunch with a customer'"), calls: [claimRefused({ memo: 'string', max: 'number' })], testCase: claimCaseWith({ action: 'a claim for the "Team lunch" waits' }), problem: /the case states "Team lunch"/ },
    { what: 'a field that the setup of the case names', from: memo("'x'"), to: memo("'Lunch with a customer'"), calls: [claimRefused({ memo: 'string', max: 'number' })], testCase: claimCaseWith({ action: 'a claim with a short memo waits' }), problem: /the case speaks of memo/ },
  ], []));
});

test('setup payload: a body that the draft forgot may be added with documented fields that are required or refused', (t) => {
  const reject = (options: string): Partial<ClaimParts> => ({ setup: `await apiCall('POST', '/api/claims/c-9/reject'${options});` });
  const post = (options: string): Partial<ClaimParts> => ({ fixtures: '{ request }', setup: `await request.post('/api/claims/c-9/reject'${options});` });
  const claim = (options: string): Partial<ClaimParts> => ({ setup: `await apiCall('POST', '/api/claims'${options});` });
  const REASON = "{ reason: 'The receipt cannot be read' }";
  const NEW_BODY = /POST \/api\/claims\/c-9\/reject refused a setup call without a body, and no document says that reason is required/;
  claimsPass(judgeClaims(t, [
    { what: 'next to the token', from: reject(', { token }'), to: reject(`, { token, body: ${REASON} }`), notes: [NEW_BODY] },
    { what: 'as a new argument of a helper', from: reject(''), to: reject(`, { body: ${REASON} }`), notes: [NEW_BODY] },
    { what: 'as the new argument itself', from: reject(''), to: reject(`, ${REASON}`), notes: [NEW_BODY] },
    { what: 'after the token', from: reject(', token'), to: reject(`, token, ${REASON}`), notes: [NEW_BODY] },
    { what: 'beside a spread that holds only the token', from: reject(', { ...{ token } }'), to: reject(`, { ...{ token }, body: ${REASON} }`), notes: [NEW_BODY] },
    { what: 'for the client of the runner', from: post(''), to: post(`, { data: ${REASON} }`), notes: [NEW_BODY] },
    { what: 'as a text', from: reject(', { token }'), to: reject(`, { token, body: JSON.stringify(${REASON}) }`), notes: [NEW_BODY] },
    { what: 'under a name', from: reject(', { token }'), to: { setup: `const body = ${REASON};\n  await apiCall('POST', '/api/claims/c-9/reject', { token, body });` }, notes: [NEW_BODY] },
    { what: 'with required fields that no refusal names', from: claim(', { token }'), to: claim(`, { token, body: ${CLAIM} }`), calls: [claimRefused(null, 'the request has no body')] },
    { what: 'a second fix after the body worked', first: { ...reject(', { token }'), created: "{ body: { amountCents: 4200, category: 'meals' } }" }, from: { ...reject(`, { token, body: ${REASON} }`), created: "{ body: { amountCents: 4200, category: 'meals' } }" }, to: reject(`, { token, body: ${REASON} }`), calls: [claimRefused({ vendor: 'string' })], notes: [NEW_BODY] },
  ], [REASON_TOO_SHORT]));
  claimsFail(judgeClaims(t, [
    { what: 'a body of the event', from: { event: ', { token }' }, to: { event: ", { token, body: { comment: 'please' } }" }, calls: [callOf(2, 'POST /api/claims', 201), claimRefused({ comment: 'string' }, 'a comment is missing', 'COMMENT_MISSING', 'POST /api/claims/{id}/submit')] },
    { what: 'a body of the event as a new argument', from: { event: '' }, to: { event: ", { body: { comment: 'please' } }" }, calls: [callOf(2, 'POST /api/claims', 201), claimRefused({ comment: 'string' }, 'a comment is missing', 'COMMENT_MISSING', 'POST /api/claims/{id}/submit')], problem: /its arguments changed/ },
    { what: 'a call in the event to the address of the setup', from: { inEvent: "await apiCall('POST', '/api/claims/c-9/reject');" }, to: { inEvent: `await apiCall('POST', '/api/claims/c-9/reject', { body: ${REASON} });` } },
    { what: 'a body although the application took the call', from: reject(', { token }'), to: reject(`, { token, body: ${REASON} }`), calls: [callOf(2, 'POST /api/claims/{id}/reject', 200)] },
    { what: 'a body after a missing right', from: reject(', { token }'), to: reject(`, { token, body: ${REASON} }`), calls: [{ ...REASON_TOO_SHORT, status: 403 }] },
    { what: 'a field that is neither required nor refused', from: reject(', { token }'), to: reject(", { token, body: { reason: 'The receipt cannot be read', notify: false } }"), problem: /no document says that notify is required/ },
    { what: 'a field that no document knows', from: reject(', { token }'), to: reject(", { token, body: { reason: 'The receipt cannot be read', force: true } }"), problem: /knows a field force/ },
    { what: 'a value that breaks its rule', from: claim(', { token }'), to: claim(", { token, body: { vendor: 'Corner cafe', amountCents: 0, category: 'meals' } }"), calls: [claimRefused(null, 'the request has no body')], problem: /0 does not keep every documented rule of amountCents/ },
    { what: 'a body that only a run tells', from: reject(', { token }'), to: reject(`, { token, body: { ...${REASON} } }`), problem: /only a run would tell what it sends/ },
    { what: 'a header next to the body', from: reject(''), to: reject(`, { headers: { 'x-user': 'finance' }, body: ${REASON} }`), problem: /its arguments changed/ },
    { what: 'another token next to the body', from: reject(', { token }'), to: reject(`, { token: await tokenOf('finance'), body: ${REASON} }`) },
    { what: 'another field in a body that was sent', from: reject(", { token, body: { notify: true } }"), to: reject(", { token, body: { notify: true, reason: 'The receipt cannot be read' } }"), problem: /no document says that reason is required/ },
    { what: 'a second body beside the one that was sent', from: claim(", { vendor: 'Corner cafe', amountCents: 4200, category: 'meals' }"), to: claim(", { vendor: 'Corner cafe', amountCents: 4200, category: 'meals', body: { vendor: 'Other', amountCents: 1, category: 'travel' } }"), calls: [claimRefused(CAP)] },
    { what: 'a body beside an object from elsewhere', from: { ...reject(', { ...opts }'), fixtures: '{ opts }' }, to: { ...reject(`, { ...opts, body: ${REASON} }`), fixtures: '{ opts }' } },
    { what: 'a body beside a spread that holds one', from: reject(', { ...{ token, body: { notify: true } } }'), to: reject(`, { ...{ token, body: { notify: true } }, body: ${REASON} }`) },
    { what: 'a body beside an option that nobody knows', from: reject(', { token, content: token }'), to: reject(`, { token, content: token, body: ${REASON} }`) },
    { what: 'a body beside what is the body itself', from: { setup: "await apiCall('POST', '/api/members', { role: 'clerk' });" }, to: { setup: "await apiCall('POST', '/api/members', { role: 'clerk', body: { city: 'Bergen' } });" }, calls: [claimRefused({ city: 'string' }, 'a city is missing', 'CITY_MISSING', 'POST /api/members')] },
    { what: 'one argument more after an object from elsewhere', from: { ...reject(', opts'), fixtures: '{ opts }' }, to: { ...reject(`, opts, ${REASON}`), fixtures: '{ opts }' }, problem: /its arguments changed/ },
    { what: 'a body that the case leaves out', from: reject(', { token }'), to: reject(`, { token, body: ${REASON} }`), testCase: claimCaseWith({ action: 'a claim was sent back without a reason' }), problem: /the case speaks of reason/ },
    { what: 'a body whose answer the outcome looks at', from: { setup: "const sentBack = await apiCall('POST', '/api/claims/c-9/reject', { token });", subject: 'sentBack.body.counted' }, to: { setup: `const sentBack = await apiCall('POST', '/api/claims/c-9/reject', { token, body: ${REASON} });`, subject: 'sentBack.body.counted' } },
  ], [REASON_TOO_SHORT]));
});

test('setup payload: one of two values that do not go together may change, and a value that is refused alone may not', (t) => {
  const paid = (amount: string | number, category = "'meals'", more = ''): Partial<ClaimParts> => ({ created: `{ body: { vendor: 'Corner cafe', amountCents: ${amount}, category: ${category}${more} } }` });
  const alone = claimRefused(null, 'the value is not allowed', 'VALIDATION_FAILED');
  const listed = { ...alone, validation_fields: ['category', 'amountCents'].map((field) => ({ field, message: 'the value is not allowed' })) };
  const amount = [UNEXPLAINED('amountCents'), SPOKEN_OF('amountCents')];
  claimsPass(judgeClaims(t, [
    { what: 'a smaller amount', from: paid(400000), to: paid(40000), notes: amount },
    { what: 'another category', from: paid(400000), to: paid(400000, "'travel'"), notes: [UNEXPLAINED('category'), SPOKEN_OF('category')] },
    { what: 'a second fix after the refusal is gone', first: paid(400000, "'meals'", ", memo: 'x'"), from: paid(40000, "'meals'", ", memo: 'x'"), to: paid(40000, "'meals'", ", memo: 'Lunch with a customer'"), calls: [claimRefused({ memo: 'string' })], notes: [...amount, UNEXPLAINED('memo')] },
  ], [OVER_CAP]));
  claimsFail(judgeClaims(t, [
    { what: 'both of them', from: paid(400000), to: paid(40000, "'travel'"), problem: /is about amountCents and category together, and only one of them may change/ },
    { what: 'both of them in two fixes', first: paid(400000), from: paid(40000), to: paid(40000, "'travel'"), problem: /only one of them may change/ },
    { what: 'a field that the refusal does not name', from: paid(400000, "'meals'", ", memo: 'x'"), to: paid(400000, "'meals'", ", memo: 'y'"), problem: /does not name memo/ },
    { what: 'a value that breaks its own rule', from: paid(400000), to: paid(0), problem: /0 does not keep every documented rule/ },
    { what: 'a word that the list does not know', from: paid(400000), to: paid(400000, "'other'"), problem: /does not keep every documented rule/ },
    { what: 'a value that only a run tells', from: paid(400000), to: paid('Date.now() % 1000'), problem: /only become another value that the documents allow/ },
    { what: 'an amount that the case states', from: paid(400000), to: paid(40000), testCase: claimCaseWith({ action: 'a claim over 400000 cents waits' }), problem: /the case states "?400000/ },
    { what: 'an amount that an expectation states', from: paid(400000), to: paid(40000), testCase: { ...CLAIM_CASE, steps: [CLAIM_CASE.steps[0], step('check', 'hand it in and send GET /api/budgets', [item('claim-001.2.a', 'expectation', 'the budget counts 400000', { expected_value: 1 })])] }, problem: /the case states "?400000/ },
    { what: 'a field that the setup of the case names', from: paid(400000), to: paid(40000), testCase: claimCaseWith({ items: [item('claim-001.1.a', 'setup', 'the amountCents is close to the cap', { expected_value: 201 })] }), problem: /the case speaks of amountCents/ },
    { what: 'a field that the title of the case names', from: paid(400000), to: paid(400000, "'travel'"), testCase: { ...CLAIM_CASE, title: 'A category has a cap' }, problem: /the case speaks of category/ },
    { what: 'a field that the data of the outcome name', from: paid(400000), to: paid(40000), testCase: { ...CLAIM_CASE, stimulus_contract: { ...CLAIM_CASE.stimulus_contract!, discriminating_data: 'The amountCents fits into what is left' } }, problem: /the case speaks of amountCents/ },
    { what: 'a value although the refusal names one field alone', from: paid(400000), to: paid(40000), calls: [claimRefused({ amountCents: 'number', capCents: 'number' })], problem: /the documents allow 400000/ },
    { what: 'a value of two fields that have an error each', from: paid(400000), to: paid(40000), calls: [listed], problem: /the documents allow 400000/ },
    { what: 'a good value beside one that explains the refusal', from: paid(400000, "'food'"), to: paid(40000, "'food'"), problem: /the documents allow 400000/ },
    { what: 'a value that the application took', from: paid(400000), to: paid(40000), calls: [callOf(2, 'POST /api/claims', 201)], problem: /the documents allow 400000/ },
    { what: 'a value of the event', from: { inEvent: `await apiCall('POST', '/api/claims', { body: { vendor: 'Corner cafe', amountCents: 400000, category: 'meals' } });` }, to: { inEvent: `await apiCall('POST', '/api/claims', { body: { vendor: 'Corner cafe', amountCents: 40000, category: 'meals' } });` } },
    { what: 'a value that is sent and expected', from: { setup: 'const cents = 400000;', ...paid('cents'), expected: 'cents' }, to: { setup: 'const cents = 40000;', ...paid('cents'), expected: 'cents' }, problem: /expected value/ },
  ], [OVER_CAP]));
});

test('setup helper: what its caller hands it counts as a value of its request, and as nothing else', (t) => {
  const FILLER = "async function addFiller(month: string, chunk: number, category = 'meals') {\n  const answer = await apiCall('POST', '/api/claims', { body: { vendor: `Filler ${month}`, amountCents: chunk, category } });\n  expect(answer.status, 'a filler is taken').toBe(201);\n  return answer.body.id;\n}";
  const filler = (args: string, top = FILLER, over: Partial<ClaimParts> = {}): Partial<ClaimParts> => ({ top, setup: `await addFiller(${args});`, ...over });
  /** The function with another body, and the call of it with 400000 before and 40000 after the fix. */
  const doing = (what: string, body: string, over: Partial<ClaimPatch> = {}, more: Partial<ClaimParts> = {}): ClaimPatch => {
    const top = `async function addFiller(month: string, chunk: number) {\n  ${body}\n}`;
    return { what, from: filler("'2026-03', 400000", top, more), to: filler("'2026-03', 40000", top, more), ...over };
  };
  const SEND = "await apiCall('POST', '/api/claims', { body: { vendor: 'Filler', amountCents: chunk, category: 'meals' } });";
  const object = (args: string, sent = '{ ...over }', signature = 'over: Record<string, unknown>'): Partial<ClaimParts> => ({ top: `const make = async (${signature}) => apiCall('POST', '/api/claims', { token: 't', body: ${sent} });`, setup: `const made = await make(${args});\n  await apiCall('GET', \`/api/claims/\${made.body.id}\`);` });
  const amount = [UNEXPLAINED('amountCents'), SPOKEN_OF('amountCents')];
  claimsPass(judgeClaims(t, [
    { what: 'an amount for a field', from: filler("'2026-03', 400000"), to: filler("'2026-03', 40000"), notes: amount },
    { what: 'the same under a name', from: filler("'2026-03', CHUNK", `const CHUNK = 400000;\n${FILLER}`), to: filler("'2026-03', CHUNK", `const CHUNK = 40000;\n${FILLER}`), notes: amount },
    { what: 'another category', from: filler("'2026-03', 400000, 'meals'"), to: filler("'2026-03', 400000, 'travel'"), notes: [UNEXPLAINED('category'), SPOKEN_OF('category')] },
    { what: 'a value that breaks its rule', from: filler("'2026-03', 600000"), to: filler("'2026-03', 40000"), calls: [claimRefused(null)], notes: [SPOKEN_OF('amountCents')] },
    doing('through another name', `const cents = chunk;\n  ${SEND.replace('chunk', 'cents')}`, { notes: amount }),
    { what: 'through a second function', from: filler("'2026-03', 400000", `${FILLER.replace('addFiller', 'addOne')}\nasync function addFiller(month: string, cents: number) { return addOne(month, cents); }`), to: filler("'2026-03', 40000", `${FILLER.replace('addFiller', 'addOne')}\nasync function addFiller(month: string, cents: number) { return addOne(month, cents); }`), notes: amount },
    { what: 'a field of an object that is spread', from: object("{ vendor: 'Corner cafe', amountCents: 400000, category: 'meals' }"), to: object("{ vendor: 'Corner cafe', amountCents: 40000, category: 'meals' }"), notes: amount },
    { what: 'a field of an object that is the body', from: object("{ vendor: 'Corner cafe', amountCents: 400000, category: 'meals' }", 'over'), to: object("{ vendor: 'Corner cafe', amountCents: 40000, category: 'meals' }", 'over'), notes: amount },
    { what: 'a required field that an object lacks', from: object("{ amountCents: 4200, category: 'meals' }", 'over'), to: object("{ vendor: 'Corner cafe', amountCents: 4200, category: 'meals' }", 'over'), calls: [claimRefused({ vendor: 'string' })] },
    { what: 'a field of an object that is taken apart', from: object('{ cents: 400000 }', "{ vendor: 'Corner cafe', amountCents: cents, category: 'meals' }", '{ cents }: { cents: number }'), to: object('{ cents: 40000 }', "{ vendor: 'Corner cafe', amountCents: cents, category: 'meals' }", '{ cents }: { cents: number }'), notes: amount },
    { what: 'a second fix after the refusal is gone', first: filler("'2026-03', 400000", FILLER, { created: "{ body: { amountCents: 4200, category: 'meals' } }" }), from: filler("'2026-03', 40000", FILLER, { created: "{ body: { amountCents: 4200, category: 'meals' } }" }), to: filler("'2026-03', 40000"), calls: [callOf(2, 'POST /api/claims', 201), { ...claimRefused({ vendor: 'string' }), index: 3 }], notes: amount },
  ], [OVER_CAP]));
  const called = (source: Partial<ClaimParts>): Partial<ClaimParts> => ({ ...source, inEvent: source.setup!, setup: '' });
  claimsFail(judgeClaims(t, [
    { what: 'a function that only the event calls', from: called(filler("'2026-03', 400000")), to: called(filler("'2026-03', 40000")), problem: /./ },
    { what: 'a function that the event calls, too', from: filler("'2026-03', 400000", FILLER, { inEvent: "await addFiller('2026-04', 1);" }), to: filler("'2026-03', 40000", FILLER, { inEvent: "await addFiller('2026-04', 1);" }), problem: /its arguments changed: 400000 became 40000/ },
    { what: 'a function whose answer the outcome expects', from: { ...filler("'2026-03', 400000"), setup: "const filled = await addFiller('2026-03', 400000);", expected: 'filled' }, to: { ...filler("'2026-03', 40000"), setup: "const filled = await addFiller('2026-03', 40000);", expected: 'filled' } },
    doing('a value that the function also hands back', `${SEND}\n  return chunk;`),
    doing('a value that the function also checks', `${SEND}\n  expect(chunk).toBeGreaterThan(0);`),
    doing('a value that decides what the function does', `if (chunk > 1) ${SEND}`),
    doing('a value that is a part of the address', "await apiCall('POST', `/api/claims/${chunk}/reject`, { body: { reason: 'The receipt cannot be read' } });"),
    doing('a value that is worked with first', SEND.replace('chunk,', 'chunk * 2,')),
    doing('a value that another file gets, too', `${SEND}\n  await tokenOf(String(chunk));`),
    doing('a value that gets another one', `chunk += 1;\n  ${SEND}`),
    doing('a value that is read without its name', `console.log(arguments[1]);\n  ${SEND}`),
    doing('a function that also acts on the page', `await page.goto('/claims');\n  ${SEND}`, {}, { fixtures: '{ page }' }),
    { what: 'a value of a request that nobody refused', from: filler("'2026-03', 400000"), to: filler("'2026-03', 40000"), calls: [callOf(2, 'POST /api/claims', 201)], problem: /the application did not refuse POST \/api\/claims/ },
    { what: 'a value that is refused alone', from: filler("'2026-03', 400000"), to: filler("'2026-03', 40000"), calls: [claimRefused({ amountCents: 'number' })], problem: /what addFiller gets for amountCents changed: the documents allow 400000/ },
    { what: 'a value that the case states', from: filler("'2026-03', 400000"), to: filler("'2026-03', 40000"), testCase: claimCaseWith({ action: 'claims over 400000 cents were taken' }), problem: /the case states "?400000/ },
    { what: 'a value that keeps no rule', from: filler("'2026-03', 400000"), to: filler("'2026-03', 0"), problem: /0 does not keep every documented rule/ },
    { what: 'both values that do not go together', from: filler("'2026-03', 400000, 'meals'"), to: filler("'2026-03', 40000, 'travel'"), problem: /only one of them may change/ },
    { what: 'one value of the caller and the other one inside', from: filler("'2026-03', 400000", FILLER.replace(', category }', ", category: 'meals' }")), to: filler("'2026-03', 40000", FILLER.replace(', category }', ", category: 'travel' }")), problem: /only one of them may change/ },
    { what: 'a value that is no field', from: filler("'2026-03', 400000"), to: filler("'2026-04', 400000"), problem: /'2026-03' became '2026-04'/ },
    { what: 'one argument more', from: filler("'2026-03', 400000"), to: filler("'2026-03', 400000, 'travel'"), problem: /its arguments changed/ },
    { what: 'a new field over a value of the function', from: object("{ vendor: 'Corner cafe' }", "{ amountCents: 4200, category: 'meals', ...over }"), to: object("{ vendor: 'Corner cafe', category: 'travel' }", "{ amountCents: 4200, category: 'meals', ...over }") },
    { what: 'a new field that nobody asks for', from: object(CLAIM, 'over'), to: object("{ vendor: 'Corner cafe', amountCents: 4200, category: 'meals', urgent: false }", 'over'), problem: /no document says that urgent is required/ },
    { what: 'a helper of another file', from: { setup: 'await tokenOf(400000);' }, to: { setup: 'await tokenOf(40000);' } },
    { what: 'a value that an outcome uses, too', from: { ...filler("'2026-03', CHUNK", `const CHUNK = 400000;\n${FILLER}`), expected: 'CHUNK' }, to: { ...filler("'2026-03', CHUNK", `const CHUNK = 40000;\n${FILLER}`), expected: 'CHUNK' }, problem: /expected value/ },
  ], [OVER_CAP]));
});

test('setup helper: a value that leaves its request inside of an object, or that has a default behind it, is no input of the setup alone', (t) => {
  /** The function with a payload under a name of its own, and the call of it with 400000 before and 40000 after the fix. */
  const holding = (what: string, lines: string[], over: Partial<ClaimParts> = {}, outer = ''): ClaimPatch => {
    const top = `${outer}async function addFiller(month: string, chunk: number) {\n  const payload: any = { vendor: 'Filler', amountCents: chunk, category: 'meals' };\n${lines.map((line) => `  ${line}\n`).join('')}}`;
    const calling = (cents: number): Partial<ClaimParts> => ({ top, setup: `const filled: any = await addFiller('2026-03', ${cents});`, ...over });
    return { what, from: calling(400000), to: calling(40000) };
  };
  const SEND = "await apiCall('POST', '/api/claims', { body: payload });";
  const amount = [UNEXPLAINED('amountCents'), SPOKEN_OF('amountCents')];
  claimsPass(judgeClaims(t, [
    { ...holding('a payload that is only sent', [SEND]), notes: amount },
    { ...holding('a payload that is sent as text', ["await apiCall('POST', '/api/claims', { body: JSON.stringify(payload) });"]), notes: amount },
    { ...holding('a payload in named options', ['const options = { body: payload };', "await apiCall('POST', '/api/claims', options);"]), notes: amount },
    { ...holding('a payload under a second name', ['const body = payload;', "await apiCall('POST', '/api/claims', { body });"]), notes: amount },
  ], [OVER_CAP]));
  claimsFail(judgeClaims(t, [
    // The check then compares the application with the very value that was repaired.
    { ...holding('a payload that a name outside keeps', ['sentPayload = payload;', SEND], { subject: 'budgets.body.used', expected: 'sentPayload.amountCents' }, 'let sentPayload: any;\n'), problem: /its arguments changed: 400000 became 40000/ },
    holding('the same without a check that reads it', ['sentPayload = payload;', SEND], {}, 'let sentPayload: any;\n'),
    holding('a payload that a list outside keeps', ['sent.push(payload);', SEND], { expected: 'sent[0].amountCents' }, 'const sent: any[] = [];\n'),
    holding('a payload that is handed back', [SEND, 'return payload;'], { expected: 'filled.amountCents' }),
    holding('a payload that is handed back in an object', [SEND, 'return { payload };'], { expected: 'filled.payload.amountCents' }),
    holding('a payload that decides what is sent', [`if (payload.amountCents > 1) ${SEND}`]),
    holding('a payload that a check reads', [SEND, 'expect(payload.amountCents).toBeGreaterThan(0);']),
    holding('a payload that another function gets', [SEND, 'await tokenOf(payload);']),
    holding('a payload that is a header, too', ["await apiCall('POST', '/api/claims', { body: payload, headers: payload });"]),
    holding('options that are handed back', ['const options = { body: payload };', "await apiCall('POST', '/api/claims', options);", 'return options;'], { expected: 'filled.body.amountCents' }),
    holding('a text of the payload that is handed back', ['const text = JSON.stringify(payload);', "await apiCall('POST', '/api/claims', { body: text });", 'return text;'], { expected: 'filled' }),
    holding('a copy of the payload that is handed back', [SEND, 'return { ...payload };'], { expected: 'filled.amountCents' }),
    holding('a second name that is handed back', ['const body = payload;', "await apiCall('POST', '/api/claims', { body });", 'return body;'], { expected: 'filled.amountCents' }),
  ], [OVER_CAP]));

  // A caller that says nothing sends the default. Nobody would ask whether the case states that one or a document allows it.
  const taken = (args: string): Partial<ClaimParts> => ({ top: "async function addFiller({ vendor, cents = 500 }: { vendor: string; cents?: number }) {\n  await apiCall('POST', '/api/claims', { body: { vendor, amountCents: cents, category: 'meals' } });\n}", setup: `await addFiller(${args});` });
  const placed = (args: string): Partial<ClaimParts> => ({ top: "async function addFiller(month: string, chunk = 500) {\n  await apiCall('POST', '/api/claims', { body: { vendor: `Filler ${month}`, amountCents: chunk, category: 'meals' } });\n}", setup: `await addFiller(${args});` });
  const states500 = claimCaseWith({ action: 'a claim over 500 cents was taken' });
  claimsPass(judgeClaims(t, [{ what: 'a value in the place of another one, whatever the default is', from: placed("'2026-03', 400000"), to: placed("'2026-03', 40000"), notes: amount }], [OVER_CAP]));
  for (const testCase of [CLAIM_CASE, states500]) claimsFail(judgeClaims(t, [
    { what: 'the default of a part', from: taken("{ vendor: 'Filler' }"), to: taken("{ vendor: 'Filler', cents: 40000 }"), testCase },
    { what: 'the default of a part in the place of undefined', from: taken("{ vendor: 'Filler', cents: undefined }"), to: taken("{ vendor: 'Filler', cents: 40000 }"), testCase },
    { what: 'the default of an argument in the place of undefined', from: placed("'2026-03', undefined"), to: placed("'2026-03', 40000"), testCase },
    { what: 'the default of an argument behind a name', from: { ...placed("'2026-03', none"), setup: "const none = undefined;\n  await addFiller('2026-03', none);" }, to: placed("'2026-03', 40000"), testCase },
    { what: 'the default of an argument that is left out', from: placed("'2026-03'"), to: placed("'2026-03', 40000"), testCase },
    { what: 'a default instead of a value', from: placed("'2026-03', 400000"), to: placed("'2026-03', undefined"), testCase },
  ], [OVER_CAP]));
});

test('setup helper: one that checks its own answer may be called once more, and what it expects stays', (t) => {
  const SEND = "async function send(path: string, body: any, status = 201) {\n  const answer = await apiCall('POST', path, { body });\n  expect(answer.status, 'it answers').toBe(status);\n  return answer;\n}\nasync function addClaim(cents: number, status: number) { return send('/api/claims', { vendor: 'Filler', amountCents: cents, category: 'meals' }, status); }";
  const claim = (cents: number): string => `{ vendor: 'Filler', amountCents: ${cents}, category: 'meals' }`;
  const doing = (setup: string): Partial<ClaimParts> => ({ top: SEND, setup });
  claimsPass(judgeClaims(t, [
    { what: 'one call more before the old one', from: doing(`await send('/api/claims', ${claim(1)}, 201);`), to: doing(`await send('/api/claims', ${claim(2)}, 201);\n  await send('/api/claims', ${claim(1)}, 201);`) },
    { what: 'one call more through a second function', from: doing('await addClaim(1, 201);'), to: doing('await addClaim(1, 201);\n  await addClaim(2, 201);') },
  ], [OVER_CAP]));
  claimsFail(judgeClaims(t, [
    { what: 'another status', from: doing(`await send('/api/claims', ${claim(1)}, 201);`), to: doing(`await send('/api/claims', ${claim(1)}, 400);`), problem: /201 became 400/ },
    { what: 'another status two functions away', from: doing('await addClaim(1, 201);'), to: doing('await addClaim(1, 400);'), problem: /201 became 400/ },
    { what: 'a status in the place of the default', from: doing(`await send('/api/claims', ${claim(1)});`), to: doing(`await send('/api/claims', ${claim(1)}, 400);`), problem: /status gets another value from its caller/ },
  ], [OVER_CAP]));
});

test('setup payload: one error code with the name of two places does not say that the two do not go together', (t) => {
  const documented = new Set(['shipping.postalCode', 'billing.postalCode', 'amountCents', 'totalAmountCents', 'expenseDate', 'category']);
  const together = (code: string | null, message: string | null = null, details: Record<string, unknown> | null = null): string[] => {
    const read = refusedFields({ response_shape: details === null ? null : { error: { details } } as never, error_code: code, validation_fields: [{ field: null, message }] }, documented, new Set(['category']));
    return [...read.together].sort();
  };
  const both = ['billing.postalCode', 'shipping.postalCode'];
  assert.deepEqual(together('INVALID_POSTAL_CODE'), []);
  assert.deepEqual(together('POSTAL_CODE_INVALID', 'The postal code is not known.'), [], 'the code and the message say it twice');
  assert.deepEqual(together(null, 'the total amount cents are too much'), [], 'one name inside of the other');
  assert.deepEqual([...refusedFields({ response_shape: null, error_code: 'INVALID_POSTAL_CODE', validation_fields: [] }, documented, new Set()).named].sort(), both, 'both are still named');
  // Two names, or two places that the answer itself tells apart, are two.
  assert.deepEqual(together('POSTAL_CODE_AFTER_EXPENSE_DATE'), [...both, 'expenseDate'].sort());
  assert.deepEqual(together(null, null, { shipping: { postalCode: 'string' }, billing: { postalCode: 'string' } }), both);
  assert.deepEqual(together('INVALID_POSTAL_CODE', null, { shipping: { postalCode: 'string' } }), [], 'a place and its own name');
  assert.deepEqual(together('INVALID_POSTAL_CODE', null, { category: 'string' }), [...both, 'category'].sort());

  // In the guard: a good value stays, because nothing says that the other one is in its way.
  const ws = tempDir(t);
  put(ws, 'inputs/docs/API.md', `# Orders\n\n### POST /api/orders\n\n**Request body**\n\n| Field | Type | Required | Rules |\n|---|---|---|---|\n| \`shipping.postalCode\` | string | yes | 4-10 characters |\n| \`billing.postalCode\` | string | yes | 4-10 characters |\n\n**Response** \`201\`\n\n${FENCE}json\n{ "id": "o-1", "state": "open" }\n${FENCE}\n\n### POST /api/orders/:id/submit\n\n**Response** \`200\`\n\n${FENCE}json\n{ "id": "o-1" }\n${FENCE}\n`);
  const contractSlice = buildContractSlice(loadContractIndex(ws), [CLAIM_CASE], { indexAlone: true })!;
  const spec = (shipping: string): string => claimSpec().replaceAll('/api/claims', '/api/orders').replace(CLAIM, `{ shipping: { postalCode: '${shipping}' }, billing: { postalCode: '5003' } }`);
  const judged = (code: string, message: string | null = null): DraftFixVerdict => checkDraftFix({
    beforeSource: spec('4001'), afterSource: spec('5003'), testCase: CLAIM_CASE, specPath: 'e2e/web/claim-001.spec.ts', contractSlice,
    diagnosticTrace: runOf([callOf(2, 'POST /api/orders', 400, { error_code: code, response_shape: null, validation_fields: [{ field: null, message }] })]).trace,
  });
  assert.equal(judged('INVALID_POSTAL_CODE').ok, false);
  assert.match(judged('INVALID_POSTAL_CODE').problems.join('\n'), /the documents allow "4001"/);
});

test('setup payload: a helper that is given what an unknown function makes sends a body already', (t) => {
  // A new body would stand next to the one that is sent, so nobody may call it the forgotten one.
  const calling = (rest: string): Partial<ClaimParts> => ({ top: "const makeUser = (x: string) => ({ vendor: x }) as any;\nconst opaquePayload: any = makeUser('Corner cafe');", setup: `await apiCall('POST', '/api/claims'${rest});` });
  claimsPass(judgeClaims(t, [{ what: 'nothing but a token', from: calling(', { token }'), to: calling(`, { token, body: ${CLAIM} }`) }], [claimRefused(null, 'a body is missing', 'BODY_REQUIRED')]));
  claimsFail(judgeClaims(t, [
    { what: 'what a function makes', from: calling(", makeUser('x')"), to: calling(`, makeUser('x'), { body: ${CLAIM} }`) },
    { what: 'an option that nobody knows', from: calling(', { newUser: opaquePayload }'), to: calling(`, { newUser: opaquePayload, body: ${CLAIM} }`) },
  ], [claimRefused(null, 'a body is missing', 'BODY_REQUIRED')]));
});

test('classify: only the event itself can be refused in the way of its own outcome, and not over what the case states', () => {
  const verdictOf = (source: string, calls: DiagnosticCall[], over: Partial<TestCase> = {}): FailureVerdict => {
    const testCase = { ...API_CASE, ...over } as TestCase;
    const message = wrongValue('jobs-001.3.a');
    return classifyFailure({ error: [message], attempt_failed: 1, spec_source: source, test_case: testCase, contract_slice: null, diagnostic: runOf(calls), step: failedStepInfo([{ message, line: null }], source, testCase) } as FailureInput);
  };
  // The check reads the answer of the event.
  const own = swap(swap(swap(API_SPEC, 'after.body.job.state', 'finished.body.job.state'), "    await apiCall('PATCH'", "    finished = await apiCall('PATCH'"), '  await test.step(', '  let finished: any;\n  await test.step(');
  const refused = (over: Partial<DiagnosticCall> = {}): DiagnosticCall => ({ ...FINISHED, status: 403, response_shape: { error: 'string' }, ...over });
  const way = [ME_AS_READ, CREATED];

  // The event worked, and the application refuses the one who looks at its outcome: a finding and no slip of the draft.
  for (const status of [400, 403]) {
    const after = verdictOf(API_SPEC, [...way, FINISHED, { ...READ, status, response_shape: { error: 'string' } }]);
    assert.deepEqual([after.zone, after.class, after.eventRefused], ['oracle', 'app-suspect', undefined], `the read after the event answers ${status}`);
  }
  // The event is refused over the very field that the case is about, with and without a word of its value.
  for (const status of [400, 403, 422]) {
    const stated = verdictOf(own, [...way, refusing(3, 'PATCH /api/jobs/{id}', 'state', status), READ]);
    assert.deepEqual([stated.zone, stated.class, stated.eventRefused], ['oracle', 'app-suspect', undefined], `the event answers ${status} and names the state`);
  }
  const speaks = { steps: [...API_CASE.steps.slice(0, 2), { ...API_CASE.steps[2], action: 'finish the job, which makes it done' }] };
  assert.equal(verdictOf(own, [...way, refusing(3, 'PATCH /api/jobs/{id}', 'state', 400), READ], speaks).zone, 'oracle');

  // Without a word about the reason the draft may have sent it wrongly: it gets its fix, and the verdict remembers why.
  for (const status of [400, 403]) {
    const plain = verdictOf(own, [...way, refused({ status }), READ]);
    assert.deepEqual([plain.zone, plain.class, plain.eventRefused], ['reach', 'script', true], String(status));
    assert.match(plain.reason, /the check reads an answer that is a refusal: PATCH/);
  }
  // What went wrong before the event is a slip of the draft, and then the refusal of the event proves nothing.
  const broken = verdictOf(own, [ME_AS_READ, refusing(2, 'POST /api/jobs', null), refused(), READ]);
  assert.deepEqual([broken.zone, broken.eventRefused], ['reach', undefined]);
  assert.match(broken.reason, /an earlier call was refused: POST \/api\/jobs/);
});

test('classify: a 401 between the sign-ins of two people counts, and a token of a project signs nobody in', () => {
  const verdictOf = (calls: DiagnosticCall[]): string => {
    const message = wrongValue('jobs-001.3.a');
    const { zone, reason } = classifyFailure({ error: [message], attempt_failed: 1, spec_source: API_SPEC, test_case: API_CASE, contract_slice: null, diagnostic: runOf(calls.map((call, i) => ({ ...call, index: i + 1 }))), step: failedStepInfo([{ message, line: null }], API_SPEC, API_CASE) } as FailureInput);
    return `${zone}: ${reason}`;
  };
  const nobody: DiagnosticCall = { ...ME_AS_READ, status: 401, response_shape: { error: 'string' } };
  const signIn = (target = 'POST /api/auth/login'): DiagnosticCall => callOf(0, target, 200, { response_shape: { token: 'string' } });
  const rest = [ME_AS_READ, CREATED, FINISHED, READ];
  const REFUSED = /^reach: .*an earlier call was refused: GET \/api\/me/;
  assert.match(verdictOf([nobody, signIn(), signIn(), ...rest]), /^oracle/, 'before the first of two');
  assert.match(verdictOf([signIn(), nobody, signIn(), ...rest]), REFUSED, 'between the two');
  assert.match(verdictOf([nobody, signIn(), nobody, signIn(), ...rest]), REFUSED, 'before the first one and between the two');
  assert.match(verdictOf([signIn(), signIn(), nobody, ...rest]), REFUSED, 'after both');
  for (const target of ['POST /api/projects/1/tokens', 'POST /api/projects/{id}/tokens', 'POST /api/users/{id}/sessions', 'POST /api/devices/{id}/token', 'POST /api/training/sessions']) assert.match(verdictOf([nobody, signIn(target), ...rest]), REFUSED, target);
  for (const target of ['POST /api/sessions', 'POST /api/v1/session', 'POST /token', 'POST /connect/token', 'POST /oauth/token', 'POST /api/auth/tokens']) assert.match(verdictOf([nobody, signIn(target), ...rest]), /^oracle/, target);
});

test('classify: a page that asks who is signed in before anybody is, and a check that reads its value from a refusal', () => {
  const zoneOf = (source: string, calls: DiagnosticCall[], over: Partial<TestCase> = {}, message = wrongValue('jobs-001.3.a'), line: number | null = null): string => {
    const testCase = { ...API_CASE, ...over } as TestCase;
    const verdict = classifyFailure({ error: [message], attempt_failed: 1, spec_source: source, test_case: testCase, contract_slice: null, diagnostic: runOf(calls), step: failedStepInfo([{ message, line }], source, testCase) } as FailureInput);
    return `${verdict.zone}: ${verdict.reason}`;
  };
  // The page and the spec ask the same address. The page did it before the sign-in.
  const early = (over: Partial<DiagnosticCall> = {}): DiagnosticCall => ({ ...ME_AS_READ, index: 1, status: 401, response_shape: { error: 'string' }, ...over });
  const signIn = (target: string, status = 200, index = 2): DiagnosticCall => callOf(index, target, status, { response_shape: { token: 'string' } });
  const rest = [ME_AS_READ, CREATED, FINISHED, READ].map((call, i) => ({ ...call, index: i + 3 }));
  for (const target of ['POST /api/auth/login', 'POST /api/session', 'POST /oauth/token', 'POST /sign-in']) assert.match(zoneOf(API_SPEC, [early(), signIn(target), ...rest]), /^oracle/, target);
  for (const [what, calls] of [
    ['nobody signs in', [early(), ...rest]],
    ['the sign-in is refused', [early(), signIn('POST /api/auth/login', 401), ...rest]],
    ['another call works', [early(), signIn('POST /api/visits'), ...rest]],
    ['somebody signs out', [early(), signIn('POST /api/auth/logout'), ...rest]],
    ['the sign-in came first', [signIn('POST /api/auth/login', 200, 1), early({ index: 2 }), ...rest]],
    ['a missing right', [early({ status: 403 }), signIn('POST /api/auth/login'), ...rest]],
  ] as Array<[string, DiagnosticCall[]]>) assert.match(zoneOf(API_SPEC, calls), /^reach: .*an earlier call was refused: GET \/api\/me/, what);
  // Only a read: something that was to be changed without a sign-in did not happen.
  assert.match(zoneOf(API_SPEC, [ME_AS_READ, { ...CREATED, status: 401 }, signIn('POST /api/auth/login', 200, 3), { ...FINISHED, index: 4 }, { ...READ, index: 5 }]), /^reach: .*an earlier call was refused: POST \/api\/jobs/);

  // The outcome is read from the answer of the event: under a name that gets its value inside of the step, handed out by the step or by a function, or directly.
  const read = swap(API_SPEC, 'after.body.job.state', 'finished.body.job.state');
  const named = swap(swap(read, "    await apiCall('PATCH'", "    finished = await apiCall('PATCH'"), '  await test.step(', '  let finished: any;\n  await test.step(');
  const handedOut = swap(swap(read, "    await apiCall('PATCH'", "    return apiCall('PATCH'"), '  await test.step(', '  const finished = await test.step(');
  const byFunction = swap(swap(swap(read, "    await apiCall('PATCH', address, { state: 'done' });", '    finished = await finish(address);'), '  await test.step(', '  let finished: any;\n  await test.step('), "test('jobs-001'", "const finish = async (at: string) => apiCall('PATCH', `/api/jobs/${at}`, { state: 'done' });\ntest('jobs-001'");
  const direct = (place: string): string => swap(API_SPEC, "expect(after.body.job.state, 'jobs-001.3.a')", `expect((await apiCall('PATCH', address, { state: 'done' })).${place}, 'jobs-001.3.a')`).replace("    await apiCall('PATCH', address, { state: 'done' });\n", '');
  const refused = (status: number): DiagnosticCall[] => [ME_AS_READ, CREATED, { ...FINISHED, status, response_shape: { error: 'string' } }, READ];
  for (const source of [named, handedOut, byFunction, direct('body.job.state')]) for (const status of [400, 403]) {
    assert.match(zoneOf(source, refused(status)), new RegExp(`^reach: .*the check reads an answer that is a refusal: PATCH \\S+ answered with status ${status}`), String(status));
  }
  for (const source of [named, handedOut, byFunction]) {
    assert.match(zoneOf(source, [ME_AS_READ, CREATED, FINISHED, READ]), /^oracle/, 'the event worked');
    // A refusal has no job, so most checks of it end with an error that names no item, only the line.
    assert.match(zoneOf(source, refused(403), {}, "TypeError: Cannot read properties of undefined (reading 'state')", lineOf(source, "'jobs-001.3.a'")), /^reach: .*the check reads an answer that is a refusal: PATCH/);
  }
  // A step with two answers may hand out, and a name may hold, either of them.
  assert.match(zoneOf(swap(handedOut, "{ state: 'done' });\n  });", "{ state: 'done' });\n    return apiCall('GET', address);\n  });").replace('    return apiCall(', '    if (address) return apiCall('), refused(403)), /^oracle/);
  assert.match(zoneOf(swap(named, '  const after = ', "  finished = await apiCall('GET', address);\n  const after = "), refused(403)), /^oracle/);
  for (const [what, source, calls, over] of [
    ['another answer', API_SPEC, refused(403), {}],
    ['its status', direct('status'), refused(403), {}],
    ['the error in it', direct('body.error.code'), refused(403), {}],
    ['a missing record', direct('body.job.state'), refused(404), {}],
    ['a wrong state', direct('body.job.state'), refused(409), {}],
    ['a call that worked', direct('body.job.state'), [ME_AS_READ, CREATED, FINISHED, READ], {}],
    ['a case about the refusal', direct('body.job.state'), refused(403), { steps: [...API_CASE.steps.slice(0, 2), { ...API_CASE.steps[2], expected: 'a visitor gets 403' }] }],
    ['a case about a refusal without a status', direct('body.job.state'), refused(403), { steps: [...API_CASE.steps.slice(0, 2), { ...API_CASE.steps[2], is_refusal: true }] }],
  ] as Array<[string, string, DiagnosticCall[], Partial<TestCase>]>) assert.match(zoneOf(source, calls, over), /^oracle/, what);
  // Of two answers to one address the check reads its own.
  const twice = direct('body.job.state').replace('  const after = ', "  await apiCall('PATCH', address, { state: 'open' });\n  const after = ");
  const second = { ...FINISHED, index: 5, status: 403 };
  assert.match(zoneOf(twice, [ME_AS_READ, CREATED, FINISHED, READ, second]), /^reach: .*the check reads an answer that is a refusal: PATCH/, 'the first call worked, and the check reads the second one');
  assert.match(zoneOf(twice, [ME_AS_READ, CREATED, FINISHED, READ, { ...FINISHED, index: 5 }, { ...second, index: 6 }]), /^oracle/, 'nobody can tell which of three answers it reads');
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

/** An attempt that ends with an error. Without more it had one turn and called no tool. */
type Broken = { error: string; turns?: number; toolTrace?: AdapterResult['toolTrace'] };
type Rig = {
  ws: string;
  control: string;
  area: AreaCasesOutput;
  answers: { author?: (testCase: TestCase) => string; fix?: (testCase: TestCase, req: JobRequest) => object };
  /** The error an attempt ends with instead of an answer. */
  errorOf: (req: JobRequest) => string | Broken | undefined | Promise<string | Broken | undefined>;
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
      zeroTurnBackoffMs: 0,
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
    const broken = await self.errorOf(req);
    const { error, turns = 1, toolTrace = [] }: Partial<Broken> = typeof broken === 'string' ? { error: broken } : broken ?? {};
    const parsed = error === undefined ? answer(req) : undefined;
    fs.rmSync(path.join(ws, req.outputPath), { force: true });
    const rest = { usage: { ...EMPTY_USAGE('fake'), inputTokens: 100, turns }, toolTrace, denials: [], provider: req.provider, model: req.model };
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
    if (!isScoped(source) && !source.includes("getByRole('region')")) return failedWith(caseId, TWO_BUTTONS);
    if (caseId === 'jobs-002' && isScoped(source)) return failedWith(caseId, noControl('New job'));
    return caseId === 'jobs-003' ? failedWith(caseId, wrongText(caseId)) : passed(caseId);
  };
  r.answers.fix = (testCase) => ({ result: 'patched', spec_source: webSpec(testCase, { scope: testCase.id === 'jobs-002' ? ".getByRole('region')" : ".getByRole('main')" }) });
  assert.equal((await r.run()).status, 'completed');
  assert.deepEqual(r.fixes().map((req) => req.jobId.split(':')[2]), ['jobs-001', 'jobs-002'], 'the one that was not helped gets a fix of its own');
  assert.deepEqual(statusesOf(r), ['verified-shared', 'verified-shared', 'failed', 'verified-shared']);
  assert.equal(r.read(r.specPath('jobs-003')), webSpec(r.area.cases[2]), 'a fix that nobody accepted does not stay');
  assert.match(r.entry('jobs-003').evidence_refs.join('\n'), /finding of the draft fix, which no check confirms: with a fixed draft the run failed in the application/);
});

test('engine: a cluster that nobody can repair costs every draft its own fix, and the finding is recorded', async (t) => {
  const r = rig(t, fourCases());
  r.world = (caseId) => failedWith(caseId, TWO_BUTTONS);
  r.answers.fix = (testCase) => ({ result: 'patched', spec_source: webSpec(testCase, { scope: ".getByRole('main')" }) });
  assert.equal((await r.run()).status, 'completed');
  const asked = [...new Set(r.fixes().map((req) => req.jobId.split(':')[2]))];
  assert.deepEqual(asked.slice(0, 2), ['jobs-001', 'jobs-002'], 'two leads, one after the other');
  assert.deepEqual(asked.toSorted(), ['jobs-001', 'jobs-002', 'jobs-003', 'jobs-004'], 'what they could not do says nothing about the others');
  assert.deepEqual(statusesOf(r), Array(4).fill('unverified'));
  assert.match(r.entry('jobs-004').unverified_reason!, /no accepted run after \d round\(s\) of the draft fix/);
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

test('engine: a refused event that no fix gets past stays a failure for triage, with the draft of its author', async (t) => {
  const answerCase = caseOf('jobs-001', { type: 'api', steps: [step('check', 'create the job "Boiler repair" and look at the answer', [item('jobs-001.1.a', 'expectation', 'the answer shows the new job', { expected_value: 'Boiler repair' })])] });
  const spec = (testCase: TestCase, setup = ''): string => [
    ...headOf(testCase), "import { apiCall } from './support.ts';", `test('${testCase.id}', async () => {`, ...(setup ? [`  ${setup}`] : []),
    "  const made = await apiCall('POST', '/api/jobs', { title: 'Boiler repair' });", `  expect(made.body.title, '${testCase.id}.1.a').toBe('Boiler repair');`, '});', '',
  ].join('\n');
  const refusal = (index: number): DiagnosticCall => callOf(index, 'POST /api/jobs', 403, { response_shape: { error: 'string' } });
  const made = (over: { rounds?: number; fixed?: boolean; before?: DiagnosticCall[] } = {}): Rig => {
    const r = rig(t, [answerCase], over.rounds === undefined ? {} : { automation: { max_draft_fix_rounds: over.rounds } });
    r.answers.author = (testCase) => spec(testCase);
    r.world = (caseId, source) => (over.fixed && source.includes('/api/health-') ? passed(caseId) : failedWith(caseId, `Error: ${caseId}.1.a\n\nexpect(received).toBe(expected) // Object.is equality\n\nExpected: "Boiler repair"\nReceived: undefined`));
    r.recorder = async () => runOf([...(over.before ?? []), refusal((over.before ?? []).length + 1)]);
    let round = 0;
    r.answers.fix = (testCase) => ({ result: 'patched', spec_source: spec(testCase, `await apiCall('GET', '/api/health-${(round += 1)}');`) });
    return r;
  };
  const REFUSED = /the application refused the event of the case, and no fix got past that/;
  /** The case is a failed one for whoever comes next, and its spec is the one the author wrote. */
  const isLeftToTriage = (r: Rig, outcome: EngineOutcome, rounds: number, what: string): void => {
    const entry = r.entry('jobs-001');
    assert.deepEqual([entry.status, entry.accepted_once, entry.unverified_reason ?? null, r.fixes().length], ['failed', false, null, rounds], what);
    assert.equal(r.read(r.specPath('jobs-001')), spec(r.area.cases[0]), `${what}: the draft of the author is back`);
    assert.match(entry.evidence_refs.join('\n'), REFUSED, what);
    assert.notEqual(r.manifest('api').specs.find((one) => one.case_id === 'jobs-001')!.state, 'unverified', what);
    const { executionSummary } = outcome.state;
    if (executionSummary) assert.deepEqual([executionSummary.failingCases, executionSummary.unverifiedCases ?? []], [['jobs-001'], []], what);
  };

  const spent = made();
  isLeftToTriage(spent, await spent.run({ toStage: undefined }), 2, 'both rounds fail');
  assert.ok(spent.calls.some((req) => req.role.id === 'triage-drafter'), 'triage is asked about it');
  assert.equal(fs.existsSync(path.join(spent.ws, NOT_REACHED_FILE)), false, 'the case ran, so no list says that it did not');

  const off = made({ rounds: 0 });
  isLeftToTriage(off, await off.run(), 0, 'the draft fix is turned off');

  const refusing2 = made();
  refusing2.answers.fix = (testCase) => ({ result: 'patched', spec_source: spec(testCase).replace("toBe('Boiler repair')", "toBe('x')") });
  isLeftToTriage(refusing2, await refusing2.run(), 2, 'the guard refuses every fix');

  // A fix that passes and whose check comes to no result says nothing about the refusal.
  const unproven = made({ fixed: true });
  const world = unproven.world;
  unproven.world = (caseId, source, nth) => {
    if (source.includes('/api/health-')) fs.appendFileSync(path.join(unproven.ws, unproven.specPath(caseId)), '// changed by somebody else\n');
    return world(caseId, source, nth);
  };
  isLeftToTriage(unproven, await unproven.run(), 1, 'a fix that proves nothing');
  const proven = made({ fixed: true });
  await proven.run();
  assert.deepEqual([proven.entry('jobs-001').status, proven.fixes().length], ['verified-shared', 1], 'a real repair is still taken');

  // Something before the event was refused, too. Then the event proves nothing, and the case has no result.
  const dirty = made({ before: [callOf(1, 'POST /api/sites', 403, { response_shape: { error: 'string' } })] });
  await dirty.run();
  assert.deepEqual([dirty.entry('jobs-001').status, dirty.fixes().length], ['unverified', 2]);
  assert.match(dirty.entry('jobs-001').unverified_reason!, /no accepted run after 2 round\(s\) of the draft fix/);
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

// ---------------------------------------------------------------- a provider that stalls

const STALLED: Broken = { error: 'opencode call timed out (no output for 300s)', turns: 0 };
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const LOWERED = 'adaptive concurrency lowered from 3 to 1 after zero-turn upstream timeout';
const stageWarnings = (r: Rig, kind: 'api' | 'web'): string[] => loadRunState(r.control).jobs[`automation-${kind}:jobs`]?.gateWarnings ?? [];

test('zero-turn timeout: only an attempt whose time was up before any turn and any tool call is one', () => {
  const result = (over: { status?: string; error?: string; turns?: number; tools?: number }): boolean => isZeroTurnTimeout({
    status: over.status ?? 'error', error: over.error ?? STALLED.error, usage: { ...EMPTY_USAGE('fake'), turns: over.turns ?? 0 }, toolTrace: Array.from({ length: over.tools ?? 0 }, () => ({ tool: 'write', input: '{}' })),
  });
  for (const error of ['opencode call timed out', 'opencode call timed out (no output for 300s)', 'native provider call timed out after 300000ms', 'HTTP request Timed Out after 5ms']) assert.equal(result({ error }), true, error);
  assert.equal(result({ status: 'timeout', error: '' }), true);
  for (const [what, over] of Object.entries({
    'a turn': { turns: 1 }, 'a tool call': { tools: 1 }, 'both': { turns: 3, tools: 9 }, 'a turn before a status of its own': { status: 'timeout', turns: 1 }, 'another error': { error: 'the model service closed the connection' },
    'an empty answer': { error: 'empty output' }, 'a good answer that speaks of it': { status: 'ok' }, 'a rate limit': { status: 'rate_limited' },
  })) assert.equal(result(over), false, what);
});

test('call gate: a stalled provider lowers how many calls run at a time, and four calls in a row that come back in time raise it by one', async () => {
  const gate = new CallGate(3);
  const said: string[] = [];
  const open: Array<(healthy: boolean) => void> = [];
  const results = Array.from({ length: 40 }, () => gate.run(() => new Promise<boolean>((resolve) => { open.push(resolve); }), () => false, (healthy) => healthy));
  /** Ends the oldest call that runs, and says how many run once everybody who may start has started. */
  const end = async (healthy: boolean): Promise<number> => {
    open.shift()!(healthy);
    await pause(0);
    return open.length;
  };
  await pause(0);
  assert.deepEqual([open.length, gate.limit], [3, 3]);
  assert.equal(await end(true), 3, 'without a stall there are always three');

  gate.throttle((message) => said.push(message));
  assert.deepEqual([gate.limit, said], [1, [LOWERED]]);
  assert.deepEqual([await end(false), await end(false), await end(false)], [2, 1, 1], 'the calls that run go on, and the next one starts when they are done');
  gate.throttle((message) => said.push(message));
  assert.deepEqual([gate.limit, said.length], [1, 1], 'one call at a time is the least, and nothing changed');

  assert.deepEqual([await end(true), await end(true), await end(true), gate.limit], [1, 1, 1, 1]);
  assert.deepEqual([await end(true), gate.limit], [2, 2]);
  assert.deepEqual([await end(true), await end(true), await end(true), await end(true), gate.limit], [2, 2, 2, 3, 3]);
  for (let i = 0; i < 6; i += 1) assert.equal(await end(true), 3, 'never more than the run asked for');

  // A call that ran out of time breaks the row.
  gate.throttle();
  assert.deepEqual([await end(true), await end(true)], [2, 1]);
  for (const healthy of [true, false, true, true, true]) assert.equal(await end(healthy), 1);
  assert.deepEqual([await end(true), gate.limit], [2, 2]);

  gate.stop();
  while (open.length > 0) await end(true);
  assert.ok((await Promise.all(results)).includes(null), 'who still waited at the stop never starts');

  // Who comes only after the stall waits like everybody else, also when nobody waited before.
  const late = new CallGate(3);
  const order: string[] = [];
  let finish = (): void => {};
  const running = late.run(() => new Promise<void>((resolve) => { finish = resolve; }), () => false);
  late.throttle();
  const newcomer = late.run(async () => void order.push('newcomer'), () => false);
  await pause(0);
  assert.deepEqual(order, []);
  finish();
  await Promise.all([running, newcomer]);
  assert.deepEqual(order, ['newcomer']);
  const wide = new CallGate(8);
  const steps = [1, 2, 3, 4].map(() => (wide.throttle(), wide.limit));
  assert.deepEqual([steps, new CallGate(0).limit], [[4, 2, 1, 1], 1]);
});

test('engine: a packet whose model stalls before its first turn lowers the concurrency before its own retry, and healthy calls raise it again', async (t) => {
  const r = rig(t, Array.from({ length: 6 }, (_, n) => caseOf(`jobs-00${n + 1}`)), { automation: { max_cases_per_packet: 1 } });
  let running = 0;
  /** How many calls ran when the author of a case was asked, itself included. */
  const met: Array<[string, number]> = [];
  let upFront: string | undefined;
  r.errorOf = async (req) => {
    if (!r.authors().includes(req)) return undefined;
    if (met.length === 0) upFront = loadRunState(r.control).stage5Capacity;
    met.push([req.jobId.split('web-').at(-1)!, running += 1]);
    await pause(5);
    running -= 1;
    return met.length <= 3 && req.jobId.endsWith('jobs-001') && req.attempt === 1 ? STALLED : undefined;
  };
  const outcome = await r.run({ concurrency: 3 });
  assert.equal(outcome.status, 'completed', outcome.message);
  assert.deepEqual(statusesOf(r), Array(6).fill('verified-shared'));
  assert.deepEqual(met.slice(0, 3), [['jobs-001', 1], ['jobs-002', 2], ['jobs-003', 3]]);
  assert.ok(met.slice(3, 6).every(([, atOnce]) => atOnce === 1), `after a stall, retries and queued packets run one at a time: ${JSON.stringify(met)}`);
  assert.equal(met.at(-1)?.[1], 2, `after four good calls two run side by side: ${JSON.stringify(met)}`);

  // The limits stand on state.stage5Capacity before the first call and never inflate gateWarnings.
  const capacity = 'capacity: context window 128000 tokens, first turn at most 32000; at most 1 api or 1 web case(s) per packet; 3 model call(s) at a time at the start; time limit 600 s per packet call and 300 s per draft fix call';
  assert.equal(upFront, capacity);
  assert.deepEqual(stageWarnings(r, 'web').filter((line) => /^capacity|concurrency/.test(line)), [LOWERED]);
});

test('engine: three simultaneous zero-turn stalls serialize their retries one at a time through CallGate', async (t) => {
  const r = rig(t, Array.from({ length: 3 }, (_, n) => caseOf(`jobs-00${n + 1}`)), { automation: { max_cases_per_packet: 1 } });
  let activeRetries = 0;
  let maxSimultaneousRetries = 0;
  let stalledAll = 0;
  let releaseBurst!: () => void;
  const burstDone = new Promise<void>((resolve) => { releaseBurst = resolve; });
  r.errorOf = async (req) => {
    if (!r.authors().includes(req)) return undefined;
    if (req.attempt === 1) {
      stalledAll += 1;
      if (stalledAll === 3) releaseBurst();
      await burstDone;
      return STALLED;
    }
    activeRetries += 1;
    maxSimultaneousRetries = Math.max(maxSimultaneousRetries, activeRetries);
    await pause(15);
    activeRetries -= 1;
    return undefined;
  };
  const outcome = await r.run({ concurrency: 3, zeroTurnBackoffMs: 20 });
  assert.equal(outcome.status, 'completed', outcome.message);
  assert.deepEqual(statusesOf(r), Array(3).fill('verified-shared'));
  assert.equal(maxSimultaneousRetries, 1, 'all 3 stalled calls must release their slots and retry one at a time');
  assert.equal(r.authors().filter((req) => req.attempt === 2).every((req) => !/Refused by the checks/.test(req.prompt)), true, 'stalled packet retries keep a clean prompt');
});

test('engine: the capacity of a run is told once on state.stage5Capacity without inflating gateWarnings', async (t) => {
  const r = rig(t, [caseOf('jobs-001'), setupCase('jobs-002')], { automation: { context_window_tokens: 64_000 } });
  r.answers.author = (testCase) => (testCase.type === 'api' ? setupSpec(testCase) : webSpec(testCase));
  const manifest = loadRolesManifest();
  manifest.roles['automation-web'].timeout_seconds = 240;
  assert.equal((await r.run({ manifest })).status, 'completed');
  assert.equal(loadRunState(r.control).stage5Capacity, 'capacity: context window 64000 tokens, first turn at most 16000; at most 5 api or 3 web case(s) per packet; 1 model call(s) at a time at the start; time limit 600 s (api) or 240 s (web) per packet call and 300 s (api) or 240 s (web) per draft fix call');
  assert.deepEqual([...stageWarnings(r, 'api'), ...stageWarnings(r, 'web')].filter((line) => line.startsWith('capacity: ')), []);
  const before = loadRunState(r.control).stage5Capacity;
  await r.run({ manifest, concurrency: 2 });
  assert.equal(loadRunState(r.control).stage5Capacity, before, 'a finished area makes no call, so it says nothing new');
});

test('engine: a fix whose model stalls before its first turn is asked once more within its round, and no other timeout is', async (t) => {
  const callsPerRound = (r: Rig): number[] => [...Map.groupBy(r.fixes(), ({ jobId }) => jobId).values()].map((calls) => calls.length);
  const goodFix = (r: Rig): void => void (r.answers.fix = () => ({ result: 'patched', spec_source: spendSpec() }));

  const once = spendRig(t);
  goodFix(once);
  let atRest: { status: string; attempts: number; emptyAttempts?: number } | undefined;
  const askedAt: number[] = [];
  once.errorOf = (req) => {
    if (!once.fixes().includes(req)) return undefined;
    askedAt.push(performance.now());
    if (once.fixes().length > 1) return undefined;
    setTimeout(() => { atRest = loadRunState(once.control).jobs[req.jobId]; }, 60);
    return STALLED;
  };
  assert.equal((await once.run({ ...noticesTheEvent(once), concurrency: 3, zeroTurnBackoffMs: 150 })).status, 'completed');
  assert.deepEqual(callsPerRound(once), [2]);
  assert.deepEqual([once.entry('spend-001').status, once.entry('spend-001').draft_fix_rounds], ['verified-shared', 1], 'it costs no round');
  assert.ok(askedAt[1] - askedAt[0] >= 140, `it waited ${askedAt[1] - askedAt[0]} ms`);
  assert.deepEqual([atRest?.status, atRest?.attempts, atRest?.emptyAttempts], ['pending', 1, 1], 'a run that is killed while it waits has one more call and not two');
  assert.deepEqual((atRest as { gateErrors?: string[] } | undefined)?.gateErrors, [], 'crash/resume during backoff must not leak the timeout error into attempt 2');
  assert.equal(once.fixes()[1].prompt, once.fixes()[0].prompt, 'nobody read the question, so nothing about it was refused');
  assert.deepEqual(stageWarnings(once, 'api').filter((line) => /concurrency/.test(line)), [LOWERED]);

  // One more time and no more, also when the first of the two calls failed in the other way.
  const silent: Array<[string, (nth: number) => string | Broken]> = [['stalls', () => STALLED], ['an empty answer, then a stall', (nth) => (nth === 1 ? 'empty output' : STALLED)], ['a stall, then an empty answer', (nth) => (nth === 1 ? STALLED : 'empty output')]];
  for (const [what, errorOf] of silent) {
    const r = spendRig(t);
    r.errorOf = (req) => (r.fixes().includes(req) ? errorOf(req.attempt) : undefined);
    await r.run(noticesTheEvent(r));
    assert.ok(r.fixes().length > 0 && callsPerRound(r).every((calls) => calls === 2), `${what}: ${callsPerRound(r)}`);
    assert.equal(r.entry('spend-001').status, 'unverified');
    const said = what.endsWith('an empty answer') ? /after 2 attempt\(s\): empty output/ : /after 2 attempt\(s\): opencode call timed out \(no output for 300s\)/;
    assert.match(r.entry('spend-001').unverified_reason!, said, 'the last failure is the reason');
  }

  // A model that worked and lost its way would only do so again.
  for (const [what, broken] of Object.entries({
    'after a turn': { ...STALLED, turns: 1 }, 'after many turns': { ...STALLED, turns: 9, toolTrace: [{ tool: 'read', input: '{}' }] }, 'in its first turn, after a tool call': { ...STALLED, toolTrace: [{ tool: 'read', input: '{}' }] },
    'another error before the first turn': { error: 'the model service closed the connection', turns: 0 },
  } satisfies Record<string, Broken>)) {
    const r = spendRig(t);
    r.errorOf = (req) => (r.fixes().includes(req) ? broken : undefined);
    await r.run({ ...noticesTheEvent(r), concurrency: 3 });
    assert.ok(r.fixes().length > 0 && callsPerRound(r).every((calls) => calls === 1), `${what}: ${callsPerRound(r)}`);
    assert.equal(stageWarnings(r, 'api').some((line) => /concurrency/.test(line)), false, what);
  }
});

test('author prompt: a relative date is computed when the test runs, on both surfaces and inside the first turn of a small window', () => {
  const profile = profileOf();
  const rule = /When a case tests a relative date \(today, tomorrow or another future date, N days ago\) and not a fixed historical one, compute it at run time from the current UTC date, for example `new Date\(Date\.now\(\) \+ 86_400_000\)\.toISOString\(\)\.slice\(0, 10\)`, unless the case explicitly requires an exact literal date string\./;
  for (const [kind, cases] of [['api', Array.from({ length: 5 }, (_, n) => setupCase(`jobs-00${n + 1}`))], ['web', fourCases()]] as const) {
    const role = { id: `automation-${kind}`, purpose: 'Write the spec.' };
    const { packets } = planAreaPackets({ area: { area: 'jobs', rules: [], cases, clarifications: [] } as unknown as AreaCasesOutput, kind, profile, contextWindowTokens: 32_000, grounding: [] });
    assert.equal(packets.flatMap((packet) => packet.cases).length, cases.length);
    for (const packet of packets) {
      const prompt = buildPacketAuthorPrompt({ role, packet, profile, atlas: null, helpers: null, outputPath: 'work/x.json' });
      assert.match(prompt, rule, kind);
      assert.ok(estimateTokens(prompt) <= 32_000 * TURN1_WINDOW_SHARE, `${kind}: ${estimateTokens(prompt)}`);
      assert.equal(packet.budget.overhead_tokens, packetPromptOverheadTokens(kind, profile), 'the plan sets the room for it aside');
    }
  }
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
