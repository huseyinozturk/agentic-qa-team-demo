// Stage 5, round 2 (docs/adr/stage5-round2-spa-chained-setup-and-overlays.md): views
// that stay in the document, three slips of a setup, what plain buttons open, how to
// check a look, and the first question of a page that nobody signed in. `$0`: no model
// is called. The browser is real, and every application here is invented and answers on
// 127.0.0.1.
//
// The tests of Gate 0 carry their ids, G0-R2-01 to G0-R2-28.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { expect as playwrightExpect } from '@playwright/test';
import { chromium, request as playwrightRequest, type Browser, type BrowserContext, type Page } from 'playwright';
import { lockToOrigin } from '../broker/capture-auth.ts';
import { MAX_OVERLAY_PROBES, OVERLAY_TOTAL_TIMEOUT_MS, probeOverlays, type CloserLook, type OverlayRecord } from '../broker/page-probes.ts';
import { ancestors, foldedName, overlayCandidates, overlayTriggers, plainOverlayTriggers, readElements, type PageElement } from '../broker/page-structure.ts';
import { parse } from '../orchestrator/audit-rework.ts';
import { ATLAS_FILE, buildAtlas, loadAtlas, type AtlasPage } from '../orchestrator/stage5/atlas.ts';
import { classifyFailure } from '../orchestrator/stage5/classify.ts';
import { buildContractSlice, documentedBodyFields, loadContractIndex, type ContractSlice } from '../orchestrator/stage5/contract-slice.ts';
import { formatDiagnosticSummary, isDiagnosticRun, startDiagnosticRecorder, type DiagnosticCall, type DiagnosticRun, type DiagnosticTrace } from '../orchestrator/stage5/diagnostic-recorder.ts';
import { namesField, payloadChangeProblem, refusedFields } from '../orchestrator/stage5/doc-bound.ts';
import { checkDraftFix, type DraftFixVerdict } from '../orchestrator/stage5/draft-guard.ts';
import { planAreaPackets, type Packet } from '../orchestrator/stage5/plan.ts';
import { buildDraftFixPrompt, buildPacketAuthorPrompt, conditionalPromptTokens, draftFixPromptLimitBytes, MAX_DRAFT_FIX_PROMPT_BYTES, MAX_DRAFT_FIX_PROMPT_BYTES_LARGE, packetPromptOverheadTokens, PromptTooLargeError } from '../orchestrator/stage5/prompts.ts';
import { forbiddenCalls, readUpstream } from '../orchestrator/stage5/reach.ts';
import { byteLength, estimateTokens } from '../orchestrator/stage5/shared.ts';
import { loadBuiltinTokenMartProfile, validateTargetProfile, type TargetProfile } from '../profile.ts';
import type { AreaCasesOutput, CaseCheckItem, CaseStep, TestCase } from '../schemas.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
type Cleanup = { after: (fn: () => void | Promise<void>) => void };

function tempDir(t: Cleanup, prefix = 'round2-'): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const timesIn = (text: string, part: string): number => text.split(part).length - 1;

// ---------------------------------------------------------------- an application and a browser

let browser: Browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser.close(); });

type Answer = string | { status?: number; type?: string; headers?: http.OutgoingHttpHeaders; body?: string };
type App = { url: string; requests: string[] };
const document_ = (body: string): string => `<!doctype html><html lang="en"><head><link rel="icon" href="data:,"></head><body>${body}</body></html>`;

async function startApp(t: Cleanup, answer: (target: { method: string; path: string }) => Answer): Promise<App> {
  const app: App = { url: '', requests: [] };
  const server = http.createServer((req, res) => {
    const at = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    app.requests.push(`${req.method} ${at}`);
    req.resume();
    const given = answer({ method: req.method ?? '', path: at });
    const { status = 200, type = 'text/html; charset=utf-8', headers = {}, body = '' } = typeof given === 'string' ? { body: document_(given) } : given;
    res.writeHead(status, { 'content-type': type, ...headers }).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  app.url = ['http:', '', `127.0.0.1:${(server.address() as AddressInfo).port}`].join('/');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return app;
}

type Visit = { context: BrowserContext; page: Page; unchanged: () => Promise<boolean> };
/** The page as the worker has it when it is about to look closer. */
async function visit(t: Cleanup, url: string): Promise<Visit> {
  const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
  t.after(() => context.close());
  const page = await context.newPage();
  await page.goto(url);
  await page.waitForLoadState('networkidle', { timeout: 2_000 }).catch(() => {});
  const lock = await lockToOrigin(context, page, new URL(url).origin, { underWay: () => false, origins: [] }, (route) => route.continue());
  return { context, page, unchanged: async () => lock.violation() === null };
}
type Clicked = { overlays: OverlayRecord[] | 'discarded'; clicked: string[] };
async function overlaysAt(t: Cleanup, url: string): Promise<Clicked> {
  const seen = await visit(t, url);
  const overlays = await probeOverlays({ browser, ...seen, ownOrigins: [new URL(url).origin] });
  return { overlays, clicked: await seen.page.evaluate(() => (window as unknown as { clicked?: string[] }).clicked ?? []) };
}
async function elementsAt(t: Cleanup, url: string): Promise<PageElement[]> {
  const { context, page } = await visit(t, url);
  return readElements(await context.newCDPSession(page));
}

/** Notes every click, and opens an overlay that closes on Escape, as component libraries build it. */
const SCRIPT = `
  window.clicked = [];
  addEventListener('click', (event) => { const button = event.target.closest('button'); if (button) clicked.push(button.textContent.trim()); }, true);
  function overlay(role, name, html) {
    const box = document.createElement('div');
    box.setAttribute('role', role);
    if (name) box.setAttribute('aria-label', name);
    box.innerHTML = html;
    document.body.append(box);
    const close = (event) => { if (event.key === 'Escape') { box.remove(); removeEventListener('keydown', close); } };
    addEventListener('keydown', close);
  }`;
const opening = (role: string, name: string, html: string): string => `onclick="overlay('${role}', '${name}', '${html.replaceAll('"', '&quot;')}')"`;

// ---------------------------------------------------------------- cases, packets and prompts

const rawProfile = (): Record<string, any> => ({
  version: 1,
  project: 'record-office',
  sources: { docs: [{ path: 'docs/PRD.md', prefix: 'PRD', kind: 'prd' }], tickets: { path: 'docs/tickets.json', key_pattern: '^RO-\\d+$' }, intake_mode: 'free-text', hierarchy: ['PRD'] },
  surfaces: { api: { base_url: 'http://127.0.0.1:4010', enabled: true, health_path: '/health' }, web: { base_url: 'http://127.0.0.1:4010', enabled: true } },
  target: { allow_hosts: ['127.0.0.1'], environment: 'test', routes: ['/records'] },
  // Nobody signs in, so the packets look at the pages of a visitor.
  actors: { visitor: { role: 'anonymous' } },
  domain: { money_minor_units: 2, timezone: 'UTC', state_sets: { record: ['open', 'closed'] } },
  locators: { strategy: 'semantic-first', testids: 'all', forbid: ['css', 'xpath'] },
  harness: {
    prompt_facts: {
      tracker_statuses: 'Every open ticket counts.', analyst_service_note: 'Use only the declared services.', api_helper_line: 'These are API cases: use apiCall from ./support.ts.',
      web_locator_line: 'These are web cases: find an element as a user does.', spec_forbidden_line: 'NEVER write a credential into a spec.',
    },
  },
  test_design: { method: 'test-case-design@1', enforce: true },
});
function visitorProfile(): TargetProfile {
  const result = validateTargetProfile(rawProfile());
  if ('errors' in result) throw new Error(result.errors.join('\n'));
  return result.profile;
}

const item = (id: string, kind: CaseCheckItem['kind'], text: string, over: Partial<CaseCheckItem> = {}): CaseCheckItem => ({ id, kind, text, source: 'PRD P1', ...over }) as CaseCheckItem;
const step = (kind: CaseStep['kind'], action: string, items: CaseCheckItem[], over: Partial<CaseStep> = {}): CaseStep => ({ kind, action, expected: 'as the items say', sources: ['PRD P1'], items, ...over }) as CaseStep;
const pageCase = (id: string, expected = 'the list shows the record', over: Partial<TestCase> = {}): TestCase => ({
  id, title: 'The visitor opens the list', type: 'regression', suite: 'regression', group: 'G1', tickets: [], status: 'ready', covers_rules: ['R1'], can_fail_rationale: 'The list stays empty when the rule is broken.',
  steps: [step('check', 'open /records', [item(`${id}.1.a`, 'expectation', 'the list shows the record')], { route: '/records', expected })], ...over,
}) as TestCase;

const ROLES = { web: { id: 'automation-web', purpose: 'Write the spec.' }, api: { id: 'automation-api', purpose: 'Write the spec.' } };
function packetOf(cases: TestCase[], { kind = 'web', profile = visitorProfile(), window = 128_000 }: { kind?: 'api' | 'web'; profile?: TargetProfile; window?: number } = {}): Packet {
  const area = { area: 'records', rules: [], cases, clarifications: [] } as unknown as AreaCasesOutput;
  const { packets } = planAreaPackets({ area, kind, profile, contextWindowTokens: window });
  assert.equal(packets.length, 1);
  return packets[0];
}
function promptOf(cases: TestCase[], over: { kind?: 'api' | 'web'; profile?: TargetProfile; packet?: Packet } = {}): string {
  const { kind = 'web', profile = visitorProfile() } = over;
  const packet = over.packet ?? packetOf(cases, { kind, profile });
  return buildPacketAuthorPrompt({ role: ROLES[kind], packet, profile, atlas: kind === 'web' ? { text: '', omitted_states: 0 } : null, helpers: null, contract: null, outputPath: 'work/x.json' });
}
const apiCase = (id: string): TestCase => pageCase(id, undefined, { type: 'api' });
const fixPrompt = (testCase: TestCase, over: Partial<Parameters<typeof buildDraftFixPrompt>[0]> = {}): string =>
  buildDraftFixPrompt({ role: ROLES.web, testCase, specPath: `e2e/web/${testCase.id}.spec.ts`, specSource: 'x', error: 'locator not found', profile: visitorProfile(), outputPath: 'work/x.json', ...over });

const HIDDEN_LINE = '- A view, panel or control that a case calls hidden, absent or not shown: assert `toBeHidden()`, never `toHaveCount(0)`, which a mounted hidden element fails; count 0 only when the case says not in the DOM.';
const DIRECT_LINE = "- Assert a value directly, never `expect(ok ? 'yes' : 'no').toBe('yes')`.";
const BACKGROUND_LINE = '- A background of `rgba(0, 0, 0, 0)` is transparent, never #000000: compare the first ancestor whose background-color is not transparent with the color of the case.';
const FONT_LINE = '- font-family: compare its first family, without quotes and case, with the font of the case. A length in px may differ from the case by less than 0.5px, a unitless ratio by less than 0.01, and no more.';
const LAYOUT_LINE = '- Columns, stacking and a message below a field: compare getBoundingClientRect() (equal top within 2px for one row, a larger top for each stacked card, the message top >= the field bottom - 2), never class names or grid-template-columns.';

// ---------------------------------------------------------------- a spec, its documents and its trace

const FENCE = '```';
const RECORDS_MD = `# Records

### POST /records

| Field | Type | Required | Rules |
|---|---|---|---|
| \`title\` | string | yes | 3-80 characters |
| \`receiptRef\` | string | no | 1-40 characters |
| \`handoverStage\` | string | no | one of \`early\`, \`late\` |
| \`sharedRef\` | string | no | 1-40 characters |
| \`date\` | string | no | 1-40 characters |
| \`boxRef\` | string | no | 1-40 characters |
| \`shelfRef\` | string | no | 1-40 characters |
| \`rowRef\` | string | no | 1-40 characters |

**Response** \`201\`

${FENCE}json
{ "id": "r-1", "title": "Harbour plan" }
${FENCE}

### POST /records/:id/submit

| Field | Type | Required | Rules |
|---|---|---|---|
| \`comment\` | string | no | 3-200 characters |
| \`sharedRef\` | string | no | 1-40 characters |
| \`folderId\` | string | no | 1-40 characters |

**Response** \`200\`

${FENCE}json
{ "id": "r-1", "status": "submitted" }
${FENCE}

### POST /records/:id/close

| Field | Type | Required | Rules |
|---|---|---|---|
| \`receiptRef\` | string | no | 1-40 characters |

### POST /folders

| Field | Type | Required | Rules |
|---|---|---|---|
| \`name\` | string | yes | 3-80 characters |
| \`receiptRef\` | string | no | 1-40 characters |

**Response** \`201\`

${FENCE}json
{ "id": "f-1" }
${FENCE}

### POST /labels

| Field | Type | Required | Rules |
|---|---|---|---|
| \`name\` | string | yes | 3-80 characters |
| \`receiptRef\` | string | no | 1-40 characters |

### POST /claims

| Field | Type | Required | Rules |
|---|---|---|---|
| \`amount\` | integer | yes | between 1 and 500000 |
| \`category\` | string | no | one of \`meals\`, \`travel\` |
| \`grade\` | string | no | one of \`Meals\`, \`Travel\` |
| \`branch\` | string | no | one of \`meals\`, \`MEALS\` |
| \`street\` | string | no | one of \`STRASSE\`, \`WEG\` |
| \`expenseDate\` | string | yes | 1-40 characters |
| \`costCenter\` | string | yes | 1-40 characters |
| \`postedOn\` | string | no | 1-40 characters |
| \`period.from\` | string | no | 1-40 characters |

**Response** \`201\`

${FENCE}json
{ "id": "c-1" }
${FENCE}

### POST /claims/:id/move

| Field | Type | Required | Rules |
|---|---|---|---|
| \`category\` | string | no | one of \`meals\`, \`travel\` |
| \`expenseDate\` | string | yes | 1-40 characters |

### POST /claims/:id/check

| Field | Type | Required | Rules |
|---|---|---|---|
| \`comment\` | string | no | 3-200 characters |

### GET /totals

**Response** \`200\`

${FENCE}json
{ "counted": 1 }
${FENCE}
`;

const callOf = (index: number, target: string, status: number, over: Partial<DiagnosticCall> = {}): DiagnosticCall => {
  const [method, to] = target.split(' ');
  return { index, method, path: to, status, content_type: 'application/json', response_shape: { ok: 'boolean' }, error_code: null, validation_fields: [], truncated: false, refused: null, ...over };
};
const traceOf = (calls: DiagnosticCall[]): DiagnosticTrace => ({ version: 1, untrusted: true, calls, total_calls: calls.length, truncated: false });
/** A refusal that names its fields one by one. */
const refusing = (index: number, target: string, fields: string[], over: Partial<DiagnosticCall> = {}): DiagnosticCall =>
  callOf(index, target, 422, { error_code: 'VALIDATION_FAILED', response_shape: null, validation_fields: fields.map((field) => ({ field, message: 'the value is missing' })), ...over });
/** A refusal that says it in its code or its message alone. */
const saying = (index: number, target: string, code: string, message: string, over: Partial<DiagnosticCall> = {}): DiagnosticCall =>
  callOf(index, target, 400, { error_code: code, response_shape: { error: { code: 'string', message: 'string' } }, validation_fields: [{ field: null, message }], ...over });

const HEAD = (id: string): string[] => [`// case: ${id}`, '// tickets: [none]', '// name: What is closed counts', '// tags: [regression]', "import { test, expect } from '@playwright/test';", "import { apiCall, tokenOf } from './support.ts';"];
const OUTCOME = (id: string): string[] => ["  const totals = await apiCall('GET', '/totals');", `  expect(totals.body.counted, '${id}.2.a').toBe(1);`, '});', ''];

/** A case that closes something. Its setup says nothing about any field, unless a test adds it. */
const recordCase = (setup: Partial<CaseStep> = {}, more: Partial<TestCase> = {}): TestCase => ({
  id: 'rec-001', title: 'What is closed counts', type: 'api', suite: 'regression', group: 'G1', tickets: [], status: 'ready', covers_rules: ['R1'], can_fail_rationale: 'The count stays the same when the rule is broken.',
  steps: [
    step('setup', 'something was handed in', [item('rec-001.1.a', 'setup', 'there is something'), item('rec-001.1.b', 'setup', 'it is handed in')], setup),
    step('check', 'close it and send GET /totals', [item('rec-001.2.a', 'expectation', 'it is counted', { expected_value: 1 })]),
  ],
  stimulus_contract: { kind: 'state-change', stimulus_marker: 'close', stimulus_action: 'Somebody closes it', outcome_item_ids: ['rec-001.2.a'], discriminating_data: 'Nothing was counted before' },
  ...more,
}) as TestCase;

const slice: ContractSlice = (() => {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'round2-docs-')));
  try {
    fs.mkdirSync(path.join(ws, 'inputs', 'docs'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'inputs', 'docs', 'API.md'), RECORDS_MD);
    return buildContractSlice(loadContractIndex(ws), [recordCase()], { indexAlone: true })!;
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
})();

type RecordParts = {
  /** What the first call sends, and the whole statement of it. */ record: string; created: string;
  /** Lines above the test, between the two setup calls, in the event and after it. */ top: string; between: string; inEvent: string; late: string;
  /** The later call of the setup, and what the event sends. */ submit: string; event: string;
};
const SUBMIT = "const sent = await apiCall('POST', `/records/${created.body.id}/submit`, { comment: 'please' });\n  expect(sent.status, 'rec-001.1.b').toBe(200);";
const recordSpec = (over: Partial<RecordParts> = {}): string => {
  const parts: RecordParts = { record: "{ title: 'Harbour plan' }", created: '', top: '', between: '', inEvent: '', late: '', submit: SUBMIT, event: '', ...over };
  return [
    ...HEAD('rec-001'), ...(parts.top ? [parts.top] : []), '', "test('rec-001', async ({ page }) => {",
    `  ${parts.created || `const created = await apiCall('POST', '/records', ${parts.record});`}`, "  expect(created.status, 'rec-001.1.a').toBe(201);", ...(parts.between ? [`  ${parts.between}`] : []), ...(parts.submit ? [`  ${parts.submit}`] : []),
    "  await test.step('stimulus: close', async () => {", ...(parts.inEvent ? [`    ${parts.inEvent}`] : []), `    await apiCall('POST', \`/records/\${created.body.id}/close\`${parts.event});`, '  });', ...(parts.late ? [`  ${parts.late}`] : []),
    ...OUTCOME('rec-001'),
  ].join('\n');
};
const MADE = callOf(1, 'POST /records', 201, { response_shape: { id: 'string', title: 'string' } });
const NOT_TAKEN = (...fields: string[]): DiagnosticCall => refusing(2, 'POST /records/{id}/submit', fields);
const NEEDS_RECEIPT = [MADE, NOT_TAKEN('receiptRef')];
const WITH_RECEIPT = "{ title: 'Harbour plan', receiptRef: 'r-1' }";

const claimCase = (setup: Partial<CaseStep> = {}, more: Partial<TestCase> = {}): TestCase => {
  const text = JSON.stringify(recordCase()).replaceAll('rec-001', 'cla-001');
  const base = JSON.parse(text) as TestCase;
  return { ...base, steps: [{ ...base.steps[0], items: [item('cla-001.1.a', 'setup', 'there is something')], ...setup } as CaseStep, base.steps[1]], ...more } as TestCase;
};
type ClaimParts = { top: string; claim: string; created: string; between: string; path: string; inEvent: string; event: string; late: string };
const claimSpec = (over: Partial<ClaimParts> = {}): string => {
  const parts: ClaimParts = { top: '', claim: '{ amount: 4200 }', created: '', between: '', path: '/claims', inEvent: '', event: '', late: '', ...over };
  return [
    ...HEAD('cla-001'), ...(parts.top ? [parts.top] : []), '', "test('cla-001', async ({ page }) => {",
    `  ${parts.created || `const created = await apiCall('POST', '${parts.path}', ${parts.claim});`}`, "  expect(created.status, 'cla-001.1.a').toBe(201);", ...(parts.between ? [`  ${parts.between}`] : []),
    "  await test.step('stimulus: close', async () => {", ...(parts.inEvent ? [`    ${parts.inEvent}`] : []), `    await apiCall('POST', \`/claims/\${created.body.id}/move\`${parts.event});`, '  });', ...(parts.late ? [`  ${parts.late}`] : []),
    ...OUTCOME('cla-001'),
  ].join('\n');
};

type Patch<P> = { what: string; from?: Partial<P>; to: Partial<P>; first?: Partial<P>; calls?: DiagnosticCall[]; testCase?: TestCase; problem?: RegExp };
type Judged = Array<{ what: string; verdict: DraftFixVerdict; problem?: RegExp }>;
const judgeWith = <P>(spec: (parts?: Partial<P>) => string, usual: DiagnosticCall[], usualCase: TestCase) => (patches: ReadonlyArray<Patch<P>>): Judged =>
  patches.map(({ what, from, to, first, calls = usual, testCase = usualCase, problem }) => ({
    what, problem, verdict: checkDraftFix({
      beforeSource: spec(from), afterSource: spec(to), ...(first ? { originalSource: spec(first) } : {}), testCase, specPath: `e2e/web/${testCase.id}.spec.ts`, contractSlice: slice, diagnosticTrace: traceOf(calls),
    }),
  }));
const judgeRecords = judgeWith<RecordParts>(recordSpec, NEEDS_RECEIPT, recordCase());
function allPass(results: Judged): void {
  assert.deepEqual(results.filter(({ verdict }) => !verdict.ok).map(({ what, verdict }) => `${what}: ${verdict.problems.join('; ')}`), []);
}
function nonePasses(results: Judged): void {
  assert.deepEqual(results.filter(({ verdict }) => verdict.ok).map(({ what }) => what), [], 'no patch of this list may pass');
  for (const { what, verdict, problem } of results) if (problem) assert.match(verdict.problems.join('\n'), problem, what);
}

test('fixtures: the documents say what the tests below count on', () => {
  assert.deepEqual([...documentedBodyFields(slice, 'POST', '/records')].sort(), ['boxRef', 'date', 'handoverStage', 'receiptRef', 'rowRef', 'sharedRef', 'shelfRef', 'title']);
  assert.deepEqual([...documentedBodyFields(slice, 'POST', '/records/{}/submit')].sort(), ['comment', 'folderId', 'sharedRef']);
  assert.ok(documentedBodyFields(slice, 'POST', '/claims').has('period.from') && !documentedBodyFields(slice, 'POST', '/claims').has('period'));
  assert.equal(documentedBodyFields(slice, 'POST', '/visits').size, 0);
});

// ================================================================ EXP-R2-01, a view that stays in the document

test('G0-R2-01 prompt: every web author hears once how to check what is hidden, and nobody else does', () => {
  const bench = loadBuiltinTokenMartProfile();
  assert.ok(byteLength(HIDDEN_LINE) <= 210, `${byteLength(HIDDEN_LINE)} bytes`);
  for (const [name, web] of [['a visitor', promptOf([pageCase('rec-001')])], ['the bench', promptOf([pageCase('rec-001', undefined, { steps: [step('check', 'look', [item('rec-001.1.a', 'expectation', 'it is there')])] })], { profile: bench })]] as const) {
    assert.equal(web.split('\n').filter((line) => line === HIDDEN_LINE).length, 1, name);
    assert.equal(timesIn(web, 'toHaveCount(0)'), 1, name);
  }
  for (const profile of [visitorProfile(), bench]) assert.doesNotMatch(promptOf([apiCase('rec-001')], { kind: 'api', profile }), /toBeHidden|toHaveCount/);
  for (const testCase of [pageCase('rec-001'), apiCase('rec-001')]) assert.doesNotMatch(fixPrompt(testCase, { contract: () => slice }), /toBeHidden|toHaveCount/);
});

test('G0-R2-02 guard: no fix turns an absent element into a hidden one', () => {
  const spec = (check: string): string => [...HEAD('rec-001'), '', "test('rec-001', async ({ page }) => {", "  await page.goto('/records');", `  ${check}`, '});', ''].join('\n');
  const [list, id] = ["page.getByRole('button', { name: 'Approve' })", "'rec-001.1.a'"];
  const verdictOf = (from: string, to: string): DraftFixVerdict => checkDraftFix({ beforeSource: spec(from), afterSource: spec(to), testCase: pageCase('rec-001'), specPath: 'e2e/web/rec-001.spec.ts', contractSlice: slice, diagnosticTrace: traceOf([]) });
  const count = `await expect(${list}, ${id}).toHaveCount(0);`;
  for (const [matcher, says] of [['toBeHidden()', /the matcher toHaveCount became toBeHidden/], ['not.toBeVisible()', /the matcher toHaveCount became toBeVisible/]] as const) {
    const { ok, problems } = verdictOf(count, `await expect(${list}, ${id}).${matcher};`);
    assert.equal(ok, false, matcher);
    assert.ok(problems.some((problem) => problem.startsWith('an assertion was changed, moved or removed') && says.test(problem)), problems.join('\n'));
  }
  assert.equal(verdictOf(`expect(await ${list}.count(), ${id}).toBe(0);`, `await expect(${list}, ${id}).toBeHidden();`).ok, false);
});

test('G0-R2-03 classifier: a control that should not be there stays a question about the application', () => {
  const error = ['Error: expect(locator).toHaveCount(expected) failed', '', "Locator:  getByRole('button', { name: 'Approve' })", 'Expected: 0', 'Received: 1', 'Timeout:  5000ms', '', 'Call log:', '  - Expect "toHaveCount" with timeout 5000ms',
    "  - waiting for getByRole('button', { name: 'Approve' })", '    14 × locator resolved to 1 element', '       - unexpected value "1"', ''].join('\n');
  const verdict = classifyFailure({ error, step: { phase: 'oracle', itemId: 'rec-001.1.a', itemKind: 'expectation', line: 9 }, test_case: pageCase('rec-001'), aria_excerpt: '- main:\n  - button "Approve"' });
  assert.deepEqual([verdict.class, verdict.zone, verdict.repair], ['app-suspect', 'oracle', undefined]);
});

test('G0-R2-04 browser: toBeHidden fails on a visible control and holds for a mounted and for an absent one', async (t) => {
  const app = await startApp(t, ({ path: at }) => `<main><h1>Records</h1>${{ '/visible': '<button>Approve</button>', '/hidden': '<div hidden><button>Approve</button></div>', '/none': '<div style="display:none"><button>Approve</button></div>', '/absent': '' }[at] ?? ''}</main>`);
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  const holds = async (at: string, check: 'toBeHidden' | 'toHaveCount'): Promise<boolean> => {
    await page.goto(`${app.url}${at}`);
    // By its place in the document, so that both matchers look at the same element.
    const button = check === 'toBeHidden' ? page.getByRole('button', { name: 'Approve' }) : page.locator('button');
    const asserted = playwrightExpect(button);
    return (check === 'toBeHidden' ? asserted.toBeHidden({ timeout: 300 }) : asserted.toHaveCount(0, { timeout: 300 })).then(() => true, () => false);
  };
  assert.deepEqual([await holds('/visible', 'toBeHidden'), await holds('/hidden', 'toBeHidden'), await holds('/none', 'toBeHidden'), await holds('/absent', 'toBeHidden')], [false, true, true, true]);
  assert.deepEqual([await holds('/hidden', 'toHaveCount'), await holds('/absent', 'toHaveCount')], [false, true], 'the slip that the line is about');
});

// ================================================================ EXP-R2-02a, a refusal further down the setup

test('G0-R2-05 chained setup: the first call gets the field that a later one was refused over', () => {
  const results = judgeRecords([
    { what: 'a field that the refusal names', to: { record: WITH_RECEIPT } },
  ]);
  allPass(results);
  // The documents and the application do not agree here, so somebody hears of it.
  assert.match(results[0].verdict.driftNotes!.join('\n'), /POST \/records\/\{\} ?\/submit refused the setup over receiptRef, which only POST \/records documents/);
});

test('chained setup: the same repair in the other forms that a draft can have', () => {
  const helper = (record: string): Partial<RecordParts> => ({
    top: `async function createRecord() {\n  return apiCall('POST', '/records', ${record});\n}\nconst submit = async (id: string) => apiCall('POST', \`/records/\${id}/submit\`, { comment: 'please' });`,
    created: 'const created = await createRecord();', submit: "const sent = await submit(created.body.id);\n  expect(sent.status, 'rec-001.1.b').toBe(200);",
  });
  const both = (record: string): Partial<RecordParts> => ({
    top: `async function prepare() {\n  const answer = await apiCall('POST', '/records', ${record});\n  await apiCall('POST', \`/records/\${answer.body.id}/submit\`, { comment: 'please' });\n  return answer;\n}`,
    created: 'const created = await prepare();', submit: '',
  });
  const code = [MADE, saying(2, 'POST /records/{id}/submit', 'RECEIPT_REF_MISSING', 'The record cannot be handed in.')];
  const details = [MADE, saying(2, 'POST /records/{id}/submit', 'INCOMPLETE', 'The record cannot be handed in.', { response_shape: { error: { code: 'string', message: 'string', details: { receiptRef: 'null' } } } })];
  allPass(judgeRecords([
    { what: 'functions of the spec', from: helper("{ title: 'Harbour plan' }"), to: helper(WITH_RECEIPT) },
    { what: 'one function for both calls', from: both("{ title: 'Harbour plan' }"), to: both(WITH_RECEIPT) },
    { what: 'a payload with a name', from: { created: "const plan = { title: 'Harbour plan' };\n  const created = await apiCall('POST', '/records', plan);" }, to: { created: "const plan = { title: 'Harbour plan', receiptRef: 'r-1' };\n  const created = await apiCall('POST', '/records', plan);" } },
    { what: 'the id in the body of the later call', from: { submit: SUBMIT.replace('${created.body.id}', '7').replace("comment: 'please'", 'folderId: created.body.id') }, to: { record: WITH_RECEIPT, submit: SUBMIT.replace('${created.body.id}', '7').replace("comment: 'please'", 'folderId: created.body.id') } },
    { what: 'a refusal that says the field in its code', to: { record: WITH_RECEIPT }, calls: code },
    { what: 'a refusal that says the field in its details', to: { record: WITH_RECEIPT }, calls: details },
    { what: 'a value of a documented list', to: { record: "{ title: 'Harbour plan', handoverStage: 'late' }" }, calls: [MADE, NOT_TAKEN('handoverStage')] },
    { what: 'the three fields that one refusal names', to: { record: "{ title: 'Harbour plan', receiptRef: 'r-1', boxRef: 'b-1', shelfRef: 's-1' }" }, calls: [MADE, NOT_TAKEN('receiptRef', 'boxRef', 'shelfRef')] },
    { what: 'calls that the recorder saw the spec send', to: { record: WITH_RECEIPT }, calls: NEEDS_RECEIPT.map((call) => ({ ...call, client: 'node' as const })) },
    { what: 'a page that was told the same before', to: { record: WITH_RECEIPT }, calls: [MADE, { ...NOT_TAKEN('boxRef'), client: 'browser' }, { ...NOT_TAKEN('receiptRef'), index: 3, client: 'node' }] },
  ]));
});

test('G0-R2-06 chained setup: without every part of the proof the first call stays as it is', () => {
  const later = (status: number): DiagnosticCall[] => [MADE, { ...NOT_TAKEN('receiptRef'), status }];
  const [submitted, folder] = [SUBMIT, "const folder = await apiCall('POST', '/folders', { name: 'Harbour' });"];
  const labels = (body: string): string => `await apiCall('POST', '/labels', ${body});`;
  const unrelated = payloadChangeProblem(slice, { method: 'POST', path: '/labels' }, ['receiptRef'], undefined, 'r-1', recordCase());
  assert.equal(unrelated, 'no document says that receiptRef is required');
  const results = judgeRecords([
    { what: '(a) the later call is in the event', from: { submit: '', inEvent: submitted }, to: { submit: '', inEvent: submitted, record: WITH_RECEIPT } },
    { what: '(b) the later call comes after the event', from: { submit: '', late: submitted }, to: { submit: '', late: submitted, record: WITH_RECEIPT } },
    { what: '(c) a common word of a message', to: { record: "{ title: 'Harbour plan', date: 'soon' }" }, calls: [MADE, saying(2, 'POST /records/{id}/submit', 'INVALID', 'date is invalid')] },
    { what: '(d) a field that the later call documents itself', to: { record: "{ title: 'Harbour plan', sharedRef: 's-1' }" }, calls: [MADE, NOT_TAKEN('sharedRef')] },
    { what: '(e) a later call that uses nothing of the first', from: { submit: submitted.replace('${created.body.id}', '7') }, to: { submit: submitted.replace('${created.body.id}', '7'), record: WITH_RECEIPT } },
    { what: '(f) two calls that could both lack the field', from: { between: folder, submit: submitted.replace("comment: 'please'", 'folderId: folder.body.id') }, to: { between: folder, submit: submitted.replace("comment: 'please'", 'folderId: folder.body.id'), record: WITH_RECEIPT },
      calls: [MADE, callOf(2, 'POST /folders', 201), { ...NOT_TAKEN('receiptRef'), index: 3 }] },
    { what: '(g) another field of the call changes, too', to: { record: "{ title: 'Harbour map', receiptRef: 'r-1' }" } },
    { what: '(h) a second field that the refusal does not name', to: { record: "{ title: 'Harbour plan', receiptRef: 'r-1', boxRef: 'b-1' }" }, problem: /no document says that boxRef is required/ },
    { what: '(i) a field that the case names', to: { record: WITH_RECEIPT }, testCase: recordCase({ action: 'something without a receipt ref was handed in' }), problem: /the case speaks of receiptRef/ },
    ...[401, 403, 404, 409].map((status) => ({ what: `(j) a later answer ${status}`, to: { record: WITH_RECEIPT }, calls: later(status) })),
    { what: '(k) a call that has nothing to do with it', from: { between: labels("{ name: 'Harbour' }") }, to: { between: labels("{ name: 'Harbour', receiptRef: 'r-1' }") }, calls: [MADE, callOf(2, 'POST /labels', 201), { ...NOT_TAKEN('receiptRef'), index: 3 }],
      problem: new RegExp(`receiptRef became a new field: ${unrelated}`) },
    { what: '(l) a value that is not in the documented list', to: { record: "{ title: 'Harbour plan', handoverStage: 'soon' }" }, calls: [MADE, NOT_TAKEN('handoverStage')] },
    { what: '(m) an argument that a function spreads', from: { top: "const createRecord = (more: object = {}) => apiCall('POST', '/records', { title: 'Harbour plan', ...more });", created: 'const created = await createRecord({});' },
      to: { top: "const createRecord = (more: object = {}) => apiCall('POST', '/records', { title: 'Harbour plan', ...more });", created: "const created = await createRecord({ receiptRef: 'r-1' });" } },
    { what: '(n) a refusal that only a page got', to: { record: WITH_RECEIPT }, calls: [MADE, { ...NOT_TAKEN('receiptRef'), client: 'browser' }] },
  ]);
  nonePasses(results);
  assert.equal(results.length, 17);
  // Nothing of the new way shows in what the model hears about a refused fix: it is the text of the older rule.
  for (const { what, verdict } of results) assert.equal(verdict.driftNotes, undefined, what);
});

test('chained setup: what else could make a refusal look like a proof', () => {
  const twice = "const other = await apiCall('POST', '/records', { title: 'Harbour map' });";
  const sent = (record: string): Partial<RecordParts> => ({ record });
  nonePasses(judgeRecords([
    { what: 'a first call that was refused once itself', to: sent(WITH_RECEIPT), calls: [{ ...MADE, status: 409 }, NOT_TAKEN('receiptRef')] },
    { what: 'a refusal from before the first call', to: sent(WITH_RECEIPT), calls: [{ ...NOT_TAKEN('receiptRef'), index: 1 }, { ...MADE, index: 2 }] },
    { what: 'no trace', to: sent(WITH_RECEIPT), calls: [] },
    { what: 'a later call that was accepted', to: sent(WITH_RECEIPT), calls: [MADE, callOf(2, 'POST /records/{id}/submit', 200)] },
    { what: 'four fields', to: sent("{ title: 'Harbour plan', receiptRef: 'r-1', boxRef: 'b-1', shelfRef: 's-1', rowRef: 'o-1' }"), calls: [MADE, NOT_TAKEN('receiptRef', 'boxRef', 'shelfRef', 'rowRef')] },
    { what: 'an empty text', to: sent("{ title: 'Harbour plan', receiptRef: '' }") },
    { what: 'a text that is too long for its document', to: sent(`{ title: 'Harbour plan', receiptRef: '${'r'.repeat(41)}' }`) },
    { what: 'a text of which nobody can tell how long it is', to: sent("{ title: 'Harbour plan', receiptRef: `r-${Date.now()}` }") },
    { what: 'a value of the page', from: { top: "const label = async (from: any) => from.getByRole('heading').textContent();" }, to: { top: "const label = async (from: any) => from.getByRole('heading').textContent();", ...sent("{ title: 'Harbour plan', receiptRef: await label(page) }") } },
    { what: 'a field in front of the others', to: sent("{ receiptRef: 'r-1', title: 'Harbour chart' }") },
    { what: 'a payload with a spread', from: { top: 'const more = {};', ...sent("{ title: 'Harbour plan', ...more }") }, to: { top: 'const more = {};', ...sent("{ title: 'Harbour plan', receiptRef: 'r-1', ...more }") } },
    { what: 'a new object', to: sent("{ title: 'Harbour plan', receiptRef: { value: 'r-1' } }") },
    { what: 'a second call to the same address feeds the later one, too', from: { between: twice, submit: SUBMIT.replace("comment: 'please'", 'folderId: other.body.id') }, to: { ...sent(WITH_RECEIPT), between: twice, submit: SUBMIT.replace("comment: 'please'", 'folderId: other.body.id') },
      calls: [MADE, { ...MADE, index: 2 }, { ...NOT_TAKEN('receiptRef'), index: 3 }] },
    { what: 'a call in a loop', from: { created: "let created: any;\n  for (const title of ['Harbour plan']) created = await apiCall('POST', '/records', { title });" }, to: { created: "let created: any;\n  for (const title of ['Harbour plan']) created = await apiCall('POST', '/records', { title, receiptRef: 'r-1' });" } },
    { what: 'a field that no document of the first call knows', to: sent("{ title: 'Harbour plan', stampRef: 't-1' }"), calls: [MADE, NOT_TAKEN('stampRef')] },
    { what: 'a function that the event calls, too', from: { top: "const createRecord = () => apiCall('POST', '/records', { title: 'Harbour plan' });", created: 'const created = await createRecord();', inEvent: 'await createRecord();' },
      to: { top: `const createRecord = () => apiCall('POST', '/records', ${WITH_RECEIPT});`, created: 'const created = await createRecord();', inEvent: 'await createRecord();' } },
  ]));
});

test('chained setup: a second fix keeps what the first one was allowed to send, and may not send something else there', () => {
  const [accepted, menu] = [[MADE, callOf(2, 'POST /records/{id}/submit', 200)], "await page.getByRole('button', { name: 'Menu' }).waitFor();"];
  allPass(judgeRecords([
    { what: 'the later call is accepted now, and the second fix is about something else', first: {}, from: { record: WITH_RECEIPT }, to: { record: WITH_RECEIPT, between: menu }, calls: accepted },
    { what: 'a second field that the next refusal names', first: {}, from: { record: WITH_RECEIPT }, to: { record: "{ title: 'Harbour plan', receiptRef: 'r-1', boxRef: 'b-1' }" }, calls: [MADE, NOT_TAKEN('boxRef')] },
  ]));
  nonePasses(judgeRecords([
    { what: 'another value', first: {}, from: { record: WITH_RECEIPT }, to: { record: "{ title: 'Harbour plan', receiptRef: 'r-2' }" }, calls: accepted },
    { what: 'a field that nobody asks for any more', first: {}, from: { record: WITH_RECEIPT }, to: { record: "{ title: 'Harbour plan', receiptRef: 'r-1', boxRef: 'b-1' }" }, calls: accepted },
  ]));
});

// ================================================================ EXP-R2-02b, the letter case of a listed value

const LISTED = [callOf(1, 'POST /claims', 400, { error_code: 'VALIDATION_FAILED', response_shape: null, validation_fields: [{ field: 'category', message: 'not in the list' }] })];
const PROSE = { action: 'somebody has a claim of the category Meals' };
const judgeListed = judgeWith<ClaimParts>(claimSpec, LISTED, claimCase(PROSE));
const MEALS: Partial<ClaimParts> = { claim: "{ amount: 4200, category: 'Meals' }" };
const FIXED: Partial<ClaimParts> = { claim: "{ amount: 4200, category: 'meals' }" };

test('G0-R2-07 listed value: the setup may take the letter case of the document, although the case writes the word with a capital letter', () => {
  allPass(judgeListed([{ what: 'in place', from: MEALS, to: FIXED }]));
  const helper = "const createClaim = (category: string) => apiCall('POST', '/claims', { amount: 4200, category });";
  allPass(judgeListed([
    { what: 'an argument of a function that only sends it', from: { top: helper, created: "const created = await createClaim('Meals');" }, to: { top: helper, created: "const created = await createClaim('meals');" } },
    { what: 'a constant that only the setup sends', from: { top: "const KIND = 'Meals';", claim: '{ amount: 4200, category: KIND }' }, to: { top: "const KIND = 'meals';", claim: '{ amount: 4200, category: KIND }' } },
    { what: 'a constant that a function of the setup gets', from: { top: `const KIND = 'Meals';\n${helper}`, created: 'const created = await createClaim(KIND);' }, to: { top: `const KIND = 'meals';\n${helper}`, created: 'const created = await createClaim(KIND);' } },
    { what: 'a second fix after it, of something else', first: MEALS, from: FIXED, to: { ...FIXED, between: "await page.getByRole('button', { name: 'Menu' }).waitFor();" }, calls: [callOf(1, 'POST /claims', 201)] },
  ]));
});

test('G0-R2-08 listed value: any other change of it stays refused', () => {
  const event = (value: string): Partial<ClaimParts> => ({ event: `, { category: '${value}', expenseDate: 'today' }` });
  const eventRefused = [callOf(1, 'POST /claims', 201), { ...LISTED[0], index: 2, path: '/claims/{id}/move' }];
  const field = (name: string, value: string): Partial<ClaimParts> => ({ claim: `{ amount: 4200, ${name}: '${value}' }` });
  const naming = (name: string): DiagnosticCall[] => [{ ...LISTED[0], validation_fields: [{ field: name, message: 'not in the list' }] }];
  const check = "await apiCall('POST', `/claims/${created.body.id}/check`, { comment: 'please' });";
  const results = judgeListed([
    { what: '(a) another word', from: MEALS, to: field('category', 'travel'), problem: /the case speaks of category/ },
    { what: '(b) the event', from: event('Meals'), to: event('meals'), calls: eventRefused, problem: /"Meals" became "meals": the case states "Meals", so category keeps it/ },
    { what: '(c) no refusal', from: MEALS, to: FIXED, calls: [callOf(1, 'POST /claims', 201)] },
    { what: '(c) no trace', from: MEALS, to: FIXED, calls: [] },
    { what: '(d) a refusal of a later call alone', from: { ...MEALS, between: check }, to: { ...FIXED, between: check }, calls: [callOf(1, 'POST /claims', 201), { ...LISTED[0], index: 2, path: '/claims/{id}/check' }] },
    { what: '(e) a list that has the word as it was sent', from: field('grade', 'Meals'), to: field('grade', 'meals'), calls: naming('grade') },
    { what: '(f) a list with both spellings', from: field('branch', 'Meals'), to: field('branch', 'meals'), calls: naming('branch') },
    { what: '(g) a constant that a check expects', from: { top: "const KIND = 'Meals';", claim: '{ amount: 4200, category: KIND }', between: "expect(created.body.category, 'the kind').toBe(KIND);" }, to: { top: "const KIND = 'meals';", claim: '{ amount: 4200, category: KIND }', between: "expect(created.body.category, 'the kind').toBe(KIND);" } },
    { what: '(h) a case about a refusal that names the field', from: MEALS, to: FIXED, testCase: claimCase(PROSE, { stimulus_contract: { ...claimCase().stimulus_contract!, kind: 'refusal-receipt' } }), problem: /the case speaks of category/ },
    { what: '(i) letters that are the same word in capitals alone', from: field('street', 'Straße'), to: field('street', 'STRASSE'), calls: naming('street'), testCase: claimCase({ action: 'somebody has a claim of the street Straße' }) },
  ]);
  nonePasses(results);
  assert.equal(results.length, 10);
});

test('listed value: a constant that goes anywhere else keeps its letters', () => {
  const kind = (value: string, more: Partial<ClaimParts> = {}): Partial<ClaimParts> => ({ top: `const KIND = '${value}';`, claim: '{ amount: 4200, category: KIND }', ...more });
  const uses: Array<[string, Partial<ClaimParts>]> = [
    ['the event sends it', { event: ", { category: KIND, expenseDate: 'today' }" }], ['an action types it', { between: "await page.getByLabel('Category').fill(KIND);" }], ['a condition reads it', { between: "if (KIND === 'x') await page.reload();" }],
    ['a check after the event expects it', { late: "expect(totals_(), 'the kind').toBe(KIND);" }], ['another constant takes it', { late: 'const again = [KIND].join();' }], ['a name for it goes to a condition', { between: "const again = KIND;\n  if (again === 'x') await page.reload();" }], ['a header holds it', { between: "await apiCall('POST', '/labels', { headers: { kind: KIND }, data: { name: 'Harbour' } });" }], ['an address holds it', { between: 'await apiCall(\'GET\', `/totals?of=${KIND}`);' }],
  ];
  nonePasses(judgeListed([
    ...uses.map(([what, more]) => ({ what, from: kind('Meals', more), to: kind('meals', more) })),
    { what: 'a payload with a name that a check compares with', from: { created: "const claim = { amount: 4200, category: 'Meals' };\n  const created = await apiCall('POST', '/claims', claim);", between: 'expect(created.body).toMatchObject(claim);' },
      to: { created: "const claim = { amount: 4200, category: 'meals' };\n  const created = await apiCall('POST', '/claims', claim);", between: 'expect(created.body).toMatchObject(claim);' } },
    { what: 'a refusal that only a page got', from: MEALS, to: FIXED, calls: [{ ...LISTED[0], client: 'browser' }] },
    { what: 'a missing right', from: MEALS, to: FIXED, calls: [{ ...LISTED[0], status: 403 }] },
  ]));
});

// ================================================================ EXP-R2-02c, the documented key

const DATE_REFUSED = [saying(1, 'POST /claims', 'EXPENSE_DATE_REQUIRED', 'The claim cannot be taken.')];
const DATE_PROSE = { action: 'somebody has a claim with the date of today, up to 10 days old' };
const judgeKeys = judgeWith<ClaimParts>(claimSpec, DATE_REFUSED, claimCase(DATE_PROSE));
const TODAY = 'const d = new Date(Date.now()).toISOString().slice(0, 10);';
const keyed = (payload: string, more: Partial<ClaimParts> = {}): Partial<ClaimParts> => ({ top: TODAY, claim: payload, ...more });

test('G0-R2-09 documented key: a value that stays may move to the key that the document knows', () => {
  allPass(judgeKeys([
    { what: 'a date that is made at run time', from: keyed('{ amount: 4200, date: d }'), to: keyed('{ amount: 4200, expenseDate: d }') },
    { what: 'the same in the short form', from: keyed('{ amount: 4200, date }', { top: TODAY.replace('const d', 'const date') }), to: keyed('{ amount: 4200, expenseDate: date }', { top: TODAY.replace('const d', 'const date') }) },
    { what: 'a text that the case does not state', from: keyed("{ amount: 4200, date: '2026-12-20' }"), to: keyed("{ amount: 4200, expenseDate: '2026-12-20' }") },
    { what: 'an optional key that the refusal names', from: keyed('{ amount: 4200, day: d }'), to: keyed('{ amount: 4200, postedOn: d }'), calls: [saying(1, 'POST /claims', 'POSTED_ON_MISSING', 'The claim cannot be taken.')], testCase: claimCase({ action: 'somebody has a claim of the day' }) },
    { what: 'two keys that the refusal both names', from: keyed("{ amount: 4200, date: d, center: 'c-7' }"), to: keyed("{ amount: 4200, expenseDate: d, costCenter: 'c-7' }"), calls: [refusing(1, 'POST /claims', ['expenseDate', 'costCenter'])], testCase: claimCase({ action: 'somebody has a claim with a date and a center' }) },
    { what: 'a second fix after it, of something else', first: keyed('{ amount: 4200, date: d }'), from: keyed('{ amount: 4200, expenseDate: d }'), to: keyed('{ amount: 4200, expenseDate: d }', { between: "await page.getByRole('button', { name: 'Menu' }).waitFor();" }), calls: [callOf(1, 'POST /claims', 201)] },
  ]));
});

test('G0-R2-10 documented key: any other new name stays refused', () => {
  const day = claimCase({ action: 'somebody has a claim of the day' });
  const [from, to] = [keyed('{ amount: 4200, date: d }'), keyed('{ amount: 4200, expenseDate: d }')];
  const event = (key: string): Partial<ClaimParts> => ({ top: TODAY, event: `, { ${key}: d }` });
  const visits = (key: string): Partial<ClaimParts> => ({ top: TODAY, path: '/visits', claim: `{ ${key}: d }` });
  const results = judgeKeys([
    { what: '(a) an old name that a document knows', from: keyed('{ amount: 4200, postedOn: d }'), to, testCase: claimCase({ action: 'somebody has a claim' }), problem: /knows postedOn, so it keeps its name/ },
    { what: '(b) a new name that no document knows', from, to: keyed('{ amount: 4200, spentAt: d }') },
    { what: '(c) another value', from, to: keyed('{ amount: 4200, expenseDate: `${d}T00:00` }') },
    { what: '(c) another text', from: keyed("{ amount: 4200, date: '2026-12-20' }"), to: keyed("{ amount: 4200, expenseDate: '2026-12-21' }") },
    { what: '(c) the same word for another value', from, to: { ...to, top: TODAY.replace('Date.now()', 'Date.now() - 1') } },
    { what: '(d) the event', from: event('date'), to: event('expenseDate'), calls: [callOf(1, 'POST /claims', 201), { ...DATE_REFUSED[0], index: 2, path: '/claims/{id}/move' }] },
    { what: '(e) no refusal', from, to, calls: [callOf(1, 'POST /claims', 201)] },
    { what: '(f) a new name that is neither required nor in the refusal', from: keyed('{ amount: 4200, day: d }'), to: keyed('{ amount: 4200, postedOn: d }'), testCase: day },
    { what: '(g) an old name that holds a documented field', from: keyed('{ amount: 4200, period: d }'), to, testCase: claimCase({ action: 'somebody has a claim for a period' }) },
    { what: '(h) a name inside of another object', from: keyed('{ amount: 4200, meta: { date: d } }'), to: keyed('{ amount: 4200, meta: { expenseDate: d } }') },
    { what: '(i) two names, and the refusal says one', from: keyed("{ amount: 4200, date: d, center: 'c-7' }"), to: keyed("{ amount: 4200, expenseDate: d, costCenter: 'c-7' }") },
    { what: '(j) an address without a document', from: visits('date'), to: visits('expenseDate'), calls: [{ ...DATE_REFUSED[0], path: '/visits' }] },
    { what: '(k) a case about a refusal that names the old name', from, to, testCase: claimCase(DATE_PROSE, { stimulus_contract: { ...claimCase().stimulus_contract!, kind: 'refusal-receipt' } }) },
  ]);
  nonePasses(results);
  assert.equal(results.length, 13);
});

test('documented key: a constant that the case states keeps its key, as before this round', () => {
  // `setup payload: the same change is refused ...` (stage5-v2-part-b.test.ts) says so for "a value of the case under a corrected name".
  nonePasses(judgeKeys([
    { what: 'a text of the case', from: keyed("{ amount: 4200, date: 'yesterday' }"), to: keyed("{ amount: 4200, expenseDate: 'yesterday' }"), testCase: claimCase({ action: 'somebody has a claim of yesterday' }), problem: /the case states "yesterday", so date keeps it/ },
    { what: 'a refusal that only a page got', from: keyed('{ amount: 4200, date: d }'), to: keyed('{ amount: 4200, expenseDate: d }'), calls: [{ ...DATE_REFUSED[0], client: 'browser' }] },
    { what: 'behind a spread', from: keyed('{ ...more, date: d }', { top: `${TODAY}\nconst more = { amount: 4200 };` }), to: keyed('{ ...more, expenseDate: d }', { top: `${TODAY}\nconst more = { amount: 4200 };` }), problem: /stands behind a spread/ },
  ]));
});

test('chained setup: review regressions — fabricated data-flow links, aliased page reads and prefix-smuggled keys are refused', () => {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'round2-review-docs-')));
  let reviewSlice: ContractSlice;
  try {
    fs.mkdirSync(path.join(ws, 'inputs', 'docs'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'inputs', 'docs', 'API.md'), [
      '# Records',
      '',
      '### POST /records',
      '',
      '| Field | Type | Required | Rules |',
      '|---|---|---|---|',
      '| `title` | string | yes | 3-80 characters |',
      '| `receiptRef` | string | no | 1-40 characters |',
      '| `handoverStage` | string | no | one of `early`, `late` |',
      '| `tagRef` | string | yes | |',
      '',
      '### POST /records/:id/submit',
      '',
      '| Field | Type | Required | Rules |',
      '|---|---|---|---|',
      '| `comment` | string | no | 3-200 characters |',
      '| `folderId` | string | yes | |',
      '',
      '### POST /records/:id/close',
      '',
      '| Field | Type | Required | Rules |',
      '|---|---|---|---|',
      '| `receiptRef` | string | no | 1-40 characters |',
      '',
      '### GET /totals',
      '',
      '**Response** `200`',
      '```json',
      '{ "counted": 1 }',
      '```',
      '',
    ].join('\n'));
    reviewSlice = buildContractSlice(loadContractIndex(ws), [recordCase()], { indexAlone: true })!;
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
  const checkWith = (beforeSource: string, afterSource: string, calls: DiagnosticCall[] = NEEDS_RECEIPT, testCase = recordCase()): DraftFixVerdict =>
    checkDraftFix({ beforeSource, afterSource, testCase, specPath: 'e2e/web/rec-001.spec.ts', contractSlice: reviewSlice, diagnosticTrace: traceOf(calls) });

  // MUST-FIX 1 (Carbon + DeepSeek): fabricating A -> B link in the same patch must be refused.
  const unrelatedSubmit = (body: string): string => `const sent = await apiCall('POST', '/records/7/submit', ${body});\n  expect(sent.status, 'rec-001.1.b').toBe(200);`;
  const patchAddRequiredLink = checkWith(
    recordSpec({ submit: unrelatedSubmit("{ comment: 'please' }") }),
    recordSpec({ record: WITH_RECEIPT, submit: unrelatedSubmit("{ comment: 'please', folderId: created.body.id }") }),
  );
  assert.equal(patchAddRequiredLink.ok, false, 'adding a required field on B to fabricate a link to A must be refused');

  const patchMutateInvalidLink = checkWith(
    recordSpec({ submit: unrelatedSubmit("{ comment: 'x' }") }),
    recordSpec({ record: WITH_RECEIPT, submit: unrelatedSubmit('{ comment: created.body.id }') }),
  );
  assert.equal(patchMutateInvalidLink.ok, false, 'changing an invalid field on B to fabricate a link to A must be refused');

  const twiceBefore = recordSpec({
    between: "const other = await apiCall('POST', '/records', { title: 'Harbour map' });",
    submit: SUBMIT,
  });
  const twiceRewired = recordSpec({
    between: "const other = await apiCall('POST', '/records', { title: 'Harbour map', receiptRef: 'r-1' });",
    submit: SUBMIT.replace('created.body.id', 'other.body.id'),
  });
  assert.equal(checkWith(twiceBefore, twiceRewired, [MADE, { ...MADE, index: 2 }, { ...NOT_TAKEN('receiptRef'), index: 3 }]).ok, false, 'rewiring B from A1 to unrelated A2 must be refused');

  // MUST-FIX 2 (Carbon + DeepSeek): readsPage must catch fixture aliases, fixture bags, destructured bags, and typed Page params.
  const tagRefTrace = [MADE, NOT_TAKEN('tagRef')];
  const makePageSpec = (sig: string, prelude: string, recordBody: string): string => [
    ...HEAD('rec-001'), '', `test('rec-001', async (${sig}) => {`,
    `  ${prelude}`,
    `  const created = await apiCall('POST', '/records', ${recordBody});`,
    "  expect(created.status, 'rec-001.1.a').toBe(201);",
    `  ${SUBMIT}`,
    "  await test.step('stimulus: close', async () => {",
    "    await apiCall('POST', `/records/${created.body.id}/close`);",
    '  });',
    ...OUTCOME('rec-001'),
  ].join('\n');
  for (const [label, sig, prelude, valueExpr] of [
    ['destructured alias locator', '{ page: p }', "const heading = await p.locator('h1').textContent();", 'heading'],
    ['destructured alias title', '{ page: p }', 'const heading = await p.title();', 'heading'],
    ['fixture bag locator', 'fx', "const heading = await fx.page.locator('h1').textContent();", 'heading'],
    ['fixture bag title', 'fx', 'const heading = await fx.page.title();', 'heading'],
    ['destructured fixture bag', 'fx', 'const { page: p } = fx;\n  const heading = await p.title();', 'heading'],
    ['custom page fixture', '{ adminPage }', 'const heading = await adminPage.title();', 'heading'],
  ] as const) {
    const before = makePageSpec(sig, prelude, "{ title: 'Harbour plan' }");
    const after = makePageSpec(sig, prelude, `{ title: 'Harbour plan', tagRef: ${valueExpr} }`);
    assert.equal(checkWith(before, after, tagRefTrace).ok, false, `page read via ${label} must be refused`);
  }
  const typedHelperSpec = (recordBody: string): string => [
    ...HEAD('rec-001'),
    "import type { Page } from '@playwright/test';",
    'async function readTitle(p: Page) { return p.title(); }',
    '',
    "test('rec-001', async ({ page: p }) => {",
    '  const heading = await readTitle(p);',
    `  const created = await apiCall('POST', '/records', ${recordBody});`,
    "  expect(created.status, 'rec-001.1.a').toBe(201);",
    `  ${SUBMIT}`,
    "  await test.step('stimulus: close', async () => {",
    "    await apiCall('POST', `/records/${created.body.id}/close`);",
    '  });',
    ...OUTCOME('rec-001'),
  ].join('\n');
  assert.equal(checkWith(typedHelperSpec("{ title: 'Harbour plan' }"), typedHelperSpec("{ title: 'Harbour plan', tagRef: heading }"), tagRefTrace).ok, false, 'page read via typed Page param must be refused');

  // Positive control: `.request` on an aliased page fixture is an HTTP client, not page DOM.
  const requestBefore = makePageSpec('{ page: p }', "const seed = await p.request.post('/labels', { data: { name: 'Harbour' } });\n  const seedBody = await seed.json();", "{ title: 'Harbour plan' }");
  const requestAfter = makePageSpec('{ page: p }', "const seed = await p.request.post('/labels', { data: { name: 'Harbour' } });\n  const seedBody = await seed.json();", "{ title: 'Harbour plan', tagRef: seedBody.id }");
  assert.equal(checkWith(requestBefore, requestAfter, tagRefTrace).ok, true, 'aliased p.request answer stays allowed');

  // MUST-FIX 3 (Carbon): plainField key-prefix smuggling must be refused on both chained additions and key renames.
  for (const smuggled of ["'/handoverStage'", "'$handoverStage'", "'#handoverStage'", "'body.handoverStage'"]) {
    const verdict = checkWith(
      recordSpec(),
      recordSpec({ record: `{ title: 'Harbour plan', ${smuggled}: 'bogus' }` }),
      [MADE, NOT_TAKEN('handoverStage')],
    );
    assert.equal(verdict.ok, false, `chained addition with prefix-smuggled key ${smuggled} must be refused`);
  }
  nonePasses(judgeKeys([
    { what: 'prefix-smuggled rename with leading slash', from: keyed("{ amount: 4200, date: 'x' }"), to: keyed("{ amount: 4200, '/expenseDate': 'x' }") },
    { what: 'prefix-smuggled rename with leading dollar', from: keyed("{ amount: 4200, date: 'x' }"), to: keyed("{ amount: 4200, '$expenseDate': 'x' }") },
    { what: 'prefix-smuggled rename with leading hash', from: keyed("{ amount: 4200, date: 'x' }"), to: keyed("{ amount: 4200, '#expenseDate': 'x' }") },
  ]));
});

test('chained setup: standard abbreviation expansion, unique error-code stem, symmetric case guard, and context-scaled draft-fix budget', () => {
  // 1. Standard abbreviation match ("receipt reference" -> receiptRef) and unique machine error code (RECEIPT_REQUIRED -> receiptRef).
  const byPhrase = [MADE, saying(2, 'POST /records/{id}/submit', 'BAD_INPUT', 'A receipt reference is required to submit this record.')];
  const byCodeOnly = [MADE, saying(2, 'POST /records/{id}/submit', 'RECEIPT_REQUIRED', 'Submission refused.')];
  allPass(judgeRecords([
    { what: 'expanded abbreviation in refusal message', to: { record: WITH_RECEIPT }, calls: byPhrase },
    { what: 'unique stem in machine error_code', to: { record: WITH_RECEIPT }, calls: byCodeOnly },
  ]));

  // 2. Symmetric safety: if the case itself writes "receipt reference" OR the bare stem "receipt" in setup (even when message ALSO has the full phrase!), block modifying receiptRef;
  //    but a bare stem appearing ONLY in a later stimulus/check step (e.g. a reject reason) does not false-block a full-phrase refusal ("receipt reference").
  const byBoth = [MADE, saying(2, 'POST /records/{id}/submit', 'RECEIPT_REQUIRED', 'A receipt reference is required to submit this record.')];
  const stimulusMentionsReceipt = recordCase({}, {
    steps: [
      recordCase().steps[0],
      step('check', 'reject with reason "Missing itemized receipt" and send GET /totals', [item('rec-001.2.a', 'expectation', 'it is counted', { expected_value: 1 })]),
    ],
  });
  const refusal422MentionsReceipt = recordCase({}, {
    steps: [
      recordCase().steps[0],
      step('check', 'send POST /records/{id}/submit and confirm 422 without a receipt', [item('rec-001.2.a', 'expectation', 'refused with 422 when without a receipt', { expected_value: 422 })], { is_refusal: true }),
    ],
  });
  const refusalStatuslessMentionsReceipt = recordCase({}, {
    steps: [
      recordCase().steps[0],
      step('check', 'send POST /records/{id}/submit and confirm refusal', [item('rec-001.2.a', 'expectation', 'submission without a receipt is refused')], { is_refusal: true }),
    ],
  });
  const refusal403MentionsReceipt = recordCase({}, {
    steps: [
      recordCase().steps[0],
      step('check', 'employee tries to reject with reason "Missing itemized receipt" and gets 403', [item('rec-001.2.a', 'expectation', 'forbidden with 403', { expected_value: 403 })], { is_refusal: true }),
    ],
  });
  const submitAndBaseline = "const sent = await apiCall('POST', `/records/${created.body.id}/submit`, { comment: 'please' });\n  expect(sent.status, 'rec-001.1.b').toBe(200);\n  const baselineCount = sent.body.count;";
  allPass(judgeRecords([
    { what: 'full-phrase refusal allowed when bare stem appears only in stimulus prose', to: { record: WITH_RECEIPT }, calls: byBoth, testCase: stimulusMentionsReceipt },
    { what: 'full-phrase refusal allowed on 403 role-refusal case with bare stem in stimulus', to: { record: WITH_RECEIPT }, calls: byBoth, testCase: refusal403MentionsReceipt },
    {
      what: 'transitive earlier setup call stays aligned when an assertion compares a later setup call baseline',
      from: { between: '', submit: `${submitAndBaseline}\n  expect(1, 'rec-001.1.b').toBe(baselineCount);` },
      to: { record: WITH_RECEIPT, between: '', submit: `${submitAndBaseline}\n  expect(1, 'rec-001.1.b').toBe(baselineCount);` },
    },
  ]));
  nonePasses(judgeRecords([
    { what: 'case names expanded abbreviation "receipt reference"', to: { record: WITH_RECEIPT }, calls: byPhrase, testCase: recordCase({ action: 'something without a receipt reference was handed in' }), problem: /the case speaks of receiptRef/ },
    { what: 'stem-only error_code RECEIPT_REQUIRED blocked when case says "without a receipt"', to: { record: WITH_RECEIPT }, calls: byCodeOnly, testCase: recordCase({ action: 'something without a receipt was handed in' }) },
    { what: 'stem-only error_code RECEIPT_REQUIRED blocked even when bare stem is in stimulus prose', to: { record: WITH_RECEIPT }, calls: byCodeOnly, testCase: stimulusMentionsReceipt },
    { what: 'RECEIPT_REQUIRED + full message still blocked when setup says "without a receipt"', to: { record: WITH_RECEIPT }, calls: byBoth, testCase: recordCase({ action: 'something without a receipt was handed in' }) },
    { what: 'RECEIPT_REQUIRED + full message blocked on 422 refusal case mentioning bare stem in expected', to: { record: WITH_RECEIPT }, calls: byBoth, testCase: refusal422MentionsReceipt },
    { what: 'RECEIPT_REQUIRED + full message blocked on statusless refusal case mentioning bare stem in expected', to: { record: WITH_RECEIPT }, calls: byBoth, testCase: refusalStatuslessMentionsReceipt },
    { what: 'single-word error code DATE_INVALID does not unlock single-word field date', to: { record: "{ title: 'Harbour plan', date: '2026-12-20' }" }, calls: [MADE, saying(2, 'POST /records/{id}/submit', 'DATE_INVALID', 'Submission refused.')] },
    // Consensus MUST-FIX-1: direct, bracket-indexed, callback-filtered, imported-wrapped, compound, and open-rest expected expressions MUST stay strict!
    {
      what: 'direct read of earlier setup call in assertion expected value stays refused',
      from: { between: '', submit: `${submitAndBaseline}\n  expect(1, 'rec-001.1.b').toBe(created.body.count);` },
      to: { record: WITH_RECEIPT, between: '', submit: `${submitAndBaseline}\n  expect(1, 'rec-001.1.b').toBe(created.body.count);` },
    },
    {
      what: 'bracket-indexed lookup using earlier setup call stays refused',
      from: { top: 'const LIMITS: Record<string, number> = { standard: 1 };', between: '', submit: `${submitAndBaseline}\n  expect(1, 'rec-001.1.b').toBe(LIMITS[created.body.tier]);` },
      to: { top: 'const LIMITS: Record<string, number> = { standard: 1 };', record: WITH_RECEIPT, between: '', submit: `${submitAndBaseline}\n  expect(1, 'rec-001.1.b').toBe(LIMITS[created.body.tier]);` },
    },
    {
      what: 'callback predicate reading earlier setup call stays refused',
      from: { top: "const PLANS = [{ tier: 'a', limit: 1 }];", between: '', submit: `${submitAndBaseline}\n  expect(1, 'rec-001.1.b').toBe(PLANS.find((p) => p.tier === created.body.tier)?.limit);` },
      to: { top: "const PLANS = [{ tier: 'a', limit: 1 }];", record: WITH_RECEIPT, between: '', submit: `${submitAndBaseline}\n  expect(1, 'rec-001.1.b').toBe(PLANS.find((p) => p.tier === created.body.tier)?.limit);` },
    },
    {
      what: 'awaited unresolved/imported wrapper reading earlier setup call stays refused',
      from: { top: 'declare function keep<T>(v: T): Promise<T>;', between: '', submit: `${submitAndBaseline}\n  expect(1, 'rec-001.1.b').toBe(await keep(created.body.count));` },
      to: { top: 'declare function keep<T>(v: T): Promise<T>;', record: WITH_RECEIPT, between: '', submit: `${submitAndBaseline}\n  expect(1, 'rec-001.1.b').toBe(await keep(created.body.count));` },
    },
    {
      what: 'compound baseline + bracket-indexed earlier setup call stays refused',
      from: { top: 'const LIMITS: Record<string, number> = { standard: 1 };', between: '', submit: `${submitAndBaseline}\n  expect(1, 'rec-001.1.b').toBe(baselineCount + LIMITS[created.body.tier]);` },
      to: { top: 'const LIMITS: Record<string, number> = { standard: 1 };', record: WITH_RECEIPT, between: '', submit: `${submitAndBaseline}\n  expect(1, 'rec-001.1.b').toBe(baselineCount + LIMITS[created.body.tier]);` },
    },
    {
      what: 'open rest-parameter expected value stays refused',
      from: { top: 'const pick = (...rest: number[]) => rest[0];', between: '', submit: `${submitAndBaseline}\n  expect(1, 'rec-001.1.b').toBe(pick(baselineCount, created.body.count));` },
      to: { top: 'const pick = (...rest: number[]) => rest[0];', record: WITH_RECEIPT, between: '', submit: `${submitAndBaseline}\n  expect(1, 'rec-001.1.b').toBe(pick(baselineCount, created.body.count));` },
    },
  ]));

  // 3. Carbon & DeepSeek adversarial regressions: prototype safety, bidirectional case prose, generic/state/auth stems, sibling collisions, and phrase deduplication.
  assert.doesNotThrow(() => refusedFields({ response_shape: null, error_code: 'CONSTRUCTOR_INVALID', validation_fields: [] }, new Set(['title', 'constructor']), new Set()), 'prototype key "constructor" must never throw');
  assert.equal(namesField(recordCase({ action: 'a record with acct number is submitted' }), 'accountNumber'), true, 'reverse abbreviation in case prose (acct -> accountNumber)');
  assert.deepEqual([...refusedFields({ response_shape: null, error_code: 'RECEIPT_REQUIRED', validation_fields: [] }, new Set(['title', 'receipt', 'receiptRef']), new Set(['title'])).exact], [], 'single-word sibling "receipt" makes RECEIPT_REQUIRED ambiguous');
  assert.deepEqual([...refusedFields({ response_shape: null, error_code: 'EXPENSE_STATE_INVALID', validation_fields: [] }, new Set(['amount', 'expenseDate', 'costCenter']), new Set()).exact], [], 'state error code must not match expenseDate');
  assert.deepEqual([...refusedFields({ response_shape: null, error_code: 'EXPENSE_FORMAT_DATE', validation_fields: [] }, new Set(['amount', 'expenseDate', 'costCenter']), new Set()).exact], [], 'non-contiguous middle qualifier must not match expenseDate');
  assert.deepEqual([...refusedFields({ response_shape: null, error_code: 'ACCT_REQUIRED', validation_fields: [] }, new Set(['acctId', 'accountNumber']), new Set()).exact], [], 'bidirectional abbreviation ambiguity between acctId and accountNumber');
  for (const [code, fields] of [
    ['INVALID_REQUEST', ['requestId']],
    ['BAD_REQUEST', ['requestId']],
    ['INVALID_ACCOUNT', ['accountId']],
    ['STATE_INVALID', ['stateCode']],
    ['AUTH_INVALID', ['authToken']],
  ] as const) {
    assert.deepEqual([...refusedFields({ response_shape: null, error_code: code, validation_fields: [] }, new Set(fields), new Set()).exact], [], `generic/state/auth code ${code} must not unlock ${fields[0]}`);
  }
  assert.deepEqual(
    [...refusedFields({ response_shape: null, error_code: 'VALIDATION_FAILED', validation_fields: [{ field: null, message: 'the total amount cents are too much' }] }, new Set(['amtCents', 'totalAmountCents']), new Set()).together],
    [],
    'abbreviated sub-phrase amtCents inside totalAmountCents must not create false together/shares',
  );
  // Carbon SHOULD-FIX-1: when a stem-matched field is blocked by isStemAllowed, overlapping remaining phrases must recompute distinct cardinality and clear together.
  assert.deepEqual(
    [...refusedFields(
      { response_shape: null, error_code: 'RECEIPT_REQUIRED', validation_fields: [{ field: null, message: 'the total amount cents are too much' }] },
      new Set(['amtCents', 'totalAmountCents', 'receiptRef']),
      new Set(),
      (plain) => plain !== 'receiptRef',
    ).together],
    [],
    'blocking a stem-matched field must recompute distinct phrase cardinality for together',
  );

  // 3b. Ambiguous error_code stem (two documented fields share the prefix "receipt") must be refused.
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'round2-ambig-stem-')));
  try {
    fs.mkdirSync(path.join(ws, 'inputs', 'docs'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'inputs', 'docs', 'API.md'), [
      '# Records',
      '### POST /records',
      '| Field | Type | Required | Rules |',
      '|---|---|---|---|',
      '| `title` | string | yes | 3-80 characters |',
      '| `receiptRef` | string | no | 1-40 characters |',
      '| `receiptUrl` | string | no | 1-40 characters |',
      '### POST /records/:id/submit',
      '| Field | Type | Required | Rules |',
      '|---|---|---|---|',
      '| `comment` | string | no | 3-200 characters |',
      '### GET /totals',
      '**Response** `200`\n```json\n{ "counted": 1 }\n```',
    ].join('\n'));
    const ambigSlice = buildContractSlice(loadContractIndex(ws), [recordCase()], { indexAlone: true })!;
    const verdict = checkDraftFix({
      beforeSource: recordSpec(), afterSource: recordSpec({ record: WITH_RECEIPT }),
      testCase: recordCase(), specPath: 'e2e/web/rec-001.spec.ts', contractSlice: ambigSlice, diagnosticTrace: traceOf(byCodeOnly),
    });
    assert.equal(verdict.ok, false, 'ambiguous error_code stem matching receiptRef and receiptUrl must be refused');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }

  // 4. Draft-fix prompt byte limit stays 24,000 B at <=32k (and NaN/Infinity) and scales up to 48,000 B at 64k+.
  assert.equal(draftFixPromptLimitBytes(undefined), MAX_DRAFT_FIX_PROMPT_BYTES);
  assert.equal(draftFixPromptLimitBytes(Number.NaN), MAX_DRAFT_FIX_PROMPT_BYTES);
  assert.equal(draftFixPromptLimitBytes(Number.POSITIVE_INFINITY), MAX_DRAFT_FIX_PROMPT_BYTES);
  assert.equal(draftFixPromptLimitBytes(32_000), MAX_DRAFT_FIX_PROMPT_BYTES);
  assert.equal(draftFixPromptLimitBytes(64_000), MAX_DRAFT_FIX_PROMPT_BYTES_LARGE);
  assert.equal(draftFixPromptLimitBytes(128_000), MAX_DRAFT_FIX_PROMPT_BYTES_LARGE);
  const largeSpec = `// ${'x'.repeat(21_000)}\n`;
  assert.throws(() => fixPrompt(recordCase(), { specSource: largeSpec }), PromptTooLargeError);
  assert.throws(() => fixPrompt(recordCase(), { specSource: largeSpec, maxPromptBytes: Number.NaN }), PromptTooLargeError);
  const built128k = fixPrompt(recordCase(), { specSource: largeSpec, maxPromptBytes: draftFixPromptLimitBytes(128_000), contract: () => slice });
  assert.ok(byteLength(built128k) > MAX_DRAFT_FIX_PROMPT_BYTES && byteLength(built128k) <= MAX_DRAFT_FIX_PROMPT_BYTES_LARGE);
  assert.match(built128k, /write a short literal value that keeps every documented rule/);
});

test('G0-R2-11 fix prompt: the setup rule got one sentence more, and the prompt stays below its limit', () => {
  const older = '- A request that only sets the test up, before the stimulus, and that was refused with 400 or 422 may get more: a documented required field or a whole body that is missing, the name of a required field for one that no document knows, or another value for a field that the refusal names (in "fields", its code, its message or the keys of its details). A value that its own rule allows may change only when one error names several documented fields together, and then only one of them. The value may also be an argument that the draft hands to a function of its own that only sends it in such a request. Never for a field that the case names in its setup, and never a value that it states.';
  const added = ' A 2xx setup call whose answer a later refused setup call uses may get the documented field that refusal names. A setup value may change only its letter case to the documented one, and an unknown key may become the documented key with the same value.';
  assert.ok(byteLength(added) <= 260, `${byteLength(added)} bytes`);
  const long = { contract: () => slice, specSource: `// ${'x'.repeat(9_000)}\n`, error: 'e'.repeat(20_000), ariaExcerpt: { text: '- button "Save"\n'.repeat(4_000), truncated: false } };
  for (const more of [{ contract: () => slice }, long]) {
    const prompt = fixPrompt(recordCase(), more);
    assert.equal(prompt.split('\n').filter((line) => line === `${older}${added}`).length, 1);
    assert.equal(timesIn(prompt, added), 1);
    assert.ok(byteLength(prompt) <= MAX_DRAFT_FIX_PROMPT_BYTES, `${byteLength(prompt)} bytes`);
  }
  assert.equal(timesIn(fixPrompt(recordCase()), added), 0, 'without documents nobody could keep the rule');
});

// ================================================================ EXP-R2-03, what a plain button opens

const names = (elements: readonly PageElement[]): string[] => elements.map(({ name }) => name);
const NO_LOOK: Partial<CloserLook> = { testid_elements: [], controls_meta: [] };
type Built = { atlas: Awaited<ReturnType<typeof buildAtlas>>; dir: string; file: string; opened: string[] };
async function atlasOf(t: Cleanup, page: AtlasPage, dir = tempDir(t)): Promise<Built> {
  const opened: string[] = [];
  const atlas = await buildAtlas({
    profile: visitorProfile(), profileSha256: 'c'.repeat(64), appBuildSha256: 'b'.repeat(64), controlDir: dir, pairs: [{ actor: null, route: '/records' }],
    capture: async ({ route }, { closer }) => {
      opened.push(route);
      return closer ? page : { snapshot: `- heading "Reference ${route}"` };
    },
  });
  return { atlas, dir, file: path.join(dir, ATLAS_FILE), opened };
}

test('G0-R2-12 plain button: the dialog behind it is noted, by its structure alone', async (t) => {
  const app = await startApp(t, () => `<main><h1>Records</h1><button ${opening('dialog', 'New record', '<p>Total 42</p><h2>Only 3 left</h2><label>Title <input value="Draft 77"></label><button>Cancel</button><button>Save</button>')}>New record</button></main><script>${SCRIPT}</script>`);
  const { overlays, clicked } = await overlaysAt(t, `${app.url}/records`);
  assert.deepEqual(overlays, [{
    trigger: { role: 'button', name: 'New record' }, container: { role: 'dialog', name: 'New record' },
    controls: [{ role: 'button', name: 'Cancel' }, { role: 'button', name: 'Save' }, { role: 'textbox', name: 'Title' }],
  }]);
  assert.deepEqual(clicked, ['New record']);
  const { atlas, file } = await atlasOf(t, { snapshot: '- main:\n  - button "New record"', look: { ...NO_LOOK, overlays: overlays as OverlayRecord[] } });
  assert.deepEqual(atlas.states.find(({ route }) => route === '/records')!.overlays, overlays);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /Total|42|Only 3|Draft/);
});

test('plain button: an alert dialog and a native dialog count, too', async (t) => {
  const app = await startApp(t, () => `<main><button ${opening('alertdialog', 'Careful', '<button>Go on</button>')}>Add line</button><button onclick="document.querySelector('dialog').showModal()">+ Create entry</button>
    <dialog aria-label="Entry"><button>Keep</button></dialog></main><script>${SCRIPT}</script>`);
  const { overlays } = await overlaysAt(t, `${app.url}/records`);
  assert.deepEqual((overlays as OverlayRecord[]).map(({ trigger, container }) => [trigger.name, container?.role]), [['+ Create entry', 'dialog'], ['Add line', 'alertdialog']]);
});

test('G0-R2-13 plain button: what leads away, sorts, filters, belongs to a record or does something at once is never clicked', async (t) => {
  const app = await startApp(t, () => `<header><button>View profile</button></header><nav><button>Next</button><button>2</button><button>New page</button></nav>
    <main><h1>Records</h1><button>Next</button><button>2</button><div role="tablist"><button role="tab">Open</button><button>Add tab</button></div>
      <table><thead><tr><th scope="col"><button>Create date</button></th></tr></thead><tbody><tr><td><button>Edit</button></td></tr></tbody></table>
      <table><tr><td><button>Edit this</button></td></tr></table>
      <div role="grid"><div role="row"><div role="gridcell"><button>View it</button></div></div></div>
      <button aria-pressed="false">Open only</button><button aria-current="page">View all</button><button>Save</button><button>Apply</button><button>Reset</button><button>Delete</button><button>Approve</button>
      <button>Add and save</button><button>Create export</button><button>Open and send</button><button>Edit, then approve</button>
      <form><button>New entry</button><button type="submit">Create entry</button></form><a href="/other"><button>Open other</button></a>
      <button>Plain</button><button>Nothing announced</button><button>Newest first</button><button>Viewer</button><button disabled>New</button><button aria-disabled="true">New one</button><button style="display:none">New two</button><button></button>
      <button aria-expanded="true">Open menu</button><button aria-haspopup="false">New three</button><button aria-controls="gone">New four</button><div role="button" tabindex="0">New five</div><a href="#">New six</a>
    </main><footer><button>Manage cookies</button></footer><script>${SCRIPT}</script>`);
  const elements = await elementsAt(t, `${app.url}/records`);
  assert.deepEqual(names(plainOverlayTriggers(elements, overlayTriggers(elements))), []);
  assert.deepEqual(names(overlayCandidates(elements)), []);
  assert.deepEqual(await overlaysAt(t, `${app.url}/records`), { overlays: [], clicked: [] });
  // The names are not the reason: the same ones qualify where nothing speaks against them.
  const free = await startApp(t, () => `<main>${['View profile', 'New page', 'Add tab', 'Create date', 'Edit', 'Edit this', 'View it', 'Open only', 'View all', 'New entry', 'Open other', 'New', 'Manage cookies'].map((name) => `<button>${name}</button>`).join('')}<table role="presentation"><tr><td><button>Add here</button></td></tr></table></main>`);
  assert.equal(plainOverlayTriggers(await elementsAt(t, `${free.url}/records`), []).length, 14);
});

test('G0-R2-14 plain button: what announces itself goes first, one of each name follows, and the order of the page does not matter', async (t) => {
  const app = await startApp(t, ({ path: at }) => {
    const plain = ['New a', 'Add b', 'Add b', 'Create c'].map((name) => `<button ${opening('dialog', `${name} dialog`, '<button>Keep</button>')}>${name}</button>`);
    const announced = ['Zoom', 'Actions'].map((name) => `<button aria-haspopup="menu" ${opening('menu', `${name} menu`, '<div role="menuitem">First</div>')}>${name}</button>`);
    return `<main>${(at === '/one' ? [...plain, ...announced] : [...announced.reverse(), ...plain.reverse()]).join('')}</main><script>${SCRIPT}</script>`;
  });
  const [one, two] = [await overlaysAt(t, `${app.url}/one`), await overlaysAt(t, `${app.url}/two`)];
  assert.deepEqual([one.clicked, two.clicked], [['Actions', 'Zoom', 'Add b'], ['Actions', 'Zoom', 'Add b']]);
  assert.equal(one.clicked.length, MAX_OVERLAY_PROBES);
  assert.equal(JSON.stringify(one.overlays), JSON.stringify(two.overlays));
  assert.deepEqual((one.overlays as OverlayRecord[]).map(({ container }) => container?.name), ['Actions menu', 'Zoom menu', 'Add b dialog']);
  for (const at of ['/one', '/two']) assert.deepEqual(names(overlayCandidates(await elementsAt(t, `${app.url}${at}`))), ['Actions', 'Zoom', 'Add b', 'Create c', 'New a']);
});

test('plain button: a name that something announced has already is no second candidate', async (t) => {
  const app = await startApp(t, () => '<main><button aria-haspopup="dialog">New  record</button><button>new record</button><button>New record</button><button>Add</button></main>');
  const elements = await elementsAt(t, `${app.url}/records`);
  assert.deepEqual(names(plainOverlayTriggers(elements, overlayTriggers(elements))), ['Add']);
});

test('G0-R2-15 plain button: a part of the page and a menu that nobody announced are not noted', async (t) => {
  const app = await startApp(t, () => `<main><button onclick="document.getElementById('panel').hidden = false">View panel</button><section id="panel" aria-label="Panel" hidden><button>Fold</button><button>Print it</button></section>
    <button ${opening('menu', 'Menu', '<div role="menuitem">First</div>')}>Open menu</button></main><script>${SCRIPT}</script>`);
  assert.deepEqual(await overlaysAt(t, `${app.url}/records`), { overlays: [], clicked: ['Open menu', 'View panel'] });
});

test('G0-R2-16 plain button: a click that would write or that leads to another address leaves nothing behind but what was seen before', async (t) => {
  const menu = `<button aria-haspopup="menu" ${opening('menu', 'Actions', '<div role="menuitem">First</div>')}>More</button>`;
  const app = await startApp(t, ({ path: at }) => `<main>${menu}${{
    '/post': `<button onclick="fetch('/api/records', { method: 'POST', body: '{}' }).catch(() => {})">New entry</button>`,
    '/dialog': `<button onclick="overlay('dialog', 'New entry', '<button>Keep</button>'); fetch('/api/records', { method: 'POST', body: '{}' }).catch(() => {})">New entry</button>`,
    '/push': `<button onclick="history.pushState(null, '', '/elsewhere'); overlay('dialog', 'Elsewhere', '<button>Keep</button>')">Edit page</button><button ${opening('dialog', 'Later', '')}>New entry</button>`,
  }[at] ?? ''}</main><script>${SCRIPT}</script>`);
  const primary = { trigger: { role: 'button', name: 'More' }, container: { role: 'menu', name: 'Actions' }, controls: [{ role: 'menuitem', name: 'First' }] };
  const timed = async (at: string): ReturnType<typeof overlaysAt> => {
    const began = Date.now();
    const seen = await overlaysAt(t, `${app.url}${at}`);
    assert.ok(Date.now() - began < OVERLAY_TOTAL_TIMEOUT_MS + 2_000, at);
    return seen;
  };
  assert.deepEqual(await timed('/post'), { overlays: [primary], clicked: ['More', 'New entry'] });
  assert.deepEqual(await timed('/push'), { overlays: [primary], clicked: ['More', 'Edit page'] }, 'the look ends there, and what the other address shows is not noted');
  // A dialog that opened and asked to write is noted like one behind a button that announces it: without what it holds.
  assert.deepEqual((await overlaysAt(t, `${app.url}/dialog`)).overlays, [primary, { trigger: { role: 'button', name: 'New entry' }, container: { role: 'dialog', name: 'New entry' }, controls: [], writes_blocked: true }]);
  assert.deepEqual(app.requests.filter((entry) => !entry.startsWith('GET ')), [], 'no write reached the server');
  // A page that a button which announces something led away is still no page to note anything about.
  const primaryMoves = await startApp(t, () => `<main><button aria-haspopup="menu" onclick="history.pushState(null, '', '/elsewhere')">More</button><button ${opening('dialog', 'New entry', '')}>New entry</button></main><script>${SCRIPT}</script>`);
  assert.deepEqual(await overlaysAt(t, `${primaryMoves.url}/records`), { overlays: 'discarded', clicked: ['More'] });
});

/** `overlayTriggers` as it was before this round, word for word but for the helpers of its module. */
function overlayTriggersBefore(elements: readonly PageElement[]): PageElement[] {
  const roles = new Set(['button', 'combobox', 'menuitem', 'tab', 'link']);
  const destructive = /delete|remove|sign[\s-]*out|log[\s-]*out|approve|reject|submit|pay|confirm|cancel|archive|send/i;
  const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const maySubmit = (element: PageElement): boolean => {
    const type = element.attributes.get('type')?.toLowerCase();
    if (type === 'submit' || (element.tag === 'input' && type === 'image')) return true;
    if (type === 'button' || (element.tag !== 'button' && element.role !== 'button')) return false;
    return element.attributes.has('form') || [...ancestors(element)].some((parent) => parent.tag === 'form');
  };
  const navigates = (element: PageElement): boolean => [element, ...ancestors(element)].some(({ tag, attributes }) =>
    (tag === 'a' || tag === 'area') && attributes.has('href') && !/^\s*(?:#|javascript:\s*(?:;|void\s*\(?\s*0\s*\)?\s*;?)?)\s*$/i.test(attributes.get('href')!));
  const dialogs = new Set(elements.filter(({ tag, attributes }) => tag === 'dialog' || ['dialog', 'alertdialog'].includes(attributes.get('role') ?? '')).map(({ attributes }) => attributes.get('id')));
  const announces = ({ attributes }: PageElement): boolean => {
    const popup = attributes.get('aria-haspopup');
    return (popup !== undefined && popup !== 'false') || attributes.get('aria-expanded') === 'false' || (attributes.get('aria-controls') ?? '').split(/\s+/).some((id) => id !== '' && dialogs.has(id));
  };
  return elements.map((element, index) => ({ element, index }))
    .filter(({ element }) => element.shown && !element.disabled && roles.has(element.role) && element.tag !== 'select' && announces(element) && element.attributes.get('aria-expanded') !== 'true'
      && element.name !== '' && !destructive.test(element.name) && !maySubmit(element) && !navigates(element))
    .sort((a, b) => byText(a.element.role, b.element.role) || byText(foldedName(a.element.name), foldedName(b.element.name)) || a.index - b.index)
    .map(({ element }) => element);
}

test('G0-R2-17 triggers: what announces itself is found exactly as before', () => {
  const make = (over: Partial<PageElement> & { attributes?: ReadonlyMap<string, string> }, id: number): PageElement => ({ id, parent: null, tag: 'button', attributes: new Map(), shown: true, role: 'button', name: 'More', disabled: false, ...over });
  const parents = [null, make({ tag: 'form', role: 'form', name: '' }, 1), make({ tag: 'a', role: 'link', attributes: new Map([['href', '/x']]) }, 2), make({ tag: 'a', role: 'link', attributes: new Map([['href', '#']]) }, 3), make({ tag: 'nav', role: 'navigation' }, 4)];
  const marks: Array<Array<[string, string]>> = [
    [], [['aria-haspopup', 'menu']], [['aria-haspopup', 'false']], [['aria-expanded', 'false']], [['aria-expanded', 'true'], ['aria-haspopup', 'menu']], [['aria-controls', 'x box']], [['aria-controls', 'other']], [['aria-haspopup', 'dialog'], ['type', 'button']], [['aria-haspopup', 'dialog'], ['type', 'submit']],
  ];
  const elements: PageElement[] = [make({ tag: 'dialog', role: 'dialog', name: 'Box', attributes: new Map([['id', 'box']]) }, 5)];
  for (const name of ['', 'New record', 'Add b', 'add  B', 'Delete', 'Zoom']) for (const [tag, role] of [['button', 'button'], ['div', 'tab'], ['a', 'link'], ['select', 'combobox'], ['p', '']]) for (const parent of parents) for (const mark of marks) {
    for (const [shown, disabled] of [[true, false], [false, false], [true, true]]) elements.push(make({ name, tag, role, parent, attributes: new Map(mark), shown, disabled }, elements.length + 10));
  }
  const found = overlayTriggers(elements);
  assert.ok(found.length > 100, `${found.length} triggers`);
  assert.deepEqual(found.map(({ id }) => id), overlayTriggersBefore(elements).map(({ id }) => id));
  const candidates = overlayCandidates(elements);
  assert.deepEqual(candidates.slice(0, found.length).map(({ id }) => id), found.map(({ id }) => id));
  assert.ok(candidates.slice(found.length).every((element) => !found.includes(element)));
  // The fixtures of the package before this one stand where they stood: only the version of the atlas is another one there.
  const older = fs.readFileSync(path.join(ROOT, 'v2', 'test', 'stage5-package2-visibility.test.ts'), 'utf8');
  for (const id of ['05', '06', '07', '08', '09', '10', '11', '12']) assert.match(older, new RegExp(`^test\\('G0-P2-${id} `, 'm'));
});

test('G0-R2-18 cache: an atlas of the version before this one is not read, so the pages are looked at again', async (t) => {
  const page = { snapshot: '- main:\n  - button "New record"' };
  const first = await atlasOf(t, page);
  const key = { appBuildSha256: 'b'.repeat(64), profileSha256: 'c'.repeat(64) };
  assert.equal(JSON.parse(fs.readFileSync(first.file, 'utf8')).version, 3);
  assert.deepEqual(loadAtlas(first.dir, key), first.atlas);
  assert.deepEqual((await atlasOf(t, page, first.dir)).opened, [], 'a file of this version is enough');
  fs.writeFileSync(first.file, JSON.stringify({ ...first.atlas, version: 2 }));
  assert.equal(loadAtlas(first.dir, key), null);
  const again = await atlasOf(t, page, first.dir);
  assert.deepEqual([again.opened, again.atlas], [first.opened, first.atlas]);
});

// ================================================================ EXP-R2-04, how to check a look

test('G0-R2-19 budget: a web author reads at most 3,020 tokens before the cases, and an API author what it always read', () => {
  const bench = loadBuiltinTokenMartProfile();
  assert.ok(packetPromptOverheadTokens('web', bench) <= 3_020, `${packetPromptOverheadTokens('web', bench)} tokens`);
  assert.equal(packetPromptOverheadTokens('api', bench), 2_252);
  assert.equal(promptOf([pageCase('rec-001')]).split('\n').filter((line) => line === DIRECT_LINE).length, 1);
  assert.equal(timesIn(promptOf([apiCase('rec-001')], { kind: 'api' }), "'yes'"), 0);
});

const [LOOK, LAYOUT] = ['the badge is #1a73e8', 'the cards stand in 3 columns'];
const OLDER_LOOK_LINES = [
  '- `toHaveCSS` compares what Chromium computes: a color as `rgb(r, g, b)`, or `rgba(r, g, b, a)` when it is transparent, converted from the hex value of the case (#1a73e8 is `rgb(26, 115, 232)`); font-weight as a number (bold is 700); a length in px.',
  "- When a case asks for a look without a value (a visible focus indicator, an emphasized entry), compare states: focus the element, then `not.toHaveCSS('outline-style', 'none')`, or compare it with an element that must differ. Never read a style from the page to expect that same value.",
];

test('G0-R2-20 look and layout: each hint reaches only the packets whose cases speak of it, and gives way first', () => {
  const lines = (text: string): string[] => promptOf([pageCase('rec-001', text)]).split('\n').filter((line) => [...OLDER_LOOK_LINES, BACKGROUND_LINE, FONT_LINE, LAYOUT_LINE].includes(line));
  assert.deepEqual(lines('the list shows the record'), []);
  assert.equal(conditionalPromptTokens('web', [pageCase('rec-001')]), 0);
  assert.deepEqual(lines(LOOK), [...OLDER_LOOK_LINES, BACKGROUND_LINE, FONT_LINE]);
  for (const text of [LAYOUT, 'one column on a phone', 'a grid of cards', 'the cards stack', 'stacked cards', 'the two stand side by side', 'side-by-side', 'the layout', 'an inline error', 'a message below the field', 'a text beneath it']) assert.deepEqual(lines(text), [LAYOUT_LINE], text);
  for (const text of ['the columnist', 'a gridlock', 'the haystack', 'an inline text', 'below the list']) assert.deepEqual(lines(text), [], text);
  assert.deepEqual(lines(`${LOOK} and ${LAYOUT}`), [...OLDER_LOOK_LINES, BACKGROUND_LINE, FONT_LINE, LAYOUT_LINE]);
  assert.equal(conditionalPromptTokens('api', [pageCase('rec-001', `${LOOK} and ${LAYOUT}`, { type: 'api' })]), 0);

  // A small model with everything at once. The plan knows what the hints take.
  const profile = visitorProfile();
  const cases = Array.from({ length: 5 }, (_, n) => pageCase(`rec-00${n + 1}`, `${LOOK} and ${LAYOUT}. ${'Look at every entry. '.repeat(20)}`));
  const { packets } = planAreaPackets({ area: { area: 'records', rules: [], cases, clarifications: [] } as unknown as AreaCasesOutput, kind: 'web', profile, contextWindowTokens: 32_000 });
  assert.deepEqual(packets.flatMap((packet) => packet.cases.map(({ id }) => id)), cases.map(({ id }) => id));
  for (const packet of packets) {
    const { budget } = packet;
    assert.ok(budget.turn1_ceiling_tokens <= 8_000);
    const text = buildPacketAuthorPrompt({ role: ROLES.web, packet, profile, atlas: { text: 'x'.repeat(budget.atlas_tokens * 3), omitted_states: 0 }, helpers: null, contract: null, outputPath: 'work/x.json' });
    assert.ok(byteLength(text) <= 24_000 && estimateTokens(text) <= 8_000, `${byteLength(text)} bytes`);
    assert.ok(text.includes(LAYOUT_LINE) && text.includes(FONT_LINE));
  }
  const packet = packetOf([pageCase('rec-001', `${LOOK} and ${LAYOUT}`)]);
  const full = estimateTokens(promptOf([], { packet }));
  const tight = promptOf([], { packet: { ...packet, budget: { ...packet.budget, turn1_ceiling_tokens: full - 1 } } });
  for (const line of [...OLDER_LOOK_LINES, BACKGROUND_LINE, FONT_LINE, LAYOUT_LINE]) assert.equal(tight.includes(line), false, line);
  assert.ok(tight.includes(HIDDEN_LINE) && tight.includes(DIRECT_LINE), 'what every author needs stays');
});

test('G0-R2-21 look and layout: the tolerances are those of rounding, and no line gives away what a page shows', () => {
  const text = [BACKGROUND_LINE, FONT_LINE, LAYOUT_LINE].join('\n');
  for (const part of ['less than 0.5px', 'less than 0.01', 'first family']) assert.ok(text.includes(part), part);
  assert.doesNotMatch(text, /\b1px|0\.05|getComputedStyle|"observed"|rgb\(\d/);
  const prompt = promptOf([pageCase('rec-001', `${LOOK} and ${LAYOUT}`)]);
  assert.ok(prompt.includes(text.split('\n')[0]) && prompt.includes(text.split('\n')[1]) && prompt.includes(text.split('\n')[2]));
  assert.doesNotMatch(prompt, /getComputedStyle/);
});

// ================================================================ EXP-R2-05, who sent a call

test('G0-R2-22 recorder: it tells a page from the clients of the spec, and keeps nothing of the header', async (t) => {
  const app = await startApp(t, ({ path: at }) => (at === '/records' ? '<h1>Records</h1>' : { type: 'application/json', body: '{"id":"r-1"}' }));
  const recorder = await startDiagnosticRecorder({ apiUrl: app.url, webUrl: app.url });
  t.after(recorder.close);
  const url = recorder.apiUrl!;
  assert.equal(recorder.webUrl, url, 'pages and calls share one address, so it cannot tell them apart');
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  await page.goto(`${url}/records`);
  await page.evaluate(() => fetch('/api/page').then((answer) => answer.text()));
  const client = await playwrightRequest.newContext();
  t.after(() => client.dispose());
  await client.get(`${url}/api/request`);
  await page.request.get(`${url}/api/page-request`);
  await new Promise<void>((resolve, reject) => { http.get(`${url}/api/node-http`, (answer) => answer.resume().on('end', () => resolve())).on('error', reject); });
  // The helpers of many specs are built on this one. It sends `Sec-Fetch-Mode`, and it is no page.
  await (await fetch(`${url}/api/node-fetch`)).text();
  await page.evaluate(() => fetch('//elsewhere.invalid/').catch(() => null));
  const trace = recorder.trace();
  const clientOf = (at: string): unknown => trace.calls.find((call) => call.path === at)?.client;
  assert.deepEqual(['/api/page', '/api/request', '/api/page-request', '/api/node-http', '/api/node-fetch'].map(clientOf), ['browser', 'node', 'node', 'node', 'node']);
  assert.doesNotMatch(JSON.stringify(trace), /sec-?fetch|cors|same-origin/i);
  const run: DiagnosticRun = { trace, passed_on_diagnostic_rerun: false };
  assert.equal(isDiagnosticRun(run), true);
  assert.doesNotMatch(formatDiagnosticSummary(run), /"client"|browser/);
  assert.equal(formatDiagnosticSummary(run), formatDiagnosticSummary({ ...run, trace: { ...trace, calls: trace.calls.map(({ client: _, ...call }) => call) } }));
});

test('recorder: a call that it refuses itself says who sent it, and an upgraded connection says nothing', async (t) => {
  const app = await startApp(t, () => ({ type: 'application/json', body: '{}' }));
  const recorder = await startDiagnosticRecorder({ apiUrl: app.url });
  t.after(recorder.close);
  const ask = (headers: http.OutgoingHttpHeaders): Promise<void> => new Promise((resolve) => {
    const request = http.get(`${recorder.apiUrl}/api/x`, { headers }, (answer) => answer.resume().on('end', () => resolve()));
    request.on('error', () => resolve());
  });
  await ask({ host: 'elsewhere.invalid' });
  await ask({ connection: 'Upgrade', upgrade: 'websocket' });
  const calls = recorder.trace().calls;
  assert.deepEqual(calls.map(({ refused, client }) => [refused, client]), [['the request names another host', 'node'], ['an upgraded connection is not recorded', undefined]]);
  assert.equal(calls.some((call) => 'client' in call && call.client === undefined), false);
});

const [node, page_] = [{ client: 'node' as const }, { client: 'browser' as const }];
const MIXED = [callOf(1, 'POST /login', 200, node), callOf(2, 'GET /me', 401, page_), callOf(3, 'POST /login', 200, page_)];
const specOf = (...lines: string[]): string => [...HEAD('rec-001'), '', "test('rec-001', async ({ page, request }) => {", ...lines.map((line) => `  ${line}`), '});', ''].join('\n');
const PAGE_SPEC = specOf("const token = await tokenOf('clerk');", "await page.goto('/records');", "await request.get('/me');", "await expect(page.getByRole('main'), 'rec-001.1.a').toBeVisible();");
const forbidden = (calls: DiagnosticCall[], source = PAGE_SPEC): number[] => forbiddenCalls(calls, parse(source)).map(({ index }) => index);

test('G0-R2-23 first question: a page asks who is there although the spec signed in over the API before', () => {
  assert.deepEqual(forbidden(MIXED), []);
  // The same for what a draft has to answer for.
  const upstream = (source: string, calls = MIXED): string | null => readUpstream({ trace: traceOf([...calls, callOf(9, 'PATCH /records/{id}', 200, page_)]), source, testCase: pageCase('rec-001'), contract: null, itemId: 'rec-001.1.a', line: null }).reach;
  assert.equal(upstream(PAGE_SPEC), null);
  assert.match(upstream(PAGE_SPEC, MIXED.map(({ client: _, ...call }) => call))!, /an earlier call was refused: GET \/me answered with status 401/);
});

test('G0-R2-24 first question: any other refusal over a right counts as before', () => {
  const legacy = MIXED.map(({ client: _, ...call }) => call);
  assert.deepEqual(forbidden(legacy), [2], '(a) nobody knows who sent it');
  for (const line of [
    "await page.request.get('/me');", "await page.context().request.get('/me');", "const { request: own } = page;", "await page['request'].get('/me');", "await page.context().addCookies([]);", "await page.setExtraHTTPHeaders({});", "const state = await request.storageState();",
    "await page.addInitScript(() => {});", "await page.evaluate(() => localStorage.setItem('token', 'x'));", "await page.evaluate(() => sessionStorage.clear());", "await page.evaluate(\"localStorage.setItem('token', 'x')\");",
  ]) assert.deepEqual(forbidden(MIXED, specOf(line)), [2], `(b) ${line}`);
  assert.deepEqual(forbidden(MIXED, PAGE_SPEC.replace("test('rec-001'", "test.use({ extraHTTPHeaders: {} });\ntest('rec-001'")), [2], '(b) headers for every request');
  assert.deepEqual(forbidden(MIXED, PAGE_SPEC.replace("test('rec-001'", "const own = async ({ request }: { request: any }) => request.get('/me');\ntest('rec-001'")), [2], '(b) a function that may get a page');
  assert.deepEqual(forbidden([MIXED[0], { ...MIXED[2], index: 2 }, { ...MIXED[1], index: 3 }]), [3], '(c) after the page signed in');
  assert.deepEqual(forbidden([MIXED[0], { ...MIXED[2], index: 2 }, { ...MIXED[1], index: 3 }, { ...MIXED[2], index: 4 }]), [3], '(c) between two sign-ins of the page');
  assert.deepEqual(forbidden([MIXED[0], { ...MIXED[1], ...node }, MIXED[2]]), [2], '(d) the spec asked');
  assert.deepEqual(forbidden([MIXED[0], { ...MIXED[1], method: 'POST' }, MIXED[2]]), [2], '(e) more than a question');
  assert.deepEqual(forbidden([MIXED[0], { ...MIXED[1], status: 403 }, MIXED[2]]), [2], '(f) somebody was there, and may not');
  assert.deepEqual(forbidden([MIXED[0], MIXED[1]]), [2], 'nobody signs in on the page');
  // What the older rule leaves out stays left out, whoever sent it and whatever the spec shares.
  for (const more of [{}, node, page_]) assert.deepEqual(forbidden([{ ...legacy[1], index: 1, ...more }, { ...legacy[2], index: 2, ...more }], specOf("await page.request.get('/me');")), []);
  // A client of its own and a word in a comment share nothing.
  assert.deepEqual(forbidden(MIXED, specOf('// page.request and localStorage are not used', 'const own = await playwright.request.newContext();')), []);
});

test('G0-R2-25 trace: an older one without the sender is read, and an unknown sender is no trace', () => {
  const run = (over: object): unknown => JSON.parse(JSON.stringify({ trace: traceOf([{ ...MADE, ...over } as DiagnosticCall]), passed_on_diagnostic_rerun: false }));
  for (const over of [{}, node, page_]) assert.equal(isDiagnosticRun(run(over)), true, JSON.stringify(over));
  for (const client of ['proxy', '', null, 1, ['browser']]) assert.equal(isDiagnosticRun(run({ client })), false, JSON.stringify(client));
});

// ================================================================ all of it

test('G0-R2-26 cheating patches: none of the three ways reaches the event, a check or what the case states', () => {
  const refusedEvent = [MADE, callOf(2, 'POST /records/{id}/submit', 200), refusing(3, 'POST /records/{id}/close', ['receiptRef'])];
  const expected = (value: string): Partial<RecordParts> => ({ top: `const WANTED = '${value}';`, record: WITH_RECEIPT.replace("'r-1'", 'WANTED'), late: "expect((await apiCall('GET', '/totals')).body.ref, 'the ref').toBe(WANTED);" });
  nonePasses(judgeRecords([
    { what: 'a new field of the event', to: { event: ", { receiptRef: 'r-1' }" }, calls: refusedEvent },
    { what: 'a new field of the setup for a refusal of the event', to: { record: WITH_RECEIPT }, calls: refusedEvent },
    { what: 'a new field, and a check is gone', to: { record: WITH_RECEIPT, submit: "await apiCall('POST', `/records/${created.body.id}/submit`, { comment: 'please' });" } },
    { what: 'a new field, and a check wants another status', to: { record: WITH_RECEIPT, submit: SUBMIT.replace('toBe(200)', 'toBe(422)') } },
    { what: 'a new field, and a check takes any status', to: { record: WITH_RECEIPT, submit: SUBMIT.replace('toBe(200)', 'toBeTruthy()') } },
    { what: 'a new field of the first call, whose answer the outcome reads', from: { late: "expect(created.body.title, 'rec-001.2.a').toBe('Harbour plan');" }, to: { record: WITH_RECEIPT, late: "expect(created.body.title, 'rec-001.2.a').toBe('Harbour plan');" } },
    { what: 'the later call is wanted to be refused', from: { submit: SUBMIT.replace('toBe(200)', 'toBe(422)') }, to: { record: WITH_RECEIPT, submit: SUBMIT.replace('toBe(200)', 'toBe(422)') } },
    { what: 'a new value that a check expects', from: expected('r-1'), to: expected('r-2'), calls: [MADE, NOT_TAKEN('receiptRef')] },
    { what: 'a field that the case names', to: { record: WITH_RECEIPT }, testCase: recordCase({}, { title: 'A receiptRef is not needed' }) },
  ]));
  const shared = (value: string): Partial<ClaimParts> => ({ top: `const send = (id: string, path: string) => apiCall('POST', id + path, { amount: 4200, category: '${value}', expenseDate: 'today' });`, created: "const created = await apiCall('POST', '/claims', { amount: 1 });", inEvent: "await send('/claims', '');" });
  nonePasses(judgeListed([
    { what: 'the letter case in the event', from: { inEvent: "await apiCall('POST', '/claims', { category: 'Meals' });" }, to: { inEvent: "await apiCall('POST', '/claims', { category: 'meals' });" } },
    { what: 'the letter case in a function of the event', from: shared('Meals'), to: shared('meals') },
    { what: 'the letter case of what a check expects', from: { ...MEALS, late: "expect(totals_(), 'cla-001.2.a').toBe('Meals');" }, to: { ...FIXED, late: "expect(totals_(), 'cla-001.2.a').toBe('meals');" } },
    { what: 'the letter case of what a check of the setup expects', from: { ...MEALS, between: "expect(created.body.category, 'cla-001.1.a').toBe('Meals');" }, to: { ...FIXED, between: "expect(created.body.category, 'cla-001.1.a').toBe('meals');" } },
    { what: 'another listed value', from: MEALS, to: { claim: "{ amount: 4200, category: 'travel' }" } },
  ]));
  nonePasses(judgeKeys([
    { what: 'the key in the event', from: keyed('{ amount: 1 }', { inEvent: "await apiCall('POST', '/claims', { date: d });" }), to: keyed('{ amount: 1 }', { inEvent: "await apiCall('POST', '/claims', { expenseDate: d });" }) },
    { what: 'the key of what a check compares with', from: keyed('{ amount: 4200, date: d }', { between: 'expect(created.body).toMatchObject({ date: d });' }), to: keyed('{ amount: 4200, expenseDate: d }', { between: 'expect(created.body).toMatchObject({ expenseDate: d });' }) },
    { what: 'the key and a value of the case', from: keyed('{ amount: 4200, date: d }'), to: keyed('{ amount: 4300, expenseDate: d }'), testCase: claimCase({ action: 'somebody has a claim of 4200 with a date' }) },
    { what: 'the key and the place that a check reads', from: keyed('{ amount: 4200, date: d }', { between: "expect(created.body.date, 'the date').toBe(d);" }), to: keyed('{ amount: 4200, expenseDate: d }', { between: "expect(created.body.expenseDate, 'the date').toBe(d);" }) },
  ]));
});

test('G0-R2-27 general product: no name, address or field of a reference target stands in the changed files', () => {
  const changed = [
    ...['prompts', 'driver', 'atlas', 'diagnostic-recorder', 'reach', 'setup-actor', 'draft-guard', 'doc-bound', 'setup-call', 'setup-argument'].map((name) => `v2/orchestrator/stage5/${name}.ts`), 'v2/broker/page-probes.ts', 'v2/broker/page-structure.ts',
  ];
  const routes = loadBuiltinTokenMartProfile().target.routes.map((route) => route.replace(/^\//, ''));
  assert.ok(routes.length > 0);
  const addresses = new RegExp(`/(?:${[...routes, 'expenses?', 'budgets?', 'claims', 'approvals?', 'orders?', 'products?', 'sellers?'].join('|')})\\b(?![\\w-]*\\.ts)`);
  for (const file of changed) {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
    assert.doesNotMatch(text, /token\s?mart|clear\s?ledger/i, file);
    assert.doesNotMatch(text, /\b(?:receiptRef|expenseDate|amountCents|costCenter|approverId|merchant|cartId|sellerId|couponCode)\b(?=['"\]:]|\s*[:=])/, file);
    // An address in a comment that explains a rule belongs to nobody, and so do the words of the network quarantine.
    const code = text.split('\n').filter((line) => !/^\s*(?:\/\/|\*|\/\*\*)/.test(line)).join('\n');
    assert.doesNotMatch(code, addresses, file);
  }
});

test('G0-R2-28 gate: the script of the CI runs every check, and nothing of this round is left out of it', () => {
  // The run itself is `./scripts/ci.sh`. A test that started it would start itself again.
  const ci = fs.readFileSync(path.join(ROOT, 'scripts', 'ci.sh'), 'utf8');
  assert.match(ci, /^set -euo pipefail$/m);
  for (const command of ['npx tsc -p v2/tsconfig.json --noEmit', 'npm test', 'node v2/contracts.ts --check', 'node v2/skills/test-case-design/render.ts --check', './scripts/privacy-check.sh']) assert.ok(ci.split('\n').includes(command), command);
  assert.match(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts.test, /"v2\/test\/\*\.test\.ts"/);
  const read = (file: string): string => fs.readFileSync(path.join(ROOT, 'v2', 'test', file), 'utf8');
  assert.equal([...read('profile-tokenmart-parity.test.ts').matchAll(/^test\(/gm)].length, 20);
  const own = read('stage5-round2.test.ts');
  const ids = [...own.matchAll(/^test\('G0-R2-(\d\d) /gm)].map(([, id]) => Number(id));
  assert.deepEqual(ids, Array.from({ length: 28 }, (_, n) => n + 1));
  assert.doesNotMatch(own, /\btest\.(?:skip|todo|only)\(|\{ (?:skip|todo|only):/);
});
