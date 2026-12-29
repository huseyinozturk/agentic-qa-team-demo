// Package 3 of docs/adr/stage5-95pct-visibility-and-stage7-sharding.md: which failures
// may open a draft fix, what such a fix may change, and what becomes of drafts that
// fail together. `$0`: every model is a function of this file. The browser of the tests
// that read real errors is real, and every application here is invented.
//
// The tests of Gate 0 carry their ids, G0-P3-01 to G0-P3-36.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import YAML from 'yaml';
import { expect as playwrightExpect } from '@playwright/test';
import { chromium, type Browser, type Page } from 'playwright';
import { EMPTY_USAGE, FakeAdapter, type AdapterResult, type JobRequest } from '../adapters/index.ts';
import { lintSpecFile } from '../broker/tools.ts';
import type { CloserLook } from '../broker/page-probes.ts';
import { failureAriaExcerpt, fixAriaExcerpt, MAX_ARIA_EXCERPT_CHARS, MAX_FIX_ARIA_EXCERPT_CHARS } from '../orchestrator/aria-excerpt.ts';
import { runPipeline, type EngineOptions, type EngineOutcome } from '../orchestrator/engine.ts';
import { PLAYWRIGHT_LOCATOR_METHODS, PLAYWRIGHT_MATCHERS } from '../orchestrator/mapping-ast.ts';
import { initProjectWorkspace } from '../orchestrator/project-init.ts';
import { runProjectSpecs } from '../orchestrator/project-runner.ts';
import type { RunRecord } from '../orchestrator/runner.ts';
import { loadRunState } from '../orchestrator/state.ts';
import type { ActionRepair } from '../orchestrator/stage5/action-repair.ts';
import { buildAtlas, type AtlasPage } from '../orchestrator/stage5/atlas.ts';
import { classifyFailure, detectFailureClusters, mayFix, type ClusterContext, type FailedSpec, type FailureInput, type FailureVerdict } from '../orchestrator/stage5/classify.ts';
import type { DiagnosticCall, DiagnosticRun } from '../orchestrator/stage5/diagnostic-recorder.ts';
import { checkDraftFix, type DraftFixInput, type DraftFixVerdict } from '../orchestrator/stage5/draft-guard.ts';
import { loadDraft, saveDraft } from '../orchestrator/stage5/drafts.ts';
import { ledgerEntry, loadLedger, type LedgerEntry } from '../orchestrator/stage5/ledger.ts';
import { viewsOfCase, visibleTwinScopes, type PageFacts } from '../orchestrator/stage5/page-facts.ts';
import { pinnedSpecPaths } from '../orchestrator/stage5/plan.ts';
import { buildDraftFixPrompt, MAX_DRAFT_FIX_PROMPT_BYTES, repairLine } from '../orchestrator/stage5/prompts.ts';
import { byteLength } from '../orchestrator/stage5/shared.ts';
import { failedStepInfo, staticFindings, type DiagnosticRunner } from '../orchestrator/stage5/verify.ts';
import { validateTargetProfile, type TargetProfile } from '../profile.ts';
import type { AreaCasesOutput, AutomationAreaOutput, CaseCheckItem, CaseStep, TestCase } from '../schemas.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

type Cleanup = { after: (fn: () => void | Promise<void>) => void };
function tempDir(t: Cleanup): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'package3-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function put(root: string, relative: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
  fs.writeFileSync(path.join(root, relative), text);
}
/** Replaces the one place that says `from`. A fixture that no longer has it is an error of this file. */
function swap(source: string, from: string, to: string): string {
  assert.equal(source.split(from).length, 2, `the fixture says it once: ${from}`);
  return source.replace(from, () => to);
}

// ---------------------------------------------------------------- an invented field service

const rawProfile = (): Record<string, any> => ({
  version: 1,
  project: 'field-service',
  sources: { docs: [{ path: 'docs/PRD.md', prefix: 'PRD', kind: 'prd' }], intake_mode: 'free-text', hierarchy: ['PRD'] },
  surfaces: { api: { base_url: 'http://127.0.0.1:4010', enabled: true, health_path: '/health' }, web: { base_url: 'http://127.0.0.1:4010', enabled: true } },
  target: { allow_hosts: ['127.0.0.1'], environment: 'test', routes: ['/jobs', '/invoices'] },
  actors: { visitor: { role: 'anonymous' } },
  domain: { money_minor_units: 2, timezone: 'UTC', state_sets: { job: ['open', 'done'] } },
  locators: { strategy: 'semantic-first', testids: 'all', forbid: ['css', 'xpath'] },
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
function profileOf(change: (raw: Record<string, any>) => void = () => {}): TargetProfile {
  const raw = rawProfile();
  change(raw);
  const result = validateTargetProfile(raw);
  if ('errors' in result) throw new Error(result.errors.join('\n'));
  return result.profile;
}

const SUPPORT = `import type { Page } from '@playwright/test';
export async function apiCall(method: string, route: string, body?: unknown): Promise<{ status: number; body: any }> {
  const answer = await fetch(route, { method, body: JSON.stringify(body) });
  return { status: answer.status, body: await answer.json() };
}
export async function open(page: Page, route: string): Promise<void> {
  await page.goto(route);
}
`;

const item = (id: string, text: string, over: Partial<CaseCheckItem> = {}): CaseCheckItem => ({ id, kind: 'expectation', text, source: 'PRD P1', ...over }) as CaseCheckItem;
type CaseOptions = Partial<TestCase> & { step?: Partial<CaseStep> };
function caseOf(id: string, { step, ...rest }: CaseOptions = {}): TestCase {
  return {
    id, title: `Case ${id}`, type: 'regression', suite: 'regression', group: 'G1', tickets: [], status: 'ready', covers_rules: ['R1'], can_fail_rationale: 'The list stays empty when the rule is broken.',
    steps: [{ kind: 'check', action: 'open /jobs and press the button "New job"', expected: 'the list shows the job', sources: ['PRD P1'], route: '/jobs', items: [item(`${id}.1.a`, 'the list shows the job')], ...step }],
    ...rest,
  } as TestCase;
}

/** The pages of a case as the atlas really records them, from the aria trees that a capture gives. */
async function atlasPages(t: Cleanup, page: AtlasPage, route = '/jobs'): Promise<PageFacts[]> {
  const { states } = await buildAtlas({ profile: profileOf(), profileSha256: 'a'.repeat(64), appBuildSha256: null, controlDir: tempDir(t), pairs: [{ actor: null, route }], capture: async (pair) => (pair.route === route ? page : { snapshot: '- heading "404 Not Found" [level=1]', status: 404 }) });
  return states.filter((state) => state.route === route);
}

const NAVIGATION_AND_MAIN = '- navigation "Site":\n  - button "New job"\n- main:\n  - heading "Jobs" [level=1]\n';
const ONLY_IN_MAIN = '- main:\n  - heading "Jobs" [level=1]\n  - button "New job"\n';
const LOOK: Partial<CloserLook> = { testid_elements: [], controls_meta: [], overlays: [] };
/** On a desktop the button stands in the navigation, on a phone in the main part. */
const TWIN_PAGE: AtlasPage = { snapshot: NAVIGATION_AND_MAIN, look: { ...LOOK, mobile_snapshot: ONLY_IN_MAIN } };
const PLAIN_PAGE: AtlasPage = { snapshot: ONLY_IN_MAIN, look: { ...LOOK, mobile_snapshot: ONLY_IN_MAIN } };

/** An action of the pinned Playwright that found its element and could not operate it. */
const stuck = (says: string, { locator = "getByRole('button', { name: 'New job' })", method = 'click' } = {}): string => [
  `TimeoutError: locator.${method}: Timeout 5000ms exceeded.`, 'Call log:', `  - waiting for ${locator}`, '    - locator resolved to <button type="button">…</button>', `  - attempting ${method} action`,
  '    2 × waiting for element to be visible, enabled and stable', `      - ${says}`, '    - retrying click action', '    - waiting 20ms', '',
].join('\n');
const notFound = (name: string): string => `TimeoutError: locator.click: Timeout 5000ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: '${name}' })\n`;
/** After the first check of an outcome, where an action that did not work is a question for triage. */
const AFTER_ANCHOR: FailureInput['step'] = { phase: 'oracle', itemId: null, itemKind: null, line: 9 };
const verdictOf = (error: FailureInput['error'], more: Partial<FailureInput> = {}): FailureVerdict => classifyFailure({ error, step: AFTER_ANCHOR, ...more });

// ================================================================ EXP-P3-01 matchers and methods that do not exist

/** The members that an interface of a type file declares itself. */
function membersOf(file: string, wanted: readonly string[]): Set<string> {
  const sf = ts.createSourceFile(file, fs.readFileSync(path.join(ROOT, 'node_modules', file), 'utf8'), ts.ScriptTarget.Latest, true);
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node) && wanted.includes(node.name.text)) for (const { name } of node.members) if (name && ts.isIdentifier(name)) names.add(name.text);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return names;
}

test('EXP-P3-01: the two lists are those of the installed Playwright, by its types and by what it really runs', () => {
  const matchers = [...membersOf('playwright/types/test.d.ts', ['GenericAssertions', 'LocatorAssertions', 'PageAssertions', 'APIResponseAssertions', 'SnapshotAssertions'])].filter((name) => name.startsWith('to'));
  assert.ok(matchers.length > 50, `${matchers.length} matchers were read`);
  // `toPass` belongs to an expect of a function and stands in no interface of its own.
  assert.match(fs.readFileSync(path.join(ROOT, 'node_modules/playwright/types/test.d.ts'), 'utf8'), /^\s*toPass\(/m);
  assert.deepEqual([...PLAYWRIGHT_MATCHERS].sort(), [...matchers, 'toPass'].sort());
  const methods = [...membersOf('playwright-core/types/types.d.ts', ['Locator'])];
  assert.ok(methods.length > 50, `${methods.length} methods were read`);
  assert.deepEqual(methods.filter((name) => !PLAYWRIGHT_LOCATOR_METHODS.has(name)), []);
  const running = playwrightExpect(1) as unknown as Record<string, unknown>;
  assert.deepEqual([...PLAYWRIGHT_MATCHERS].filter((name) => typeof running[name] !== 'function'), []);
  for (const name of ['toBeInvalid', 'toBeValid', 'toBeSelected', 'toHaveStyle']) assert.equal(running[name], undefined, name);
});

const LINT_CASE = caseOf('jobs-001');
const LINT_PATH = 'e2e/web/jobs-001-x.spec.ts';
const lintSpec = (check: string, more = ''): string => [
  '// case: jobs-001', '// tickets: [none]', '// name: Case jobs-001', '// tags: [regression]', "import { test, expect } from '@playwright/test';", "import { open } from './support.ts';", more,
  "test('jobs-001', async ({ page }) => {", "  await open(page, '/jobs');", "  await page.getByRole('button', { name: 'New job' }).click();", `  ${check}`, '});', '',
].join('\n');
function workspaceWith(t: Cleanup, source: string): string {
  const ws = tempDir(t);
  put(ws, 'e2e/web/support.ts', SUPPORT);
  put(ws, LINT_PATH, source);
  return ws;
}

test('G0-P3-01: a matcher that Playwright does not have is a static finding, and the class is script', (t) => {
  const invalid = lintSpec("await expect(page.getByLabel('Title'), 'jobs-001.1.a').toBeInvalid();");
  const ws = workspaceWith(t, invalid);
  const { ok, problems } = lintSpecFile(ws, LINT_PATH, [LINT_CASE], null, { profile: profileOf() });
  assert.equal(ok, false);
  assert.deepEqual(problems.filter(({ rule }) => rule === 'unknown-matcher').map(({ line, message }) => [line, message]), [[11, "AST unknown-matcher: Playwright has no matcher toBeInvalid; write expect(...).toHaveAttribute('aria-invalid', 'true') instead"]]);

  const findings = staticFindings({ workspaceDir: ws, profile: profileOf() }, { testCase: LINT_CASE, area: 'jobs', kind: 'web', areaCases: [LINT_CASE], specPath: LINT_PATH });
  assert.match(findings.join('\n'), /Playwright has no matcher toBeInvalid/);
  const verdict = classifyFailure({ error: null, static_findings: findings });
  assert.deepEqual([verdict.class, mayFix(verdict)], ['script', true]);
  assert.match(verdict.reason, /toBeInvalid/);

  const rulesFor = (source: string): string[] => lintSpecFile(workspaceWith(t, source), LINT_PATH, [LINT_CASE], null, { profile: profileOf() }).problems.map(({ rule }) => rule).filter((rule) => rule.startsWith('unknown-'));
  for (const [check, rules] of [
    ["await expect(page.getByRole('tab'), 'jobs-001.1.a').toBeSelected();", ['unknown-matcher']],
    ["await expect(page.getByRole('tab'), 'jobs-001.1.a').not.toHaveStyle({ color: 'red' });", ['unknown-matcher']],
    ["expect(await page.getByRole('tab').isSelected(), 'jobs-001.1.a').toBe(true);", ['unknown-locator-method']],
    ["await expect(page.getByLabel('Title'), 'jobs-001.1.a').toHaveValue('Boiler');", []],
    ["expect(['a'].map((entry) => entry.at(0)), 'jobs-001.1.a').toEqual(['a']);", []],
  ] as Array<[string, string[]]>) assert.deepEqual(rulesFor(lintSpec(check)), rules, check);
  // A project may bring matchers of its own.
  assert.deepEqual(rulesFor(lintSpec("await expect(page.getByLabel('Title'), 'jobs-001.1.a').toBeInvalid();", 'expect.extend({ toBeInvalid() { return { pass: true, message: () => "" }; } });')), []);
});

const UNKNOWN_CALL = (name: string): string => `TypeError: (0 , _test.expect)(...).${name} is not a function`;

test('G0-P3-02: the same matcher at run time is the fault of the script, as the transpiled spec writes it', () => {
  for (const error of [UNKNOWN_CALL('toBeSelected'), 'TypeError: (0, _test.expect)(...).toBeSelected is not a function', `${UNKNOWN_CALL('toBeSelected')}\n    at /w/e2e/web/support.ts:3:4`]) {
    const verdict = verdictOf(error);
    assert.deepEqual([verdict.class, verdict.zone, verdict.keepsFailureOnExhaustion], ['script', 'script', true], error);
    assert.match(verdict.reason, /the spec calls toBeSelected, which Playwright does not have/);
  }
  // Without that form the first frame of the stack has to be the spec.
  const own = 'TypeError: tab.isSelected is not a function';
  assert.equal(verdictOf(`${own}\n    at /w/e2e/web/jobs-001.spec.ts:11:22\n    at /w/node_modules/x.js:1:1`).class, 'script');
  assert.equal(verdictOf(own, { thrown_in_spec: [true] }).class, 'script', 'the runner said where it was thrown');
  assert.equal(verdictOf(own).class, 'app-suspect', 'nobody knows where it was thrown');
  assert.equal(verdictOf(`${own}\n    at /w/e2e/web/support.ts:3:4\n    at /w/e2e/web/jobs-001.spec.ts:11:22`).class, 'app-suspect', 'a helper threw it');
  assert.equal(verdictOf(`Error: page.evaluate: ${own}\n    at eval (eval at evaluate (:1:1), <anonymous>:1:1)`).class, 'app-suspect', 'the page threw it');
  // An answer of the application in another form than the test expects is a question for triage.
  assert.equal(verdictOf('TypeError: list.body.map is not a function', { thrown_in_spec: [true] }).class, 'app-suspect');
  // One open question next to it is enough.
  assert.equal(verdictOf([UNKNOWN_CALL('toBeSelected'), 'Error: something else'], { thrown_in_spec: [true, false] }).class, 'app-suspect');
});

test('G0-P3-03: a name that Playwright has keeps the class of today', () => {
  for (const name of ['toBeVisible', 'click']) {
    const error = `TypeError: foo.${name} is not a function`;
    assert.deepEqual(verdictOf(error, { thrown_in_spec: [true] }), { class: 'app-suspect', zone: 'oracle', reason: `no proof of a script error: ${error}` });
  }
});

const SAVE_CASE = caseOf('jobs-001', {
  step: {
    action: 'save the job with the amount 42', expected: 'saved',
    items: [item('jobs-001.1.a', 'the status shows Saved', { expected_value: 'Saved' }), item('jobs-001.1.b', 'the form can be sent', { input_values: ['42'] }), item('jobs-001.1.c', 'no error is shown')],
  },
  stimulus_contract: { kind: 'state-change', baseline_item_id: 'jobs-001.1.b', stimulus_marker: 'save-job', stimulus_action: 'save the job', outcome_item_ids: ['jobs-001.1.a'], discriminating_data: 'the amount 42' },
});
type Parts = Partial<Record<'top' | 'fill' | 'pre' | 'b' | 'stim' | 'a' | 'c' | 'post', string>>;
const CHECK_A = "await expect(page.getByRole('status'), 'jobs-001.1.a').toHaveText('Saved');";
const CHECK_B = "await expect(page.getByRole('button', { name: 'Save' }), 'jobs-001.1.b').toBeEnabled();";
const CHECK_C = "await expect(page.getByRole('alert'), 'jobs-001.1.c').toHaveCount(0);";
const specOf = (parts: Parts = {}): string => `// case: jobs-001
// tickets: [none]
// name: Case jobs-001
// tags: [regression]
import { test, expect } from '@playwright/test';
import { open } from './support.ts';
${parts.top ?? ''}
test('jobs-001', async ({ page }) => {
  await open(page, '/jobs');
  await ${parts.fill ?? "page.getByLabel('Amount')"}.fill('42');
  ${parts.pre ?? ''}
  ${parts.b ?? CHECK_B}
  await test.step('stimulus: save-job', async () => {
    await ${parts.stim ?? "page.getByRole('button', { name: 'Save' })"}.click();
  });
  ${parts.a ?? CHECK_A}
  ${parts.c ?? CHECK_C}
  ${parts.post ?? ''}
});
`;
const lineOf = (source: string, text: string): number => source.slice(0, source.indexOf(text)).split('\n').length;
const guard = (before: Parts, after: Parts, extra: Partial<DraftFixInput> = {}): DraftFixVerdict =>
  checkDraftFix({ beforeSource: specOf(before), afterSource: specOf({ ...before, ...after }), testCase: SAVE_CASE, specPath: LINT_PATH, ...extra });
const isAdmitted = (verdict: DraftFixVerdict, what?: string): void => assert.deepEqual(verdict, { ok: true, problems: [] }, what);
function isRefused(verdict: DraftFixVerdict, why: RegExp, what?: string): void {
  assert.equal(verdict.ok, false, what);
  assert.match(verdict.problems.join('\n'), why, what);
}
/** The check of the outcome with another subject and matcher. */
const outcome = (matcher: string, subject = "page.getByLabel('Amount')"): Parts => ({ a: `await expect(${subject}, 'jobs-001.1.a').${matcher};` });

test('G0-P3-04: toBeInvalid may become what the table gives for it', () => {
  isAdmitted(guard(outcome('toBeInvalid()'), outcome("toHaveAttribute('aria-invalid', 'true')")));
  for (const [from, to] of [
    ['not.toBeInvalid()', "not.toHaveAttribute('aria-invalid', 'true')"], ['toBeValid()', "not.toHaveAttribute('aria-invalid', 'true')"],
    ['toBeSelected()', "toHaveAttribute('aria-selected', 'true')"], ['not.toBeSelected()', "not.toHaveAttribute('aria-selected', 'true')"],
  ]) isAdmitted(guard(outcome(from), outcome(to)), from);
  // A second round is compared with the text of the author, too.
  isAdmitted(checkDraftFix({
    originalSource: specOf(outcome('toBeInvalid()')), beforeSource: specOf(outcome("toHaveAttribute('aria-invalid', 'true')")),
    afterSource: specOf(outcome("toHaveAttribute('aria-invalid', 'true')", "page.getByRole('main').getByLabel('Amount')")), testCase: SAVE_CASE, specPath: LINT_PATH,
  }));
});

test('G0-P3-05: a negated toBeInvalid does not become a check for false', () => {
  isRefused(guard(outcome('not.toBeInvalid()'), outcome("toHaveAttribute('aria-invalid', 'false')")), /the matcher toBeInvalid became toHaveAttribute/);
  for (const [from, to] of [
    ['toBeInvalid()', "not.toHaveAttribute('aria-invalid', 'true')"], ['toBeInvalid()', "toHaveAttribute('aria-invalid')"], ['toBeInvalid()', "toHaveAttribute('aria-invalid', /true/)"],
    ['toBeInvalid()', "toHaveAttribute('aria-invalid', 'true', { timeout: 60_000 })"], ['toBeInvalid()', "toHaveAttribute('data-invalid', 'true')"], ['not.toBeValid()', "toHaveAttribute('aria-invalid', 'true')"],
  ]) isRefused(guard(outcome(from), outcome(to)), /an assertion was changed.*the matcher \w+ became toHaveAttribute/, `${from} to ${to}`);
  isRefused(guard(outcome('toBeInvalid()'), outcome("toHaveAttribute('aria-invalid', 'true')", "page.getByLabel('Note')")), /what it checks changed with it/, 'another element');
  // The matcher may be one that the project adds.
  const added = { top: 'expect.extend({ toBeInvalid() { return { pass: true, message: () => "" }; } });' };
  isRefused(guard({ ...added, ...outcome('toBeInvalid()') }, outcome("toHaveAttribute('aria-invalid', 'true')")), /the matcher toBeInvalid became/);
});

test('G0-P3-06: toBeSelected does not become toBeVisible', () => isRefused(guard(outcome('toBeSelected()'), outcome('toBeVisible()')), /the matcher toBeSelected became toBeVisible/));

test('G0-P3-07: toHaveStyle with one entry becomes toHaveCSS with the value a browser computes', () => {
  isAdmitted(guard(outcome("toHaveStyle({ color: '#ff0000' })"), outcome("toHaveCSS('color', 'rgb(255, 0, 0)')")));
  isAdmitted(guard(outcome("not.toHaveStyle({ backgroundColor: '#0f0' })"), outcome("not.toHaveCSS('background-color', 'rgb(0, 255, 0)')")));
  isAdmitted(guard(outcome("toHaveStyle({ 'text-align': 'right' })"), outcome("toHaveCSS('text-align', 'right')")));
  for (const to of ["toHaveCSS('color', '#ff0000')", "toHaveCSS('color', 'rgb(255, 0, 1)')", "toHaveCSS('background-color', 'rgb(255, 0, 0)')", 'toHaveCSS(\'color\', /rgb/)']) {
    isRefused(guard(outcome("toHaveStyle({ color: '#ff0000' })"), outcome(to)), /the matcher toHaveStyle became toHaveCSS/, to);
  }
});

test('G0-P3-08: toHaveStyle with two entries has no replacement', () => {
  const both = outcome("toHaveStyle({ color: 'red', margin: '0px' })");
  const css = (...args: string[]): string => `await expect(page.getByLabel('Amount'), 'jobs-001.1.a').toHaveCSS('${args.join("', '")}');`;
  isRefused(guard(both, { a: `${css('color', 'red')}\n  ${css('margin', '0px')}` }), /the matcher toHaveStyle became toHaveCSS|assertion/);
  isRefused(guard(both, { a: css('color', 'red') }), /the matcher toHaveStyle became toHaveCSS/);
});

test('G0-P3-09: a matcher that exists does not become another one', () => {
  isRefused(guard({}, { a: CHECK_A.replace('toHaveText', 'toContainText') }), /the matcher toHaveText became toContainText/);
  isRefused(guard(outcome("toHaveAttribute('aria-invalid', 'true')"), outcome('toBeVisible()')), /the matcher toHaveAttribute became toBeVisible/);
});

test('SAFE-1: an element that a check does not find opens no fix, unless the atlas recorded another name that the case does not contradict', () => {
  const missing = "Error: jobs-001.1.b\n\nexpect(locator).toBeVisible() failed\n\nLocator: getByRole('button', { name: 'Save' })\nExpected: visible\nTimeout: 5000ms\nError: element(s) not found\n";
  const step: FailureInput['step'] = { phase: 'oracle', itemId: 'jobs-001.1.b', itemKind: 'expectation' };
  const drift = [{ role: 'button', designed: 'Save', observed: 'Save job' }];
  const silent = caseOf('jobs-001', { step: { items: [item('jobs-001.1.b', 'the form can be sent')] } });
  const stating = caseOf('jobs-001', { step: { items: [item('jobs-001.1.b', 'the form can be sent')], ui_targets: [{ role: 'button', name: 'Save' }] } });
  assert.equal(mayFix(verdictOf(missing, { step, test_case: silent })), false, 'nobody recorded another name');
  assert.equal(mayFix(verdictOf(missing, { step, test_case: stating, drift })), false, 'the case asks for this name');
  assert.equal(mayFix(verdictOf(missing, { step, test_case: silent, drift })), true);
});

// ================================================================ EXP-P3-02 a hidden twin, the wrong kind of element

const NOT_VISIBLE = 'element is not visible';
/** What today's code says about an action that found its control, word for word. */
const CONTROL_WAS_THERE: FailureVerdict = { class: 'app-suspect', zone: 'oracle', reason: "the control was there, but click did not work on it: getByRole('button', { name: 'New job' })" };

test('G0-P3-10: a hidden control with a visible twin in another part of the page is the fault of the script', async (t) => {
  const pages = await atlasPages(t, TWIN_PAGE);
  assert.deepEqual(visibleTwinScopes(pages, { role: 'button', name: 'New job' }, ['desktop']), [{ role: 'navigation', name: 'Site' }]);
  const verdict = verdictOf(stuck(NOT_VISIBLE), { pages, test_case: caseOf('jobs-001') });
  assert.deepEqual([verdict.class, verdict.zone, verdict.hiddenDuplicate, verdict.keepsFailureOnExhaustion], ['script', 'reach', true, true]);
  assert.deepEqual(verdict.repair, { kind: 'hidden-duplicate', method: 'click', target: { role: 'button', name: 'New job' }, line: 9 });
  assert.equal(verdictOf(stuck(NOT_VISIBLE, { locator: "getByRole('button', { name: 'new job' }).first()" }), { pages }).hiddenDuplicate, true, 'letter case and a pick say nothing about the name');

  // The other instance is the visible one only for a case about a phone.
  const phone = caseOf('jobs-001', { step: { action: 'open /jobs on a mobile screen and press "New job"' } });
  assert.deepEqual([viewsOfCase(phone), viewsOfCase(caseOf('jobs-001'))], [['mobile'], ['desktop']]);
  assert.deepEqual(visibleTwinScopes(pages, { role: 'button', name: 'New job' }, ['mobile']), [{ role: 'main', name: '' }]);
  // What an assertion says stays protected.
  const visible = "Error: jobs-001.1.a\n\nexpect(locator).toBeVisible() failed\n\nLocator:  getByRole('button', { name: 'New job' })\nExpected: visible\nReceived: hidden\nTimeout:  5000ms\n\nCall log:\n  - waiting for getByRole('button', { name: 'New job' })\n    - locator resolved to <button>…</button>\n    - element is not visible\n";
  assert.equal(verdictOf(visible, { pages, step: { phase: 'oracle', itemId: 'jobs-001.1.a', itemKind: 'expectation' } }).class, 'app-suspect');
});

test('G0-P3-11: without a twin in the atlas the verdict is that of today', async (t) => {
  const plain = await atlasPages(t, PLAIN_PAGE);
  const twin = await atlasPages(t, TWIN_PAGE);
  const inOnePart = await atlasPages(t, { snapshot: '- main:\n  - button "New job"\n  - button "New job"\n', look: LOOK });
  const broken: PageFacts[] = [{ ...twin[0], health: 'error-page' }];
  for (const [what, pages] of [['no atlas', undefined], ['no page', []], ['one instance', plain], ['two in one part', inOnePart], ['a page that did not open', broken], ['one of two pages without the twin', [...twin, ...plain]]] as Array<[string, PageFacts[] | undefined]>) {
    assert.deepEqual(verdictOf(stuck(NOT_VISIBLE), { ...(pages ? { pages } : {}) }), CONTROL_WAS_THERE, what);
  }
  assert.deepEqual(verdictOf(stuck(NOT_VISIBLE, { locator: "getByRole('navigation').getByRole('button', { name: 'New job' })" }), { pages: twin }).class, 'app-suspect', 'it looked in that part already');
  assert.equal(verdictOf(stuck(NOT_VISIBLE, { locator: "getByRole('button', { name: 'Archive' })" }), { pages: twin }).class, 'app-suspect', 'another control');
});

test('G0-P3-12: a disabled control stays a question for triage', async (t) => {
  assert.deepEqual(verdictOf(stuck('element is not enabled'), { pages: await atlasPages(t, TWIN_PAGE) }), CONTROL_WAS_THERE);
});

test('G0-P3-13: a covered control, or one off the screen, stays a question for triage', async (t) => {
  const pages = await atlasPages(t, TWIN_PAGE);
  for (const says of ['<div class="backdrop"></div> intercepts pointer events', 'element is outside of the viewport', `${NOT_VISIBLE}\n      - <div class="backdrop"></div> intercepts pointer events`]) {
    assert.deepEqual(verdictOf(stuck(says), { pages }), CONTROL_WAS_THERE, says);
  }
});

/** The case and the spec of a click after the first check of an outcome, on a control that is there twice. */
const LATE_CASE = caseOf('jobs-001', { step: { items: [item('jobs-001.1.a', 'the page has a heading'), item('jobs-001.1.b', 'the list shows the job')] } });
const lateSpec = (click = "page.getByRole('button', { name: 'New job' }).click()", more: { before?: string; after?: string } = {}): string => [
  '// case: jobs-001', '// tickets: [none]', '// name: Case jobs-001', '// tags: [regression]', "import { test, expect } from '@playwright/test';", "import { open } from './support.ts';", "test('jobs-001', async ({ page }) => {", "  await open(page, '/jobs');",
  "  await expect(page.getByRole('heading', { name: 'Jobs' }), 'jobs-001.1.a').toBeVisible();", ...(more.before ? [`  ${more.before}`] : []), `  await ${click};`, ...(more.after ? [`  ${more.after}`] : []), "  await expect(page.getByRole('listitem'), 'jobs-001.1.b').toHaveText('Job 1');", '});', '',
].join('\n');
const HIDDEN_CLICK: ActionRepair = { kind: 'hidden-duplicate', method: 'click', target: { role: 'button', name: 'New job' }, line: 10 };
const lateFix = async (t: Cleanup, after: string, over: Partial<DraftFixInput> = {}): Promise<DraftFixVerdict> =>
  checkDraftFix({ beforeSource: lateSpec(), afterSource: after, testCase: LATE_CASE, specPath: LINT_PATH, pages: await atlasPages(t, TWIN_PAGE), repair: HIDDEN_CLICK, ...over });
const inPart = (part: string, target = "getByRole('button', { name: 'New job' })"): string => `page.${part}.${target}.click()`;

test('G0-P3-14: the fix of a hidden twin puts the recorded part of the page in front of the same control', async (t) => {
  assert.equal(lineOf(lateSpec(), "page.getByRole('button'"), HIDDEN_CLICK.line);
  isAdmitted(await lateFix(t, lateSpec(inPart("getByRole('navigation')"))));
  isAdmitted(await lateFix(t, lateSpec(inPart("getByRole('navigation', { name: 'Site' })"))));
  // A part with a test id is one, too.
  const pages = await atlasPages(t, { snapshot: NAVIGATION_AND_MAIN, look: { ...LOOK, mobile_snapshot: ONLY_IN_MAIN, testid_elements: [{ testid: 'site-menu', tag: 'nav', role: 'navigation', name: 'Site' }] } });
  isAdmitted(await lateFix(t, lateSpec(inPart("getByTestId('site-menu')")), { pages }));
  isRefused(await lateFix(t, lateSpec(inPart("getByTestId('footer')")), { pages }), /the atlas saw no visible control inside the test id "footer"/);
});

test('G0-P3-15: the fix of a hidden twin adds no force, no event, no screen size, no key and no other click', async (t) => {
  const scoped = inPart("getByRole('navigation')");
  for (const [what, after] of [
    ['force', lateSpec(scoped.replace('.click()', '.click({ force: true })'))], ['force alone', lateSpec("page.getByRole('button', { name: 'New job' }).click({ force: true })")],
    ['dispatchEvent', lateSpec(scoped.replace('.click()', ".dispatchEvent('click')"))], ['evaluate', lateSpec(scoped.replace('.click()', '.evaluate((node: HTMLElement) => node.click())'))],
    ['a screen size', lateSpec(scoped, { before: 'await page.setViewportSize({ width: 1600, height: 900 });' })], ['the Escape key', lateSpec(scoped, { before: "await page.keyboard.press('Escape');" })],
    ['Escape on an element', lateSpec(scoped, { before: "await page.getByRole('main').press('Escape');" })], ['a click that closes a dialog', lateSpec(scoped, { before: "await page.getByRole('button', { name: 'Close' }).click();" })],
    ['a wait', lateSpec(scoped, { before: "await page.getByRole('navigation').waitFor();" })], ['a longer timeout', lateSpec(scoped.replace('.click()', '.click({ timeout: 60_000 })'))], ['a check more', lateSpec(scoped, { after: "await expect(page.getByRole('main')).toBeVisible();" })],
  ] as Array<[string, string]>) isRefused(await lateFix(t, after), /the control was hidden, so the fix may only look for the same one inside another part of the page/, what);
});

test('G0-P3-16: the fix of a hidden twin keeps the role and the name, and takes a part that the atlas recorded', async (t) => {
  for (const [what, after, why] of [
    ['another name', inPart("getByRole('navigation')", "getByRole('button', { name: 'New' })"), /the role, the name or the pick of the control changed/],
    ['another role', inPart("getByRole('navigation')", "getByRole('link', { name: 'New job' })"), /the role, the name or the pick of the control changed/],
    ['a pick', inPart("getByRole('navigation')", "getByRole('button', { name: 'New job' }).last()"), /the role, the name or the pick of the control changed/],
    ['another part', inPart("getByRole('banner')"), /the atlas saw no visible control inside a banner/], ['the hidden part', inPart("getByRole('main')"), /the atlas saw no visible control inside a main/],
    ['a dialog', inPart("getByRole('dialog')"), /only a landmark or a part of the page with a test id/], ['two parts', inPart("getByRole('navigation').getByRole('navigation')"), /it adds more than one scope/],
    ['no part', "page.getByRole('button', { name: 'New job', exact: true }).click()", /it adds no scope/],
  ] as Array<[string, string, RegExp]>) isRefused(await lateFix(t, lateSpec(after)), why, what);
  const scopedBefore = lateSpec(inPart("getByRole('main')"));
  isRefused(await lateFix(t, lateSpec(inPart("getByRole('navigation')")), { beforeSource: scopedBefore }), /it adds no scope/, 'the part that was there may not go');
  isRefused(await lateFix(t, lateSpec(inPart("getByRole('navigation')")), { pages: [] }), /the atlas saw no visible control/, 'without the atlas');
});

const MISUSE = (locator: string, says = 'Element is not an <input>, <textarea>, <select> or [contenteditable] and does not have a role allowing [aria-readonly]', method = 'fill'): string =>
  `Error: locator.${method}: Error: ${says}\nCall log:\n  - waiting for ${locator}\n    - locator resolved to <div>Amount</div>\n    - fill("42")\n  - attempting fill action\n    - waiting for element to be visible, enabled and editable\n`;

test('G0-P3-19: text into something that is no field may go to the field of the same name, and to no other', async () => {
  const beforeParts: Parts = { fill: "page.getByRole('heading', { name: 'Amount' })" };
  const source = specOf(beforeParts);
  const line = lineOf(source, ".fill('42')");
  for (const says of ['Element is not an <input>, <textarea> or [contenteditable] element', 'Element is not a <select> element', 'Element is not an <input>, <textarea>, <select> or [contenteditable] and does not have a role allowing [aria-readonly]', 'Malformed value']) {
    for (const phase of ['before-oracle', 'oracle', 'unknown'] as const) {
      const verdict = verdictOf(MISUSE("getByRole('heading', { name: 'Amount' })", says), { step: { phase, itemId: null, itemKind: null, line } });
      assert.deepEqual([verdict.class, verdict.repair?.kind, verdict.keepsFailureOnExhaustion], ['script', 'form-misuse', phase === 'before-oracle' ? undefined : true], `${says} ${phase}`);
    }
  }
  const { repair } = verdictOf(MISUSE("getByRole('heading', { name: 'Amount' })"), { step: { phase: 'oracle', itemId: null, itemKind: null, line } });
  assert.deepEqual(repair, { kind: 'form-misuse', method: 'fill', target: { role: 'heading', name: 'Amount' }, line });
  const fix = (fill: string, more: Parts = {}): DraftFixVerdict => guard(beforeParts, { fill, ...more }, { repair });
  isAdmitted(fix("page.getByLabel('Amount')"));
  isAdmitted(fix("page.getByRole('spinbutton', { name: 'amount' })"));
  isRefused(fix("page.getByLabel('Total')"), /the new target has another name than "Amount"/);
  isRefused(fix("page.getByRole('button', { name: 'Amount' })"), /the new target is no form control/);
  isRefused(fix("page.getByRole('main').getByLabel('Amount')"), /something else than the target of the action changed/);
  isRefused(fix("page.getByLabel('Amount')", { pre: "await page.getByRole('button', { name: 'More' }).click();" }), /something outside of the locator|an action came or went/);
  isRefused(fix("page.getByLabel('Amount')", { stim: "page.getByRole('main').getByRole('button', { name: 'Save' })" }), /something outside of the locator/);
});

// ================================================================ the errors of the installed browser

let browser: Browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser.close(); });

test('real errors: what the installed Playwright says about these actions is read as the fixtures above are', async (t) => {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  await page.setContent(`<nav aria-label="Site"><button>New job</button></nav>
    <main><h1>Jobs</h1><button style="width:0;height:0;border:0;padding:0;overflow:hidden">New job</button><button disabled>Archive</button>
    <div role="group" aria-label="Amount">Amount</div><label>State <input name="state"></label></main>`);
  const errorOf = async (act: (page: Page) => Promise<unknown>): Promise<string> => {
    try {
      await act(page);
    } catch (error) {
      return String(error);
    }
    throw new Error('the action worked');
  };
  const pages = await atlasPages(t, { snapshot: await page.locator('body').ariaSnapshot(), look: LOOK });
  const hidden = await errorOf((at) => at.getByRole('main').getByRole('button', { name: 'New job' }).click({ timeout: 300 }));
  assert.equal(verdictOf(hidden, { pages }).hiddenDuplicate, true, hidden);
  assert.equal(verdictOf(hidden, { pages: [] }).class, 'app-suspect', hidden);
  const disabled = await errorOf((at) => at.getByRole('button', { name: 'Archive' }).click({ timeout: 300 }));
  assert.equal(verdictOf(disabled, { pages }).class, 'app-suspect', disabled);
  for (const [error, method, target] of [
    [await errorOf((at) => at.getByLabel('Amount').fill('42', { timeout: 300 })), 'fill', { role: null, name: 'Amount' }],
    [await errorOf((at) => at.getByRole('group', { name: 'Amount' }).fill('42', { timeout: 300 })), 'fill', { role: 'group', name: 'Amount' }],
    [await errorOf((at) => at.getByLabel('State').selectOption('open', { timeout: 300 })), 'selectOption', { role: null, name: 'State' }],
  ] as const) {
    const verdict = verdictOf(error);
    assert.deepEqual([verdict.class, verdict.repair?.kind, verdict.repair?.method, verdict.repair?.target], ['script', 'form-misuse', method, target], error);
  }
});

test('runner: a record says when the spec itself called something that is no function', async (t) => {
  const ws = workspaceWith(t, lintSpec("await expect(page.getByLabel('Title'), 'jobs-001.1.a').toHaveValue('x');"));
  put(ws, 'e2e/web/playwright.config.mjs', 'export default {};\n');
  const message = 'TypeError: tab.isSelected is not a function';
  const thrownAt = (text: string, ...frames: string[]): object => ({ message: text, stack: [text, ...frames.map((frame) => `    at ${frame}`)].join('\n') });
  const [spec, helper] = [`${path.join(ws, LINT_PATH)}:11:22`, `pick (${path.join(ws, 'e2e/web/support.ts')}:3:4)`];
  const errors = [thrownAt(message, spec), thrownAt(message, helper, spec), thrownAt('Error: something else', spec), { message }];
  const [record] = await runProjectSpecs({
    workspaceDir: ws, profile: profileOf(), caseIds: ['jobs-001'], specPreflight: () => [], artifactsDir: path.join(ws, 'results'), failureDetails: true,
    runCommand: async (_args, env) => {
      put(path.dirname(env.PLAYWRIGHT_JSON_OUTPUT_NAME!), path.basename(env.PLAYWRIGHT_JSON_OUTPUT_NAME!), JSON.stringify({ suites: [{ specs: [{ tests: [{ results: [{ status: 'failed', errors }] }] }] }] }));
      return { status: 1, stdout: '', stderr: '', timedOut: false };
    },
  });
  assert.deepEqual(record.errors!.map((error) => error.thrown_in_spec ?? false), [true, false, false, false]);
});

// ================================================================ EXP-P3-03 a refused call of the setup

const SETUP_CASE = caseOf('jobs-001', {
  type: 'api',
  steps: [
    { kind: 'check', action: 'send GET /api/jobs', expected: 'the list is there', sources: ['PRD P1'], items: [item('jobs-001.1.a', 'the list is there', { expected_value: 200 })] },
    { kind: 'setup', action: 'create a site for the job', expected: 'the site is there', sources: ['PRD P1'], items: [item('jobs-001.2.a', 'the site is created', { kind: 'setup', expected_value: 'North' })] },
    { kind: 'check', action: 'send POST /api/jobs', expected: 'the job is there', sources: ['PRD P1'], items: [item('jobs-001.3.a', 'the job is created', { expected_value: 201 })] },
  ] as CaseStep[],
});
const SETUP_SPEC = `// case: jobs-001
import { test, expect } from '@playwright/test';
import { apiCall } from './support.ts';
test('jobs-001', async () => {
  const list = await apiCall('GET', '/api/jobs');
  expect(list.status, 'jobs-001.1.a').toBe(200);
  const site = await apiCall('POST', '/api/sites', { name: 'North' });
  expect(site.body.name, 'jobs-001.2.a').toBe('North');
  const job = await apiCall('POST', '/api/jobs', { site: site.body.id });
  expect(job.status, 'jobs-001.3.a').toBe(201);
});
`;
const callOf = (index: number, target: string, status: number, over: Partial<DiagnosticCall> = {}): DiagnosticCall => {
  const [method, address] = target.split(' ');
  return { index, method, path: address, actor: null, status, request_fields: [], error_code: null, validation_fields: [], response_shape: {}, truncated: false, ...over } as DiagnosticCall;
};
const traceOf = (calls: DiagnosticCall[]): DiagnosticRun => ({ trace: { version: 1, untrusted: true, calls, total_calls: calls.length, truncated: false }, passed_on_diagnostic_rerun: false });
const SETUP_ERROR = 'Error: jobs-001.2.a\n\nexpect(received).toBe(expected) // Object.is equality\n\nExpected: "North"\nReceived: undefined';
function setupVerdict(status: number | null, over: { testCase?: TestCase; source?: string; error?: string; line?: number } = {}): FailureVerdict {
  const { testCase = SETUP_CASE, source = SETUP_SPEC, error = SETUP_ERROR } = over;
  const errors = [{ message: error, line: over.line ?? lineOf(source, 'expect(site.body') }];
  const step = { ...failedStepInfo(errors, source, testCase), line: errors[0].line };
  return classifyFailure({ error, step, spec_source: source, test_case: testCase, diagnostic: status === null ? null : traceOf([callOf(1, 'GET /api/jobs', 200), callOf(2, 'POST /api/sites', status, { response_shape: { error: 'string' } })]) });
}
const TODAY_ON_SETUP: FailureVerdict = { class: 'app-suspect', zone: 'oracle', reason: 'an assertion failed: expect(received).toBe(expected) // Object.is equality' };

test('G0-P3-20: a refused setup call after the first check of an outcome is a way that the draft did not get past', () => {
  assert.deepEqual(failedStepInfo([{ message: SETUP_ERROR, line: null }], SETUP_SPEC, SETUP_CASE), { stepIndex: 1, itemId: 'jobs-001.2.a', itemKind: 'setup', stepKind: 'setup', phase: 'oracle' }, 'the fixture is about the phase after the anchor');
  for (const status of [400, 404, 409, 422]) {
    const verdict = setupVerdict(status);
    assert.deepEqual([verdict.class, verdict.zone, verdict.keepsFailureOnExhaustion], ['script', 'reach', true], String(status));
    assert.match(verdict.reason, new RegExp(`the draft never got past its setup: POST /api/sites answered with status ${status}`));
  }
  // An imported helper before the stimulus is setup, too, also when no item names it.
  const helper = swap(swap(SETUP_SPEC, "import { apiCall } from './support.ts';", "import { apiCall, createSite } from './support.ts';"), "  const site = await apiCall('POST', '/api/sites', { name: 'North' });\n  expect(site.body.name, 'jobs-001.2.a').toBe('North');\n", "  const site = await createSite('North');\n")
    .replace("  const job = await apiCall('POST', '/api/jobs', { site: site.body.id });", "  const job = await test.step('stimulus: add-job', () => apiCall('POST', '/api/jobs', { site: site.body.id }));");
  const thrown = { source: helper, error: 'Error: no site was created', line: lineOf(helper, 'await createSite') };
  assert.equal(setupVerdict(409, thrown).zone, 'reach');
  assert.equal(setupVerdict(403, thrown).class, 'app-suspect');
  assert.equal(setupVerdict(409, { ...thrown, line: lineOf(helper, "expect(job.status") }).class, 'app-suspect', 'the check of the outcome is no setup');
});

test('G0-P3-21: a setup call without the right to it stays a question for triage', () => {
  for (const status of [401, 403]) assert.deepEqual(setupVerdict(status), TODAY_ON_SETUP, String(status));
});

test('G0-P3-22: a setup call that broke the application stays a question for triage', () => {
  const verdict = setupVerdict(500);
  assert.deepEqual([verdict.class, verdict.keepsFailureOnExhaustion], ['app-suspect', undefined]);
  assert.match(verdict.reason, /POST \/api\/sites answered with status 500/);
  assert.deepEqual(setupVerdict(null), TODAY_ON_SETUP, 'without a trace nothing changes');
  assert.deepEqual(setupVerdict(201), TODAY_ON_SETUP, 'the call worked');
});

// ================================================================ EXP-P3-04 where a check may look

const pageWith = (t: Cleanup, snapshot: string, over: Partial<CloserLook> = {}): Promise<PageFacts[]> => atlasPages(t, { snapshot, look: { ...LOOK, mobile_snapshot: snapshot, ...over } });
/** A check of the outcome, once as the author wrote it and once inside another part of the page. */
const scoped = (check: string, part: string): Parts => ({ a: swap(check, 'expect(page.', `expect(page.${part}.`) });
const heading = (matcher: string, name = 'Billing'): string => `await expect(page.getByRole('heading', { name: '${name}' }), 'jobs-001.1.a').${matcher};`;
const billingCase = (text: string): TestCase => ({ ...SAVE_CASE, steps: [{ ...SAVE_CASE.steps[0], action: text }] });
const NAMES_IT = billingCase('save the job with the amount 42 in the part Billing settings');

test('G0-P3-23: a part of the page whose name holds the expected value is refused', async (t) => {
  const pages = await pageWith(t, '- region "Total $42":\n  - status: "42"\n');
  const check = "await expect(page.getByRole('status'), 'jobs-001.1.a').toHaveText('42');";
  const stated = billingCase('save the job with the amount 42 and look at Total $42');
  isRefused(guard({ a: check }, scoped(check, "getByRole('region', { name: 'Total $42' })"), { pages, testCase: stated }), /an assertion was changed/);
  isAdmitted(guard({ a: check }, scoped(check, "getByRole('main')"), { pages, testCase: stated }));
});

test('G0-P3-24: a named part that the case states and the atlas recorded may hold a word of the check', async (t) => {
  const pages = await pageWith(t, '- region "Billing settings":\n  - heading "Billing" [level=2]\n  - status: Billing plan active\n');
  const part = "getByRole('region', { name: 'Billing settings' })";
  const visible = heading('toBeVisible()');
  isAdmitted(guard({ a: visible }, scoped(visible, part), { pages, testCase: NAMES_IT }));

  // The same with a word in common with what the matcher expects.
  const text = "await expect(page.getByRole('status'), 'jobs-001.1.a').toHaveText('Billing plan active');";
  isAdmitted(guard({ a: text }, scoped(text, part), { pages, testCase: NAMES_IT }));
  isRefused(guard({ a: text }, scoped(text, part), { pages }), /shares a word with what the check expects, and the case does not name it/);
  isRefused(guard({ a: text }, scoped(text, part), { pages: [], testCase: NAMES_IT }), /the atlas saw no such part of the page before the failure/);
  isRefused(guard({ a: text }, scoped(text, "getByRole('region', { name: 'Billing' })"), { pages, testCase: NAMES_IT }), /one of the two is a part of the other|an assertion was changed/);
  isRefused(guard({ a: text }, scoped(text, "getByRole('region', { name: /Billing/ })"), { pages, testCase: NAMES_IT }), /an assertion was changed/);
  const numbered = billingCase('save the job with the amount 42 in the part Billing 2027');
  isRefused(guard({ a: text }, scoped(text, "getByRole('region', { name: 'Billing 2027' })"), { pages: await pageWith(t, '- region "Billing 2027":\n  - status: Billing plan active\n'), testCase: numbered }), /its name holds a value/);
  // A name that contains the expected text is refused as before, whoever states it.
  const value = "await expect(page.getByRole('status'), 'jobs-001.1.a').toHaveText('Billing');";
  isRefused(guard({ a: value }, scoped(value, part), { pages, testCase: NAMES_IT }), /an assertion was changed/);
});

test('G0-P3-25: a dialog that neither the case nor the atlas knows is no place to look', async (t) => {
  const pages = await pageWith(t, '- main:\n  - status: Saved\n');
  const why = /neither the case nor the page before the failure knows that dialog/;
  for (const part of ["getByRole('dialog')", "getByRole('alertdialog')", "getByRole('dialog', { name: 'Notice' })", "getByTestId('notice-dialog')", "locator('dialog')"]) isRefused(guard({}, scoped(CHECK_A, part), { pages }), why, part);
  isRefused(guard({}, { stim: "page.getByRole('dialog').getByRole('button', { name: 'Save' })" }, { pages }), why, 'the event');
  isRefused(guard({}, scoped(CHECK_A, "getByRole('dialog')")), why, 'nobody looked at the page');
  // The case speaks of it, or the page had it before.
  isAdmitted(guard({}, scoped(CHECK_A, "getByRole('dialog')"), { pages, testCase: billingCase('save the job with the amount 42 in the dialog') }));
  isAdmitted(guard({}, scoped(CHECK_A, "getByRole('dialog')"), { pages: await pageWith(t, '- dialog "Notice":\n  - status: Saved\n') }));
  const overlays: CloserLook['overlays'] = [{ trigger: { role: 'button', name: 'Edit' }, container: { role: 'dialog', name: 'Edit the job' }, controls: [{ role: 'button', name: 'Save' }] }];
  const opened = await pageWith(t, '- main:\n  - button "Edit"\n', { overlays });
  isAdmitted(guard({}, scoped(CHECK_A, "getByRole('dialog', { name: 'Edit the job' })"), { pages: opened }));
  isRefused(guard({}, scoped(CHECK_A, "getByRole('dialog', { name: 'Session expired' })"), { pages: opened }), why, 'another dialog');
});

const UNREADABLE = /has a target that only a run would tell/;

test('review, scopes: a part of the page that only a run would tell is no place to look', async (t) => {
  const pages = await pageWith(t, '- main:\n  - status: Saved\n- region "Current Billing":\n  - status: Billing plan active\n');
  const look = (part: string, more: Partial<DraftFixInput> = {}, before: Parts = {}): DraftFixVerdict => guard(before, scoped(before.a ?? CHECK_A, part), { pages, ...more });
  isRefused(look("getByRole(true ? 'dialog' : 'main')"), UNREADABLE);
  // The name shares a word with what the check expects, and the role that would tell so is out of sight.
  const plan: Parts = { a: "await expect(page.getByRole('status'), 'jobs-001.1.a').toHaveText('Billing plan active');" };
  isRefused(look("getByRole('region', { name: 'Current Billing' })", {}, plan), /shares a word with what the check expects, and the case does not name it/);
  isRefused(look("getByRole(true ? 'region' : 'main', { name: 'Current Billing' })", {}, plan), UNREADABLE);
  for (const part of [
    "getByRole(['dialog'][0])", "getByRole('DIALOG'.toLowerCase())", 'getByRole(PLACE)', 'getByRole(/dialog/)', 'getByRole()', "getByTestId(true ? 'notice-dialog' : 'x')", 'getByTestId(/notice/)', "getByTestId(`${kind()}-dialog`)",
    "getByText(kind())", "getByLabel(true ? 'Notice' : 'Job')", "locator(true ? 'dialog' : 'main')", 'locator(kind())',
  ]) isRefused(guard({ top: "const PLACE = true ? 'dialog' : 'main';\nconst kind = (): string => 'dialog';" }, scoped(CHECK_A, part), { pages }), UNREADABLE, part);
  // The case speaks of a dialog, and still nobody could say whether this is it.
  isRefused(look("getByRole(true ? 'dialog' : 'main')", { testCase: billingCase('save the job with the amount 42 in the dialog') }), UNREADABLE);
  for (const part of ["getByRole('main')", "getByRole(MAIN)", 'getByRole(`${MAIN}`)', "getByRole('main' as const)", 'getByLabel(/^Job \\d+$/)', 'getByText(JOB)', "getByTestId('job-' + 'panel')", "locator('main')"]) {
    isAdmitted(guard({ top: "const MAIN = 'main';\nconst JOB = /the job/;" }, scoped(CHECK_A, part), { pages }), part);
  }
});

test('review, scopes: what a new filter looks for inside is judged like a scope', async (t) => {
  const pages = await pageWith(t, '- main:\n  - status: Saved\n');
  const strange = /neither the case nor the page before the failure knows that dialog/;
  const top = "const kind = (): string => 'dialog';\nconst title = `Job ${Date.now()}`;\nconst placeOf = (at: any) => at.getByRole('dialog');";
  const pre = "const other = page.getByRole('dialog');\n  const place = true ? page.getByRole('dialog') : page;\n  const more = { has: other };";
  const look = (part: string, more: Partial<DraftFixInput> = {}): DraftFixVerdict => guard({ top, pre }, scoped(CHECK_A, part), { pages, ...more });
  for (const [part, why] of [
    ["locator('div').filter({ has: page.getByRole('dialog') })", strange],
    ["locator('div').filter({ has: page.getByRole('main').getByRole('alertdialog') })", strange],
    ["locator('div').filter({ has: page.locator('div').filter({ has: page.getByTestId('notice-modal') }) })", strange],
    ["locator('div').filter({ has: other })", strange],
    ["locator('div', { has: page.getByRole('dialog') })", strange],
    ["locator('div').filter({ has: page.getByRole(true ? 'dialog' : 'main') })", UNREADABLE],
    ["locator('div').filter({ has: page.getByTestId(kind()) })", UNREADABLE],
    ["locator('div').filter({ has: true ? page.getByRole('dialog') : page.getByRole('main') })", /only a run would tell what filter\(\{ has \}\) looks for/],
    ["locator('div').filter({ has: placeOf(page) })", /only a run would tell what filter\(\{ has \}\) looks for/],
    ["locator('div').filter({ has: placeOf(page).getByText('Saving') })", /only a run would tell what filter\(\{ has \}\) looks for/],
    ["locator('div').filter({ has: place.getByText('Saving') })", /only a run would tell what filter\(\{ has \}\) looks for/],
    ["locator('div').filter({ has: page.getByText('Saving').and(page.getByRole('dialog')) })", /uses and\(\.\.\.\), and only a run would tell/],
    ["locator('div').filter(more)", /has options that only a run would tell/],
    ["locator('div').filter({ ...more })", /has options that only a run would tell/],
  ] as Array<[string, RegExp]>) isRefused(look(part), why, part);
  // A landmark behind `has` is one, too: its name may not be chosen by the answer.
  const text = "await expect(page.getByRole('status'), 'jobs-001.1.a').toHaveText('Billing plan active');";
  isRefused(guard({ a: text }, scoped(text, "locator('div').filter({ has: page.getByRole('region', { name: 'Current Billing' }) })"), { pages }), /shares a word with what the check expects/);
  // A row is found by what stands in it, also by the name that the test gave to its own record.
  for (const part of ["getByRole('row').filter({ has: page.getByRole('cell', { name: 'Job 7' }) })", "getByRole('row').filter({ has: page.getByText(title) })", "locator('section').filter({ has: page.getByRole('heading', { name: 'Jobs' }).first() })", "getByRole('row').filter({ hasText: 'Job 7' })"]) isAdmitted(look(part), part);
  isAdmitted(look("locator('div').filter({ has: page.getByRole('dialog') })", { testCase: billingCase('save the job with the amount 42 in the dialog') }));
});

test('review, scopes: an action and the event do not get into a dialog that way either', async (t) => {
  const pages = await pageWith(t, '- main:\n  - button "Save"\n');
  const top = "const id = `job-${Date.now()}`;";
  const save = "getByRole('button', { name: 'Save' })";
  for (const place of ["getByRole(true ? 'dialog' : 'main')", "locator('div').filter({ has: page.getByRole('dialog') })", "getByTestId(true ? 'notice-dialog' : 'x')", "locator('div').filter({ has: true ? page.getByRole('dialog') : page.getByRole('main') })"]) {
    isRefused(guard({ top }, { stim: `page.${place}.${save}` }, { pages }), /the step "stimulus: save-job" was changed|an action or its input was changed/, `the event, ${place}`);
    isRefused(guard({ top }, { fill: `page.${place}.getByLabel('Amount')` }, { pages }), /its scope changed/, `an action of the draft, ${place}`);
    isRefused(guard({ top }, { pre: `await page.${place}.getByRole('button', { name: 'Close' }).click();` }, { pages }), /the fix acts in a dialog that neither the case nor the page before the failure knows/, `a new action, ${place}`);
  }
  // An action may find the record of the test, which only a run can name.
  for (const place of ['getByTestId(id)', 'getByTestId(`row-${id}`)', "getByRole('row').filter({ has: page.getByText(id) })"]) isAdmitted(guard({ top }, { fill: `page.${place}.getByLabel('Amount')` }, { pages }), place);
});

const picked = (check: string, pick: string): Parts => ({ a: check.replace(/(expect\(page\.\w+\([^)]*\))/, `$1${pick}`) });

test('G0-P3-26: a check that reads an element does not take the first of several', () => {
  isRefused(guard({}, picked(CHECK_A, '.first()')), /first\(\) picks one of several elements by its place, and toHaveText reads only that one/);
  for (const matcher of ["toContainText('Saved')", "toHaveValue('Saved')", 'toBeEnabled()', 'toBeChecked()', "toHaveAttribute('data-state', 'Saved')", "toHaveCSS('color', 'red')"]) {
    const check = `await expect(page.getByRole('status'), 'jobs-001.1.a').${matcher};`;
    isRefused(guard({ a: check }, picked(check, '.first()')), /first\(\) picks one of several elements by its place/, matcher);
  }
});

test('G0-P3-27: a check that something is there may take the first of several, unless the project forbids picks', async (t) => {
  for (const matcher of ['toBeVisible()', 'toBeAttached()']) {
    const check = `await expect(page.getByRole('status'), 'jobs-001.1.a').${matcher};`;
    isAdmitted(guard({ a: check }, picked(check, '.first()')), matcher);
    isAdmitted(guard({ a: check }, picked(check, '.first()'), { profile: profileOf() }), matcher);
    isRefused(guard({ a: check }, picked(check, '.first()'), { profile: profileOf((raw) => { raw.locators.forbid.push('nth'); }) }), /the locator policy of the project forbids to pick an element by its place/, matcher);
  }
  // The event of the case: only where the atlas did not see the control in two parts of the page.
  const first: Parts = { stim: "page.getByRole('button', { name: 'Save' }).first()" };
  isAdmitted(guard({}, first, { pages: await pageWith(t, '- main:\n  - button "Save"\n  - button "Save"\n') }));
  isRefused(guard({}, first, { pages: await pageWith(t, '- navigation:\n  - button "Save"\n- main:\n  - button "Save"\n') }), /the atlas saw that control in different parts of the page/);
});

test('review, picks: the event takes no first of several controls that stand in different parts, however it finds them', async (t) => {
  const twice = (one: string, other = one): Promise<PageFacts[]> => pageWith(t, `- navigation:\n  - ${one}\n- main:\n  - ${other}\n`);
  const spread = /the atlas saw that control in different parts of the page/;
  const [buttons, fields, together] = [await twice('button "Save"'), await twice('textbox "Amount due"'), await pageWith(t, '- main:\n  - button "Save"\n  - button "Save"\n')];
  const first = (stim: string, pages: PageFacts[], before = stim): DraftFixVerdict => guard({ top: 'const NAME = String(Date.now());', stim: `page.${before}` }, { stim: `page.${stim}.first()` }, { pages });
  for (const [stim, pages] of [
    ["getByLabel('Amount')", fields], ["getByLabel('amount due', { exact: true })", fields], ['getByLabel(/^Amount/)', fields], ['getByLabel(NAME)', fields],
    ["getByText('Save')", buttons], ["getByTitle('save')", buttons], ["getByTestId('save-button')", buttons], ["getByTestId('saveJob')", buttons], ['getByTestId(NAME)', buttons],
    ["getByRole('button', { name: /save/i })", buttons], ["getByRole('button')", buttons], ["getByRole('button', { name: 'Sav' })", buttons],
  ] as Array<[string, PageFacts[]]>) {
    isRefused(first(stim, pages), spread, stim);
    isAdmitted(first(stim, together), `${stim}: in one part of the page`);
  }
  for (const [stim, pages] of [
    ["getByLabel('Amount', { exact: true })", fields], ["getByLabel('Note')", fields], ['getByLabel(/^Note/)', fields], ["getByText('Send')", buttons], ["getByTestId('job-panel')", buttons], ["getByRole('link', { name: 'Save' })", buttons],
  ] as Array<[string, PageFacts[]]>) isAdmitted(first(stim, pages), stim);
  // Two parts with one test id.
  const regions = [{ testid: 'job-list', tag: 'section', role: 'region', name: 'Open jobs' }, { testid: 'job-list', tag: 'section', role: 'region', name: 'Done jobs' }];
  isRefused(first("getByTestId('job-list')", await pageWith(t, '- main:\n  - region "Open jobs"\n  - region "Done jobs"\n', { testid_elements: regions })), spread);
  isAdmitted(first("getByTestId('job-list')", await pageWith(t, '- main:\n  - region "Open jobs"\n', { testid_elements: regions.slice(0, 1) })));
});

test('G0-P3-28: a check that something is absent, or how often it is there, takes no pick at all', () => {
  for (const matcher of ['not.toBeVisible()', 'toBeHidden()', 'toHaveCount(1)', "not.toHaveText('Failed')", 'toBeVisible({ visible: false })']) {
    const check = `await expect(page.getByRole('status'), 'jobs-001.1.a').${matcher};`;
    for (const pick of ['.first()', '.nth(0)', '.last()']) isRefused(guard({ a: check }, picked(check, pick)), /an assertion was changed/, `${matcher} ${pick}`);
  }
  const there = "await expect(page.getByRole('status'), 'jobs-001.1.a').toBeVisible();";
  for (const pick of ['.nth(0)', '.last()']) isRefused(guard({ a: there }, picked(there, pick)), /an assertion was changed/, pick);
});

const DRIFT = [{ role: 'button', designed: 'Save', observed: 'Save job' }];
const RENAMED: Parts = { b: CHECK_B.replace("'Save'", "'Save job'"), stim: "page.getByRole('button', { name: 'Save job' })" };
const RENAMED_PAGE = '- main:\n  - button "Save job"\n';

test('G0-P3-29: a name that the case designs for a control stays in every check, also in one of its state', async (t) => {
  const pages = await pageWith(t, RENAMED_PAGE);
  // Here nothing but the action of the step has the name, so what the atlas recorded may be used.
  isAdmitted(guard({}, RENAMED, { pages, drift: DRIFT, testCase: billingCase('change the amount to 42') }));
  for (const target of [{ role: 'button', name: 'Save' }, { role: 'button', label: 'Save' }] as Array<NonNullable<CaseStep['ui_targets']>[number]>) {
    for (const testCase of [{ ...SAVE_CASE, steps: [{ ...SAVE_CASE.steps[0], ui_targets: [target] }] }, { ...SAVE_CASE, ui_targets: [target] }]) isRefused(guard({}, RENAMED, { pages, drift: DRIFT, testCase }), /an assertion was changed/);
  }
});

test('G0-P3-30: a name that only the expected result of the step states stays, too', async (t) => {
  const pages = await pageWith(t, RENAMED_PAGE);
  const expecting = (expected: string): TestCase => ({ ...SAVE_CASE, steps: [{ ...SAVE_CASE.steps[0], expected }] });
  isRefused(guard({}, RENAMED, { pages, drift: DRIFT, testCase: expecting('the button "Save" can be pressed') }), /an assertion was changed/);
  isAdmitted(guard({}, RENAMED, { pages, drift: DRIFT, testCase: expecting('the job is saved') }), 'a part of another word is no name');
});

test('G0-P3-31: a page of a failed run is no drift, and drift that the atlas does not confirm is none', async (t) => {
  const snapshot = '- main:\n  - button "Save job"\n';
  for (const drift of [snapshot, [snapshot], { role: 'button', name: 'Save job' }, [{ role: 'button', observed: 'Save job' }]]) {
    isRefused(guard({}, RENAMED, { drift: drift as unknown as DraftFixInput['drift'] }), /do not come from the atlas/);
  }
  // Written like drift, but only the failed page shows that name.
  isRefused(guard({}, RENAMED, { drift: DRIFT, pages: await pageWith(t, '- main:\n  - button "Save"\n') }), /an assertion was changed/);
  isAdmitted(guard({}, RENAMED, { drift: DRIFT, pages: await pageWith(t, RENAMED_PAGE) }));
});

// ---------------------------------------------------------------- the page of a failure

const FENCE = '```';
const errorContext = (tree: string): string => `# Instructions\n\n- Following Playwright test failed.\n\n# Test info\n\n- Name: jobs\n\n# Error details\n\n${FENCE}\nError: x\n${FENCE}\n\n# Page snapshot\n\n${FENCE}yaml\n${tree}\n${FENCE}\n`;
const rows = (chars: number): string => Array.from({ length: Math.ceil(chars / 40) }, (_, n) => `  - listitem: job number ${String(n).padStart(6, '0')} is open`).join('\n');

test('G0-P3-32: the classifier reads the short excerpt, and its verdict is that of today', () => {
  const tree = `- main:\n${rows(10_000)}\n  - button "New job"`;
  assert.ok(tree.length > 10_000);
  const short = failureAriaExcerpt(errorContext(tree), [])!;
  assert.equal(MAX_ARIA_EXCERPT_CHARS, 4_096);
  assert.ok(short.truncated && short.text.length <= 4_096 && tree.startsWith(short.text), 'the start of the page, cut at a line');
  const missing = notFound('New job');
  const verdict = verdictOf(missing, { aria_excerpt: short.text });
  assert.deepEqual(verdict, { class: 'script', zone: 'script', reason: "click found no control: getByRole('button', { name: 'New job' })" });
  // The longer page would say something else. So it must never get here.
  const long = fixAriaExcerpt(errorContext(tree), [])!;
  assert.ok(long.text.includes('button "New job"'));
  assert.equal(verdictOf(missing, { aria_excerpt: long.text }).class, 'app-suspect');
});

test('G0-P3-33: the prompt of a draft fix shows an open dialog that stands at the end of a long page', () => {
  const tree = `- main:\n${rows(30_000)}\n- dialog "Session expired":\n  - heading "Session expired" [level=2]\n  - button "Sign in again"`;
  assert.ok(tree.length > 30_000);
  assert.equal(failureAriaExcerpt(errorContext(tree), [])!.text.includes('Session expired'), false);
  const page = fixAriaExcerpt(errorContext(tree), [])!;
  assert.equal(MAX_FIX_ARIA_EXCERPT_CHARS, 12_000);
  assert.ok(page.text.length <= MAX_FIX_ARIA_EXCERPT_CHARS && page.truncated);
  assert.ok(page.text.startsWith('- dialog "Session expired":\n  - heading "Session expired" [level=2]\n  - button "Sign in again"\n- main:\n'), page.text.slice(0, 200));
  const promptOf = (text: string, error = notFound('New job')): string => buildDraftFixPrompt({
    role: { id: 'automation-web', purpose: 'x' }, testCase: SAVE_CASE, specPath: LINT_PATH, specSource: specOf(), error, ariaExcerpt: { text, truncated: true }, profile: profileOf(), outputPath: 'work/fix.json',
  });
  for (const [what, prompt] of [['the excerpt', promptOf(page.text)], ['the whole page', promptOf(tree)], ['next to a long error', promptOf(page.text, `${notFound('New job')}${'x'.repeat(20_000)}`)]] as const) {
    assert.ok(byteLength(prompt) <= MAX_DRAFT_FIX_PROMPT_BYTES && MAX_DRAFT_FIX_PROMPT_BYTES === 24_000, `${what}: ${byteLength(prompt)} bytes`);
    for (const line of ['dialog \\"Session expired\\"', 'button \\"Sign in again\\"']) assert.ok(prompt.includes(line), `${what}: ${line}`);
  }
  // A page that fits stays as it is.
  const small = `- main:\n${rows(5_000)}\n- dialog "Notice":\n  - text: x`;
  assert.deepEqual(fixAriaExcerpt(errorContext(small), []), { text: small, untrusted: true, truncated: false });
});

test('prompt: the one change that a failure allows is said in words, and picks only where the project allows them', async (t) => {
  const line = repairLine(HIDDEN_CLICK, visibleTwinScopes(await atlasPages(t, TWIN_PAGE), HIDDEN_CLICK.target as { role: string; name: string }, ['desktop']));
  assert.match(line, /Only one change is allowed.*\[\{"role":"navigation","name":"Site"\}\]/);
  const promptOf = (profile: TargetProfile): string => buildDraftFixPrompt({ role: { id: 'automation-web', purpose: 'x' }, testCase: SAVE_CASE, specPath: LINT_PATH, specSource: specOf(), error: stuck(NOT_VISIBLE), onlyChange: line, profile, outputPath: 'work/fix.json' });
  assert.ok(promptOf(profileOf()).includes(`- ${line}\n`));
  assert.match(promptOf(profileOf()), /\.first\(\) may follow only in a positive toBeVisible or toBeAttached/);
  assert.doesNotMatch(promptOf(profileOf((raw) => { raw.locators.forbid.push('nth'); })), /\.first\(\) may follow/);
});

// ================================================================ EXP-P3-05 drafts that fail together

const EMPTY_CONTEXT: ClusterContext = { pages: [], not_seen_when_opened: [] };

test('G0-P3-34: a route that opened for the atlas is there, whatever many drafts say', () => {
  const failures = [1, 2, 3].map((n): FailedSpec => ({ case_id: `jobs-00${n}`, spec_path: `e2e/web/jobs-00${n}.spec.ts`, error: 'Error: page.goto: net::ERR_ABORTED at http://127.0.0.1:4010/invoices', step: { phase: 'oracle', itemKind: null } }));
  const causeWith = (states: ClusterContext['states']): string | undefined => {
    const [cluster] = detectFailureClusters(failures, 3, { ...EMPTY_CONTEXT, ...(states ? { states } : {}) });
    assert.deepEqual([cluster.kind, cluster.signature, cluster.case_ids.length], ['route', '/invoices', 3]);
    return cluster.cause;
  };
  assert.notEqual(causeWith([{ route: '/invoices', health: 'ok' }]), 'drift');
  assert.notEqual(causeWith([{ route: '/invoices', health: 'error-page' }, { route: '/invoices', health: 'ok' }]), 'drift', 'it opened for one actor');
  assert.notEqual(causeWith([{ route: '/jobs', health: 'error-page' }]), 'drift', 'nobody looked at this route');
  assert.notEqual(causeWith(undefined), 'drift');
  assert.equal(causeWith([{ route: '/invoices', health: 'error-page' }]), 'drift');
});

test('EXP-P3-05: a missing element is drift only when the cases name it and the atlas could have seen it', async (t) => {
  const page = await pageWith(t, '- main:\n  - heading "Jobs" [level=1]\n');
  const causeWith = ({ testCase = caseOf, pages = page }: { testCase?: (id: string) => TestCase; pages?: PageFacts[] } = {}): string | undefined => detectFailureClusters([1, 2, 3].map((n) => ({
    case_id: `jobs-00${n}`, spec_path: `e2e/web/jobs-00${n}.spec.ts`, error: notFound('New job'), step: { phase: 'oracle', itemKind: null }, test_case: testCase(`jobs-00${n}`), pages,
  })), 3, { pages: [{ nodes: page[0].controls, truncated: false }], not_seen_when_opened: [], states: page })[0].cause;
  assert.equal(causeWith(), 'drift');
  assert.equal(causeWith({ testCase: (id) => caseOf(id, { step: { action: 'add a job' } }) }), 'repairable', 'no case names it');
  assert.equal(causeWith({ pages: [{ ...page[0], overlays: 'discarded' }] }), 'repairable', 'it may stand in a dialog');
  assert.equal(causeWith({ pages: [{ ...page[0], responsive: 'not-captured' }] }), 'repairable', 'it may stand there on a phone');
  assert.equal(causeWith({ pages: [] }), 'repairable', 'nobody saw the page');
});

// ---------------------------------------------------------------- in the engine

const headOf = ({ id, title }: TestCase): string[] => [`// case: ${id}`, '// tickets: [none]', `// name: ${title}`, '// tags: [regression]', "import { test, expect } from '@playwright/test';", "import { open } from './support.ts';"];
const webSpec = (testCase: TestCase, scope = ''): string => [
  ...headOf(testCase), `test('${testCase.id}', async ({ page }) => {`, "  await open(page, '/jobs');",
  `  await page${scope}.getByRole('button', { name: 'New job' }).click();`, `  await expect(page.getByRole('listitem'), '${testCase.id}.1.a').toHaveText('Job 1');`, '});', '',
].join('\n');

type Rig = {
  ws: string;
  control: string;
  area: AreaCasesOutput;
  author: (testCase: TestCase) => string;
  fix: (testCase: TestCase, round: number) => object;
  /** Whether the provider refuses a call for now, which pauses the run. */
  isLimited: (req: JobRequest) => boolean;
  /** What a run of a spec says, by its text. */
  world: (caseId: string, source: string) => RunRecord;
  recorder: DiagnosticRunner;
  turnsPerCall: number;
  calls: JobRequest[];
  run: (extra?: Partial<EngineOptions>) => Promise<EngineOutcome>;
  /** The cases that a model was asked to fix, in the order of the questions. */
  asked: () => string[];
  fixes: () => JobRequest[];
  entry: (caseId: string) => LedgerEntry;
  source: (caseId: string) => string;
  drift: () => string[][];
  evidence: (caseId: string) => Record<string, any>;
};
const passed = (caseId: string): RunRecord => ({ caseId, ok: true });
const failedWith = (caseId: string, message: string, more: Partial<RunRecord> = {}, line: number | null = null): RunRecord => ({ caseId, ok: false, error: message, errors: [{ message, line }], failureClass: null, ...more });

function rig(t: Cleanup, cases: TestCase[], automation: Record<string, unknown> = {}): Rig {
  const root = tempDir(t);
  const project = path.join(root, 'project');
  const profile = rawProfile();
  Object.assign(profile.automation, automation);
  put(project, 'docs/PRD.md', '# Jobs\n\nThe jobs page lists every open job of the day.\n');
  put(project, 'qa/support.ts', SUPPORT);
  put(project, 'qa-project.yaml', YAML.stringify(profile));
  const ws = path.join(root, 'ws');
  const { controlDir: control } = initProjectWorkspace({ projectPath: path.join(project, 'qa-project.yaml'), workspaceDir: ws });
  const { statements } = JSON.parse(fs.readFileSync(path.join(ws, 'inputs', 'statement-inventory.json'), 'utf8')) as { statements: Array<{ id: string; text: string }> };
  const statement = statements.find(({ text }) => text.includes('lists every open job'))!.id;
  const own = JSON.parse(JSON.stringify(cases).replaceAll('PRD P1', statement)) as TestCase[];
  const area = { area: 'jobs', rules: [{ rule_id: 'R1', source: statement, condition: 'a job is open', expected: 'the list shows it' }], cases: own.map((testCase) => ({ ...testCase, group: 'group-jobs' })), clarifications: [] } as AreaCasesOutput;
  const specPath = (caseId: string): string => pinnedSpecPaths(area.cases).get(caseId)!;
  const read = (relative: string): string => fs.readFileSync(path.join(ws, relative), 'utf8');
  const runNow = (dir: string, caseId: string): RunRecord => self.world(caseId, fs.readFileSync(path.join(dir, specPath(caseId)), 'utf8'));
  const FIX = /^automation-web-draftfix-r(\d+):/;

  const self: Rig = {
    ws, control, area, author: (testCase) => webSpec(testCase), fix: () => ({ result: 'finding', finding: 'The button does not exist.' }), world: passed, recorder: async () => null, turnsPerCall: 1, calls: [], isLimited: () => false,
    fixes: () => self.calls.filter((req) => FIX.test(req.jobId)),
    asked: () => self.fixes().map((req) => req.jobId.split(':')[2]),
    entry: (caseId) => ledgerEntry(loadLedger(control), caseId)!,
    source: (caseId) => read(specPath(caseId)),
    drift: () => ((JSON.parse(read('work/automation/web-jobs.json')) as AutomationAreaOutput).drift_findings ?? []).map((entry) => entry.case_ids),
    evidence: (caseId) => JSON.parse(fs.readFileSync(path.join(control, 'stage5-evidence', `${caseId}.json`), 'utf8')) as Record<string, any>,
    run: (extra = {}) => runPipeline({
      workspaceDir: ws, adapters: { opencode: fake, fake }, concurrency: 1, autoAcceptStrategy: true, profile: profile as never, appBuild: 'build-a', pageTextCollector: async () => ({}), toStage: 'automation',
      suiteExecutor: async (_dir, selection) => (selection?.caseIds ?? area.cases.map(({ id }) => id)).map((caseId) => runNow(ws, caseId)),
      packetSpecRunner: async ({ workspaceDir, caseId }) => runNow(workspaceDir, caseId), packetDiagnosticRunner: (request) => self.recorder(request), zeroTurnBackoffMs: 0, ...extra,
    }),
  };
  const caseById = (id: string): TestCase => area.cases.find((testCase) => testCase.id === id)!;
  const answer = (req: JobRequest): unknown => {
    if (/^automation-web-packet:/.test(req.jobId)) {
      const specs = req.role.writes.filter((file) => file.endsWith('.spec.ts')).map((file) => {
        const testCase = area.cases.find(({ id }) => specPath(id) === file)!;
        fs.writeFileSync(path.join(ws, file), self.author(testCase));
        return { case_id: testCase.id, spec_path: file, missing_need: null };
      });
      return { packet_id: req.jobId.split(':')[2], specs, warning_opt_outs: [] };
    }
    const round = FIX.exec(req.jobId)?.[1];
    if (round !== undefined) {
      const caseId = req.jobId.split(':')[2];
      return { case_id: caseId, ...self.fix(caseById(caseId), Number(round)) };
    }
    if (req.role.id === 'strategist') return { groups: [{ id: 'group-jobs', area: 'jobs', title: 'The jobs', inputs: [statement], test_types: ['regression'], why: 'Core path' }], excluded: [] };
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
    if (self.isLimited(req)) return { status: 'rate_limited', error: 'slow down', usage: EMPTY_USAGE('fake'), toolTrace: [], denials: [], provider: req.provider, model: req.model } as AdapterResult;
    const parsed = answer(req);
    fs.rmSync(path.join(ws, req.outputPath), { force: true });
    return { status: 'ok', parsed, usage: { ...EMPTY_USAGE('fake'), inputTokens: 100, turns: FIX.test(req.jobId) ? self.turnsPerCall : 1 }, toolTrace: [], denials: [], provider: req.provider, model: req.model } as AdapterResult;
  });
  return self;
}
const patched = (source: string): object => ({ result: 'patched', spec_source: source });
const statusesOf = (r: Rig): string[] => r.area.cases.map(({ id }) => r.entry(id).status);
const TWIN_CAPTURE: EngineOptions['atlasCapture'] = async ({ route }) => (route === '/jobs' ? TWIN_PAGE : { snapshot: '- heading "404 Not Found" [level=1]', status: 404 });
const NO_FIX_PAST = /finding of the draft fix, which no check confirms: the application may be at fault as well as the draft, and no fix got past that: /;

/** One case whose click, after its first check, met a hidden button. */
function hiddenRig(t: Cleanup, automation: Record<string, unknown> = {}): Rig {
  const r = rig(t, [LATE_CASE], automation);
  r.author = () => lateSpec();
  r.world = (caseId, source) => failedWith(caseId, stuck(NOT_VISIBLE), {}, lineOf(source, "'New job'"));
  return r;
}

test('G0-P3-17: when no round gets past a hidden twin, the draft of the author is back and the case has failed', async (t) => {
  const r = hiddenRig(t, { max_draft_fix_rounds: 3 });
  r.fix = (_testCase, round) => patched(lateSpec(`page.getByRole('navigation').getByRole('button', { name: 'New job' }).click({ timeout: ${round}000 })`));
  const outcome = await r.run({ atlasCapture: TWIN_CAPTURE, toStage: undefined });
  assert.deepEqual([r.fixes().length, r.source('jobs-001') === lateSpec()], [3, true], outcome.message);
  const entry = r.entry('jobs-001');
  assert.deepEqual([entry.status, entry.accepted_once, entry.unverified_reason ?? null], ['failed', false, null]);
  assert.match(entry.evidence_refs.join('\n'), new RegExp(`${NO_FIX_PAST.source}.*no accepted run after 3 round`));
  // Stage 6 runs it and triage hears of it, as without the rule.
  assert.deepEqual([outcome.state.executionSummary!.failingCases, outcome.state.executionSummary!.unverifiedCases ?? []], [['jobs-001'], []]);
  assert.ok(r.calls.some((req) => req.role.id === 'triage-drafter'));
  assert.ok(r.fixes()[0].prompt.includes('Only one change is allowed: the click that failed met a hidden button'));

  // A repair that works is taken, one that proves nothing is not, and neither is one that only meets the next question.
  const works = hiddenRig(t);
  const scopedSpec = lateSpec(inPart("getByRole('navigation')"));
  const world = works.world;
  works.fix = () => patched(scopedSpec);
  works.world = (caseId, source) => (source === scopedSpec ? passed(caseId) : world(caseId, source));
  await works.run({ atlasCapture: TWIN_CAPTURE });
  assert.deepEqual([works.entry('jobs-001').status, works.source('jobs-001') === scopedSpec], ['verified-shared', true]);

  const unproven = hiddenRig(t);
  unproven.fix = works.fix;
  unproven.world = (caseId, source) => {
    if (source !== scopedSpec) return world(caseId, source);
    fs.appendFileSync(path.join(unproven.ws, pinnedSpecPaths(unproven.area.cases).get(caseId)!), '// changed by somebody else\n');
    return passed(caseId);
  };
  await unproven.run({ atlasCapture: TWIN_CAPTURE });
  assert.deepEqual([unproven.entry('jobs-001').status, unproven.source('jobs-001') === lateSpec()], ['failed', true], 'the check of the fix came to no result');
  assert.match(unproven.entry('jobs-001').evidence_refs.join('\n'), NO_FIX_PAST);

  const next = hiddenRig(t);
  next.fix = works.fix;
  next.world = (caseId, source) => (source === scopedSpec ? failedWith(caseId, 'Error: jobs-001.1.b\n\nexpect(locator).toHaveText(expected) failed\n\nExpected: "Job 1"\nReceived: "Nothing"') : world(caseId, source));
  await next.run({ atlasCapture: TWIN_CAPTURE });
  assert.deepEqual([next.entry('jobs-001').status, next.fixes().length, next.source('jobs-001') === lateSpec()], ['failed', 1, true]);

  // Without the atlas nothing opens a fix, and with the fix turned off nothing is lost.
  const blind = hiddenRig(t);
  await blind.run();
  assert.deepEqual([blind.entry('jobs-001').status, blind.fixes().length], ['failed', 0]);
  const off = hiddenRig(t, { max_draft_fix_rounds: 0 });
  await off.run({ atlasCapture: TWIN_CAPTURE });
  assert.deepEqual([off.entry('jobs-001').status, off.fixes().length], ['failed', 0]);
  assert.match(off.entry('jobs-001').evidence_refs.join('\n'), NO_FIX_PAST);
});

test('review, resume: a run that is paused between two rounds still knows why the draft of the author has failed', async (t) => {
  const scopedSpec = lateSpec(inPart("getByRole('navigation')"));
  /** The first fix gets past the hidden button and then finds no element, which alone would be the fault of the script. */
  const paused = async (kill = false): Promise<Rig> => {
    const r = hiddenRig(t, { max_draft_fix_rounds: 2 });
    const { world } = r;
    r.world = (caseId, source) => (source === lateSpec() ? world(caseId, source) : failedWith(caseId, notFound('New job'), {}, lineOf(source, "'New job'")));
    r.fix = (_testCase, round) => (round === 1 ? patched(scopedSpec) : { result: 'patched', spec_source: 'no test' });
    r.isLimited = (req) => {
      const isSecond = req.jobId.includes('-draftfix-r2:');
      if (isSecond && kill) throw new Error('killed');
      return isSecond;
    };
    if (kill) await assert.rejects(r.run({ atlasCapture: TWIN_CAPTURE }), /killed/);
    else assert.equal((await r.run({ atlasCapture: TWIN_CAPTURE })).status, 'paused_rate_limit');
    assert.deepEqual([r.entry('jobs-001').draft_fix_rounds, r.source('jobs-001') === scopedSpec], [1, true], 'the first round is over and its text is in place');
    assert.match(loadDraft(r.control, 'jobs-001')!.kept_failure!.reason, /hidden button "New job"/);
    r.isLimited = () => false;
    return r;
  };
  for (const kill of [false, true]) {
    const r = await paused(kill);
    const outcome = await r.run({ atlasCapture: TWIN_CAPTURE });
    assert.equal(outcome.status, 'completed', outcome.message);
    const entry = r.entry('jobs-001');
    assert.deepEqual([entry.status, entry.draft_fix_rounds >= 2, r.source('jobs-001') === lateSpec()], ['failed', true, true], entry.unverified_reason ?? '');
    assert.match(entry.evidence_refs.join('\n'), new RegExp(`${NO_FIX_PAST.source}.*hidden button "New job"`));
    // Nobody needs it any more once triage has heard of it.
    assert.equal(loadDraft(r.control, 'jobs-001')!.kept_failure, undefined);
  }

  // What another build did says nothing about this one.
  const rebuilt = await paused();
  await rebuilt.run({ atlasCapture: TWIN_CAPTURE, appBuild: 'build-b' });
  assert.deepEqual([rebuilt.entry('jobs-001').status, loadDraft(rebuilt.control, 'jobs-001')!.kept_failure], ['unverified', undefined]);

  // A record that nobody could read again is not saved.
  const draft = loadDraft(rebuilt.control, 'jobs-001')!;
  saveDraft(rebuilt.control, { ...draft, kept_failure: { reason: 'refused', event_refused: true } });
  assert.deepEqual(loadDraft(rebuilt.control, 'jobs-001')!.kept_failure, { reason: 'refused', event_refused: true });
  for (const wrong of [{ reason: '' }, { reason: 7 }, { reason: 'x', event_refused: false }, 'refused', null]) assert.throws(() => saveDraft(rebuilt.control, { ...draft, kept_failure: wrong as never }), /refusing to save/, JSON.stringify(wrong));
});

test('G0-P3-18: an action that found no control has no result when its rounds are used, as before', async (t) => {
  const r = hiddenRig(t, { max_draft_fix_rounds: 3 });
  r.world = (caseId, source) => failedWith(caseId, notFound('New job'), {}, lineOf(source, "'New job'"));
  r.fix = (_testCase, round) => patched(lateSpec(`page.getByRole('main').getByRole('button', { name: 'New job' }).click({ timeout: ${round}000 })`));
  await r.run({ atlasCapture: async () => ({ snapshot: '- main:\n  - heading "Jobs" [level=1]\n' }) });
  assert.deepEqual([r.entry('jobs-001').status, r.fixes().length, r.source('jobs-001') === lateSpec()], ['unverified', 3, true]);
  assert.match(r.entry('jobs-001').unverified_reason!, /no accepted run after 3 round\(s\) of the draft fix/);
  assert.doesNotMatch(r.entry('jobs-001').evidence_refs.join('\n'), NO_FIX_PAST);
});

test('engine: the longer page reaches the prompt of a fix and neither the classifier nor the evidence', async (t) => {
  const r = hiddenRig(t);
  const [short, long] = ['- main:\n  - heading "Jobs" [level=1]', '- dialog "Notice":\n  - button "New job"\n- main:\n  - heading "Jobs" [level=1]'];
  r.world = (caseId, source) => failedWith(caseId, notFound('New job'), { ariaExcerpt: { text: short, untrusted: true, truncated: true }, fixAriaExcerpt: { text: long, untrusted: true, truncated: true } }, lineOf(source, "'New job'"));
  await r.run();
  assert.equal(r.fixes().length, 1, 'with the longer page the classifier would have said that the control is there');
  assert.match(r.fixes()[0].prompt, /dialog \\"Notice\\"/);
  assert.equal(r.evidence('jobs-001').aria_excerpt.text, short);
});

const clusterCases = (): TestCase[] => [1, 2, 3, 4].map((n) => caseOf(`jobs-00${n}`));
const TWO_BUTTONS = "Error: locator.click: Error: strict mode violation: getByRole('button', { name: 'New job' }) resolved to 2 elements:\n    1) <button>New job</button>\n    2) <button>New job from template</button>\n";
const IN_MAIN = ".getByRole('main')";

test('G0-P3-35: a second draft leads when the first one gives up, and what repaired it is carried over', async (t) => {
  const r = rig(t, clusterCases());
  r.world = (caseId, source) => (source.includes(IN_MAIN) && caseId !== 'jobs-001' ? passed(caseId) : failedWith(caseId, TWO_BUTTONS));
  r.fix = (testCase) => patched(webSpec(testCase, IN_MAIN));
  const outcome = await r.run();
  assert.equal(outcome.status, 'completed', outcome.message);
  assert.deepEqual([...new Set(r.asked())], ['jobs-001', 'jobs-002'], 'two leads, and nobody else asks a model');
  assert.deepEqual(statusesOf(r), ['unverified', 'verified-shared', 'verified-shared', 'verified-shared']);
  assert.deepEqual(r.entry('jobs-003').evidence_refs, ['the locator that repaired another case: jobs-002']);
  for (const { id } of r.area.cases) assert.doesNotMatch(r.entry(id).unverified_reason ?? '', /so the cause is not this draft|no fix of/, 'nobody is given up unasked');

  // The same when the first one reports a finding, or goes on to fail in the application.
  for (const first of ['finding', 'application'] as const) {
    const other = rig(t, clusterCases());
    other.fix = (testCase) => (first === 'finding' && testCase.id === 'jobs-001' ? { result: 'finding', finding: 'There are two buttons.' } : patched(webSpec(testCase, IN_MAIN)));
    other.world = (caseId, source) => (!source.includes(IN_MAIN) ? failedWith(caseId, TWO_BUTTONS) : caseId === 'jobs-001' ? failedWith(caseId, 'Error: jobs-001.1.a\n\nexpect(locator).toHaveText(expected) failed\n\nExpected: "Job 1"\nReceived: "Nothing"') : passed(caseId));
    await other.run();
    assert.deepEqual([other.asked(), statusesOf(other)], [['jobs-001', 'jobs-002'], ['failed', 'verified-shared', 'verified-shared', 'verified-shared']], first);
  }
});

test('G0-P3-36: when both leads fail, every other draft gets a fix of its own as long as the area has turns', async (t) => {
  const r = rig(t, clusterCases());
  r.world = (caseId, source) => (source.includes(IN_MAIN) && ['jobs-003', 'jobs-004'].includes(caseId) ? passed(caseId) : failedWith(caseId, TWO_BUTTONS));
  r.fix = (testCase) => patched(webSpec(testCase, IN_MAIN));
  assert.equal((await r.run()).status, 'completed');
  assert.deepEqual([...new Set(r.asked())], ['jobs-001', 'jobs-002', 'jobs-003', 'jobs-004']);
  assert.deepEqual(statusesOf(r), ['unverified', 'unverified', 'verified-shared', 'verified-shared']);

  // An element that no page has is a finding, and its drafts still get their fix.
  const gone = rig(t, clusterCases());
  gone.world = (caseId) => failedWith(caseId, notFound('New job'), {}, 10);
  gone.author = (testCase) => webSpec(testCase).replace("  await page.getByRole('button'", `  await expect(page.getByRole('main'), '${testCase.id}.1.a').toBeVisible();\n  await page.getByRole('button'`);
  gone.fix = (testCase) => (testCase.id === 'jobs-004' ? { result: 'finding', finding: 'No page has the button.' } : patched(gone.author(testCase)));
  await gone.run({ atlasCapture: async () => ({ snapshot: '- main:\n  - heading "Jobs" [level=1]\n', look: { ...LOOK, mobile_snapshot: '- main:\n  - heading "Jobs" [level=1]\n' } }) });
  assert.deepEqual([...new Set(gone.asked())].length, 4);
  assert.deepEqual([statusesOf(gone), gone.drift()], [['unverified', 'unverified', 'unverified', 'failed'], [['jobs-001', 'jobs-002', 'jobs-003', 'jobs-004']]]);
});

test('EXP-P3-05: only an area without a turn left gives up on drafts that nobody tried to fix, and says so', async (t) => {
  const r = rig(t, clusterCases(), { area_turn_cap: 10, max_draft_fix_rounds: 1 });
  r.world = (caseId) => failedWith(caseId, TWO_BUTTONS);
  r.fix = (testCase) => patched(webSpec(testCase, IN_MAIN));
  r.turnsPerCall = 5;
  const outcome = await r.run();
  assert.deepEqual(r.asked(), ['jobs-001', 'jobs-002'], outcome.message);
  const untried = r.area.cases.map(({ id }) => r.entry(id)).filter(({ draft_fix_rounds: rounds }) => rounds === 0);
  assert.deepEqual(untried.map(({ case_id: id, status }) => [id, status]), [['jobs-003', 'unverified'], ['jobs-004', 'unverified']]);
  for (const { unverified_reason: reason } of untried) assert.match(reason!, /^turn-cap: 4 cases fail at the same locator .*turn cap reached/);
});
