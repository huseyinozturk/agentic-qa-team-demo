// The kill-rate variance diagnosis (bench-only) and the general fixes it led to:
// two spec rules, the blocked-only coverage warning, kill evidence and kill
// confirmation. No model call, no live stack.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { portInUse, ROOT } from '../../control/lib.ts';
import { loadRegistry } from '../../control/registry.ts';
import { endedServices } from '../../control/stack.ts';
import { lintSpecFile } from '../broker/tools.ts';
import { checkAreaCasesGate, checkAutomationAreaGate } from '../orchestrator/gates.ts';
import { analyzeSpecFile } from '../orchestrator/mapping-ast.ts';
import { runKillMatrix, parseKillMatrixArgs, type FlagController, type KillMatrixReport } from '../evals/kill-matrix.ts';
import { allowedPath, assertRunName } from '../evals/held-out-guard.ts';
import { Interrupted, nodeExec, planRemeasure, runRemeasure, type Exec } from '../evals/remeasure-heldout.ts';
import { auditKills, diagnoseSeries, funnelMarkdown, FUNNEL_STAGES, loadSeries, type FunnelReport, type RunInput } from '../evals/variance-funnel.ts';
import { BUG_PROBES } from '../evals/variance-probes.ts';
import type { AtomicRule, CaseCheckItem, TestCase } from '../schemas.ts';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'variance-funnel-test-')));
after(() => fs.rmSync(base, { recursive: true, force: true }));
let folders = 0;
const newFolder = (name: string): string => {
  const dir = path.join(base, `${name}-${++folders}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
const write = (root: string, relative: string, content: unknown): void => {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
};

const specText = (caseId: string, body: string, imports = ''): string => [
  `// case: ${caseId}`,
  '// tickets: [none]',
  `// name: ${caseId}`,
  '// tags: [regression]',
  "import { expect, test } from '@playwright/test';",
  imports,
  body,
  '',
].join('\n');

/** The findings of one rule on one spec. */
function findings(rule: string, body: string, helper?: string) {
  const ws = newFolder('spec');
  if (helper !== undefined) write(ws, 'e2e/web/helper.ts', helper);
  write(ws, 'e2e/web/c-001-x.spec.ts', specText('c-001', body, helper === undefined ? '' : "import { wire } from './helper';"));
  return analyzeSpecFile(path.join(ws, 'e2e/web/c-001-x.spec.ts'), ws, [], 'c-001').findings.filter((f) => f.rule === rule);
}

const page = (body: string): string => `test('t', async ({ page }) => { ${body} });`;

// ---------------------------------------------------------------------------
// Fix 1: a spec must not repair the application's wiring
// ---------------------------------------------------------------------------

test('app-network-rewrite: every way to send the page\'s requests to another address is an error', () => {
  const rewrites: Record<string, string> = {
    'continue with a url': page("await page.route('**/*', async (route) => { await route.continue({ url: route.request().url().replace('1', '2') }); });"),
    'fallback with a url': page("await page.route('**/*', (route) => route.fallback({ url: target }));"),
    'fetch with a url, then fulfill': page("await page.route('**/*', async (route) => { const response = await route.fetch({ url }); await route.fulfill({ response }); });"),
    'options in a variable': page("await page.route('**/*', async (r) => { const to = { url: target }; await r.continue(to); });"),
    'a proxy in the handler': page("await page.route('**/*', async (route) => { const res = await fetch(API + '/x'); await route.fulfill({ status: res.status }); });"),
    'fetch replaced in the page': page('await page.addInitScript(() => { const old = window.fetch; window.fetch = (input) => old(input); });'),
    'fetch replaced by a script text': page("await page.addInitScript('window.fetch = () => null');"),
    'XMLHttpRequest replaced': page('await page.addInitScript(() => { XMLHttpRequest.prototype.open = function () {}; });'),
  };
  for (const [name, body] of Object.entries(rewrites)) {
    const found = findings('app-network-rewrite', body);
    assert.equal(found.length, 1, name);
    assert.equal(found[0].severity, 'error', name);
  }
  const inHelper = findings('app-network-rewrite', page('await wire(page);'),
    "import type { Page, Route } from '@playwright/test';\nconst forward = (r: Route) => r.continue({ url: 'x' });\nexport async function wire(page: Page) { await page.route('**/*', forward); }\n");
  assert.equal(inHelper.length, 1);
  assert.equal(inHelper[0].file, 'e2e/web/helper.ts');
});

test('app-network-rewrite: a request of its own inside a route handler is a proxy, whichever client sends it', () => {
  const inHandler = (call: string): string => page(`await page.route('**/*', async (route) => { const res = await ${call}; await route.fulfill({ status: res.status() }); });`);
  for (const call of [
    "request.fetch(API + '/x')", "request.get('/x')", "page.request.get('/x')", "page.context().request.post('/x')", "context.request.delete('/x')",
    "fetch('/x')", "globalThis.fetch('/x')", "window.fetch('/x')", "self.fetch('/x')", "(globalThis as any).fetch('/x')", "globalThis['fetch']('/x')",
    "(await request.newContext()).get('/x')",
  ]) {
    assert.equal(findings('app-network-rewrite', inHandler(call)).length, 1, call);
    assert.deepEqual(findings('app-network-rewrite', page(`const res = await ${call};`)), [], `outside a handler: ${call}`);
  }
  const boundClient = "const client = page.request; await page.route('**/*', async (route) => { await client.put('/x'); await route.abort(); });";
  assert.equal(findings('app-network-rewrite', page(boundClient)).length, 1, 'a local name for the client');
});

test('app-network-rewrite: a handler passed by name and a second name for the route are followed', () => {
  const routes: Record<string, string> = {
    'function declaration below its use': `${page("await page.route('**/*', forward);")}\nasync function forward(r) { await r.continue({ url: target }); }`,
    'variable-bound function': `const forward = async (r) => { await r.fallback({ url: target }); };\n${page("await page.route('**/*', forward);")}`,
    'local alias in a named handler': `async function forward(x) { const r = x; await r.continue({ url: target }); }\n${page("await page.route('**/*', forward);")}`,
    'local alias in an inline handler': page("await page.route('**/*', async (x) => { const r = x; const again = r; await again.continue({ url: target }); });"),
    'proxy in a named handler': `const proxy = async (r) => { await r.fulfill({ body: await (await fetch('/x')).text() }); };\n${page("await context.route('**/*', proxy);")}`,
    'imported type under another name': `import { type Route as Intercepted } from '@playwright/test';\nexport const forward = (r: Intercepted) => r.continue({ url: target });`,
  };
  for (const [name, body] of Object.entries(routes)) assert.equal(findings('app-network-rewrite', body).length, 1, name);

  // A declared type is an answer of its own, whatever the parameter is called.
  assert.deepEqual(findings('app-network-rewrite', 'export const go = (appRoute: MyClient) => appRoute.continue({ url: target });'), []);
  assert.deepEqual(findings('app-network-rewrite', 'export const go = (route: RouteTable) => route.fetch({ url: target });'), [], 'RouteTable is not Route');
  assert.equal(findings('app-network-rewrite', 'export const go = (route: any) => route.continue({ url: target });').length, 1, 'any says nothing');
  // A name from another scope is not the handler.
  assert.deepEqual(findings('app-network-rewrite',
    `function other() { const forward = (r) => r.continue({ url: target }); return forward; }\n${page("await page.route('**/*', forward);")}`), []);
});

test('app-network-rewrite: a url behind a spread, a condition or a quoted key is found', () => {
  const options = (declaration: string, argument: string): string => page(`await page.route('**/*', async (route) => { ${declaration} await route.continue(${argument}); });`);
  const forwarded: Array<[string, string]> = [
    ['const to = { url: target };', '{ ...to }'],
    ['const to = { url: target };', '{ headers, ...(moved ? to : {}) }'],
    ['', 'moved ? { url: target } : {}'],
    ['', 'moved ? undefined : { url: target }'],
    ['const to = moved ? { url: target } : {};', 'to'],
    ['', '{ ...(moved && { url: target }) }'],
    ['', "{ 'url': target }"],
    ['', "{ ['url']: target }"],
    ['const url = target;', '{ url }'],
  ];
  for (const [declaration, argument] of forwarded) {
    assert.equal(findings('app-network-rewrite', options(declaration, argument)).length, 1, `${declaration} ${argument}`);
  }
  for (const [declaration, argument] of [['const more = { headers };', '{ ...more }'], ['', 'moved ? { headers } : {}'], ['const a = { ...a };', 'a']]) {
    assert.deepEqual(findings('app-network-rewrite', options(declaration, argument)), [], `${declaration} ${argument}`);
  }
});

test('app-network-rewrite: every way to replace the page\'s fetch or XMLHttpRequest is found', () => {
  const patches: Record<string, string> = {
    'bare fetch in addInitScript': page('await page.addInitScript(() => { const old = fetch; fetch = (input) => old(input); });'),
    'bare fetch in evaluate': page('await page.evaluate(() => { fetch = null; });'),
    'bare fetch in a named script': `function patch() { fetch = null; }\n${page('await page.addInitScript(patch);')}`,
    'cast window': page('await page.addInitScript(() => { (window as any).fetch = null; });'),
    'defineProperty on window': page("await page.addInitScript(() => { Object.defineProperty(window, 'fetch', { value: null }); });"),
    'defineProperty on globalThis': page("await page.addInitScript(() => { Object.defineProperty(globalThis, 'fetch', { get: () => null }); });"),
    'Reflect.set': page("await page.addInitScript(() => { Reflect.set(self, 'fetch', null); });"),
    'Reflect.set on a prototype': page("await page.addInitScript(() => { Reflect.set(XMLHttpRequest.prototype, 'open', null); });"),
    'defineProperty on a prototype': page("await page.addInitScript(() => { Object.defineProperty(window.XMLHttpRequest.prototype, 'open', { value: null }); });"),
    'Object.assign': page('await page.addInitScript(() => { Object.assign(window, { fetch: null }); });'),
    'Object.assign with a method': page('await page.addInitScript(() => { Object.assign(globalThis, { fetch() {} }); });'),
    'Object.assign on a prototype': page('await page.addInitScript(() => { Object.assign(XMLHttpRequest.prototype, { open: null }); });'),
    'constant passed to addInitScript': `const PATCH = 'window.fetch = () => null';\n${page('await page.addInitScript(PATCH);')}`,
    'constant passed to evaluate': page('const PATCH = `window.fetch = () => null`; await page.evaluate(PATCH);'),
    'constant as content': `const PATCH = 'window.fetch = () => null';\n${page('await page.addScriptTag({ content: PATCH });')}`,
    'content text': page("await page.addScriptTag({ content: 'window.fetch = () => null' });"),
    'shorthand content': page("const content = 'window.fetch = () => null'; await page.addInitScript({ content });"),
    'bare fetch in a script text': page("await page.addInitScript('fetch = () => null');"),
    'defineProperty in a script text': page(`await page.addInitScript("Object.defineProperty(window, 'fetch', { value: null })");`),
  };
  for (const [name, body] of Object.entries(patches)) assert.equal(findings('app-network-rewrite', body).length, 1, name);

  const harmless = [
    'let fetch; fetch = makeClient();', // a local name in the test, not the page
    "Object.defineProperty(window, 'scrollTo', { value: null });",
    'Object.assign(options, { fetch: null });',
    "Reflect.set(settings, 'fetch', true);",
    "await page.addInitScript(() => { localStorage.setItem('note', 'fetch = 1'); });",
    "const NOTE = 'open the page, then fetch the list'; await page.evaluate(NOTE);",
    "await page.addScriptTag({ content: 'const same = window.fetch === original;' });",
    "await page.evaluate(() => fetch('/products').then((r) => r.status));",
  ];
  for (const body of harmless) assert.deepEqual(findings('app-network-rewrite', page(body)), [], body);
});

test('app-network-rewrite: delaying, stubbing, aborting and watching requests stay allowed', () => {
  const allowed = [
    "await page.route('**/checkout', async (route) => { await wait(100); await route.continue(); });",
    "await page.route('**/checkout', (route) => route.continue({ headers: { 'x-test': '1' } }));",
    "await page.route('**/cart', async (route) => { const response = await route.fetch(); await route.fulfill({ response }); });",
    "await page.route('**/cart', (route) => route.abort());",
    "await page.route('**/cart', (route) => route.fulfill({ status: 500 }));",
    "page.on('request', (request) => seen.push(request.url()));",
    'const same = window.fetch === original;',
    "await request.fetch('/orders', { method: 'GET' });",
    "await client.continue({ url: 'not a route' });",
    "await page.route('**/cart', async (route) => { const sent = route.request(); seen.push(sent.headers()); await route.continue(); });",
    "await page.route('**/cart', async (route) => { cache.delete(route.request().url()); await route.abort(); });",
  ];
  for (const body of allowed) assert.deepEqual(findings('app-network-rewrite', page(body)), [], body);
});

test('app-network-rewrite: spec_lint and the automation gate both refuse such a spec', () => {
  const ws = newFolder('gate');
  write(ws, 'app-facts/testids.json', { static: ['x'], dynamic: [] });
  const body = (route: string): string => page(`${route} await page.goto('/'); await expect(page.getByTestId('x'), 'c-001.1.a').toBeVisible();`);
  const items: CaseCheckItem[] = [{ id: 'c-001.1.a', kind: 'expectation', text: 'x is shown', source: 'fixture' }];
  const testCase = {
    id: 'c-001', title: 'x', type: 'regression', suite: 'regression', group: 'g', tickets: [], status: 'ready', covers_rules: ['R1'],
    can_fail_rationale: 'x can be missing', steps: [{ kind: 'check', action: 'look', sources: ['fixture'], items }],
  } as TestCase;
  const rel = 'e2e/web/c-001-x.spec.ts';
  const gate = () => checkAutomationAreaGate(
    { kind: 'web', area: 'a', specs: [{ case_id: 'c-001', spec_path: rel, state: 'verified', evidence: 'ran', checked_rules: ['R1'] }] }, [testCase], ws);

  write(ws, rel, specText('c-001', body("await page.route('**/*', (route) => route.continue({ url: 'http://127.0.0.1:1/' }));")));
  assert.ok(lintSpecFile(ws, rel, [testCase]).problems.some((p) => p.rule === 'app-network-rewrite'));
  const refused = gate();
  assert.equal(refused.ok, false);
  assert.ok(refused.errors.some((e) => e.includes('app-network-rewrite') && e.includes('environment problem')));

  write(ws, rel, specText('c-001', body('')));
  assert.deepEqual(gate(), { ok: true, errors: [], warnings: undefined });
});

// ---------------------------------------------------------------------------
// Fix 2: a repeated read with nothing in between proves nothing
// ---------------------------------------------------------------------------

const READ = "await api('GET', `/orders/${id}`, { token })";

test('unstimulated-reread: the same value checked twice with nothing in between is flagged', () => {
  const sameLiteral = findings('unstimulated-reread', `test('t', async () => {
    const before = ${READ};
    expect(before.body?.shipment?.status, 'c-001.1.a').toBe('in_transit');
    const after = ${READ};
    expect(after.status, 'c-001.2.a').toBe(200);
    expect(after.body?.shipment?.status, 'c-001.2.a').toBe('in_transit');
  });`);
  assert.equal(sameLiteral.length, 1);
  assert.equal(sameLiteral[0].severity, 'flag', 'a case may rightly ask that reading twice gives the same answer');
  assert.equal(sameLiteral[0].item_id, 'c-001.2.a');

  const comparedToFirst = findings('unstimulated-reread', `test('t', async () => {
    const before = (${READ}).body;
    const stored = before?.shipment?.status;
    const after = (${READ}).body;
    expect(after?.shipment?.status, 'c-001.2.a').toBe(stored);
  });`);
  assert.equal(comparedToFirst.length, 1);
});

test('unstimulated-reread: an action, a wait, another value or a repeated write is not flagged', () => {
  const between = (action: string, check = "expect(after.body.state, 'c-001.2.a').toBe('open');"): string => `test('t', async () => {
    const before = ${READ};
    expect(before.body.state, 'c-001.1.a').toBe('open');
    ${action}
    const after = ${READ};
    ${check}
  });`;
  assert.equal(findings('unstimulated-reread', between('')).length, 1, 'control: nothing in between');
  assert.deepEqual(findings('unstimulated-reread', between('await advance();')), []);
  assert.deepEqual(findings('unstimulated-reread', between("await expect.poll(() => 1).toBe(1);")), []);
  assert.deepEqual(findings('unstimulated-reread', between('', "expect(after.body.total, 'c-001.2.a').toBe(5);")), []);
  assert.deepEqual(findings('unstimulated-reread', between('', "expect(after.body.state, 'c-001.2.a').toBe('closed');")), []);
  assert.deepEqual(findings('unstimulated-reread', between('').replaceAll("'GET'", "'POST'")), [], 'a second write is an action of its own');
});

test('unstimulated-reread: another read in between hides nothing, and the order of the comparison does not matter', () => {
  const reread = (between: string, check: string): string => `test('t', async () => {
    const before = ${READ};
    ${between}
    const after = ${READ};
    ${check}
  });`;
  const forward = "expect(after.body.s, 'c-001.2.a').toBe(before.body.s);";
  for (const between of [
    "const cart = await api('GET', '/cart', { token }); expect(cart.status, 'c-001.1.b').toBe(200);",
    "const cart = await request.get('/cart'); const body = await cart.json();",
    "await expect(async () => 1, 'c-001.1.b').not.toBe(2);",
  ]) assert.equal(findings('unstimulated-reread', reread(between, forward)).length, 1, between);
  for (const between of [
    "await api('POST', '/cart', { token });",
    "await api('GET', '/cart', { token }); await api('DELETE', '/cart', { token });",
    "const cart = await api('GET', await nextPath(), { token });",
    'await page.waitForTimeout(100);',
  ]) assert.deepEqual(findings('unstimulated-reread', reread(between, forward)), [], between);

  assert.equal(findings('unstimulated-reread', reread('', "expect(before.body.s, 'c-001.2.a').toBe(after.body.s);")).length, 1, 'the later read on the right');
  assert.deepEqual(findings('unstimulated-reread', reread('await advance();', "expect(before.body.s, 'c-001.2.a').toBe(after.body.s);")), []);
  assert.deepEqual(findings('unstimulated-reread', reread('', "expect(before.status, 'c-001.2.a').toBe(after.status);")), [], 'the status is a guard in either order');
});

test('unstimulated-reread: a read of something else under the same text is not flagged', () => {
  const reread = (first: string, change: string): string => `test('t', async () => {
    ${first}
    const before = ${READ};
    expect(before.body.state, 'c-001.1.a').toBe('open');
    ${change}
    const after = ${READ};
    expect(after.body.state, 'c-001.2.a').toBe('open');
  });`;
  for (const [first, change] of [
    ["let id = 'ord-1';", "id = 'ord-2';"],
    ['let id = 1;', 'id += 1;'],
    ['let id = 1;', 'id++;'],
    ['let id = 1;', '--id;'],
    ["let id = 'ord-1'; let token = 'a';", "[id, token] = ['ord-2', 'b'];"],
    ["let token = 'a';", "({ token } = other);"],
  ]) assert.deepEqual(findings('unstimulated-reread', reread(first, change)), [], change);
  for (const [first, change] of [
    ["let id = 'ord-1';", ''],
    ["let id = 'ord-1'; let count = 0;", 'count += 1;'],
    ["const id = 'ord-1'; const seen = {};", 'seen[id] = true;'],
    ["let id = 'ord-1'; id = 'ord-2';", ''],
  ]) assert.equal(findings('unstimulated-reread', reread(first, change)).length, 1, `${first} ${change}`);
});

test('the repository\'s own specs have neither finding', () => {
  const dir = path.join(ROOT, 'e2e', 'web');
  const specs = fs.readdirSync(dir).filter((name) => name.endsWith('.spec.ts'));
  assert.ok(specs.length > 0);
  for (const name of specs) {
    const rules = analyzeSpecFile(path.join(dir, name), ROOT).findings.map((f) => f.rule);
    assert.deepEqual(rules.filter((r) => r === 'app-network-rewrite' || r === 'unstimulated-reread'), [], name);
  }
});

// ---------------------------------------------------------------------------
// Fix 3: rules that only blocked cases cover are named
// ---------------------------------------------------------------------------

type GateCase = { id: string; rules: string[]; status: 'ready' | 'blocked'; reason?: string; sources?: string[] };

const gateCase = ({ id, rules, status, reason = 'no source names a code', sources = ['PRD §1.1'] }: GateCase) => ({
  id, title: `case ${id}`, type: 'regression', suite: 'regression', group: 'g', tickets: [], status,
  ...(status === 'blocked' ? { blocked_reason: reason } : {}),
  covers_rules: rules, can_fail_rationale: 'the message can be missing',
  steps: [{
    kind: 'check', action: 'apply a code', expected: 'a message', sources,
    items: [{ id: `${id}.1.a`, kind: 'expectation', text: 'a message', source: 'PRD §1.1' }],
  }],
});

const question = (id: string, title: string, blocks?: unknown) => ({ id, title, kind: 'gap', gap: 'no source names a code', ...(blocks === undefined ? {} : { blocks_cases: blocks }) });

const casesGate = (cases: GateCase[], clarifications: unknown[]) => checkAreaCasesGate({
  area: 'codes',
  rules: [
    { rule_id: 'R1', source: 'PRD §1.1', condition: 'an unknown code', expected: 'a message' },
    { rule_id: 'R2', source: 'PRD §1.1', condition: 'an old code', expected: 'a message' },
  ],
  cases: cases.map(gateCase),
  clarifications,
}, [{ id: 'g', area: 'codes', title: 'Codes', inputs: ['PRD §1.1'], test_types: ['regression'], why: 'money' }],
[{ id: 'PRD §1.1', file: 'docs/prd.md', text: 'Codes' }], new Set());

const READY: GateCase = { id: 'codes-001', rules: ['R1'], status: 'ready' };
const BLOCKED: GateCase = { id: 'codes-002', rules: ['R2'], status: 'blocked' };

test('cases gate: a rule covered only by blocked cases passes with a warning that names it and its question', () => {
  const asked = [question('C1', 'No code is named', ['codes-002'])];
  const partly = casesGate([READY, BLOCKED], asked);
  assert.deepEqual(partly.errors, []);
  assert.equal(partly.ok, true, 'a blocked case is the right answer to a gap, so this is no error');
  assert.equal(partly.warnings?.length, 1);
  assert.match(partly.warnings![0], /^1 of 2 rule\(s\) in area "codes" are covered only by blocked cases, so no test checks them: R2 \(1 blocked case\(s\); waiting for C1 "No code is named"\)$/);

  const released = casesGate([READY, BLOCKED, { id: 'codes-003', rules: ['R2'], status: 'ready' }], asked);
  assert.equal(released.warnings, undefined, 'one ready case is enough');
});

test('cases gate: the question is also found in the blocked reason and in the sources of the case', () => {
  const waiting = (blocked: Partial<GateCase>, clarifications: unknown[]): string | undefined =>
    /waiting for (.*)\)$/.exec(casesGate([READY, { ...BLOCKED, ...blocked }], clarifications).warnings?.at(-1) ?? '')?.[1];
  const both = [question('C1', 'First'), question('C10', 'Tenth')];
  assert.equal(waiting({ reason: 'waits for C1' }, both), 'C1 "First"', 'C1 is not C10');
  assert.equal(waiting({ reason: 'waits for C10.' }, both), 'C10 "Tenth"');
  assert.equal(waiting({ reason: 'C10, then C1' }, both), 'C1 "First", C10 "Tenth"', 'in the order of the clarifications');
  assert.equal(waiting({ sources: ['PRD §1.1', 'Clarification C1'] }, both), 'C1 "First"');
  assert.equal(waiting({ reason: 'waits for C1', sources: ['Clarification C1'] }, [question('C1', 'First', ['codes-002'])]), 'C1 "First"', 'named once');
  assert.equal(waiting({}, both), undefined, 'no question names this case');
  assert.equal(waiting({ reason: 'waits for CX1' }, [question('C.1', 'A dot is a dot')]), undefined);
});

test('cases gate: a blocks_cases that is no list of case ids is a gate error, not a crash', () => {
  for (const blocks of ['codes-002', 7, null, {}, { some: 1 }, ['codes-002', 7]]) {
    const result = casesGate([READY, BLOCKED], [question('C0', 'Fine', []), question('C1', 'No code is named', blocks)]);
    assert.equal(result.ok, false, JSON.stringify(blocks));
    assert.ok(result.errors.includes('clarifications[1].blocks_cases must be an array of case ids'), `${JSON.stringify(blocks)}: ${result.errors.join('; ')}`);
  }
  assert.deepEqual(casesGate([READY, BLOCKED], [question('C1', 'No code is named')]).errors, [], 'the list is optional');
});

// ---------------------------------------------------------------------------
// Fix 4 (bench-only): kill evidence and confirmation
// ---------------------------------------------------------------------------

test('kill matrix: an intermittent case keeps its kill in the rate but is not confirmed', async () => {
  const ws = newFolder('matrix');
  for (const id of ['good-001', 'race-001']) write(ws, `e2e/web/${id}.spec.ts`, specText(id, ''));
  const state: Record<string, boolean> = { 'WEB-a': false, 'WEB-b': false };
  const flags: FlagController = {
    getFlags: () => ({ ...state }),
    setFlags: (on, off) => {
      for (const id of off) state[id] = false;
      for (const id of on) state[id] = true;
    },
  };
  let raced = false;
  const run = (confirmKills?: number): Promise<KillMatrixReport> => {
    raced = false;
    return runKillMatrix({
      workspaceDir: ws, surfaces: ['web'], repeatClean: 1, flagController: flags, ...(confirmKills === undefined ? {} : { confirmKills }),
      registry: ['WEB-a', 'WEB-b'].map((id) => ({ id, kind: 'bug', surface: 'web', summary: id })),
      caseRunner: async (caseId) => {
        // Loses its race once, by chance while WEB-a is on, and never again.
        if (caseId === 'race-001') {
          const lost = state['WEB-a'] && !raced;
          raced ||= lost;
          return lost ? { caseId, ok: false, error: 'race\n  at line 1' } : { caseId, ok: true };
        }
        return state['WEB-a'] ? { caseId, ok: false, error: 'wrong value\n  at line 9' } : { caseId, ok: true };
      },
    });
  };
  const plain = await run();
  const row = (report: KillMatrixReport, id: string) => report.rows.find((r) => r.bug_id === id)!;
  assert.deepEqual(row(plain, 'WEB-a').kill_errors, { 'good-001': 'wrong value', 'race-001': 'race' });
  assert.equal(plain.confirmation, undefined);
  assert.equal(row(plain, 'WEB-a').confirmed_by, undefined);

  const confirmed = await run(2);
  assert.deepEqual(row(confirmed, 'WEB-a').killed_by, ['good-001', 'race-001'], 'the kill definition does not change');
  assert.deepEqual(row(confirmed, 'WEB-a').confirmed_by, ['good-001']);
  assert.equal(confirmed.killed_bugs, plain.killed_bugs);
  assert.equal(confirmed.confirmation?.confirmed_bugs, 1);
  assert.deepEqual(state, { 'WEB-a': false, 'WEB-b': false }, 'the switches are restored');

  assert.equal(parseKillMatrixArgs(['--workspace', 'w', '--confirm-kills', '2']).confirmKills, 2);
  assert.equal(parseKillMatrixArgs(['--workspace', 'w']).confirmKills, undefined);
  assert.throws(() => parseKillMatrixArgs(['--workspace', 'w', '--confirm-kills', '-1']), /confirm-kills/);
});

test('kill matrix: a stored error line holds no path of this machine, secret, color code or dump', async () => {
  const ws = newFolder('matrix-text');
  const out = newFolder('matrix-text-out');
  for (const id of ['clean-001', 'kill-001', 'dump-001', 'mute-001']) write(ws, `e2e/web/${id}.spec.ts`, specText(id, ''));
  let on = false;
  const secret = ['Bearer', 'abcdefghijklmnopqrstuvwxyz012345'].join(' ');
  const text = `\n  \x1b[31mError\x1b[39m: \x1b]8;;x\x07${ws}/e2e/web/a.ts and ${out}/x in ${os.homedir()}/private: Authorization: ${secret}\n  at line 1`;
  const report = await runKillMatrix({
    workspaceDir: ws, outDir: out, surfaces: ['web'], repeatClean: 1,
    flagController: { getFlags: () => ({ 'WEB-a': on }), setFlags: (enable) => { on = enable.length > 0; } },
    registry: [{ id: 'WEB-a', kind: 'bug', surface: 'web', summary: 'a' }],
    caseRunner: async (caseId) => {
      if (caseId === 'clean-001') return { caseId, ok: false, error: text };
      if (!on) return { caseId, ok: true };
      return caseId === 'mute-001' ? { caseId, ok: false } : { caseId, ok: false, error: caseId === 'kill-001' ? text : 'x'.repeat(5000) };
    },
  });
  const kills = report.rows[0].kill_errors;
  assert.equal(kills['mute-001'], null, 'no error text stays no error text');
  assert.ok(kills['dump-001']!.length <= 301);
  for (const line of [report.clean_failures['clean-001'].first_error_line, kills['kill-001']]) {
    assert.ok(line?.startsWith('Error: <workspace>/e2e/web/a.ts and <out>/x in <home>/private: '), line ?? 'null');
  }
  const { workspace: _workspace, ...rest } = JSON.parse(fs.readFileSync(path.join(out, 'kill-matrix.json'), 'utf8'));
  for (const leak of [os.homedir(), base, 'abcdefghijklmnop', '\\u001b', '\\u0007', 'at line 1']) assert.ok(!JSON.stringify(rest).includes(leak), leak);
});

// ---------------------------------------------------------------------------
// The funnel on a synthetic series
// ---------------------------------------------------------------------------

type CaseSpec = { id: string; title: string; type?: string; rules: string[]; status?: 'ready' | 'blocked'; items?: string[] };

const makeCase = ({ id, title, type = 'regression', rules, status = 'ready', items = [title] }: CaseSpec): TestCase => ({
  id, title, type, suite: 'regression', group: 'g', tickets: [], status, covers_rules: rules, can_fail_rationale: 'it can fail',
  steps: [{ kind: 'check', action: 'do it', sources: ['PRD §1.1'], items: items.map((text, i) => ({ id: `${id}.1.${String.fromCharCode(97 + i)}`, kind: 'expectation', text, source: 'PRD §1.1' })) }],
}) as unknown as TestCase;

const rule = (rule_id: string, condition: string, expected: string): AtomicRule => ({ rule_id, source: 'PRD §1.1', condition, expected }) as AtomicRule;

function matrixOf(rows: Array<[string, string[]]>, stable: string[], cleanFailures: KillMatrixReport['clean_failures'] = {}): KillMatrixReport {
  const excluded = Object.keys(cleanFailures).sort();
  const killed = rows.filter(([, by]) => by.length > 0).length;
  return {
    generated_at: '2026-01-02T00:00:00.000Z', workspace: '/somewhere/private', surfaces: ['be', 'web'], repeat_clean: 3,
    total_cases: stable.length + excluded.length, stable_cases: stable, flaky_excluded: excluded, clean_failures: cleanFailures,
    total_bugs: rows.length, killed_bugs: killed, kill_rate: killed / rows.length, per_surface: {},
    rows: rows.map(([bug_id, killed_by]) => ({ bug_id, surface: bug_id.startsWith('WEB') ? 'web' : 'be', killed_by, flaky_excluded: excluded, kill_errors: {} })),
  };
}

const STACK = { ports: { be: 4010, web: 5173 }, pids: { be: 11, web: 12 } };
const failedClean = (id: string, item: string) => ({ [id]: { pass_count: 0, fail_count: 3, first_error_line: `Error: ${id}.1.${item} SECRET-ERROR-TEXT` } });

function syntheticRun(run: string): RunInput {
  const ws = newFolder(run);
  write(ws, 'work/cases/a.json', {
    schema_version: 2, area: 'a', clarifications: [],
    rules: [
      rule('R1', 'a page size and a page number', 'the page holds its own products'),
      rule('R2', 'the carrier reports an earlier status', 'it is ignored'),
      rule('R3', 'an expired campaign code', 'it is rejected'),
      rule('R4', 'a search with a category', 'both apply'),
      rule('R5', 'going back to the list from a product page', 'the search and filters stay'),
      rule('R6', 'a second click on Pay', 'one checkout request'),
      rule('R7', 'a line is removed', 'the badge shows the new count'),
      rule('R8', 'the tax', 'it is rounded half up'),
    ],
    cases: [
      makeCase({ id: 'a-001', title: 'Ordering', type: 'api', rules: ['R1'], items: ['ids ascend', 'page=2 returns ids 11 to 20'] }),
      makeCase({ id: 'a-002', title: 'A backwards carrier status is ignored', type: 'api', rules: ['R2'] }),
      makeCase({ id: 'a-003', title: 'An expired campaign code', rules: ['R3'], status: 'blocked' }),
      makeCase({ id: 'a-004', title: 'A search and the category together', rules: ['R4'] }),
      makeCase({ id: 'a-005', title: 'Back to products keeps the search', rules: ['R5'] }),
      makeCase({ id: 'a-006', title: 'A double click on Pay', rules: ['R6'] }),
      makeCase({ id: 'a-008', title: 'Tax is rounded half up', type: 'api', rules: ['R8'] }),
    ],
  });
  const ui = (id: string, body: string): void => write(ws, `e2e/web/${id}-x.spec.ts`, specText(id, page(body)));
  write(ws, 'e2e/web/a-001-x.spec.ts', specText('a-001', "test('t', async () => {});"));
  write(ws, 'e2e/web/a-002-x.spec.ts', specText('a-002', `test('t', async () => { const b = ${READ}; expect(b.body.s, 'a-002.1.a').toBe('x'); const c = ${READ}; expect(c.body.s, 'a-002.1.a').toBe('x'); });`));
  ui('a-004', "await page.goto('/');");
  ui('a-005', "const paths = ['/products', '/categories', '/cart', '/orders']; await page.route('**/*', (route) => paths.some((p) => route.request().url().includes(p)) ? route.continue({ url: 'http://127.0.0.1:4010/' }) : route.continue());");
  write(ws, 'e2e/web/a-008-x.spec.ts', specText('a-008', "test('t', async () => {});"));
  // Only an automation note names the wrong address: that is enough.
  write(ws, 'work/automation/web-a.json', { kind: 'web', area: 'a', specs: [], note: 'the page calls http://127.0.0.1:59999/products' });
  write(ws, 'results/runs.jsonl', `${JSON.stringify({ caseId: 'a-001', ok: true, startedAt: '2026-01-01T00:00:00Z', integrationModes: { payment: 'none' } })}\n`);
  return {
    run, workspaceDir: ws, stackStatus: STACK, ledgerDate: '2026-01-01T12:00:00Z',
    matrix: matrixOf([
      ['BE-pagination-off-by-one', []],
      ['BE-tracking-accepts-regression', []],
      ['BE-campaign-expired-applied', []],
      ['BE-duplicate-webhook-double-credit', []],
      ['BE-rounding-error', ['a-008']],
      ['WEB-search-ignores-category', []],
      ['WEB-filter-resets-on-back', []],
      ['WEB-pay-double-submit', []],
      ['WEB-cart-badge-stale', []],
    ], ['a-002', 'a-005', 'a-008'], { ...failedClean('a-001', 'a'), ...failedClean('a-004', 'a') }),
  };
}

test('funnel: every miss gets the stage its furthest case reached, and the code of what held it back', () => {
  const report = diagnoseSeries([syntheticRun('run-1'), syntheticRun('run-2')]);
  const stages = Object.fromEntries(report.runs[0].misses.map((m) => [m.bug_id, [m.stage, m.causes, m.case_ids]]));
  assert.deepEqual(stages, {
    'BE-pagination-off-by-one': ['flaky_excluded', ['masked_by_earlier_check'], ['a-001']],
    'BE-tracking-accepts-regression': ['ran_no_kill', ['unstimulated_check'], ['a-002']],
    'BE-campaign-expired-applied': ['no_case_or_clarification', ['blocked_by_clarification'], ['a-003']],
    'BE-duplicate-webhook-double-credit': ['no_rule', [], []],
    'WEB-search-ignores-category': ['flaky_excluded', ['page_backend_unreachable'], ['a-004']],
    'WEB-filter-resets-on-back': ['ran_no_kill', ['bug_switch_not_delivered'], ['a-005']],
    'WEB-pay-double-submit': ['not_automated', [], ['a-006']],
    'WEB-cart-badge-stale': ['no_case_or_clarification', [], []],
  });
  assert.deepEqual(report.bundle, { ports_in_every_run: [59999], same_stack_processes: true, verdict: 'stale_in_every_run', origin: 'undetermined' });
  assert.deepEqual(report.runs[0].bundle.page_cases.switch_not_delivered, { stable: 1, excluded: 1, web_kills: 0 });
  assert.equal(report.totals.misses, 16);
  assert.equal(FUNNEL_STAGES.reduce((sum, stage) => sum + Object.values(report.totals.by_stage[stage]).reduce((a, b) => a + b, 0), 0), 16, 'every miss is in exactly one stage');
  assert.equal(report.runs[0].audit.verdict, 'valid');
});

test('funnel: a sound stack is not blamed, and a bug or a workspace it cannot judge stays undetermined', () => {
  const clean = syntheticRun('clean');
  fs.rmSync(path.join(clean.workspaceDir, 'work', 'automation'), { recursive: true });
  const report = diagnoseSeries([clean]);
  const cause = (id: string) => report.runs[0].misses.find((m) => m.bug_id === id)?.causes;
  assert.equal(report.bundle.verdict, 'clean');
  assert.deepEqual(cause('WEB-search-ignores-category'), ['persistent_clean_failure']);
  assert.deepEqual(cause('WEB-filter-resets-on-back'), ['bug_switch_not_delivered'], 'the spec itself still drops the switches');
  assert.equal(diagnoseSeries([{ ...clean, stackStatus: null }]).bundle.verdict, 'undetermined');

  const noProbe = diagnoseSeries([clean], { probes: {} });
  assert.ok(noProbe.runs[0].misses.every((m) => m.stage === 'undetermined'));
  const empty = diagnoseSeries([{ ...clean, workspaceDir: newFolder('empty') }]);
  assert.ok(empty.runs[0].misses.every((m) => m.stage === 'undetermined'));
  assert.equal(empty.runs[0].audit.verdict, 'undetermined');
  assert.throws(() => diagnoseSeries([{ ...clean, matrix: matrixOf([['BE-not-in-registry', []]], []) }]), /registry does not know/);
});

const disagreement = (id: string, target_ref: unknown, over: Record<string, unknown> = {}) => ({
  id, target_ref, target: 'QUOTED-TARGET-TEXT', category: 'spec-fidelity', severity: 'high', source: 'QUOTED-SOURCE-TEXT', reason: 'QUOTED-REASON-TEXT', ...over,
});
const auditReport = (...disagreements: unknown[]) => ({ auditor_model: 'other-family', verdict: 'disagree', disagreements, summary: 'QUOTED-SUMMARY-TEXT' });
const auditorBy = (report: FunnelReport) =>
  Object.fromEntries(report.runs[0].misses.map((m) => [m.bug_id, [m.auditor_status, m.auditor_direct_ids.map((d) => `${d.area}/${d.id}`)]]));

test('auditor: a disagreement on a case, an item or a spec of the missed bug is a direct hit', () => {
  const run = syntheticRun('direct');
  write(run.workspaceDir, 'work/audit/a.json', auditReport(
    disagreement('A1', 'case:a-001'),
    disagreement('A2', 'item:a-002.1.a', { severity: 'medium' }),
    disagreement('A3', 'spec:e2e/web/a-004-x.spec.ts:7', { category: 'coverage-gap', severity: 'low' }),
    disagreement('A4', 'case:a-001', { category: 'source-fidelity' }),
    disagreement('A5', 'case:a-008'),
  ));
  const report = diagnoseSeries([run]);
  assert.deepEqual(auditorBy(report), {
    'BE-pagination-off-by-one': ['direct', ['a/A1', 'a/A4']],
    'BE-tracking-accepts-regression': ['direct', ['a/A2']],
    'BE-campaign-expired-applied': ['area-only', []],
    // No rule and no case names this bug, so it has no area to compare.
    'BE-duplicate-webhook-double-credit': ['none', []],
    'WEB-search-ignores-category': ['direct', ['a/A3']],
    'WEB-filter-resets-on-back': ['area-only', []],
    'WEB-pay-double-submit': ['area-only', []],
    'WEB-cart-badge-stale': ['area-only', []],
  });
  assert.deepEqual(report.runs[0].misses.find((m) => m.bug_id === 'WEB-search-ignores-category')?.auditor_direct_ids,
    [{ area: 'a', id: 'A3', category: 'coverage-gap', severity: 'low' }], 'ids and codes only');
  const { misses, auditor_flagged_direct, auditor_flagged_area, auditor_missed, auditor_missing } = report.totals;
  assert.deepEqual([misses, auditor_flagged_direct, auditor_flagged_area, auditor_missed, auditor_missing], [8, 3, 4, 1, 0]);
});

test('auditor: a clean report, another area and no report are told apart', () => {
  const run = syntheticRun('apart');
  const statuses = () => {
    const { auditor_flagged_direct, auditor_flagged_area, auditor_missed, auditor_missing } = diagnoseSeries([run]).totals;
    return [auditor_flagged_direct, auditor_flagged_area, auditor_missed, auditor_missing];
  };
  assert.deepEqual(statuses(), [0, 0, 0, 8], 'no audit folder');
  write(run.workspaceDir, 'work/audit/triage.json', auditReport(disagreement('T1', 'case:a-001')));
  assert.deepEqual(statuses(), [0, 0, 0, 8], 'the triage audit judges findings of a run, not specs');
  for (const broken of ['{', '[]', { disagreements: 'x' }]) {
    write(run.workspaceDir, 'work/audit/a.json', broken);
    assert.deepEqual(statuses(), [0, 0, 0, 8], `an unreadable report is no audit: ${JSON.stringify(broken)}`);
  }
  write(run.workspaceDir, 'work/audit/a.json', auditReport());
  assert.deepEqual(statuses(), [0, 0, 8, 0], 'audited, nothing flagged');

  fs.rmSync(path.join(run.workspaceDir, 'work/audit/a.json'));
  write(run.workspaceDir, 'work/audit/b.json', auditReport(disagreement('B1', 'case:b-001')));
  assert.deepEqual(statuses(), [0, 0, 0, 8], 'a report of another area covers no bug of this one, and the bug without an area waits for every area');
  assert.equal(diagnoseSeries([run], { probes: {} }).totals.auditor_missing, 8, 'an unknown bug is not blamed on the auditor');
});

test('auditor: a bug without a rule counts as missed only when every area was audited', () => {
  const run = syntheticRun('partial');
  write(run.workspaceDir, 'work/cases/b.json', { schema_version: 2, area: 'b', clarifications: [], rules: [], cases: [] });
  const noRule = () => diagnoseSeries([run]).runs[0].misses.find((m) => m.stage === 'no_rule')!.auditor_status;
  assert.equal(noRule(), 'no-audit');
  write(run.workspaceDir, 'work/audit/a.json', auditReport(disagreement('A1', 'case:a-001')));
  assert.equal(noRule(), 'no-audit', 'area b is not audited yet');
  write(run.workspaceDir, 'work/audit/b.json', auditReport());
  assert.equal(noRule(), 'none');
});

test('auditor: a nested list is no disagreement, and an unusable area name falls back to the file name', () => {
  const run = syntheticRun('odd-shapes');
  write(run.workspaceDir, 'work/audit/a.json', { disagreements: [[]] });
  const statuses = () => {
    const { auditor_flagged_area, auditor_missed, auditor_missing } = diagnoseSeries([run]).totals;
    return [auditor_flagged_area, auditor_missed, auditor_missing];
  };
  assert.deepEqual(statuses(), [0, 8, 0]);
  const area = JSON.parse(fs.readFileSync(path.join(run.workspaceDir, 'work/cases/a.json'), 'utf8'));
  for (const name of ['', 'A b', '../a', 7]) {
    write(run.workspaceDir, 'work/cases/a.json', { ...area, area: name });
    assert.deepEqual(statuses(), [0, 8, 0], JSON.stringify(name));
  }
});

test('auditor: a shared helper or an unreadable target is an area hit, never a direct one', () => {
  const run = syntheticRun('targets');
  write(run.workspaceDir, 'work/audit/a.json', auditReport(
    disagreement('H1', 'spec:e2e/web/support.ts:3'), disagreement('H2', 'spec:e2e/web/missing-x.spec.ts:1'), disagreement('H3', 'a-001 looks wrong'), disagreement('H4', 7), null, 'text'));
  const { totals } = diagnoseSeries([run]);
  assert.deepEqual([totals.auditor_flagged_direct, totals.auditor_flagged_area], [0, 7]);
});

test('auditor: the report shows the attribution and none of the auditor\'s own words', () => {
  const run = syntheticRun('words');
  write(run.workspaceDir, 'work/audit/a.json', auditReport(
    disagreement('A1', 'case:a-001'),
    disagreement('LEAKED ID | <b>', 'case:a-002', { category: 'LEAKED-CATEGORY', severity: { x: 'LEAKED-SEVERITY' } }),
  ));
  const without = syntheticRun('silent');
  const report = diagnoseSeries([run, without]);
  const markdown = funnelMarkdown(report);
  assert.ok(markdown.includes('## Did the auditor point at it?'));
  assert.ok(markdown.includes('| words | BE-pagination-off-by-one | direct | a/A1 (spec-fidelity, high) |'), markdown);
  assert.ok(markdown.includes('| words | BE-tracking-accepts-regression | direct | a/#2 (unknown, unknown) |'));
  assert.ok(markdown.includes('| silent | BE-pagination-off-by-one | no-audit | - |'));
  assert.ok(markdown.includes('Of 16 missed bug(s): direct 2, same area only 5, not flagged 1, no audit 8.'));
  for (const text of [JSON.stringify(report), markdown]) {
    for (const leak of ['QUOTED-', 'LEAKED', '<b>']) assert.ok(!text.includes(leak), leak);
  }
});

test('audit: one intermittent case credited with many bugs makes the matrix invalid, and only with proof', () => {
  const bugs = ['BE-rounding-error', 'BE-stale-price', 'BE-oversell-race', 'BE-pagination-off-by-one', 'WEB-cart-badge-stale'];
  const cases = new Map([
    ['race-001', { testCase: makeCase({ id: 'race-001', title: 'Pages', rules: [] }), rules: [] }],
    ['tax-001', { testCase: makeCase({ id: 'tax-001', title: 'Tax is rounded half up', rules: [] }), rules: [] }],
  ]);
  const matrix = matrixOf(bugs.map((id) => [id, id === 'BE-rounding-error' ? ['race-001', 'tax-001'] : ['race-001']]), ['race-001', 'tax-001']);
  const record = (caseId: string, ok: boolean, modesOff = true) => ({ caseId, ok, startedAt: '', modesOff });

  const invalid = auditKills(matrix, { cases, records: [record('race-001', false), record('tax-001', true)] });
  assert.equal(invalid.verdict, 'invalid');
  assert.deepEqual([invalid.credited, invalid.supported, invalid.total], [5, 1, 5]);
  assert.deepEqual(invalid.suspects, [{ case_id: 'race-001', credited_bugs: 5, failed_before_matrix: true, bugs_proven_off: 1, clean_passes: 3 }]);
  assert.deepEqual(invalid.breadth, { 1: 1, 5: 1 });
  assert.ok(!invalid.unsupported_bugs.includes('BE-rounding-error'));

  // The same picture without the proof is a doubt, not a verdict.
  for (const records of [[record('race-001', true), record('tax-001', true)], [record('race-001', false, false), record('tax-001', true)], []]) {
    assert.equal(auditKills(matrix, { cases, records }).verdict, 'undetermined');
  }
  const narrow = matrixOf([['BE-rounding-error', ['tax-001']], ['BE-stale-price', []]], ['tax-001']);
  assert.equal(auditKills(narrow, { cases, records: [record('tax-001', true)] }).verdict, 'valid');
});

test('probe check: counts only the kills of bugs the table holds', () => {
  const killed = syntheticRun('checked');
  assert.deepEqual(diagnoseSeries([killed]).probe_check, { kills_checked: 1, kills_with_targeted_killer: 1 });
  assert.deepEqual(diagnoseSeries([killed], { probes: {} }).probe_check, { kills_checked: 0, kills_with_targeted_killer: 0 });
  const { 'BE-rounding-error': rounding } = BUG_PROBES;
  const elsewhere = { ...killed, matrix: matrixOf([['BE-rounding-error', ['a-002']], ['BE-stale-price', ['a-008']]], ['a-002', 'a-008']) };
  const report = diagnoseSeries([elsewhere], { probes: { 'BE-rounding-error': rounding } });
  assert.deepEqual(report.probe_check, { kills_checked: 1, kills_with_targeted_killer: 0 });
  assert.match(funnelMarkdown(report), /Probe check: 0 of 1 credited kills/);
});

test('funnel: a case id is text, and a malformed case file is read as far as it goes', () => {
  const run = syntheticRun('odd');
  const area = JSON.parse(fs.readFileSync(path.join(run.workspaceDir, 'work/cases/a.json'), 'utf8'));
  // `a+(b` is no valid pattern, and `a.001` as a pattern also matches a-001.
  const odd = ['a+(b', 'a.001'].map((id) => makeCase({ id, title: 'Ordering', type: 'api', rules: ['R1'], items: ['ids ascend', 'page=2 returns ids 11 to 20'] }));
  write(run.workspaceDir, 'work/cases/a.json', {
    ...area,
    rules: [...area.rules, null, 'R9'],
    cases: [
      ...area.cases.filter((c: TestCase) => c.id !== 'a-001'), ...odd, null, 'a case', {},
      { id: 'no-rules', title: 'x', type: 'api', status: 'ready', steps: [] },
      { id: 'rules-text', title: 'x', type: 'api', status: 'ready', covers_rules: 'R1', steps: 'none' },
      { id: 'no-steps', title: 'page 2 holds ids 11 to 20', type: 'api', status: 'ready', covers_rules: ['R1', 'R404', 7] },
      { id: 'no-items', title: 'page 2 holds ids 11 to 20', type: 'api', status: 'ready', covers_rules: ['R1'], steps: [null, { action: 'x' }, { action: 'y', items: 'z' }] },
    ],
  });
  const excluded = {
    'a+(b': { pass_count: 0, fail_count: 3, first_error_line: 'Error: a+(b.1.a' },
    'a.001': { pass_count: 0, fail_count: 3, first_error_line: 'Error: a-001.1.a' },
  };
  const [miss] = diagnoseSeries([{ ...run, matrix: matrixOf([['BE-pagination-off-by-one', []]], [], excluded) }]).runs[0].misses;
  assert.equal(miss.stage, 'flaky_excluded');
  assert.deepEqual(miss.case_ids, ['a+(b', 'a.001']);
  assert.deepEqual(miss.causes, ['masked_by_earlier_check', 'persistent_clean_failure'], 'only the case whose own check failed first is masked');
  assert.equal(miss.candidates.not_automated, 2, 'a case without steps still counts by its title');
});

test('funnel: two specs of one case are judged together', () => {
  const run = syntheticRun('pair');
  const { bundle } = diagnoseSeries([run]).runs[0];
  // Both names sort around the rewriting spec, so neither reading order may lose its facts.
  for (const name of ['a-005-a', 'a-005-z']) write(run.workspaceDir, `e2e/web/${name}.spec.ts`, specText('a-005', "test('t', async ({ request }) => { await request.get('http://127.0.0.1:4555/x'); });"));
  const merged = diagnoseSeries([run]).runs[0];
  assert.equal(merged.bundle.specs, bundle.specs, 'one case, one entry');
  assert.equal(merged.bundle.rewriting_specs, 1);
  assert.deepEqual(merged.bundle.page_cases, bundle.page_cases);
  assert.deepEqual(merged.misses.find((m) => m.bug_id === 'WEB-filter-resets-on-back')?.causes, ['bug_switch_not_delivered']);
  assert.deepEqual(merged.bundle.foreign_ports.find((p) => p.port === 4555), { port: 4555, specs: 1, records: 0 });
});

test('funnel: a helper in a subfolder counts, the owner\'s harness and a file outside e2e/web do not', () => {
  const rewrite = (name: string): string => `export async function ${name}(page) { await page.route('**/*', (route) => route.continue({ url: 'http://127.0.0.1:4666/' })); }\n`;
  const rewriting = (specifier: string, files: Record<string, string>): number => {
    const run = syntheticRun('helper');
    fs.rmSync(path.join(run.workspaceDir, 'e2e'), { recursive: true });
    write(run.workspaceDir, 'e2e/web/a-005-x.spec.ts', specText('a-005', page('await wire(page);'), `import { wire } from '${specifier}';`));
    for (const [file, text] of Object.entries(files)) write(run.workspaceDir, file, text);
    return diagnoseSeries([run]).runs[0].bundle.rewriting_specs;
  };
  assert.equal(rewriting('./helpers/net/wire', { 'e2e/web/helpers/net/wire.ts': rewrite('wire') }), 1);
  assert.equal(rewriting('./helpers/index', { 'e2e/web/helpers/index.ts': "export { wire } from '../wire';\n", 'e2e/web/wire.ts': rewrite('wire') }), 1, 'from a subfolder back up');
  assert.equal(rewriting('./support', { 'e2e/web/support.ts': rewrite('wire') }), 0);
  assert.equal(rewriting('../../lib/wire', { 'lib/wire.ts': rewrite('wire') }), 0);
  assert.equal(rewriting('./helpers/wire', { 'e2e/web/helpers/wire.ts/x.txt': '' }), 0, 'a folder with the name of a file');
});

test('report: ids, codes and counts only; no path, error text, case title or probe pattern', () => {
  const report: FunnelReport = diagnoseSeries([syntheticRun('run-1')]);
  for (const text of [JSON.stringify(report), funnelMarkdown(report)]) {
    for (const leak of [os.homedir(), base, '/somewhere/private', 'SECRET-ERROR-TEXT', 'backwards carrier', 'double click', 'expired']) {
      assert.ok(!text.replaceAll('BE-campaign-expired-applied', '').includes(leak), `the report must not hold ${leak}`);
    }
    // A pattern of one plain word (such as "price") is part of a public bug id.
    const patterns = Object.values(BUG_PROBES).flatMap((probe) => [...probe.rule, ...probe.case]).map((re) => re.source).filter((source) => /\W/.test(source));
    assert.ok(patterns.length > 30);
    for (const pattern of patterns) assert.ok(!text.includes(pattern), `the report must not quote ${pattern}`);
  }
});

test('probes: one for every seeded bug of the frozen matrix, and nothing an agent uses imports them', () => {
  const ids = loadRegistry().filter((e) => e.kind === 'bug' && ['be', 'web'].includes(e.surface) && e.id !== 'BE-order-visible-to-others').map((e) => e.id);
  assert.deepEqual(Object.keys(BUG_PROBES).sort(), ids.sort());
  const users: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory() && entry.name !== 'node_modules') visit(rel);
      else if (/\.(?:ts|yaml|json|md)$/.test(entry.name) && fs.readFileSync(path.join(ROOT, rel), 'utf8').includes('variance-probes')) users.push(rel);
    }
  };
  for (const dir of ['v2', 'control', 'runner', 'scripts']) visit(dir);
  const code = users.filter((file) => !file.endsWith('.md')).sort();
  assert.deepEqual(code, ['v2/evals/variance-funnel.ts', 'v2/test/variance-funnel.test.ts']);
});

test('CLI: reads a series folder, writes outside it, and never touches it', () => {
  const series = newFolder('series');
  const input = syntheticRun('run-1');
  write(input.workspaceDir, 'work/audit/a.json', auditReport(disagreement('A1', 'case:a-001')));
  fs.cpSync(input.workspaceDir, path.join(series, 'run-1'), { recursive: true });
  write(series, 'measured/run-1/kill-matrix.json', input.matrix);
  write(series, 'measured/run-1/stack-status.json', STACK);
  write(series, 'run-ledger.jsonl', `${JSON.stringify({ run_id: 'run-1', date: '2026-01-01T12:00:00Z', scenario: 'some-scenario' })}\n`);
  write(series, 'run-1.control/attempts/automation-api__a/attempt-1/raw-output.txt', 'saw BE-rounding-error');
  const snapshot = () => fs.readdirSync(series, { recursive: true }).map(String).sort().map((rel) => {
    const stat = fs.statSync(path.join(series, rel));
    return `${rel} ${stat.isFile() ? stat.size : 'dir'} ${stat.mtimeMs}`;
  });
  const before = snapshot();
  const cli = (out: string) => spawnSync(process.execPath, ['v2/evals/variance-funnel.ts', '--series', series, '--runs', 'run-1', '--out-dir', out], { cwd: ROOT, encoding: 'utf8' });
  const out = path.join(base, 'cli-out');
  const ok = cli(out);
  assert.equal(ok.status, 0, ok.stderr);
  const report = JSON.parse(fs.readFileSync(path.join(out, 'variance-funnel.json'), 'utf8')) as FunnelReport;
  assert.equal(report.runs[0].timeline.ledger_entry, '2026-01-01T12:00:00Z');
  assert.deepEqual(report.runs[0].catalog_exposure, [{ job: 'automation-api:a', bug_ids: 1 }]);
  assert.equal(report.totals.auditor_flagged_direct, 1);
  assert.match(fs.readFileSync(path.join(out, 'variance-funnel.md'), 'utf8'), /## Did the auditor point at it\?/);
  assert.match(cli(path.join(series, 'out')).stderr, /outside the series folder/);
  assert.match(cli(path.join(ROOT, 'out')).stderr, /outside the repository/);
  assert.deepEqual(snapshot(), before);
});

// ---------------------------------------------------------------------------
// What both diagnosis tools refuse to open
// ---------------------------------------------------------------------------

const PROTECTED_SCENARIOS = ['noisy-tickets', 'change-rename-ticket', 'security-order-access'];

/** A series with one run, whose names a test can choose. */
function namedSeries(run: string, scenario: string, root = newFolder('named')): string {
  const input = syntheticRun('source');
  fs.cpSync(input.workspaceDir, path.join(root, run), { recursive: true });
  write(root, `${run}/app-facts/urls.json`, Object.fromEntries(['web', 'api', 'payment', 'sellers', 'shipping'].map((k, i) => [k, `http://127.0.0.1:${4100 + i}`])));
  write(root, `measured/${run}/kill-matrix.json`, input.matrix);
  write(root, `measured/${run}/stack-status.json`, STACK);
  write(root, 'run-ledger.jsonl', JSON.stringify({ run_id: run, scenario }));
  return root;
}

test('guard: a protected scenario, run or folder is refused by both tools before it is read', () => {
  const out = path.join(base, 'guard-out');
  const tools = {
    funnel: (series: string, run: string) => diagnoseSeries(loadSeries(series, [run])),
    remeasure: (series: string, run: string) => planRemeasure({ series, runs: [run], outDir: out }),
  };
  for (const [tool, open] of Object.entries(tools)) {
    assert.ok(open(namedSeries('fine-r1', 'some-scenario'), 'fine-r1'), `${tool}: control`);
    for (const name of PROTECTED_SCENARIOS) {
      assert.throws(() => open(namedSeries(name, 'some-scenario'), name), /protected scenario/, `${tool}: run ${name}`);
      assert.throws(() => open(namedSeries(`${name}-r1`, 'some-scenario'), `${name}-r1`), /protected scenario/, `${tool}: run ${name}-r1`);
      assert.throws(() => open(namedSeries('renamed-r1', name), 'renamed-r1'), /protected scenario/, `${tool}: a renamed run of ${name}`);
      assert.throws(() => open(path.join(base, name), 'fine-r1'), /protected scenario/, `${tool}: series folder ${name}`);
    }
    for (const folder of ['scenarios', 'answer-key', 'qa-workspace', 'qa-v2-benchmark', 'Scenarios']) {
      assert.throws(() => open(path.join(base, folder, 'x'), 'fine-r1'), /protected folder/, `${tool}: ${folder}`);
    }
    for (const run of ['../fine-r1', 'fine-r1/..', '.', '', 'Fine-r1', '-r1']) assert.throws(() => open(namedSeries('fine-r1', 'some-scenario'), run), /run name/, `${tool}: "${run}"`);
  }
  assert.throws(() => planRemeasure({ series: namedSeries('fine-r1', 'some-scenario'), runs: ['fine-r1'], outDir: path.join(base, 'answer-key') }), /protected folder/);
  // Only the whole name or its runs are protected.
  assertRunName('noisy-ticketsystem-r1');
  assert.equal(allowedPath(path.join(base, 'scenarios-notes'), 'x'), path.join(base, 'scenarios-notes'));
});

test('guard: a workspace that was moved is still known by the scenario in its control folder', () => {
  const run = syntheticRun('moved');
  const controlDir = `${run.workspaceDir}.control`;
  write(controlDir, 'meta.json', { scenario: 'some-scenario' });
  assert.ok(diagnoseSeries([{ ...run, controlDir }]));
  write(controlDir, 'meta.json', { scenario: 'noisy-tickets' });
  assert.throws(() => diagnoseSeries([{ ...run, controlDir }]), /protected scenario/);
});

test('guard: a symlink among the inputs is refused by both tools', () => {
  const real = namedSeries('fine-r1', 'some-scenario');
  const replaceByLink = (relative: string): string => {
    const series = namedSeries('fine-r1', 'some-scenario');
    fs.rmSync(path.join(series, relative), { recursive: true });
    fs.symlinkSync(path.join(real, relative), path.join(series, relative));
    return series;
  };
  const alias = path.join(newFolder('alias'), 'series');
  fs.symlinkSync(real, alias);
  const funnel = (series: string) => diagnoseSeries(loadSeries(series, ['fine-r1']));
  const plan = (series: string) => planRemeasure({ series, runs: ['fine-r1'], outDir: path.join(base, 'guard-out') });
  for (const open of [funnel, plan]) {
    assert.throws(() => open(alias), /symlink/);
    assert.throws(() => open(replaceByLink('fine-r1')), /symlink/);
  }
  for (const relative of ['measured', 'measured/fine-r1/kill-matrix.json', 'measured/fine-r1/stack-status.json', 'fine-r1/work', 'fine-r1/work/cases/a.json', 'fine-r1/e2e', 'fine-r1/e2e/web/a-005-x.spec.ts', 'fine-r1/results/runs.jsonl']) {
    assert.throws(() => funnel(replaceByLink(relative)), /symlink/, relative);
  }
});

test('guard: the one-workspace form of the CLI checks its run name, its inputs and its control folder', () => {
  const run = syntheticRun('single');
  const ws = run.workspaceDir;
  const inputs = newFolder('single-inputs');
  write(inputs, 'kill-matrix.json', run.matrix);
  write(inputs, 'stack.json', STACK);
  fs.symlinkSync(path.join(inputs, 'kill-matrix.json'), path.join(inputs, 'matrix-link.json'));
  fs.symlinkSync(path.join(inputs, 'stack.json'), path.join(inputs, 'stack-link.json'));
  fs.symlinkSync(ws, path.join(inputs, 'ws-link'));
  fs.mkdirSync(`${ws}.control`);
  const out = path.join(base, 'single-out');
  const cli = (changed: Record<string, string> = {}) => {
    const options = { workspace: ws, 'kill-matrix': path.join(inputs, 'kill-matrix.json'), 'stack-status': path.join(inputs, 'stack.json'), run: 'one-run', 'out-dir': out, ...changed };
    return spawnSync(process.execPath, ['v2/evals/variance-funnel.ts', ...Object.entries(options).flatMap(([name, value]) => [`--${name}`, value])], { cwd: ROOT, encoding: 'utf8' });
  };
  const refusals: Array<[Record<string, string>, RegExp]> = [
    [{ 'out-dir': `${ws}.control` }, /outside the control folder/],
    [{ 'out-dir': path.join(`${ws}.control`, 'deeper') }, /outside the control folder/],
    [{ 'out-dir': path.join(ws, 'out') }, /outside the workspace/],
    [{ run: '../x' }, /run name/],
    [{ run: 'noisy-tickets-r1' }, /protected scenario/],
    [{ workspace: path.join(inputs, 'ws-link') }, /symlink/],
    [{ workspace: path.join(ROOT, 'scenarios') }, /protected folder/],
    [{ 'kill-matrix': path.join(inputs, 'matrix-link.json') }, /symlink/],
    [{ 'kill-matrix': path.join(base, 'noisy-tickets-r1', 'kill-matrix.json') }, /protected scenario/],
    [{ 'stack-status': path.join(inputs, 'stack-link.json') }, /symlink/],
  ];
  for (const [changed, message] of refusals) {
    const refused = cli(changed);
    assert.equal(refused.status, 1, JSON.stringify(changed));
    assert.match(refused.stderr, message, JSON.stringify(changed));
  }
  assert.deepEqual(fs.readdirSync(`${ws}.control`), []);
  assert.ok(!fs.existsSync(out));
  const ok = cli();
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(fs.readdirSync(out).sort(), ['variance-funnel.json', 'variance-funnel.md']);
});

// ---------------------------------------------------------------------------
// The $0 re-measurement runner
// ---------------------------------------------------------------------------

function remeasureSeries(): string {
  const series = newFolder('remeasure');
  for (const run of ['x-r1', 'x-r2']) {
    write(series, `${run}/e2e/web/a-001-x.spec.ts`, specText('a-001', ''));
    write(series, `${run}/app-facts/urls.json`, Object.fromEntries([['web', 5173], ['api', 4010], ['payment', 4021], ['sellers', 4022], ['shipping', 4023]].map(([k, p]) => [k, `http://127.0.0.1:${p}`])));
  }
  write(series, 'run-ledger.jsonl', ['x-r1', 'x-r2'].map((run_id) => JSON.stringify({ run_id, scenario: 'some-scenario' })).join('\n'));
  return series;
}

const nothingInUse = (): boolean => false;
const commandOf = (args: string[]): string => (args[0].endsWith('kill-matrix.ts') ? 'matrix' : args.slice(1, 3).join(' '));
const statusOf = (hash: string): string => `${JSON.stringify({ running: true, web: { status: 'ok', expectedBundleHash: hash, servedBundleHash: hash } })}\n`;
/** The folder a run works in, seen from its environment. */
const tempOf = (env: Record<string, string>): string => path.dirname(env.MOCK_STATE_DIR);

/** Answers every command of a run as a sound stack does. */
const soundExec = (seen: (command: string, args: string[], env: Record<string, string>) => void = () => {}): Exec => (args, env) => {
  const command = commandOf(args);
  seen(command, args, env);
  if (command === 'matrix') write(args[args.indexOf('--out-dir') + 1], 'kill-matrix.json', matrixOf([['BE-rounding-error', ['a-001']]], ['a-001']));
  return { status: 0, stdout: command === 'stack status' ? statusOf('h') : '' };
};

test('re-measurement: copies each run, checks the web build before and after, and always stops the stack', async () => {
  const series = remeasureSeries();
  write(series, 'x-r1/results/runs.jsonl', '');
  write(series, 'x-r1/work/results/kept.txt', 'only the top folder holds earlier results');
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(series, 'x-r1/node_modules'));
  const plan = planRemeasure({ series, runs: ['x-r1', 'x-r2'], outDir: path.join(base, 'remeasure-out') });
  assert.deepEqual(plan.runs[0], {
    run: 'x-r1', scenario: 'some-scenario', specs: 1,
    ports: { BE_PORT: '4010', PAYMENT_PORT: '4021', SELLERS_PORT: '4022', SHIPPING_PORT: '4023', WEB_PORT: '5173' },
  });
  const calls: string[] = [];
  const temps = new Set<string>();
  const hashes = ['h1', 'h1', 'h2', 'h3'];
  const exec: Exec = (args, env) => {
    const name = commandOf(args);
    calls.push(name);
    temps.add(tempOf(env));
    assert.ok(env.MOCK_STATE_DIR.startsWith(fs.realpathSync(os.tmpdir())) || env.MOCK_STATE_DIR.startsWith(os.tmpdir()), 'never the shared state folder');
    assert.deepEqual([env.API_URL, env.WEB_URL], ['http://127.0.0.1:4010', 'http://127.0.0.1:5173']);
    if (name === 'stack status') return { status: 0, stdout: statusOf(hashes.shift()!) };
    if (name === 'matrix') {
      const workspace = args[args.indexOf('--workspace') + 1];
      assert.ok(!workspace.startsWith(series), 'only a copy is run');
      assert.ok(fs.existsSync(path.join(workspace, 'e2e/web/a-001-x.spec.ts')));
      assert.ok(!fs.existsSync(path.join(workspace, 'results')) && !fs.existsSync(path.join(workspace, 'node_modules')), 'what a run makes itself is not copied');
      if (calls.length < 6) assert.ok(fs.existsSync(path.join(workspace, 'work/results/kept.txt')));
      write(args[args.indexOf('--out-dir') + 1], 'kill-matrix.json', { ...matrixOf([['BE-rounding-error', ['a-001']]], ['a-001']), confirmation: { repeats: 2, confirmed_bugs: 1, unconfirmed_bugs: [] } });
    }
    return { status: 0, stdout: '' };
  };
  const results = await runRemeasure(plan, exec, nothingInUse);
  assert.deepEqual(calls.slice(0, 6), ['scenario apply', 'stack start', 'stack status', 'matrix', 'stack status', 'stack stop']);
  assert.deepEqual([results[0].status, results[0].killed, results[0].confirmed, results[0].bundle_hash], ['measured', 1, 1, 'h1']);
  assert.equal(results[1].status, 'invalid', 'a build that changed under the matrix voids the run');
  assert.match(results[1].reason!, /changed while the matrix ran/);
  assert.equal(calls.at(-1), 'stack stop');
  assert.equal(temps.size, 2);
  for (const temp of temps) assert.ok(!fs.existsSync(temp), 'the copy is removed');
  const written = JSON.parse(fs.readFileSync(path.join(plan.outDir, 'remeasure.json'), 'utf8'));
  assert.equal(written.paid_model_calls, 0);
  assert.equal(written.results.length, 2);

  const failing = await runRemeasure({ ...plan, outDir: path.join(base, 'remeasure-failing') }, (args) => {
    calls.push(commandOf(args));
    return { status: args[2] === 'start' ? 1 : 0, stdout: '' };
  }, nothingInUse);
  assert.ok(failing.every((r) => r.status === 'invalid' && r.killed === undefined));
  assert.equal(calls.at(-1), 'stack stop');
});

test('re-measurement: a port in use stops the run before its first command', async () => {
  const series = remeasureSeries();
  const commands: string[] = [];
  const probed: number[] = [];
  const plan = planRemeasure({ series, runs: ['x-r1', 'x-r2'], outDir: path.join(base, 'ports-out') });
  // Something holds two ports during the first run and is gone before the second.
  const results = await runRemeasure(plan, soundExec((command) => commands.push(command)), async (port) => {
    probed.push(port);
    return probed.length <= 5 && (port === 4010 || port === 5173);
  });
  assert.deepEqual(probed.slice(0, 5).sort(), [4010, 4021, 4022, 4023, 5173]);
  assert.equal(results[0].status, 'invalid');
  assert.match(results[0].reason!, /already in use: BE_PORT=4010, WEB_PORT=5173; nothing was started or changed there/);
  assert.equal(results[1].status, 'measured');
  assert.deepEqual(commands, ['scenario apply', 'stack start', 'stack status', 'matrix', 'stack status', 'stack stop'], 'the first run sent nothing, not even `stack stop`');
});

test('re-measurement: a run folder that is a link, is a file or holds results is refused before anything starts', async () => {
  const series = remeasureSeries();
  let calls = 0;
  const attempt = (outDir: string) => runRemeasure(planRemeasure({ series, runs: ['x-r1', 'x-r2'], outDir }), soundExec(() => { calls += 1; }), nothingInUse);

  const used = newFolder('used');
  write(used, 'x-r2/kill-matrix.json', 'an earlier result');
  write(used, 'remeasure.json', 'an earlier summary');
  await assert.rejects(attempt(used), /already holds a folder with content for run x-r2/);
  assert.equal(fs.readFileSync(path.join(used, 'x-r2/kill-matrix.json'), 'utf8'), 'an earlier result');
  assert.equal(fs.readFileSync(path.join(used, 'remeasure.json'), 'utf8'), 'an earlier summary');

  const linked = newFolder('linked');
  const elsewhere = newFolder('elsewhere');
  fs.symlinkSync(elsewhere, path.join(linked, 'x-r1'));
  await assert.rejects(attempt(linked), /symlink/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);

  const file = newFolder('file');
  write(file, 'x-r1', 'a file');
  await assert.rejects(attempt(file), /folder/);
  await assert.rejects(attempt(path.join(series, 'out')), /outside the series folder/);
  await assert.rejects(attempt(path.join(ROOT, 'out')), /outside the repository/);
  assert.equal(calls, 0);
});

test('re-measurement: a symlink inside the workspace voids the run and is never copied', async () => {
  const series = remeasureSeries();
  const outside = newFolder('outside');
  write(outside, 'secret.txt', 'not part of the run');
  fs.symlinkSync(outside, path.join(series, 'x-r1/work'));
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(series, 'x-r2/e2e/web/link.ts'));
  let calls = 0;
  const results = await runRemeasure(planRemeasure({ series, runs: ['x-r1', 'x-r2'], outDir: path.join(base, 'links-out') }), soundExec(() => { calls += 1; }), nothingInUse);
  assert.deepEqual(results.map((r) => [r.status, r.reason]), [
    ['invalid', 'the workspace holds a symlink: work'],
    ['invalid', 'the workspace holds a symlink: e2e/web/link.ts'],
  ]);
  assert.equal(calls, 0);
});

test('re-measurement: a signal ends the active command, then stops the stack and removes the copy', async () => {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    const listeners = process.listenerCount(signal);
    const plan = planRemeasure({ series: remeasureSeries(), runs: ['x-r1', 'x-r2'], outDir: path.join(base, `signal-${signal}`) });
    const commands: string[] = [];
    let env: Record<string, string> = {};
    const stopped: Array<Record<string, string>> = [];
    const sound = soundExec();
    const exec: Exec = (args, runEnv, abort) => {
      const command = commandOf(args);
      commands.push(command);
      if (command === 'stack stop') {
        assert.equal(abort, undefined, 'the cleanup itself must not be cut off');
        assert.ok(fs.existsSync(tempOf(runEnv)), 'the state folder is still there when the stack stops');
        stopped.push(runEnv);
      }
      if (command !== 'matrix') return sound(args, runEnv, abort);
      env = runEnv;
      return new Promise((resolve) => {
        abort!.addEventListener('abort', () => resolve({ status: null, stdout: '' }), { once: true });
        process.emit(signal, signal);
        process.emit(signal, signal); // an impatient second Ctrl+C changes nothing
      });
    };
    await assert.rejects(runRemeasure(plan, exec, nothingInUse), (error) => error instanceof Interrupted && error.signal === signal);
    assert.deepEqual(commands, ['scenario apply', 'stack start', 'stack status', 'matrix', 'stack stop'], 'the second run never starts');
    assert.deepEqual(stopped, [env], 'the stack of this run, by its own ports and state folder');
    assert.ok(!fs.existsSync(tempOf(env)));
    const written = JSON.parse(fs.readFileSync(path.join(plan.outDir, 'remeasure.json'), 'utf8'));
    assert.deepEqual(written.results, [{ run: 'x-r1', status: 'invalid', reason: `interrupted by ${signal}` }]);
    assert.equal(process.listenerCount(signal), listeners, 'no handler is left behind');
  }
});

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const waitFor = async (what: string, condition: () => boolean): Promise<void> => {
  for (const end = Date.now() + 15_000; !condition();) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

test('re-measurement: an aborted command ends with everything it started', async () => {
  const pids = path.join(newFolder('pids'), 'pids.txt');
  const script = `
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
    require('node:fs').writeFileSync(${JSON.stringify(pids)}, process.pid + ' ' + child.pid);
    setInterval(() => {}, 1000);`;
  const abort = new AbortController();
  const running = nodeExec(['-e', script], {}, abort.signal);
  await waitFor('the command', () => fs.existsSync(pids) && fs.readFileSync(pids, 'utf8').includes(' '));
  const started = fs.readFileSync(pids, 'utf8').split(' ').map(Number);
  assert.ok(started.every(isAlive));
  abort.abort();
  assert.equal((await running).status, null, 'ended by the signal, not by itself');
  await waitFor('both processes to end', () => !started.some(isAlive));

  assert.deepEqual(await nodeExec(['-e', "console.log('out'); process.exitCode = 3"], {}), { status: 3, stdout: 'out\n' });
});

test('re-measurement: without --confirm the CLI only prints the plan', () => {
  const series = remeasureSeries();
  const out = path.join(base, 'plan-out');
  const result = spawnSync(process.execPath, ['v2/evals/remeasure-heldout.ts', '--series', series, '--runs', 'x-r1', '--out-dir', out], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /x-r1: scenario some-scenario, 1 spec file\(s\)/);
  assert.match(result.stdout, /plan only: nothing was started/);
  assert.ok(!fs.existsSync(out));
  assert.throws(() => planRemeasure({ series, runs: ['../x'], outDir: out }), /run name/);
  assert.throws(() => planRemeasure({ series, runs: ['x-r9'], outDir: out }), /no scenario/);
  assert.throws(() => planRemeasure({ series, runs: ['x-r1', 'x-r1'], outDir: out }), /twice/);
});

// ---------------------------------------------------------------------------
// The stack a measurement runs on
// ---------------------------------------------------------------------------

const listen = (server: net.Server, host?: string): Promise<number> => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen({ port: 0, ...(host ? { host } : {}) }, () => resolve((server.address() as net.AddressInfo).port));
});

test('port probe: sees a server on loopback and one on every address, and a free port as free', async () => {
  for (const host of ['127.0.0.1', undefined]) {
    const server = net.createServer((socket) => socket.destroy());
    const port = await listen(server, host);
    assert.equal(await portInUse(port), true, host ?? 'every address');
    await new Promise((resolve) => server.close(resolve));
    assert.equal(await portInUse(port), false, `${host ?? 'every address'}: closed again`);
  }
});

test('stack start: refuses a port that something else holds, asks it nothing and changes nothing', async () => {
  let requests = 0;
  const occupant = http.createServer((_request, response) => { requests += 1; response.end('ok'); });
  const taken = await listen(occupant); // on every address, where a second server could still bind 127.0.0.1
  const free: number[] = [];
  for (let i = 0; i < 4; i++) {
    const server = net.createServer();
    free.push(await listen(server, '127.0.0.1'));
    await new Promise((resolve) => server.close(resolve));
  }
  const state = newFolder('stack-state');
  const [payment, sellers, shipping, web] = free.map(String);
  const child = spawn(process.execPath, ['control/cli.ts', 'stack', 'start'], {
    cwd: ROOT,
    env: { ...process.env, MOCK_STATE_DIR: state, BE_PORT: String(taken), PAYMENT_PORT: payment, SELLERS_PORT: sellers, SHIPPING_PORT: shipping, WEB_PORT: web },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  try {
    assert.equal(await new Promise((resolve) => child.once('close', resolve)), 1);
    assert.match(stderr, new RegExp(`already in use: BE_PORT=${taken}\\n`));
    assert.equal(requests, 0);
    assert.ok(!fs.existsSync(path.join(state, 'stack.json')));
    assert.ok(!fs.existsSync(path.join(state, 'web-dist')), 'refused before the web build');
    for (const port of free) assert.equal(await portInUse(port), false, 'no service was started');
  } finally {
    await new Promise((resolve) => occupant.close(resolve));
  }
});

test('re-measurement: an address in the caller\'s shell never reaches a command', async () => {
  const plan = planRemeasure({ series: remeasureSeries(), runs: ['x-r1'], outDir: path.join(base, 'ambient-out') });
  const ambient = { API_URL: 'http://127.0.0.1:9', WEB_URL: 'http://127.0.0.1:9', BE_PORT: '9' };
  const before = Object.fromEntries(Object.keys(ambient).map((name) => [name, process.env[name]]));
  Object.assign(process.env, ambient);
  const seen: string[] = [];
  try {
    const sound = soundExec();
    await runRemeasure(plan, async (args, env, signal) => {
      // What a real child process gets, not only what the runner asks for.
      seen.push((await nodeExec(['-p', '[process.env.API_URL, process.env.WEB_URL, process.env.BE_PORT].join()'], env)).stdout.trim());
      return sound(args, env, signal);
    }, nothingInUse);
  } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  assert.equal(seen.length, 6);
  assert.deepEqual([...new Set(seen)], ['http://127.0.0.1:4010,http://127.0.0.1:5173,4010']);
});

test('protocol v2 profile: tokenmart-v3.yaml enables test_design.enforce without changing frozen tokenmart.yaml', async () => {
  const { loadBuiltinTokenMartProfile, loadEffectiveProfile, loadTargetProfile } = await import('../profile.ts');
  const { initWorkspace } = await import('../orchestrator/workspace.ts');
  const frozen = loadBuiltinTokenMartProfile();
  const v3Path = path.join(ROOT, 'v2', 'profiles', 'tokenmart-v3.yaml');
  const v3 = loadTargetProfile(v3Path);
  assert.equal(frozen.test_design.enforce, false);
  assert.equal(v3.test_design.enforce, true);
  assert.equal(v3.test_design.method, 'pinned-test-case-design-skill');
  assert.deepEqual(Object.keys(v3.domain?.state_sets ?? {}), ['payment_status', 'shipment_status']);
  assert.equal(frozen.domain?.state_sets, undefined);
  assert.deepEqual({ ...v3, test_design: frozen.test_design, domain: frozen.domain }, frozen);
  assert.deepEqual({ ...v3.domain, state_sets: undefined }, { ...frozen.domain, state_sets: undefined });

  const wsV3 = path.join(base, 'ws-tokenmart-v3');
  const metaV3 = initWorkspace('baseline-clean', wsV3, { profilePath: v3Path });
  const persisted = loadEffectiveProfile(metaV3.controlDir);
  assert.ok(persisted);
  assert.equal(persisted.test_design.enforce, true);
  assert.equal(persisted.test_design.method, 'pinned-test-case-design-skill');

  const wsDefault = path.join(base, 'ws-tokenmart-default');
  const metaDefault = initWorkspace('baseline-clean', wsDefault);
  assert.equal(loadEffectiveProfile(metaDefault.controlDir), null);

  assert.throws(
    () => initWorkspace('baseline-clean', path.join(base, 'ws-non-bench'), { profilePath: path.join(ROOT, 'demo-app', 'qa-project.yaml') }),
    /requires a bench target profile/,
  );

  const cliConflict = spawnSync(
    process.execPath,
    ['v2/cli.ts', 'init', '--project', path.join(ROOT, 'demo-app', 'qa-project.yaml'), '--profile', v3Path, '--workspace', path.join(base, 'ws-conflict')],
    { cwd: ROOT, encoding: 'utf8' },
  );
  assert.notEqual(cliConflict.status, 0);
  assert.match(cliConflict.stderr, /only valid with --scenario/);
});

test('stack start: a service whose process has ended is named', async () => {
  const child = (code: string) => spawn(process.execPath, ['-e', code], { stdio: 'ignore' });
  const alive = child('setInterval(() => {}, 1000)');
  const ended = child('process.exitCode = 1');
  const killed = child('setInterval(() => {}, 1000)');
  try {
    const closed = Promise.all([ended, killed].map((c) => new Promise((resolve) => c.once('close', resolve))));
    killed.kill('SIGKILL');
    await closed;
    assert.deepEqual(endedServices([{ name: 'be', child: alive }, { name: 'web', child: ended }, { name: 'payment', child: killed }]), ['web', 'payment']);
    assert.deepEqual(endedServices([{ name: 'be', child: alive }]), []);
  } finally {
    alive.kill('SIGKILL');
  }
});

test('kill matrix: defective scratch specs are excluded in clean pass while bug-pass and real infra errors still fail closed', async () => {
  const ws = newFolder('matrix-defective');
  for (const id of ['good-001', 'empty-099', 'bad-probe']) write(ws, `e2e/web/${id}.spec.ts`, specText(id, ''));
  const state: Record<string, boolean> = { 'WEB-a': false };
  const flags: FlagController = {
    getFlags: () => ({ ...state }),
    setFlags: (on, off) => {
      for (const id of off) state[id] = false;
      for (const id of on) state[id] = true;
    },
  };
  const registry = [{ id: 'WEB-a', kind: 'bug' as const, surface: 'web', summary: 'WEB-a' }];

  // Clean pass: empty spec (0 tests) and invalid-flow probe are excluded; good-001 still runs and kills WEB-a.
  const report = await runKillMatrix({
    workspaceDir: ws, surfaces: ['web'], repeatClean: 2, flagController: flags, registry,
    caseRunner: async (caseId) => {
      if (caseId === 'empty-099') {
        return { caseId, ok: false, error: 'playwright reported no test results for this spec', infraError: { code: 'driver', message: 'playwright reported no test results for this spec' } };
      }
      if (caseId === 'bad-probe') {
        return { caseId, ok: false, error: 'invalid flow: bad-probe', infraError: { code: 'broker', message: 'broker run of bad-probe failed: invalid flow: bad-probe' } };
      }
      return state['WEB-a'] ? { caseId, ok: false, error: 'bug caught' } : { caseId, ok: true };
    },
  });
  assert.deepEqual(report.stable_cases, ['good-001']);
  assert.deepEqual(report.flaky_excluded, ['bad-probe', 'empty-099']);
  assert.equal(report.killed_bugs, 1);
  assert.deepEqual(report.rows[0].killed_by, ['good-001']);

  // Real infra error in clean pass still voids fail-closed.
  await assert.rejects(
    runKillMatrix({
      workspaceDir: ws, surfaces: ['web'], repeatClean: 1, flagController: flags, registry,
      caseRunner: async (caseId) => ({ caseId, ok: false, error: 'ECONNREFUSED', infraError: { code: 'server_crash', message: 'backend died' } }),
    }),
    /backend died/,
  );

  // Even "no test results" during a bug pass (on a previously stable case) still voids fail-closed.
  await assert.rejects(
    runKillMatrix({
      workspaceDir: ws, surfaces: ['web'], repeatClean: 1, flagController: flags, registry,
      caseRunner: async (caseId) => {
        if (caseId !== 'good-001') return { caseId, ok: false, error: 'invalid flow: x', infraError: { code: 'broker', message: 'invalid flow: x' } };
        if (!state['WEB-a']) return { caseId, ok: true };
        return { caseId, ok: false, error: 'playwright reported no test results for this spec', infraError: { code: 'driver', message: 'playwright reported no test results for this spec' } };
      },
    }),
    /playwright reported no test results/,
  );
});
