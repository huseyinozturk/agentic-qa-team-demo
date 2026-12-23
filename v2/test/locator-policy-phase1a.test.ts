// One locator policy for every layer: prompts, spec lint, testability, repair,
// spec publication, report and exit code. A semantic-first project without any
// test id must run end to end; a testid-only project must behave as before.
// Everything here is deterministic and costs $0 (fake adapter, fake suite).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import YAML from 'yaml';
import { FakeAdapter, EMPTY_USAGE, type AdapterRegistry, type JobRequest } from '../adapters/index.ts';
import { lintSpecFile } from '../broker/tools.ts';
import { specLocatorPolicyFindings } from '../broker/spec-policy.ts';
import { runValidateOutput } from '../broker/validate-output.ts';
import { inspectPendingDecisions, resolvePipelineExitCode } from '../exit-codes.ts';
import { exportBundle, renderAreaCasesMd, renderTestIdsMd } from '../export-bundle.ts';
import { loadInbox, upsertDecision } from '../inbox.ts';
import { runPipeline, type EngineOptions, type EngineOutcome } from '../orchestrator/engine.ts';
import { collectMissingTestIds } from '../orchestrator/gates.ts';
import {
  LOCATOR_METHODS,
  locatorPolicy,
  pendingTestIdRequestIsDebt,
  policyAllowsTestId,
  repairLocatorRank,
  startsWithLocatorCall,
  storedLocatorPolicy,
} from '../orchestrator/locator-policy.ts';
import { initProjectWorkspace } from '../orchestrator/project-init.ts';
import { applyToText, buildRepairPackets, caseDesignText, checkRepairProposal, DEFAULT_REPAIR_PACKET_MAX_BYTES, evaluateRepairProposal, type RepairCtx } from '../orchestrator/repair.ts';
import { literalPatternText } from '../orchestrator/repair-locators.ts';
import type { RunRecord } from '../orchestrator/runner.ts';
import { unlinkRegularFile, writeRegularFileAtomic } from '../orchestrator/safe-fs.ts';
import { loadRunState, saveRunState } from '../orchestrator/state.ts';
import { collectTestabilityDebt, readTestabilityDebt, settleByExecution, TESTABILITY_DEBT_FILE, type ExecutionFacts, type TestabilityDebt } from '../orchestrator/testability-debt.ts';
import { controlDirFor, initWorkspace } from '../orchestrator/workspace.ts';
import { loadBuiltinTokenMartProfile, UNSAFE_TEXT_RE, validateTargetProfile, type TargetProfile, type TargetProfileLocators } from '../profile.ts';
import { buildPrdAnalysis, renderPrdAnalysisMarkdown } from '../prd-analysis.ts';
import { buildAnalystPrompt, buildAutomationPrompt, buildRepairProposalPrompt, buildTriagePrompt } from '../prompts.ts';
import { testabilityDebtLines } from '../report.ts';
import { loadRolesManifest } from '../roles.ts';
import {
  validateAreaCasesOutput,
  validateBySchema,
  validateRepairProposalsOutput,
  type AreaCasesOutput,
  type RepairProposal,
  type TestabilityOutput,
  type TestCase,
  type TriageOutput,
} from '../schemas.ts';
import { planSpecPublication } from '../spec-publish.ts';
import { uiTargetProblems } from '../ui-targets.ts';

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

const readJson = <T>(file: string): T => JSON.parse(fs.readFileSync(file, 'utf8')) as T;

const NONE: TargetProfileLocators = { strategy: 'semantic-first', testids: 'none', forbid: ['css', 'xpath', 'nth'] };
const ALLOWLIST: TargetProfileLocators = { strategy: 'semantic-first', testids: ['suppliers-view'], forbid: ['css', 'xpath', 'nth'] };
const TESTID_ONLY: TargetProfileLocators = { strategy: 'testid-only', testids: ['suppliers-view'] };

function fixtureRaw(locators: TargetProfileLocators, hint?: string): Record<string, any> {
  const raw = YAML.parse(fs.readFileSync(path.join(FIXTURE, 'qa-project.yaml'), 'utf8')) as Record<string, any>;
  raw.locators = structuredClone(locators);
  if (hint !== undefined) raw.harness.prompt_facts.web_locator_line = hint;
  return raw;
}

function profileWith(locators: TargetProfileLocators, hint?: string): TargetProfile {
  const result = validateTargetProfile(fixtureRaw(locators, hint));
  if ('errors' in result) throw new Error(result.errors.join('\n'));
  return result.profile;
}

/** The messy onboarding project as a fresh workspace, optionally with another locators section. */
function newWorkspace(locators: TargetProfileLocators = NONE): { ws: string; controlDir: string; profile: TargetProfile } {
  const root = tmpDir('locator-policy-');
  const project = path.join(root, 'project');
  fs.cpSync(FIXTURE, project, { recursive: true });
  fs.writeFileSync(path.join(project, 'qa-project.yaml'), YAML.stringify(fixtureRaw(locators)));
  const ws = path.join(root, 'ws');
  const meta = initProjectWorkspace({ projectPath: path.join(project, 'qa-project.yaml'), workspaceDir: ws });
  return { ws, controlDir: meta.controlDir, profile: profileWith(locators) };
}

// ---------------------------------------------------------------- the policy itself

test('locatorPolicy: testid-only, semantic-first without test ids, and semantic-first with an allowlist', () => {
  for (const profile of [undefined, null, loadBuiltinTokenMartProfile(), profileWith(TESTID_ONLY), profileWith({ ...TESTID_ONLY, testids: 'none', forbid: ['nth'] })]) {
    const policy = locatorPolicy(profile);
    assert.equal(policy.semanticFirst, false);
    assert.equal(policy.testIds.mode, 'app-facts');
    assert.equal(policy.missingTestId, 'blocking');
    assert.equal(policy.forbid.size, 0, 'forbid was never a lint rule under testid-only');
    assert.deepEqual(policy.repairLocators, ['getByTestId', 'getByRole', 'getByLabel', 'getByText']);
    assert.deepEqual(['getByTestId', 'getByRole', 'getByLabel', 'getByText', 'getByPlaceholder'].map((m) => repairLocatorRank(policy, m)), [4, 3, 2, 1, 0]);
  }
  const semantic: Array<[TargetProfileLocators['testids'], string]> = [['none', 'none'], [undefined, 'none'], [[], 'none'], ['all', 'all'], [['suppliers-view'], 'allowlist']];
  for (const [testids, mode] of semantic) {
    const policy = locatorPolicy(profileWith({ strategy: 'semantic-first', ...(testids === undefined ? {} : { testids }), forbid: ['nth'] }));
    assert.equal(policy.testIds.mode, mode, JSON.stringify(testids));
    assert.equal(policy.missingTestId, 'testability-debt');
    assert.deepEqual([...policy.forbid], ['nth']);
    assert.equal(policy.repairLocators[0], 'getByRole');
    assert.equal(policy.repairLocators.includes('getByTestId'), mode !== 'none');
    assert.equal(policyAllowsTestId(policy, 'suppliers-view'), mode !== 'none');
    assert.equal(policyAllowsTestId(policy, 'other'), mode === 'all');
  }
});

test('locatorPolicy hands out nothing a caller could change for the next one', () => {
  for (const locators of [TESTID_ONLY, NONE, ALLOWLIST, { strategy: 'semantic-first', testids: 'all' } as TargetProfileLocators]) {
    const profile = profileWith(locators);
    const [first, second] = [locatorPolicy(profile), locatorPolicy(profile)];
    assert.notEqual(first.forbid, second.forbid);
    (first.forbid as Set<string>).add('role');
    assert.equal(second.forbid.has('role' as never), false);
    assert.equal(locatorPolicy(profile).forbid.has('role' as never), false);
    assert.throws(() => (first.repairLocators as string[]).push('locator'), TypeError);
    assert.throws(() => (first.declared.testids as string[]).push('x'), TypeError);
    assert.throws(() => { (first as { semanticFirst: boolean }).semanticFirst = !first.semanticFirst; }, TypeError);
    if (first.testIds.mode === 'allowlist') assert.throws(() => (first.testIds.mode === 'allowlist' ? first.testIds.ids as string[] : []).push('x'), TypeError);
  }
  (locatorPolicy().forbid as Set<string>).add('css');
  assert.equal(locatorPolicy().forbid.size, 0, 'the policy without a profile is not shared either');
  assert.throws(() => (LOCATOR_METHODS as string[]).push('locator'), TypeError);
  assert.throws(() => (locatorPolicy().repairLocators as string[]).pop(), TypeError);
  // The profile keeps its own list.
  const profile = profileWith(ALLOWLIST);
  assert.deepEqual(locatorPolicy(profile).declared, { testids: ['suppliers-view'], forbid: ['css', 'xpath', 'nth'] });
  assert.equal(Object.isFrozen(profile.locators.testids), false);
});

test('startsWithLocatorCall needs a string that looks like one whole call', () => {
  for (const call of ["getByRole('button')", "getByRole('button', { name: 'Save (draft)' })", 'getByText(/save/i)', "getByLabel(\n  'Name',\n)"]) {
    assert.equal(startsWithLocatorCall(call, LOCATOR_METHODS), true, call);
  }
  for (const value of ['getByRole(', 'getByRole()', 'getByRole(  )', "getByRole('button'", 'getByRole', "xgetByRole('a')", "page.getByRole('a')", "locator('a')", '', undefined, null, 7, {}, ["getByRole('button')"]]) {
    assert.equal(startsWithLocatorCall(value, LOCATOR_METHODS), false, JSON.stringify(value));
  }
});

test('a pending test id request is debt only when it is well formed and the profile is semantic-first', () => {
  const semantic = locatorPolicy(profileWith(NONE));
  assert.equal(pendingTestIdRequestIsDebt(semantic, { blocks_cases: ['suppliers-001'] }), true);
  for (const payload of [null, undefined, 'x', [], {}, { blocks_cases: [] }, { blocks_cases: 'suppliers-001' }, { blocks_cases: ['suppliers-001', ' '] }, { blocks_cases: [1] }, { blocks_cases: new Array(1) }]) {
    assert.equal(pendingTestIdRequestIsDebt(semantic, payload), false, JSON.stringify(payload));
  }
  assert.equal(pendingTestIdRequestIsDebt(locatorPolicy(profileWith(TESTID_ONLY)), { blocks_cases: ['suppliers-001'] }), false);
});

test('only profile.ts and the policy module read the locators section of a profile', () => {
  const root = path.resolve(HERE, '..');
  const readers = new Set<string>();
  const readsSection = (node: ts.Node): boolean =>
    (ts.isPropertyAccessExpression(node) && node.name.text === 'locators') ||
    (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === 'locators') ||
    (ts.isBindingElement(node) && (node.propertyName ?? node.name).getText() === 'locators');
  const scan = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!['test', 'node_modules'].includes(entry.name)) scan(file);
      } else if (entry.name.endsWith('.ts')) {
        const visit = (node: ts.Node): void => {
          if (readsSection(node)) readers.add(path.relative(root, file));
          ts.forEachChild(node, visit);
        };
        visit(ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true));
      }
    }
  };
  scan(root);
  assert.deepEqual([...readers].sort(), ['orchestrator/locator-policy.ts', 'profile.ts']);
});

test('a new project states the locator policy the way the policy module does', () => {
  const generated = (locators: TargetProfileLocators): { env: any; ids: unknown; readme: string } => {
    const { ws } = newWorkspace(locators);
    return {
      env: readJson(path.join(ws, 'inputs/env-capabilities.json')),
      ids: readJson(path.join(ws, 'app-facts/testids.json')),
      readme: fs.readFileSync(path.join(ws, 'e2e/web/README.md'), 'utf8'),
    };
  };
  const expected: Array<[TargetProfileLocators, unknown, string[], RegExp]> = [
    [NONE, 'none', [], /prefer semantic roles.*declares no `data-testid` values, so use none\./],
    [{ strategy: 'semantic-first' }, 'none', [], /declares no `data-testid` values/],
    [{ strategy: 'semantic-first', testids: [] }, 'none', [], /declares no `data-testid` values/],
    [{ strategy: 'semantic-first', testids: 'all' }, 'all', [], /prefer semantic roles.*`data-testid` value is allowed only when no semantic locator singles out the element\./],
    [ALLOWLIST, ['suppliers-view'], ['suppliers-view'], /an allowlisted `data-testid` value only when no semantic locator singles out the element/],
    [{ strategy: 'testid-only' }, 'app-facts', [], /locate elements by `data-testid`, using only the ids in `app-facts\/testids\.json`\./],
    [{ strategy: 'testid-only', testids: 'none' }, 'app-facts', [], /only the ids in `app-facts\/testids\.json`/],
    [TESTID_ONLY, ['suppliers-view'], ['suppliers-view'], /only the ids in `app-facts\/testids\.json`/],
  ];
  for (const [locators, testids, ids, rule] of expected) {
    const { env, ids: facts, readme } = generated(locators);
    const label = JSON.stringify(locators);
    assert.equal(env.locator_strategy, locators.strategy, label);
    assert.deepEqual(env.locators, { strategy: locators.strategy, testids, forbid: locators.forbid ?? [] }, label);
    assert.deepEqual(env.open_testids, ids, label);
    assert.deepEqual(facts, { static: ids, dynamic: [] }, label);
    assert.match(readme, rule, label);
    assert.equal(/prefer semantic/.test(readme), locators.strategy === 'semantic-first', label);
  }
});

// ---------------------------------------------------------------- positional locators

const positional = (source: string, forbid: Array<'css' | 'xpath' | 'nth'> = ['nth']): string[] =>
  specLocatorPolicyFindings(source, { forbid: new Set(forbid), testidsRestricted: true })
    .filter((f) => f.rule === 'locator')
    .map((f) => `${f.line}:${/\.(?:nth|first|last)\(\)|nth=/.exec(f.message)?.[0] ?? f.message}`);

test('forbid nth refuses .first() and .last() on a locator, however the chain is written', () => {
  const refused: Array<[string, string]> = [
    ["await page.getByRole('row').first().click();", '1:.first()'],
    ["await page\n  .getByRole('row')\n  .filter({ hasText: 'Acme' })\n  // the newest one\n  .last()\n  .click();", '5:.last()'],
    ["const rows = page.getByRole('row');\nawait rows.last().click();", '2:.last()'],
    ["const rows = () => page.getByRole('row');\nawait rows().first().click();", '2:.first()'],
    ["async function rows() { return page.getByRole('row'); }\n(await rows()).first();", '2:.first()'],
    ['function pick(row: Locator) {\n  return row.first();\n}', '2:.first()'],
    ["const ui = { rows: page.getByRole('row') };\nui.rows.first();", '2:.first()'],
    ["class Page {\n  rows;\n  constructor(page) { this.rows = page.getByRole('row'); }\n  top() { return this.rows.first(); }\n}", '4:.first()'],
    ["let row = null;\nrow = page.getByText('Acme');\nrow.last();", '3:.last()'],
    ["page.getByRole('row')['first']();", '1:.first()'],
    ["page.getByRole('row')?.first();", '1:.first()'],
    ["const pick = page.getByRole('row').first;", '1:.first()'],
    ["(wide ? page.getByText('a') : page.getByText('b')).first();", '1:.first()'],
    ["page.getByRole('row').nth(2);", '1:.nth()'],
    ["page.getByRole('row').locator('nth=0');", '1:nth='],
  ];
  for (const [source, expected] of refused) assert.deepEqual(positional(source), [expected], source);
});

test('.first() and .last() elsewhere are not locator picks, and stay allowed when nth is not forbidden', () => {
  for (const source of [
    'const queue = new Queue();\nqueue.first();\nqueue.last();',
    "// page.getByRole('row').first()\nconst text = \"page.getByRole('row').last()\";\nconst more = `rows.first()`;",
    'const active = data.filter((x) => x.active);\nactive.first();',
    'const first = items[0];\nconst last = items.at(-1);\nexpect(first).not.toBe(last);',
    "const names = (await page.getByRole('row').allTextContents()).filter(Boolean);\nnames.first();",
    'const { first } = person;\nexpect(first.trim()).toBe("Ada");',
    'api.users.first();',
  ]) assert.deepEqual(positional(source), [], source);
  assert.deepEqual(positional("page.getByRole('row').first();\npage.getByRole('row').nth(0);", ['css', 'xpath']), []);
});

const ROWS = "const rows = page.getByRole('row');\n";
const LIST = "const list = await page.getByRole('row').all();\n";
/** The lines refused in a module (a spec always is one, so top-level `await` parses as in a real spec). */
const refusedAt = (source: string, forbid: Array<'css' | 'xpath' | 'nth'> = ['nth']): number[] => [
  ...new Set(specLocatorPolicyFindings(`${source}\nexport {};`, { forbid: new Set(forbid), testidsRestricted: true }).filter((f) => f.rule === 'locator').map((f) => f.line)),
];

test('forbid nth alone refuses a position inside a selector string, in every place that takes one', () => {
  const selectors = [
    'nth=0', 'tr >> nth=0', 'tr >> *nth = 1', 'tr:nth-child(2)', 'tr:nth-of-type(2)', 'tr:nth-last-child(1)', 'tr:nth-last-of-type(1)', ':nth-match(tr, 2)',
    'TR:NTH-CHILD(2)', 'li:first-child', 'li:last-of-type', '//tr[1]', '(//tr)[last()]', 'xpath=//tr[position()=1]', 'main >> //tr[2]',
  ];
  for (const selector of selectors) {
    for (const call of ['page.locator', 'page.frameLocator', 'page.click', 'page.$', 'this.page.waitForSelector', "page.getByRole('table').locator"]) {
      assert.deepEqual(refusedAt(`${call}('${selector}');`), [1], `${call} ${selector}`);
    }
  }
  assert.deepEqual(refusedAt("page.dragAndDrop('#a', 'tr >> nth=0');"), [1]);
  for (const selector of ['tr', '#nth-child', '.nth', 'tr[data-nth="1"]', 'text=nth child', '//tr[@id="a1"]', '//tr[td="1"]', 'a:not(.first-child)', 'input[name="items[0]"]']) {
    assert.deepEqual(refusedAt(`page.locator('${selector.replaceAll("'", "\\'")}'); page.frameLocator('${selector}');`), [], selector);
  }
});

test('forbid nth reads selectors built from templates, concatenation, constants and conditions', () => {
  for (const [source, line] of [
    ['page.locator(`nth=0`);', 1],
    ['page.locator(`tr >> nth=${index}`);', 1],
    ['page.frameLocator(`${scope} >> nth=0`);', 1],
    ['page.locator(`tr:nth-child(${index})`);', 1],
    ['page.locator(`tr:nth-${kind}(1)`);', 1],
    ['page.locator(`${prefix}nth=0`);', 1],
    ["page.locator('tr >> ' + 'nth=' + index);", 1],
    ["const engine = 'nth';\npage.locator(`tr >> ${engine}=0`);", 2],
    ["const top = 'tr >> nth=0';\npage.frameLocator(top);", 2],
    ["let selector = 'tr';\nselector = selector + ' >> nth=0';\npage.locator(selector);", 3],
    ["page.locator(wide ? 'tr' : 'tr:nth-child(1)');", 1],
    ["page.locator(custom ?? 'tr >> nth=0');", 1],
    ["const find = page.locator.bind(page);\nfind('tr >> nth=0');", 2],
  ] as const) assert.deepEqual(refusedAt(source), [line], source);
  for (const source of ['page.locator(`tr[data-id="${id}"]`);', "page.locator('#' + id);", "const nth = 'tr';\npage.locator(nth);", 'const text = `tr >> nth=0`;', 'page.locator(selector);']) {
    assert.deepEqual(refusedAt(source), [], source);
  }
});

test('forbid nth follows a locator through logic, aliases, computed members and destructuring', () => {
  for (const [source, line] of [
    ["(cond && page.getByRole('row')).first();", 1],
    ["(saved || page.getByRole('row')).last();", 1],
    ["(saved ?? page.getByRole('row')).first();", 1],
    ["(track(), page.getByRole('row')).first();", 1],
    ["let row;\n(row = page.getByRole('row')).first();", 2],
    ["let row;\nrow ??= page.getByRole('row');\nrow.first();", 3],
    // A member name that is not written out.
    ["page.getByRole('row')[pick]();", 1],
    ["const pick = 'first';\npage.getByRole('row')[pick]();", 2],
    ["page.getByRole('row')[newest ? 'last' : 'first']();", 1],
    ["page.getByRole('row')['fir' + 'st']();", 1],
    ["page.getByRole('row')[`${which}`]();", 1],
    [`${ROWS}rows[process.argv[2]](0);`, 2],
    // Destructured from a locator.
    [`${ROWS}const { first } = rows;`, 2],
    [`${ROWS}const { last: newest } = rows;`, 2],
    [`${ROWS}const { [key]: pick } = rows;`, 2],
    [`${ROWS}let pick;\n({ first: pick } = rows);`, 3],
    ['const { nth } = anything;', 1],
    // Aliases of the factory and of functions.
    ["const find = page.getByRole.bind(page);\nfind('row').first();", 2],
    ["const { getByRole } = page;\ngetByRole('row').first();", 2],
    ["const rows = async () => { return page.getByRole('row'); };\nawait rows().then((found) => found.first());", 2],
    ["class Ui { constructor(private readonly rows: Locator) {} top() {\n return this.rows.first(); } }", 2],
    ["const ui = { get rows() { return page.getByRole('row'); } };\nui.rows.first();", 2],
    ["function open({ row }: { row: Locator }) {\n  return row.first();\n}", 2],
  ] as const) assert.deepEqual(refusedAt(source), [line], source);
});

test('forbid nth refuses a position in the list that locator.all() returns', () => {
  for (const [source, line] of [
    ["(await page.getByRole('row').all())[0];", 1],
    ["await (await page.getByRole('row').all())[0].click();", 1],
    [`${LIST}await list[0].click();`, 2],
    [`${LIST}await list[index].click();`, 2],
    [`${LIST}await list[list.length - 1].click();`, 2],
    [`${LIST}await list.at(0).click();`, 2],
    [`${LIST}await list.at(-1)?.click();`, 2],
    [`${LIST}await list.shift().click();`, 2],
    [`${LIST}await list.pop().click();`, 2],
    [`${LIST}for (const row of list.slice(0, 1)) await row.click();`, 2],
    [`${LIST}const [row] = list;`, 2],
    [`${LIST}const [, second] = list;`, 2],
    [`${LIST}let row;\n[row] = list;`, 3],
    ["const [row] = await page.getByRole('row').all();", 1],
    ["const list = page.getByRole('row').all();\n(await list)[0];", 2],
    ["let list;\nlist = await page.getByRole('row').all();\nlist[0];", 3],
    [`${LIST}const visible = list.filter(Boolean).reverse();\nvisible[0];`, 3],
    [`${LIST}const copy = [...list];\ncopy[0];`, 3],
    [`${LIST}Array.from(list)[0];`, 2],
    ["page.getByRole('row').all().then((found) => {\n  return found[0];\n});", 2],
    ["page.getByRole('row').all().then(([row]) => row.click());", 1],
    ["const all = () => page.getByRole('row').all();\n(await all())[0];", 2],
    ["class Ui { async open(page) { this.rows = await page.getByRole('row').all();\n this.rows[0].click(); } }", 2],
    ['async function open(found: Locator[]) {\n  await found[0].click();\n}', 2],
    ["const { all } = page.getByRole('row');\n(await all())[0];", 2],
    ["const list = await test.step('read rows', async () => page.getByRole('row').all());\nlist[0];", 2],
    [`${LIST}list.map((row) => row.filter({ hasText: 'Acme' }))[0];`, 2],
    ["(await page.$$('tr'))[0];", 1],
    [`${LIST}for (const row of list) {\n  await row.first().click();\n}`, 3],
    [`${LIST}list.forEach((row) => {\n  row.last();\n});`, 3],
  ] as const) assert.deepEqual(refusedAt(source), [line], source);
});

test('forbid nth leaves ordinary arrays and whole-list use of locators alone', () => {
  for (const source of [
    'const items = [1, 2];\nitems[0]; items.at(-1); items.shift(); const [a] = items; items.slice(0, 1);',
    "(await page.getByRole('row').allTextContents())[0];",
    "const names = await page.getByRole('row').allInnerTexts();\nnames[0]; names.at(0); const [name] = names;",
    `${LIST}for (const row of list) await row.click();\nexpect(list.length).toBe(3); expect(list).toHaveLength(3); list['length'];`,
    `${LIST}const texts = await Promise.all(list.map((row) => row.innerText()));\ntexts[0]; const [text] = texts;`,
    `${LIST}const copy = list.slice(); const [...rest] = list;`,
    // Locators written out one by one have names, not positions.
    "const fields = [page.getByLabel('Name'), page.getByLabel('City')];\nfields[0].fill('x'); const [name, city] = fields;",
    "const fields: Locator[] = [page.getByLabel('Name')];\nfields[0].fill('x');",
    // The same name for other data in another scope.
    `test('a', async ({ page }) => { ${LIST} await list.length; });\ntest('b', async () => { const list = [1, 2]; list[0]; });`,
    `test('a', async ({ page }) => { ${ROWS} await rows.count(); });\ntest('b', async ({ api }) => { const rows = await api.rows(); rows.first(); rows[0]; });`,
    "const body = await response.json();\nbody.items[0].id; body[key]; const { first, last } = body;",
    "const all = await Promise.all([a(), b()]);\nall[0];",
    "['Name', 'City'].map((label) => page.getByLabel(label))[0].fill('x');",
    "page.getByRole('row')['click'](); const action = 'hover'; page.getByRole('row')[action]();",
    "const found = await page.getByRole('row').evaluateAll((nodes) => nodes[0].id);",
  ]) assert.deepEqual(refusedAt(source), [], source);
  // Without `nth` in the profile's forbid list nothing here is refused.
  assert.deepEqual(refusedAt(`${LIST}list[0]; page.getByRole('row')[pick](); page.locator('tr:nth-child(1)');`, []), []);
});

test('the positional check ends on code that refers to itself', () => {
  const chain = Array.from({ length: 200 }, (_, i) => `const v${i + 1} = c ? v${i} : v${i};`).join('\n');
  const grow = Array.from({ length: 200 }, () => 'text = text + text;').join('\n');
  const started = Date.now();
  assert.deepEqual(refusedAt(`const v0 = page.getByRole('row');\n${chain}\nv200.first();`), [202]);
  assert.deepEqual(refusedAt(`let text = 'tr';\n${grow}\npage.locator(text);`), []);
  assert.deepEqual(refusedAt("const a = () => b(); const b = () => a();\na().first();\nlet x = y; let y = x; x.first(); x[0];"), []);
  assert.ok(Date.now() - started < 5000);
});

function writeSpec(ws: string, name: string, body: string[], imports: string[] = []): string {
  const rel = `e2e/web/${name}.spec.ts`;
  fs.writeFileSync(path.join(ws, rel), [
    `// case: ${name.split('-').slice(0, 2).join('-')}`, '// tickets: [none]', `// name: ${name}`, '// tags: [regression]',
    "import { test, expect } from '@playwright/test';", ...imports,
    `test('${name}', async ({ page }) => {`, ...body, '});', '',
  ].join('\n'));
  return rel;
}

test('the spec lint applies the policy to a spec and its helpers, and testid-only keeps its old rules', () => {
  const { ws, profile } = newWorkspace();
  const problems = (rel: string, p: TargetProfile): string[] => lintSpecFile(ws, rel, [], null, { profile: p }).problems.map((x) => `${x.rule}: ${x.message}`);

  // Everything the semantic-first prompt suggests passes the lint.
  const good = writeSpec(ws, 'lint-001-semantic', [
    "  await page.goto('/suppliers');",
    "  await page.getByRole('button', { name: 'Add supplier', exact: true }).click();",
    "  await page.getByLabel('Supplier name').fill('Acme');",
    "  await page.getByPlaceholder('Search suppliers').fill('Acme');",
    "  const row = page.getByRole('row', { name: 'Acme' }).filter({ hasText: 'Izmir' });",
    "  await expect(row.getByRole('button', { name: 'Edit' })).toBeVisible();",
    "  await expect(page.getByText('Acme')).toBeVisible();",
  ], ["test.use({ locale: 'en-GB' });"]);
  assert.deepEqual(problems(good, profile), []);

  fs.writeFileSync(path.join(ws, 'e2e/web/rows.ts'), "export const newest = (page) => page.getByRole('row').last();\n");
  const helper = writeSpec(ws, 'lint-002-helper', ['  await newest(page).click();'], ["import { newest } from './rows.ts';"]);
  assert.ok(problems(helper, profile).some((p) => /^locator: \.last\(\) picks an element by position.*imported helper e2e\/web\/rows\.ts/.test(p)));

  const byId = writeSpec(ws, 'lint-003-testid', ["  await page.getByTestId('suppliers-view').click();"]);
  assert.ok(problems(byId, profile).some((p) => /declares no allowed test ids/.test(p)));
  assert.deepEqual(problems(byId, profileWith(ALLOWLIST)), []);

  // testid-only: only the app facts decide, and positional picks were never refused.
  const old = writeSpec(ws, 'lint-004-old', ["  await page.getByTestId('unknown-id').click();", "  await page.getByRole('row').first().click();"]);
  for (const p of [loadBuiltinTokenMartProfile(), profileWith({ ...TESTID_ONLY, forbid: ['css', 'xpath', 'nth'] })]) {
    assert.deepEqual(problems(old, p), ['testid: selector "unknown-id" is not in app facts']);
  }
});

// ---------------------------------------------------------------- schemas

const RULE = 'PRD P3-R1';
const PRD_P3 = 'A buyer opens the suppliers page, presses "Add supplier", fills in the supplier name and presses "Save supplier". The new supplier then appears in the list.';

const SUP_1 = 'Add supplier dialog on the suppliers page. See the notes.';

function supplierCase(extra: { stepTestIds?: string[]; caseTargets?: unknown; stepTargets?: unknown } = {}): TestCase {
  return {
    id: 'suppliers-001',
    title: 'A saved supplier appears in the list',
    type: 'regression',
    suite: 'regression',
    group: 'suppliers-01',
    tickets: ['SUP-1'],
    status: 'ready',
    covers_rules: [RULE],
    can_fail_rationale: 'A supplier that is not stored never appears in the list.',
    ...(extra.caseTargets === undefined ? {} : { ui_targets: extra.caseTargets as TestCase['ui_targets'] }),
    steps: [
      {
        kind: 'setup',
        action: 'Open the suppliers page',
        sources: ['PRD P3'],
        route: '/suppliers',
        items: [{ id: 'suppliers-001.1.a', kind: 'setup', text: 'the suppliers page is open', sources: ['PRD P3'] }],
      },
      {
        kind: 'check',
        action: 'Add the supplier Acme and press "Save supplier"',
        expected: 'Acme is in the list',
        sources: ['PRD P3'],
        ui_targets: (extra.stepTargets ?? [
          { role: 'textbox', label: 'Supplier name' },
          { role: 'button', name: 'Save supplier', route: '/suppliers' },
        ]) as TestCase['ui_targets'],
        ...(extra.stepTestIds === undefined ? {} : { ui_testids: extra.stepTestIds }),
        items: [{ id: 'suppliers-001.2.a', kind: 'expectation', text: 'the list shows Acme', sources: ['PRD P3'], expected_kind: 'literal', expected_value: 'Acme' }],
      },
    ],
  };
}

function supplierArea(c: TestCase = supplierCase()): AreaCasesOutput {
  return {
    schema_version: 3,
    area: 'suppliers',
    statement_parts: [
      { statement_id: 'PRD P3', parts: [{ part_id: 'p1', text: PRD_P3, kind: 'testable', rule_ids: [RULE] }] },
      { statement_id: 'SUP-1 P1', parts: [{ part_id: 'p2', text: SUP_1, kind: 'informational', reason: 'Points at the flow the PRD states.' }] },
    ],
    rules: [{
      rule_id: RULE, source: 'PRD P3', condition: 'a buyer saves a new supplier', expected: 'the supplier appears in the list',
      rule_kind: 'plain', design_exempt: { reason: 'One path with one stated outcome; no limit, class or state to partition.' },
    }],
    cases: [c],
    clarifications: [],
  } as AreaCasesOutput;
}

test('ui_targets is optional and validated fail-closed on steps and on the case', () => {
  assert.deepEqual(validateAreaCasesOutput(supplierArea()).errors, []);
  const without = supplierCase();
  delete without.steps[1].ui_targets;
  assert.deepEqual(validateAreaCasesOutput(supplierArea(without)).errors, [], 'a case without ui_targets stays valid');
  assert.deepEqual(validateAreaCasesOutput(supplierArea(supplierCase({ caseTargets: [{ role: 'dialog', name: 'Add supplier' }], stepTargets: [] }))).errors, []);

  const invalid: Array<[unknown, RegExp]> = [
    ['button', /ui_targets must be an array/],
    [['button'], /\[0\] must be an object/],
    [[{ name: 'Save' }], /\[0\]\.role must be an ARIA role/],
    [[{ role: 'btn' }], /\[0\]\.role must be an ARIA role/],
    [[{ role: 'button', selector: '#save' }], /\[0\] has unknown field selector/],
    [[{ role: 'button', name: '  ' }], /\[0\]\.name must be single-line text/],
    [[{ role: 'button', name: 'Save\nnow' }], /\[0\]\.name must be single-line text/],
    [[{ role: 'textbox', label: 7 }], /\[0\]\.label must be single-line text/],
    [[{ role: 'button', route: 'https://other.example.test' }], /\[0\]\.route must be an app route/],
    [[{ role: 'button', route: '//other.example.test' }], /\[0\]\.route must be an app route/],
    [Array.from({ length: 51 }, () => ({ role: 'button' })), /at most 50 entries/],
  ];
  for (const [value, message] of invalid) {
    for (const c of [supplierCase({ stepTargets: value }), supplierCase({ caseTargets: value })]) {
      const result = validateAreaCasesOutput(supplierArea(c));
      assert.equal(result.ok, false, JSON.stringify(value));
      assert.ok(result.errors.some((e) => message.test(e)), `${JSON.stringify(value)}: ${result.errors.join('; ')}`);
    }
  }
});

test('ui_targets names, labels and routes refuse every invisible character, and a target has no other prototype', () => {
  const unsafe: Record<string, string> = {
    'tag character': String.fromCodePoint(0xe0041), 'tag cancel': String.fromCodePoint(0xe007f), 'U+180E': '᠎',
    'U+FFF9': '￹', 'U+FFFA': '￺', 'U+FFFB': '￻', 'zero width space': '​', 'byte order mark': '﻿', 'soft hyphen': '­',
    'right-to-left override': '‮', 'left-to-right isolate': '⁦', 'pop isolate': '⁩', 'arabic letter mark': '؜', 'null': '\u0000', 'C1 control': '\u0085',
  };
  for (const [label, char] of Object.entries(unsafe)) {
    for (const key of ['name', 'label'] as const) {
      assert.deepEqual(uiTargetProblems([{ role: 'button', [key]: `Sa${char}ve` }], 't').map((e) => e.slice(0, 27)), [`t[0].${key} must be single-line`.slice(0, 27)], `${label} in ${key}`);
    }
    assert.deepEqual(uiTargetProblems([{ role: 'button', route: `/car${char}t` }], 't'), ['t[0].route must be an app route that starts with /, without control, bidi or zero-width characters'], `${label} in route`);
  }
  assert.deepEqual(uiTargetProblems([{ role: 'button', name: 'Sipariş özeti 🛒', label: 'العربية', route: '/cart?tab=1' }], 't'), []);

  // JSON.parse makes `__proto__` an own key, so it must be refused by name like any other unknown field.
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const target: unknown = JSON.parse(`[{ "role": "button", "${key}": { "name": "x" } }]`);
    assert.deepEqual(uiTargetProblems(target, 't'), [`t[0] has unknown field ${key}`], key);
    const role: unknown = JSON.parse(`[{ "role": "${key}" }]`);
    assert.ok(uiTargetProblems(role, 't')[0].startsWith('t[0].role must be an ARIA role'), key);
  }
  assert.deepEqual(uiTargetProblems([Object.create({ role: 'button' })], 't'), ['t[0] must be an object'], 'inherited fields do not count');
});

function proposal(edit: { line: number; before: string; after: string; locatorAfter?: string }, extra: Partial<RepairProposal> = {}): RepairProposal {
  return {
    patch_id: 'fix-suppliers-001',
    case_id: 'suppliers-001',
    spec_file: 'e2e/web/suppliers-001-save.spec.ts',
    triage_ref: 'suppliers-001',
    kind: 'locator',
    provenance: { type: 'test-defect' },
    edits: [{
      line_start: edit.line, line_end: edit.line, before: edit.before, after: edit.after,
      ...(edit.locatorAfter === undefined ? {} : { locator_after: edit.locatorAfter }),
    }],
    item_ids_before: ['suppliers-001.1.a', 'suppliers-001.2.a'],
    item_ids_after: ['suppliers-001.1.a', 'suppliers-001.2.a'],
    rationale: 'use the designed name',
    ...extra,
  };
}

test('locator_after accepts semantic locators, and a test id only where the policy allows one', () => {
  const check = (locatorAfter: string, locators?: TargetProfileLocators): boolean =>
    validateRepairProposalsOutput(
      { schema_version: 1, run_id: 'r', area: 'suppliers', patches: [proposal({ line: 9, before: 'a', after: 'b', locatorAfter })] },
      locators === undefined ? {} : { locatorMethods: locatorPolicy(profileWith(locators)).repairLocators },
    ).ok;
  for (const call of ["getByRole('button', { name: 'Save' })", "getByLabel('Name')", "getByPlaceholder('Search')", "getByText('Acme')"]) {
    assert.equal(check(call), true, call);
    assert.equal(check(call, NONE), true, call);
    assert.equal(check(call, ALLOWLIST), true, call);
    assert.equal(check(call, TESTID_ONLY), !call.startsWith('getByPlaceholder'), `testid-only: ${call}`);
  }
  assert.deepEqual([undefined, NONE, ALLOWLIST, TESTID_ONLY].map((l) => check("getByTestId('suppliers-view')", l)), [true, false, true, true]);
  for (const call of ["locator('#save')", "page.getByRole('button')", 'getByRole', "getByTitle('x')", '']) {
    for (const locators of [undefined, NONE, ALLOWLIST, TESTID_ONLY]) assert.equal(check(call, locators), false, call);
  }
});

// ---------------------------------------------------------------- prompts

const roles = loadRolesManifest().roles;
function rolePrompts(profile: TargetProfile, cases: TestCase[] = [supplierCase()]) {
  return {
    analyst: buildAnalystPrompt(roles.analyst, 'suppliers', [], 'out.json', [], profile),
    web: buildAutomationPrompt(roles['automation-web'], 'web', 'suppliers', cases, 'out.json', [], { 'suppliers-001': ['ghost-id'] }, profile),
    triage: buildTriagePrompt(roles['triage-drafter'], [], 'out.json', [], profile),
    repair: buildRepairProposalPrompt(roles['repair-proposer'], 'suppliers', [], 'out.json', [], profile),
  };
}

test('semantic-first prompts ask for ui_targets and never order a locator the lint refuses', () => {
  // The profile's own hint contradicts `testids: none`; the prompt must not repeat it.
  const hint = 'These are Web UI cases: prefer roles; use getByTestId only for ids in app-facts/testids.json. After every navigation, assert the page heading.';
  const none = rolePrompts(profileWith(NONE, hint));
  for (const [name, text] of Object.entries(none)) assert.doesNotMatch(text, /getByTestId/, `${name} orders a test id`);
  assert.match(none.web, /prefer roles\. After every navigation, assert the page heading\./);
  assert.match(none.analyst, /ui_targets\[\]/);
  assert.match(none.analyst, /"ui_targets":\[\{"role":"<ARIA role>"/);
  assert.doesNotMatch(none.analyst, /List UI element test IDs|"ui_testids"/);
  for (const call of ['getByRole(', 'getByLabel', 'getByPlaceholder', 'getByText', 'test.use({ locale:']) assert.ok(none.web.includes(call), call);
  assert.match(none.web, /spec_lint refuses: CSS selectors, XPath, picks by position \(\.nth\(\), \.first\(\), \.last\(\)\)/);
  assert.doesNotMatch(none.web, /ghost-id/, 'flow verification must not order the missing test id');
  assert.doesNotMatch(none.triage, /blocked by a missing test id never gets a repair/);
  assert.match(none.repair, /getByRole > getByLabel > getByPlaceholder > getByText\./);

  const allow = rolePrompts(profileWith(ALLOWLIST));
  assert.match(allow.web, /getByTestId is allowed only with these declared ids: suppliers-view\. Use one only when no semantic locator singles out the element\./);
  assert.match(allow.repair, /test ids a spec may use are: suppliers-view\. Use one only when no semantic locator singles out the element\./);
  assert.match(none.repair, /never moves from one role to another/);
  assert.match(allow.analyst, /ui_testids\[\] may list only these declared ids: suppliers-view\./);
  assert.match(allow.repair, /getByText > getByTestId\./);
  assert.doesNotMatch(rolePrompts(profileWith({ strategy: 'semantic-first', testids: 'none' })).web, /spec_lint refuses/, 'nothing forbidden, nothing claimed');
  assert.doesNotMatch(buildAutomationPrompt(roles['automation-api'], 'api', 'suppliers', [], 'out.json', [], {}, profileWith(NONE)), /Locator policy/);
});

test('testid-only prompts carry none of the semantic-first text', () => {
  for (const profile of [loadBuiltinTokenMartProfile(), profileWith({ ...TESTID_ONLY, testids: 'none', forbid: ['nth'] })]) {
    const { analyst, web, triage, repair } = rolePrompts(profile, []);
    assert.match(analyst, /- List UI element test IDs needed by each UI step in ui_testids\[\]\./);
    assert.match(analyst, /"ui_testids":\[\]/);
    assert.match(web, /use the listed test id as written/);
    assert.match(triage, /A case blocked by a missing test id never gets a repair request\./);
    assert.match(repair, /Preference order: getByTestId > getByRole > getByLabel > getByText\./);
    for (const text of [analyst, web, triage, repair]) assert.doesNotMatch(text, /ui_targets|semantic-first|getByPlaceholder|\.first\(\)/);
  }
});

// ---------------------------------------------------------------- testability

test('a missing test id is a question only under testid-only or a declared allowlist', () => {
  const cases = [supplierCase({ stepTestIds: ['suppliers-view', 'save-supplier'] })];
  const facts = { static: ['suppliers-view'], dynamic: [] };
  const ids = (profile?: TargetProfile, f = facts): string[] => collectMissingTestIds(cases, f, profile).map((m) => m.test_id);
  assert.deepEqual(ids(), ['save-supplier']);
  assert.deepEqual(ids(profileWith(TESTID_ONLY)), ['save-supplier']);
  assert.deepEqual(ids(profileWith(ALLOWLIST)), ['save-supplier']);
  const empty = { static: [], dynamic: [] };
  assert.deepEqual(ids(profileWith(NONE), empty), []);
  assert.deepEqual(ids(profileWith({ strategy: 'semantic-first' }), empty), []);
  assert.deepEqual(ids(profileWith({ strategy: 'semantic-first', testids: 'all' }), empty), []);
  // The project's own routes reach the judge, not the built-in ones.
  assert.deepEqual(collectMissingTestIds(cases, facts, profileWith(ALLOWLIST))[0].routes, ['/suppliers']);
});

function decision(verdict: TestabilityOutput['decisions'][number]['verdict'], testId = 'save-supplier'): TestabilityOutput {
  return {
    decisions: [{
      test_id: testId, screen: 'Suppliers', route: '/suppliers', blocks_cases: ['suppliers-001'], verdict,
      page_text_evidence: 'Add supplier', reason: 'judged from the first render',
    }],
  };
}

const facts = (over: Partial<ExecutionFacts> = {}): ExecutionFacts => ({
  executionId: 'exec-2',
  caseExecutions: { 'suppliers-001': 'exec-2', 'suppliers-002': 'exec-2' },
  caseOutcomes: { 'suppliers-001': 'passed', 'suppliers-002': 'passed' },
  missingIds: [{ test_id: 'save-supplier', cases: ['suppliers-001'] }],
  ...over,
});

test('a passing execution overrules a missing-feature verdict only when every case that uses the id passed in it', () => {
  const bug = decision('missing-feature-bug');
  const verdict = (over: Partial<ExecutionFacts>, judged = bug): string => settleByExecution(judged, facts(over)).decisions[0].verdict;
  const settled = settleByExecution(bug, facts()).decisions[0];
  assert.equal(settled.verdict, 'testid-request');
  assert.match(settled.page_text_evidence, /^Execution exec-2 passed suppliers-001 with semantic locators/);

  assert.deepEqual(settleByExecution(bug, facts({ caseOutcomes: { 'suppliers-001': 'failed' } })), bug);
  assert.deepEqual(settleByExecution(bug, facts({ caseOutcomes: {} })), bug, 'not executed');
  assert.equal(verdict({ caseOutcomes: { 'suppliers-001': 'passed' }, caseExecutions: { 'suppliers-001': 'exec-1' } }), 'missing-feature-bug', 'passed in an older execution');
  assert.equal(verdict({ caseExecutions: {} }), 'missing-feature-bug', 'no execution recorded');

  // The judge names only case 1, but case 2 uses the id too.
  const both = [{ test_id: 'save-supplier', cases: ['suppliers-001', 'suppliers-002'] }];
  assert.equal(verdict({ missingIds: both }), 'testid-request');
  assert.match(settleByExecution(bug, facts({ missingIds: both })).decisions[0].page_text_evidence, /passed suppliers-001, suppliers-002 with/);
  assert.equal(verdict({ missingIds: both, caseOutcomes: { 'suppliers-001': 'passed', 'suppliers-002': 'failed' } }), 'missing-feature-bug', 'a failing user the judge left out');
  assert.equal(verdict({ missingIds: both, caseOutcomes: { 'suppliers-001': 'passed' } }), 'missing-feature-bug', 'a user that did not run');
  assert.equal(verdict({ missingIds: both, caseExecutions: { 'suppliers-001': 'exec-2', 'suppliers-002': 'exec-1' } }), 'missing-feature-bug', 'mixed executions');

  // The judge names a case the current list no longer has: it still has to pass.
  const wider = structuredClone(bug);
  wider.decisions[0].blocks_cases = ['suppliers-001', 'suppliers-002'];
  assert.equal(verdict({ caseOutcomes: { 'suppliers-001': 'passed', 'suppliers-002': 'failed' } }, wider), 'missing-feature-bug');
  const nobody = structuredClone(bug);
  nobody.decisions[0].blocks_cases = [];
  assert.equal(verdict({ missingIds: [] }, nobody), 'missing-feature-bug', 'no user, no proof');
  assert.equal(verdict({ caseOutcomes: {}, caseExecutions: {}, missingIds: [] }, { decisions: [{ ...bug.decisions[0], blocks_cases: ['constructor'] }] }), 'missing-feature-bug');
});

// ---------------------------------------------------------------- the whole pipeline

const SPEC_REL = 'e2e/web/suppliers-001-save.spec.ts';
const SAVE_LINE = "  await page.getByRole('button', { name: 'Save supplier' }).click();";

function supplierSpec(saveLine = SAVE_LINE): string {
  return [
    '// case: suppliers-001', '// tickets: [SUP-1]', '// name: a saved supplier appears in the list', '// tags: [regression]',
    "import { test, expect } from '@playwright/test';",
    "test('a saved supplier appears in the list', async ({ page }) => {",
    "  await page.goto('/suppliers');",
    "  await expect(page.getByRole('heading', { name: 'Suppliers' }), 'suppliers-001.1.a').toBeVisible();",
    saveLine,
    "  await expect(page.getByRole('list'), 'suppliers-001.2.a').toContainText('Acme');",
    '});',
    '',
  ].join('\n');
}

type Scenario = {
  locators?: TargetProfileLocators;
  caseDef?: TestCase;
  spec?: string;
  testability?: TestabilityOutput;
  records?: RunRecord[];
  triage?: TriageOutput;
  patches?: RepairProposal[];
  engine?: Partial<EngineOptions>;
};

async function runScenario(s: Scenario = {}): Promise<{ ws: string; controlDir: string; outcome: EngineOutcome; calls: JobRequest[]; exitCode: number }> {
  const { ws, controlDir } = newWorkspace(s.locators);
  const caseDef = s.caseDef ?? supplierCase();
  const reply = (req: JobRequest): unknown => {
    switch (req.role.id) {
      case 'watcher':
        return { date: '2026-12-23', tickets: ['SUP-1', 'SUP-2'].map((key) => ({ key, group: 'touches-existing', summary: 's', next_step: 'n' })), chat: [], quoted_instructions: [] };
      case 'strategist':
        return {
          groups: [{ id: 'suppliers-01', area: 'suppliers', title: 'Suppliers', inputs: ['PRD P3', 'SUP-1'], test_types: ['regression'], why: 'main flow' }],
          excluded: [{ input: 'SUP-2', why: 'no stated behavior yet' }],
        };
      case 'analyst':
        return supplierArea(caseDef);
      case 'testability-judge':
        return s.testability;
      case 'automation-web':
        fs.writeFileSync(path.join(req.workspaceDir, SPEC_REL), s.spec ?? supplierSpec());
        return {
          kind: 'web', area: 'suppliers',
          specs: [{ case_id: 'suppliers-001', spec_path: SPEC_REL, state: 'verified', run_id: 'run-1', evidence: 'passed', checked_rules: [RULE] }],
        };
      case 'triage-drafter':
        return s.triage;
      case 'repair-proposer':
        return { schema_version: 1, run_id: 'run', area: 'suppliers', patches: s.patches ?? [] };
      case 'auditor':
        return {
          auditor_model: req.model, verdict: 'agree', disagreements: [], summary: 'no findings',
          checks_performed: { cases_checked: 1, specs_checked: 1, findings_checked: (s.triage?.findings.length ?? 0) + (s.triage?.drafts.length ?? 0) },
        };
      default:
        return undefined;
    }
  };
  const fake = new FakeAdapter((req) => {
    const parsed = reply(req);
    if (parsed === undefined) throw new Error(`unexpected role ${req.role.id}`);
    return { status: 'ok', parsed, rawOutput: '', usage: EMPTY_USAGE('fake'), toolTrace: [], denials: [], provider: 'fake', model: 'fake' };
  });
  const adapters: AdapterRegistry = { opencode: fake, fake };
  const outcome = await runPipeline({
    workspaceDir: ws,
    adapters,
    autoAcceptStrategy: true,
    maxReruns: 0,
    suiteExecutor: async () => s.records ?? [{ caseId: 'suppliers-001', ok: true }],
    pageTextCollector: async (_dir, missing) => Object.fromEntries(missing.map((m) => [m.test_id, 'Suppliers\nAdd supplier'])),
    ...s.engine,
  });
  return { ws, controlDir, outcome, calls: fake.calls, exitCode: resolvePipelineExitCode(outcome, { workspaceDir: ws }).code };
}

const debtOf = (ws: string): TestabilityDebt | null =>
  fs.existsSync(path.join(ws, TESTABILITY_DEBT_FILE)) ? readJson<TestabilityDebt>(path.join(ws, TESTABILITY_DEBT_FILE)) : null;
const reportOf = (ws: string): string => fs.readFileSync(path.join(ws, 'work', 'run-report.md'), 'utf8');

function publishable(ws: string): string[] {
  const targetRepo = path.join(tmpDir('locator-publish-'), 'target');
  fs.mkdirSync(targetRepo);
  return planSpecPublication(ws, { targetRepo, dryRun: true, requireVerified: true }).specs.map((spec) => spec.sourcePath);
}

test('a project with no test ids runs from documents to a publishable spec and exits 0', async () => {
  // The Analyst even names a test id the app does not have: nobody may block on it.
  const run = await runScenario({ caseDef: supplierCase({ stepTestIds: ['save-supplier'] }) });
  assert.equal(run.outcome.status, 'completed', run.outcome.message);
  assert.equal(run.outcome.stage, 'completed');
  assert.equal(run.exitCode, 0);
  assert.deepEqual(readJson(path.join(run.ws, 'app-facts', 'testids.json')), { static: [], dynamic: [] });
  assert.equal(run.calls.some((c) => c.role.id === 'testability-judge' || c.role.id === 'triage-drafter'), false);
  assert.deepEqual(loadInbox(run.controlDir).items.filter((i) => i.stage === 'findings'), []);
  assert.equal(debtOf(run.ws), null, 'an absent testids.json entry alone is not evidence');
  assert.doesNotMatch(reportOf(run.ws), /Testability debt/);
  assert.deepEqual(publishable(run.ws), [SPEC_REL]);
});

test('a judged test id request is reported as debt under semantic-first and still waits for the owner under testid-only', async () => {
  const caseDef = supplierCase({ stepTestIds: ['save-supplier'] });
  for (const verdict of ['testid-request', 'missing-feature-bug'] as const) {
    const run = await runScenario({ locators: ALLOWLIST, caseDef, testability: decision(verdict) });
    assert.equal(run.outcome.status, 'completed', `${verdict}: ${run.outcome.message}`);
    assert.equal(run.exitCode, 0, verdict);
    assert.equal(run.calls.some((c) => c.role.id === 'triage-drafter'), false, `${verdict}: a passing case needs no triage`);
    assert.deepEqual(loadInbox(run.controlDir).items.filter((i) => i.stage === 'findings'), []);
    const debt = debtOf(run.ws)!;
    assert.equal(debt.blocking, false);
    assert.deepEqual(debt.items.map((i) => [i.id, i.case_ids]), [['testid-request:save-supplier', ['suppliers-001']]]);
    assert.match(reportOf(run.ws), /## Testability debt \(not blocking\)[\s\S]*testid-request \| suppliers-001/);
    assert.equal(buildPrdAnalysis(run.ws).testability.blocked_cases, 0);
    assert.deepEqual(publishable(run.ws), [SPEC_REL]);
  }

  const old = await runScenario({
    locators: TESTID_ONLY, caseDef, testability: decision('testid-request'),
  });
  assert.equal(old.outcome.status, 'awaiting_decision');
  assert.equal(old.exitCode, 2);
  assert.deepEqual(loadInbox(old.controlDir).items.filter((i) => i.status === 'pending').map((i) => i.id), ['dec-testid-save-supplier']);
  assert.equal(debtOf(old.ws), null);
  assert.doesNotMatch(reportOf(old.ws), /Testability debt/);
  assert.equal(buildPrdAnalysis(old.ws).testability.blocked_cases, 1);
  assert.throws(() => publishable(old.ws), /dec-testid-save-supplier \(testid-request naming case suppliers-001\)/);
});

const AMBIGUOUS = "  await page.getByRole('button', { name: 'Save' }).click();";
const STRICT_ERROR = "Error: locator.click: Error: strict mode violation: getByRole('button', { name: 'Save' }) resolved to 2 elements";

function ambiguousTriage(): TriageOutput {
  return {
    findings: [{
      case_id: 'suppliers-001', class: 'selector', confidence: 'settled', evidence_refs: ['work/evidence/suppliers-001.json'], env_check: 'none', reason: 'two buttons match',
      repair: {
        surface: 'web', reason_code: 'locator-ambiguous', failing_locator: "getByRole('button', { name: 'Save' })", item_ids: ['suppliers-001.2.a'],
        evidence: { error_context_ref: 'work/evidence/suppliers-001.json', aria_snapshot_ref: 'work/evidence/suppliers-001.aria-snapshot.md' },
      },
    }],
    drafts: [],
  };
}

test('an ambiguous locator in a zero-test-id project gets a semantic repair for the owner, and the ambiguity is debt', async () => {
  const run = await runScenario({
    caseDef: supplierCase({ stepTestIds: ['save-supplier'] }),
    spec: supplierSpec(AMBIGUOUS),
    records: [{ caseId: 'suppliers-001', ok: false, error: STRICT_ERROR, ariaSnapshot: '- button "Save supplier"\n- button "Save draft"' }],
    triage: ambiguousTriage(),
    patches: [proposal({ line: 9, before: AMBIGUOUS, after: SAVE_LINE, locatorAfter: "getByRole('button', { name: 'Save supplier' })" })],
    engine: { repairTrialRunner: async () => ({ ok: true, run_ref: 'trial-1' }), repairKillGuard: async () => true },
  });
  assert.equal(run.exitCode, 2, 'the owner decides the repair');
  const pending = loadInbox(run.controlDir).items.filter((i) => i.status === 'pending');
  assert.deepEqual(pending.map((i) => [i.kind, (i.payload as RepairProposal).decision, (i.payload as RepairProposal).rejection_reasons ?? []]), [['repair-proposal', 'waiting-for-owner', []]]);
  assert.match((pending[0].payload as RepairProposal).edits[0].before_sha256 ?? '', /^[a-f0-9]{64}$/);
  assert.equal(fs.readFileSync(path.join(run.ws, SPEC_REL), 'utf8'), supplierSpec(AMBIGUOUS), 'nothing is applied before the owner approves');
  const packet = readJson<Record<string, unknown>>(path.join(run.ws, 'work/repair-packets/suppliers/suppliers-001.json'));
  assert.deepEqual(packet.design_ui_targets, supplierCase().steps[1].ui_targets);
  const debt = debtOf(run.ws)!;
  assert.deepEqual(debt.items.map((i) => i.id), ['ambiguous-locator:suppliers-001']);
  assert.match(debt.items[0].evidence, /getByRole\('button', \{ name: 'Save' \}\) resolved to 2 elements/);
  assert.throws(() => publishable(run.ws), /failed|blocked|no eligible/, 'a failing spec with a pending repair is never publishable');
});

test('debt needs evidence from this execution: an unnamed control is reported, a stale packet or a plain failure is not', () => {
  const { ws } = newWorkspace();
  const packet = (error: string, execution = 'exec-2'): void => {
    fs.writeFileSync(path.join(ws, 'work/evidence/suppliers-001.json'), JSON.stringify({
      case_id: 'suppliers-001', execution_id: execution, run_record: { caseId: 'suppliers-001', ok: false, error }, error_context: null,
      aria_snapshot_ref: 'work/evidence/suppliers-001.aria-snapshot.md',
    }));
  };
  const collect = (snapshot: string): string[] => {
    fs.writeFileSync(path.join(ws, 'work/evidence/suppliers-001.aria-snapshot.md'), snapshot);
    return collectTestabilityDebt({
      ...facts({ caseOutcomes: { 'suppliers-001': 'failed' } }), workspaceDir: ws, failingCases: ['suppliers-001'],
      cases: [supplierCase()], testability: { decisions: [] }, triage: { findings: [], drafts: [] },
    }).items.map((i) => i.id);
  };
  const waiting = "TimeoutError: waiting for getByRole('button', { name: 'Save supplier' })";
  packet(waiting);
  assert.deepEqual(collect('- textbox "Supplier name"\n- button [disabled]'), ['unnamed-control:suppliers-001:button:Save supplier']);
  assert.deepEqual(collect('- button "Save supplier"\n- button'), [], 'the named control is there');
  assert.deepEqual(collect('- heading "Suppliers"'), [], 'the control is absent: a finding for triage, not debt');
  packet('Error: expect(received).toBe(expected)');
  assert.deepEqual(collect('- button'), [], 'the failure was not about this control');
  packet(waiting, 'exec-1');
  assert.deepEqual(collect('- button'), [], 'evidence of an earlier execution');
});

/** A workspace with one failed case: writes its packet and snapshot, then collects the debt. */
function debtFixture(): {
  ws: string;
  collect: (opts: { error?: string; snapshot?: string; snapshotRef?: unknown; testability?: TestabilityOutput; over?: Partial<ExecutionFacts>; targets?: unknown }) => TestabilityDebt['items'];
} {
  const { ws } = newWorkspace();
  return {
    ws,
    collect: ({ error = 'Error: x', snapshot = '- main', snapshotRef = 'work/evidence/suppliers-001.aria-snapshot.md', testability = { decisions: [] }, over = {}, targets }) => {
      fs.writeFileSync(path.join(ws, 'work/evidence/suppliers-001.aria-snapshot.md'), snapshot);
      fs.writeFileSync(path.join(ws, 'work/evidence/suppliers-001.json'), JSON.stringify({
        case_id: 'suppliers-001', execution_id: 'exec-2', run_record: { caseId: 'suppliers-001', ok: false, error }, error_context: null, aria_snapshot_ref: snapshotRef,
      }));
      return collectTestabilityDebt({
        ...facts({ caseOutcomes: { 'suppliers-001': 'failed' }, ...over }), workspaceDir: ws, failingCases: ['suppliers-001'],
        cases: [supplierCase(targets === undefined ? {} : { stepTargets: targets })], testability, triage: { findings: [], drafts: [] },
      }).items;
    },
  };
}

test('an unnamed control is matched by its exact name and role, not by a part of another text', () => {
  const { collect } = debtFixture();
  const ids = (error: string, snapshot = '- button'): string[] => collect({ error, snapshot }).map((i) => i.id);
  const found = ['unnamed-control:suppliers-001:button:Save supplier'];
  for (const error of [
    "waiting for getByRole('button', { name: 'Save supplier' })", 'waiting for getByRole("button", { exact: true, name: "Save supplier" })',
    "waiting for getByRole('button', { name: /save supplier/i })", "waiting for getByText('Save supplier')",
  ]) assert.deepEqual(ids(error), found, error);
  for (const error of [
    "waiting for getByRole('link', { name: 'Save supplier' })", "waiting for getByRole('button', { name: 'Save supplier now' })",
    "waiting for getByRole('button', { name: /save supplier|cancel/i })", 'Save supplier is not visible',
  ]) assert.deepEqual(ids(error), [], error);
  const waiting = "waiting for getByRole('button', { name: 'Save supplier' })";
  assert.deepEqual(ids(waiting, '- button "Save supplier and close"\n- button'), found, 'a longer name is another control');
  assert.deepEqual(ids(waiting, '- button "save  supplier"\n- button'), [], 'the same name in other case and spacing');
});

test('a strict-mode message counts only with more than one element', () => {
  const { collect } = debtFixture();
  const ids = (count: string): string[] => collect({ error: `strict mode violation: getByRole('row') resolved to ${count} elements` }).map((i) => i.id);
  assert.deepEqual([ids('0'), ids('1'), ids('2')], [[], [], ['ambiguous-locator:suppliers-001']]);
});

test('the snapshot is read through the packet reference, only as a regular file under work/evidence/', () => {
  const { ws, collect } = debtFixture();
  const error = "waiting for getByRole('button', { name: 'Save supplier' })";
  const count = (snapshotRef: unknown): number => collect({ error, snapshot: '- main', snapshotRef }).length;
  fs.writeFileSync(path.join(ws, 'work/evidence/other.aria-snapshot.md'), '- button');
  fs.writeFileSync(path.join(ws, 'work/outside.md'), '- button');
  const host = path.join(tmpDir('locator-host-'), 'host.md');
  fs.writeFileSync(host, '- button');
  fs.symlinkSync(host, path.join(ws, 'work/evidence/link.md'));
  assert.equal(count('work/evidence/other.aria-snapshot.md'), 1, 'the referenced file, not a guessed name');
  assert.deepEqual(collect({ error, snapshotRef: 'work/evidence/other.aria-snapshot.md' })[0].evidence_refs, ['work/evidence/suppliers-001.json', 'work/evidence/other.aria-snapshot.md']);
  for (const ref of ['work/evidence/../outside.md', 'work/outside.md', 'work/evidence/link.md', host, 'work\\evidence\\other.aria-snapshot.md', 7, null, undefined]) {
    assert.equal(count(ref), 0, String(ref));
  }
});

test('a test id request becomes debt only with evidence of this run', () => {
  const { ws, collect } = debtFixture();
  const request = (evidence: string, extra: Partial<TestabilityOutput['decisions'][number]> = {}): TestabilityOutput => {
    const judged = decision('testid-request');
    Object.assign(judged.decisions[0], { page_text_evidence: evidence }, extra);
    return judged;
  };
  const evidenceFile = path.join(ws, 'work/missing-testids-evidence.json');
  const capture = (text: string, id = 'save-supplier'): void => fs.writeFileSync(evidenceFile, JSON.stringify({ missing: [{ test_id: id, cases: ['suppliers-001'] }], page_text: { [id]: text } }));
  const refs = (testability: TestabilityOutput, over: Partial<ExecutionFacts> = {}, snapshot?: string): string[][] =>
    collect({ testability, over, ...(snapshot === undefined ? {} : { snapshot }) }).map((i) => i.evidence_refs);
  const grounded = [['work/missing-testids-evidence.json']];

  assert.deepEqual(refs(request('Add supplier')), [], 'no captured page at all');
  capture('== route /suppliers\npage: /suppliers\n\n== visible text\nSuppliers\nAdd supplier');
  for (const evidence of ['Add supplier', 'the page shows "Add supplier" next to the list', 'The heading Suppliers and a button']) assert.deepEqual(refs(request(evidence)), grounded, evidence);
  assert.deepEqual(refs(request('A dialog with "Bank details"')), [], 'words the page does not have');
  assert.deepEqual(refs(request('visible text')), [], 'the collector\'s own words are not the page');
  assert.deepEqual(refs(request('Add supplier'), { missingIds: [] }), [], 'the design no longer names the id');
  capture('Suppliers\nAdd supplier', 'another-id');
  assert.deepEqual(refs(request('Add supplier')), [], 'evidence for another id');
  for (const empty of ['no route known', '== route /suppliers\npage-text unavailable: Add supplier timed out']) {
    capture(empty);
    assert.deepEqual(refs(request('Add supplier')), [], empty);
  }

  // Settled after the flow: the snapshot of the case's current execution.
  const snapshotRef = 'work/evidence/suppliers-001.aria-snapshot.md';
  const postFlow = (execution: string, ref = snapshotRef): TestabilityOutput => request('the form has "Save supplier"', { stage: 'post-flow', execution_id: execution, post_flow_snapshot_ref: ref });
  assert.deepEqual(refs(postFlow('exec-2'), {}, '- button "Save supplier"'), [[snapshotRef]]);
  assert.deepEqual(refs(postFlow('exec-1'), {}, '- button "Save supplier"'), [], 'settled on an older execution');
  assert.deepEqual(refs(postFlow('exec-2'), {}, '- button "Cancel"'), [], 'not on the captured page');
  assert.deepEqual(refs(postFlow('exec-2', 'work/evidence/suppliers-009.aria-snapshot.md'), {}, '- button "Save supplier"'), [], 'the snapshot of another case');

  // Every user of the id passed in this execution: that is the evidence, not the judge's words.
  const [proof] = collect({ testability: request('nothing captured says this'), over: { caseOutcomes: { 'suppliers-001': 'passed' } } });
  assert.match(proof.evidence, /^Execution exec-2 passed suppliers-001 with semantic locators/);
});

test('debt texts are one redacted line without invisible characters, when written and when read back', () => {
  const { ws, collect } = debtFixture();
  const smuggled = `Add${String.fromCodePoint(0xe0041)} supplier\u202E\u200B\u180E\uFFF9`;
  const secret = 'password=hunter2hunter2';
  const testability = decision('testid-request');
  Object.assign(testability.decisions[0], { screen: `Suppliers\n${secret}`, route: `/suppliers\u202E?token=abcdef`, page_text_evidence: `${smuggled} pass\u200Bword=hunter2hunter2 \u001b[31mred\u001b[0m ${'x'.repeat(400)}` });
  fs.writeFileSync(path.join(ws, 'work/missing-testids-evidence.json'), JSON.stringify({ missing: [{ test_id: 'save-supplier' }], page_text: { 'save-supplier': smuggled } }));
  const targets = [{ role: 'button', name: 'Save supplier' }];
  const items = collect({ testability, targets, error: "waiting for getByRole('button', { name: 'Save supplier' })", snapshot: `- button [title=${secret}]` });
  assert.deepEqual(items.map((i) => i.kind), ['testid-request', 'unnamed-control']);
  const unsafe = new RegExp(UNSAFE_TEXT_RE.source, 'u');
  for (const item of items) {
    const texts = [item.id, item.evidence, item.suggestion, item.test_id ?? '', item.screen ?? '', item.route ?? '', ...item.case_ids, ...item.evidence_refs];
    for (const text of texts) {
      assert.doesNotMatch(text, unsafe, JSON.stringify(text));
      assert.doesNotMatch(text, /hunter2|abcdef|\[31m/, text);
    }
    assert.ok(item.evidence.length <= 300);
  }
  assert.match(items[0].evidence, /^Add supplier password=\[REDACTED:key-value\] red x+\.\.\.$/);
  assert.equal(items[0].route, '/suppliers?token=[REDACTED:key-value]');

  // The file is in an agent-writable folder: a planted row is cleaned or left out.
  const good = items[1];
  const planted = [
    { ...good, evidence: `${secret}\u202E` }, { ...good, kind: 'blocker' }, { ...good, evidence_refs: 'x' }, { ...good, route: 7 }, { ...good, case_ids: [1] }, null, 'x',
  ];
  fs.writeFileSync(path.join(ws, TESTABILITY_DEBT_FILE), JSON.stringify({ schema_version: 1, execution_id: 'exec-2', blocking: false, items: planted }));
  assert.deepEqual(readTestabilityDebt(ws, 'exec-2').map((i) => i.evidence), ['password=[REDACTED:key-value]']);
  assert.deepEqual(readTestabilityDebt(ws, 'exec-3'), []);
});

test('the debt file is written atomically and never through or over a planted link', async () => {
  const root = tmpDir('locator-atomic-');
  fs.mkdirSync(path.join(root, 'work'));
  const rel = TESTABILITY_DEBT_FILE;
  writeRegularFileAtomic(root, rel, 'one');
  const inode = fs.statSync(path.join(root, rel)).ino;
  writeRegularFileAtomic(root, rel, 'two');
  assert.equal(fs.readFileSync(path.join(root, rel), 'utf8'), 'two');
  assert.notEqual(fs.statSync(path.join(root, rel)).ino, inode, 'a new file replaced the old one');
  assert.deepEqual(fs.readdirSync(path.join(root, 'work')), ['testability-debt.json'], 'no temporary file is left');
  unlinkRegularFile(root, rel);
  unlinkRegularFile(root, rel);
  assert.deepEqual(fs.readdirSync(path.join(root, 'work')), []);

  const host = tmpDir('locator-host-');
  const hostFile = path.join(host, 'testability-debt.json');
  fs.writeFileSync(hostFile, 'host');
  fs.symlinkSync(hostFile, path.join(root, rel));
  assert.throws(() => writeRegularFileAtomic(root, rel, 'x'), /not a regular file/);
  assert.throws(() => unlinkRegularFile(root, rel), /symlink/);
  assert.equal(fs.lstatSync(path.join(root, rel)).isSymbolicLink(), true, 'the planted link stays as evidence');
  fs.rmSync(path.join(root, 'work'), { recursive: true });
  fs.symlinkSync(host, path.join(root, 'work'));
  assert.throws(() => writeRegularFileAtomic(root, rel, 'x'), /unsafe output directory/);
  assert.throws(() => unlinkRegularFile(root, rel), /symlink/);
  for (const bad of ['../x', '/x', '']) {
    assert.throws(() => writeRegularFileAtomic(root, bad, 'x'), /unsafe/);
    assert.throws(() => unlinkRegularFile(root, bad), /unsafe/);
  }
  assert.equal(fs.readFileSync(hostFile, 'utf8'), 'host');

  // The engine stops the run on such a link instead of following or removing it.
  const run = await runScenario({
    engine: {
      suiteExecutor: async (dir) => {
        fs.symlinkSync(hostFile, path.join(dir, rel));
        return [{ caseId: 'suppliers-001', ok: true }];
      },
    },
  });
  assert.equal(run.outcome.status, 'failed');
  assert.match(run.outcome.message ?? '', /testability-debt\.json: a symlink in the path is refused/);
  assert.equal(fs.readFileSync(hostFile, 'utf8'), 'host');
});

// ---------------------------------------------------------------- repair stays fail-closed

function repairFixture(locators: TargetProfileLocators, line: string, stepTargets?: unknown): { ws: string; spec: string; ctx: RepairCtx } {
  const { ws, profile } = newWorkspace(locators);
  const spec = supplierSpec(line);
  fs.writeFileSync(path.join(ws, SPEC_REL), spec);
  const caseDef = supplierCase({ stepTestIds: ['save-supplier'], ...(stepTargets === undefined ? {} : { stepTargets }) });
  return {
    ws, spec,
    ctx: {
      workspaceDir: ws, triage: ambiguousTriage(), caseTestIds: ['save-supplier'], appTestIds: { static: [], dynamic: [] },
      caseText: caseDesignText(caseDef), expectedSpecFile: SPEC_REL, watch: { tickets: [], chat: [] }, profile,
      missingTestIds: [{ test_id: 'save-supplier', cases: ['suppliers-001'] }],
    },
  };
}

function repairErrors(locators: TargetProfileLocators, before: string, after: string, locatorAfter?: string, stepTargets?: unknown): string[] {
  const { spec, ctx } = repairFixture(locators, before, stepTargets);
  const p = proposal({ line: 9, before, after, ...(locatorAfter === undefined ? {} : { locatorAfter }) });
  return checkRepairProposal(p, spec, applyToText(spec, p.edits), ctx);
}

test('semantic-first repairs may leave a missing test id behind, but not the policy, the design or the hierarchy', () => {
  const byId = "  await page.getByTestId('save-supplier').click();";
  const role = "getByRole('button', { name: 'Save supplier' })";
  assert.deepEqual(repairErrors(NONE, byId, SAVE_LINE, role), []);
  assert.deepEqual(repairErrors(NONE, "  await page.getByText('Save supplier').click();", SAVE_LINE, role), [], 'text to role with the same name');
  assert.deepEqual(repairErrors(NONE, SAVE_LINE, "  await page.getByRole('button', { name: /save supplier/i }).click();"), []);
  assert.deepEqual(repairErrors(NONE, "  await page.getByText('Find').fill('Acme');", "  await page.getByPlaceholder('Search').fill('Acme');", "getByPlaceholder('Search')"), []);

  const refused: Array<[string, string, RegExp]> = [
    [SAVE_LINE, "  await page.getByText('Save supplier').click();", /weaker locator \(getByRole > getByLabel > getByPlaceholder > getByText\)/],
    [AMBIGUOUS, "  await page.getByRole('button', { name: 'Save' }).first().click();", /\.first\(\) picks an element by position/],
    [AMBIGUOUS, "  await page.getByRole('button', { name: 'Save' }).nth(0).click();", /\.nth\(\) is forbidden/],
    [AMBIGUOUS, "  await page.locator('#save').click();", /introduces a CSS\/XPath locator/],
    ["  await page.getByTestId('x').click();", "  await page.getByTestId('save-supplier').click();", /test id "save-supplier" is not allowed by the target profile/],
    [SAVE_LINE, "  await page.getByRole('button', { name: 'Create' }).click();", /the app changed \(accessible name "Save supplier" -> "Create"\)/],
    ["  await page.getByText('Save supplier').click();", "  await page.getByRole('button', { name: 'Create' }).click();", /the app changed \(accessible name "Save supplier" -> "Create"\)/],
    ["  await page.getByRole('button', { name: /save supplier/i }).click();", "  await page.getByRole('button', { name: 'Create' }).click();", /the app changed/],
  ];
  for (const [before, after, message] of refused) {
    const errors = repairErrors(NONE, before, after);
    assert.ok(errors.some((e) => message.test(e)), `${after}\n${errors.join('\n')}`);
  }

  // Completing a partly written designed name is a script fix, unless the part is a designed name of its own.
  assert.deepEqual(repairErrors(NONE, AMBIGUOUS, SAVE_LINE), []);
  const twoNames = [{ role: 'button', name: 'Save' }, { role: 'button', name: 'Save supplier' }];
  assert.ok(repairErrors(NONE, AMBIGUOUS, SAVE_LINE, undefined, twoNames).some((e) => /the app changed \(accessible name "Save" -> "Save supplier"\)/.test(e)));
  assert.ok(repairErrors(NONE, AMBIGUOUS, "  await page.getByRole('button', { name: 'Save changes' }).click();").some((e) => /the app changed/.test(e)), 'the new name is not designed');

  assert.ok(repairErrors(NONE, byId, SAVE_LINE, "getByTestId('save-supplier')").some((e) => /is not one of the profile's locators/.test(e)));
});

const click = (locator: string): string => `  await page.${locator}.click();`;

test('a /regex/ name equals a written name only when it stands for exactly that text', () => {
  const literal: Array<[string, string | null]> = [
    ['Save supplier', 'Save supplier'], ['^Save supplier$', 'Save supplier'], ['Save \\(draft\\)', 'Save (draft)'], ['Price \\$', 'Price $'], ['a\\\\$', 'a\\'],
    ['Save|Cancel', null], ['Save.*', null], ['Save.+', null], ['Saves?', null], ['Save [a-z]', null], ['(Save)', null], ['Save\\s+supplier', null],
    ['Sav\\w', null], ['Save{2}', null], ['a^b', null], ['a$b', null], ['Save\\', null],
  ];
  for (const [source, expected] of literal) assert.equal(literalPatternText(source), expected, source);

  const role = (name: string): string => click(`getByRole('button', { name: ${name} })`);
  for (const pattern of ['/save supplier/i', '/^Save supplier$/', '/Save supplier/']) {
    assert.deepEqual(repairErrors(NONE, SAVE_LINE, role(pattern)), [], pattern);
    assert.deepEqual(repairErrors(NONE, role(pattern), SAVE_LINE), [], `${pattern} written out`);
  }
  for (const pattern of ['/save/i', '/Save supplier|Cancel/i', '/Save supplier.*/', '/.*/', '/Save supplie[r]/', '/Save\\s+supplier/', '/save supplier/', '/supplier/i', '/Save supplier now/']) {
    assert.ok(repairErrors(NONE, SAVE_LINE, role(pattern)).some((e) => /the app changed \(accessible name "Save supplier" -> /.test(e)), pattern);
  }
  // A pattern that can match several texts may cover a designed name, so dropping it is never silent.
  assert.ok(repairErrors(NONE, role('/save supplier|cancel/i'), role("'Create'")).some((e) => /the app changed/.test(e)));
});

test('a repair never turns one ARIA role into another, even with the same or a completed name', () => {
  const role = (name: string, text: string): string => click(`getByRole('${name}', { name: '${text}' })`);
  for (const [before, after, change] of [
    [role('button', 'Save supplier'), role('link', 'Save supplier'), 'button" -> "link'],
    [role('button', 'Save'), role('link', 'Save supplier'), 'button" -> "link'],
    [role('button', 'Save'), role('heading', 'Save supplier'), 'button" -> "heading'],
    [click("getByRole('button')"), click("getByRole('link')"), 'button" -> "link'],
    // The name is in neither design nor app facts: the role still counts.
    [role('button', 'Zzz'), role('link', 'Zzz'), 'button" -> "link'],
  ] as const) {
    assert.ok(repairErrors(NONE, before, after).some((e) => e.includes(`the app changed (`) && e.includes(`role "${change}"`)), `${before} ${after}: ${repairErrors(NONE, before, after).join('\n')}`);
  }
  // Two names that trade roles are two role changes, although the set of roles is the same.
  const pair = (a: string, b: string): string => `  await page.getByRole('${a}', { name: 'Save supplier' }).or(page.getByRole('${b}', { name: 'Acme' })).click();`;
  assert.ok(repairErrors(NONE, pair('button', 'link'), pair('link', 'button')).some((e) => /role "button" -> "link"/.test(e)));
  // Text, label and placeholder locators may gain a role.
  for (const method of ['getByText', 'getByLabel', 'getByPlaceholder', 'getByAltText', 'getByTitle']) {
    assert.deepEqual(repairErrors(NONE, click(`${method}('Save supplier')`), SAVE_LINE), [], method);
    assert.deepEqual(repairErrors(NONE, click(`${method}('Save')`), SAVE_LINE), [], `${method}, completed`);
  }
});

test('an announced product change may explain a role change, and nothing else may', () => {
  const after = click("getByRole('link', { name: 'Save supplier' })");
  const { spec, ctx } = repairFixture(NONE, SAVE_LINE);
  const watch = { tickets: [{ key: 'SUP-1', group: 'touches-existing', summary: 'Save supplier becomes a link', next_step: 'n' }], chat: [] };
  const check = (provenance: RepairProposal['provenance']): string[] => {
    const p = proposal({ line: 9, before: SAVE_LINE, after }, { provenance });
    return checkRepairProposal(p, spec, applyToText(spec, p.edits), { ...ctx, watch });
  };
  assert.deepEqual(check({ type: 'product-change', watch_refs: ['SUP-1'] }), []);
  assert.ok(check({ type: 'test-defect' }).some((e) => /the app changed/.test(e)));
  assert.ok(check({ type: 'product-change', watch_refs: ['SUP-9'] }).some((e) => /the app changed/.test(e)));
});

test('a partly written name is completed only by whole words of a designed name', () => {
  const targets = (name: string): unknown => [{ role: 'button', name }];
  const role = (name: string): string => click(`getByRole('button', { name: '${name}' })`);
  const cases: Array<[string, string, boolean]> = [
    ['Save', 'Save supplier', true],
    ['supplier', 'Save supplier', true],
    ['Save', 'Unsaved changes', false],
    ['Save', 'Saved suppliers', false],
    ['a', 'Add a supplier', false],
    ['Kaydet', 'Kaydetme seçenekleri', false],
    ['Seç', 'Seçenekleri aç', false],
    ['Seç', 'Seç ve kaydet', true],
  ];
  for (const [part, full, ok] of cases) {
    const errors = repairErrors(NONE, role(part), role(full), undefined, targets(full));
    assert.equal(errors.length === 0, ok, `${part} -> ${full}: ${errors.join('\n')}`);
    if (!ok) assert.ok(errors.some((e) => /the app changed/.test(e)));
  }
});

test('no locator disappears without an allowed replacement, and none is hidden from the check', () => {
  const gone = "  await page.waitForLoadState('networkidle');";
  const missing = /removes \d+ locator\(s\)|moves from .* a weaker locator/;
  for (const locator of [
    "getByTestId('save-supplier')", "getByTestId('never-designed')", "getByRole('button')", "getByLabel('x')", "getByPlaceholder('x')", "getByText('x')",
    "getByAltText('x')", "getByTitle('x')", "locator('#save')", "frameLocator('#pay')",
  ]) {
    for (const locators of [NONE, ALLOWLIST]) {
      assert.ok(repairErrors(locators, click(locator), gone).some((e) => missing.test(e)), `${locator} -> no locator`);
      assert.ok(repairErrors(locators, click(locator), `  // ${click(locator).trim()}`).some((e) => missing.test(e)), `${locator} -> a comment`);
    }
  }
  assert.ok(repairErrors(NONE, "  await page.click('#save');", gone).some((e) => missing.test(e)));
  // Two locators in, one out.
  const two = "  await page.getByTestId('supplier-form').getByTestId('save-supplier').click();";
  assert.ok(repairErrors(NONE, two, SAVE_LINE).some((e) => /removes 2 locator\(s\) \(getByTestId\/getByTestId\) but adds 1 allowed one/.test(e)));
  // A CSS scope in front of a semantic locator is not a target of its own.
  assert.deepEqual(repairErrors(NONE, "  await page.locator('main').getByRole('button', { name: 'Save' }).click();", SAVE_LINE), []);
  // An allowed test id is the last resort, so it never replaces a semantic locator.
  assert.ok(repairErrors(ALLOWLIST, click("getByText('x')"), click("getByTestId('suppliers-view')")).some((e) => /weaker locator \(getByRole > getByLabel > getByPlaceholder > getByText > getByTestId\)/.test(e)));
  assert.ok(repairErrors(ALLOWLIST, click("getByAltText('x')"), click("getByTestId('suppliers-view')")).some((e) => missing.test(e)));
  assert.deepEqual(repairErrors(ALLOWLIST, click("getByTestId('old-id')"), click("getByTestId('suppliers-view')")), []);
  for (const method of ['getByAltText', 'getByTitle']) {
    assert.ok(repairErrors(NONE, click("getByText('x')"), click(`${method}('x')`)).some((e) => e.includes(`${method} is not a locator a repair may write`)));
  }
});

test('the locator check reads calls written over several lines and names kept in constants', () => {
  const { ctx } = repairFixture(NONE, SAVE_LINE);
  const errorsFor = (line: string, edit: { start: number; end: number; before: string; after: string }): string[] => {
    const spec = supplierSpec(line);
    const p = proposal({ line: 9, before: '', after: '' }, { edits: [{ line_start: edit.start, line_end: edit.end, before: edit.before, after: edit.after }] });
    return checkRepairProposal(p, spec, applyToText(spec, p.edits), ctx);
  };
  const multi = "  await page.getByRole(\n    'button',\n    { name: 'Save supplier' },\n  ).click();";
  assert.ok(errorsFor(multi, { start: 10, end: 10, before: "    'button',", after: "    'link'," }).some((e) => /role "button" -> "link"/.test(e)));
  assert.ok(errorsFor(multi, { start: 11, end: 11, before: "    { name: 'Save supplier' },", after: "    { name: 'Create' }," }).some((e) => /accessible name "Save supplier" -> "Create"/.test(e)));
  const named = "  const label = 'Save supplier';\n  await page.getByRole('button', { name: label }).click();";
  assert.ok(errorsFor(named, { start: 9, end: 9, before: "  const label = 'Save supplier';", after: "  const label = 'Create';" })
    .some((e) => /accessible name "Save supplier" -> "Create"/.test(e)));
  assert.deepEqual(errorsFor(named, { start: 9, end: 9, before: "  const label = 'Save supplier';", after: "  const label = 'Save ' + 'supplier';" }), []);
  // A comment opened on an edited line swallows the locators below it.
  const swallowed = `  const ready = 1;\n${SAVE_LINE}\n  /* end */`;
  assert.ok(errorsFor(swallowed, { start: 9, end: 9, before: '  const ready = 1;', after: '  const ready = 1; /*' })
    .some((e) => /the lines outside the edits: (?:moves|removes)/.test(e)));
});

test('a repair packet with very many designed UI targets is trimmed to its cap instead of failing', () => {
  const { ws } = repairFixture(NONE, AMBIGUOUS);
  const caseDef = supplierCase();
  const many = Array.from({ length: 50 }, (_, i) => ({ role: 'button', name: `${`Unrelated control ${i} `.padEnd(190, 'x')}`, route: `/${'r'.repeat(190)}` }));
  caseDef.steps = [
    ...Array.from({ length: 12 }, (_, i) => ({ ...caseDef.steps[0], ui_targets: many.map((t) => ({ ...t, name: `${i}-${t.name}` })) })),
    caseDef.steps[1],
  ];
  const packets = buildRepairPackets(ws, ambiguousTriage(), { executionId: 'exec-1', cases: [caseDef], areaCases: [supplierArea(caseDef)] });
  const file = path.join(ws, packets.suppliers[0]);
  assert.ok(fs.statSync(file).size <= DEFAULT_REPAIR_PACKET_MAX_BYTES);
  const packet = readJson<{ design_ui_targets: Array<{ name?: string }>; packet_cap: { final_bytes: number; truncated_fields: string[] } }>(file);
  assert.ok(packet.packet_cap.final_bytes <= DEFAULT_REPAIR_PACKET_MAX_BYTES);
  assert.ok(packet.packet_cap.truncated_fields.includes('design_ui_targets'));
  assert.ok(!packet.packet_cap.truncated_fields.includes('numbered_spec'), 'the spec text is the last thing to go');
  assert.ok(packet.design_ui_targets.length > 0 && packet.design_ui_targets.length < 600);
  assert.ok(packet.design_ui_targets.some((t) => t.name === 'Save supplier'), 'a target the failing locator names is kept');

  // A small case keeps every distinct target, and a repeated one once.
  const small = supplierCase({ caseTargets: supplierCase().steps[1].ui_targets });
  const [rel] = buildRepairPackets(ws, ambiguousTriage(), { executionId: 'exec-1', cases: [small], areaCases: [supplierArea(small)] }).suppliers;
  assert.deepEqual(readJson<{ design_ui_targets: unknown }>(path.join(ws, rel)).design_ui_targets, supplierCase().steps[1].ui_targets);
});

test('testid-only repairs keep every old stop', () => {
  const byId = "  await page.getByTestId('save-supplier').click();";
  const errors = repairErrors(TESTID_ONLY, byId, SAVE_LINE);
  for (const message of [
    /case is blocked by missing test id "save-supplier"; route to testability-judge/,
    /a weaker locator \(getByTestId > getByRole > getByLabel > getByText\)/,
    /drops the design test id "save-supplier"; this is a testability request/,
  ]) assert.ok(errors.some((e) => message.test(e)), `${message}\n${errors.join('\n')}`);
  assert.ok(repairErrors(TESTID_ONLY, AMBIGUOUS, SAVE_LINE, "getByPlaceholder('Save')").some((e) => /is not a test id or role locator/.test(e)));
});

test('a semantic-first repair still needs untouched orchestrator fields, a passing trial, the kill-guard and the owner', async () => {
  const { ws, spec, ctx } = repairFixture(NONE, AMBIGUOUS);
  const good = proposal({ line: 9, before: AMBIGUOUS, after: SAVE_LINE });
  const forged = structuredClone(good);
  forged.edits[0].before_sha256 = 'a'.repeat(64);
  assert.ok(checkRepairProposal(forged, spec, applyToText(spec, good.edits), ctx).some((e) => /orchestrator fields \(before_sha256\)/.test(e)));
  const moved = proposal({ line: 8, before: AMBIGUOUS, after: SAVE_LINE });
  assert.ok(checkRepairProposal(moved, spec, spec, ctx).some((e) => /'before' is not the text of lines 8-8/.test(e)));

  const trial = async () => ({ ok: true, run_ref: 'trial-1' });
  const waiting = await evaluateRepairProposal(ws, good, ctx, { trialRunner: trial });
  assert.equal(waiting.decision, 'waiting-for-owner', (waiting.rejection_reasons ?? []).join('\n'));
  assert.equal(waiting.edits[0].before_sha256, crypto.createHash('sha256').update(AMBIGUOUS).digest('hex'));
  const failed = await evaluateRepairProposal(ws, good, ctx, { trialRunner: async () => ({ ok: false, run_ref: 'trial-2', error: 'still red' }) });
  assert.equal(failed.decision, 'stopped-by-checks');

  fs.mkdirSync(path.join(ws, 'work/eval'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'work/eval/kill-matrix.json'), JSON.stringify({ rows: [{ bug_id: 'bug-1', surface: 'web', killed_by: ['suppliers-001'] }] }));
  const lost = await evaluateRepairProposal(ws, good, ctx, { trialRunner: trial, killGuard: async () => false });
  assert.equal(lost.decision, 'stopped-by-checks');
  assert.equal(lost.verification?.kill_guard.status, 'lost-kill');
});

test('validate_output gives the repair proposer the same policy answer as the engine', async () => {
  const locatorAfter = "getByPlaceholder('Search')";
  const before = "  await page.getByText('Find').fill('Acme');";
  for (const [locators, ok] of [[NONE, true], [TESTID_ONLY, false]] as const) {
    const { ws, ctx } = repairFixture(locators, before);
    const out = 'work/repair-proposals/suppliers.json';
    fs.mkdirSync(path.join(ws, 'work/repair-proposals'), { recursive: true });
    fs.writeFileSync(path.join(ws, out), JSON.stringify({
      schema_version: 1, run_id: 'r', area: 'suppliers',
      patches: [proposal({ line: 9, before, after: "  await page.getByPlaceholder('Search').fill('Acme');", locatorAfter })],
    }));
    const result = await runValidateOutput({
      jobId: 'repair-proposer:suppliers', role: 'repair-proposer', area: 'suppliers', workspaceDir: ws, outputPath: out, allowedTools: ['validate_output'],
      gateContext: {
        triage: ctx.triage, allowed_cases: ['suppliers-001'], cases: { 'suppliers-001': { spec_file: SPEC_REL, items: [], test_ids: [], text: ctx.caseText } },
        missing_test_ids: [], app_test_ids: ctx.appTestIds, watch: ctx.watch, profile: ctx.profile,
      },
    });
    assert.equal(result.ok, ok, result.errors.join('\n'));
    if (!ok) assert.ok(result.errors.some((e) => /locator_after is invalid/.test(e)), result.errors.join('\n'));
  }
});

test('validateBySchema passes the locators of a policy on to the repair proposals', () => {
  const output = (locatorAfter: string): unknown => ({ schema_version: 1, run_id: 'r', area: 'suppliers', patches: [proposal({ line: 9, before: 'a', after: 'b', locatorAfter })] });
  const { repairLocators } = locatorPolicy(profileWith(NONE));
  assert.equal(validateBySchema('repair-proposals', output("getByTestId('x')")).ok, true, 'by default every supported locator call');
  assert.equal(validateBySchema('repair-proposals', output("getByPlaceholder('x')")).ok, true);
  assert.equal(validateBySchema('repair-proposals', output("getByTestId('x')"), { locatorMethods: repairLocators }).ok, false);
  assert.equal(validateBySchema('repair-proposals', output("getByPlaceholder('x')"), { locatorMethods: repairLocators }).ok, true);
});

// ---------------------------------------------------------------- exit code, reports and bundle

test('a well-formed pending test id request blocks no exit code under semantic-first, and every one does under testid-only', async () => {
  const request = decision('testid-request').decisions[0];
  const pend = (controlDir: string, id: string, kind: 'testid-request' | 'bug', payload: unknown): void => {
    upsertDecision(controlDir, { id, stage: 'findings', kind, title: id, payload });
  };
  const waiting = (outcome: EngineOutcome, failing: string[] = []): EngineOutcome => ({
    ...outcome, status: 'awaiting_decision', stage: 'awaiting_findings_decision',
    state: { ...outcome.state, executionSummary: { ...outcome.state.executionSummary!, failed: failing.length, failingCases: failing, caseOutcomes: { 'suppliers-001': failing.length > 0 ? 'failed' : 'passed' } } },
  });
  const answers = (ws: string, outcome: EngineOutcome) => ([
    { policy: 'all' }, { policy: 'smoke-only' }, { policy: 'smoke-only', hardGate: true },
  ] as const).map((opts) => {
    const inspection = inspectPendingDecisions(ws, opts);
    const exit = resolvePipelineExitCode(outcome, { workspaceDir: ws, ...opts });
    assert.deepEqual([...inspection.blockingItems.map((i) => i.id)].sort(), [...exit.blockingDecisions].sort(), 'both answers agree');
    return [exit.code, exit.blockingDecisions, exit.nonBlockingDecisions, inspection.intact];
  });

  const semantic = await runScenario({ locators: ALLOWLIST });
  pend(semantic.controlDir, 'dec-debt', 'testid-request', request);
  assert.deepEqual(answers(semantic.ws, waiting(semantic.outcome)), Array(3).fill([0, [], ['dec-debt'], true]));
  assert.deepEqual(answers(semantic.ws, waiting(semantic.outcome, ['suppliers-001'])), Array(3).fill([1, [], ['dec-debt'], true]), 'debt never excuses a failing test');
  assert.deepEqual(publishable(semantic.ws), [SPEC_REL], 'publication gives the same answer');
  pend(semantic.controlDir, 'dec-bug', 'bug', { failing_cases: ['suppliers-009'], violated_sources: [] });
  assert.deepEqual(answers(semantic.ws, waiting(semantic.outcome)).map((a) => a.slice(0, 3)), Array(3).fill([2, ['dec-bug'], ['dec-debt']]), 'only the real question blocks');

  for (const blocks_cases of [[], 'suppliers-001', ['suppliers-001', ''], undefined]) {
    const malformed = await runScenario({ locators: ALLOWLIST });
    pend(malformed.controlDir, 'dec-malformed', 'testid-request', { ...request, blocks_cases });
    assert.deepEqual(answers(malformed.ws, waiting(malformed.outcome)).map((a) => a.slice(0, 2)), Array(3).fill([2, ['dec-malformed']]), JSON.stringify(blocks_cases));
  }

  const old = await runScenario({ locators: TESTID_ONLY });
  pend(old.controlDir, 'dec-request', 'testid-request', request);
  assert.deepEqual(answers(old.ws, waiting(old.outcome))[0], [2, ['dec-request'], [], true]);

  // Without a readable profile nothing is known to be semantic-first.
  const corrupt = await runScenario({ locators: ALLOWLIST });
  pend(corrupt.controlDir, 'dec-request', 'testid-request', request);
  fs.writeFileSync(path.join(corrupt.controlDir, 'profile.json'), '{');
  assert.equal(storedLocatorPolicy(corrupt.controlDir).strategy, 'testid-only');
  assert.deepEqual(answers(corrupt.ws, waiting(corrupt.outcome))[0].slice(0, 2), [2, ['dec-request']]);
});

test('the PRD analysis and the bundle call semantic-first test id requests suggestions, not blockers', async () => {
  const caseDef = supplierCase({ stepTestIds: ['save-supplier'], caseTargets: [{ role: 'dialog', name: 'Add supplier' }, { role: 'main' }] });
  const semantic = await runScenario({ locators: ALLOWLIST, caseDef, testability: decision('testid-request') });
  const analysis = buildPrdAnalysis(semantic.ws);
  assert.deepEqual(analysis.testability, { decisions: 1, testid_requests: 0, missing_feature_bugs: 0, blocked_cases: 0, testability_debt: 1 });
  assert.match(renderPrdAnalysisMarkdown(analysis), /\| Testability debt \(not blocking\) \| 1 \|/);
  assert.equal(debtOf(semantic.ws)!.items.length, 1, 'the same number as the debt file');

  const old = await runScenario({ locators: TESTID_ONLY, caseDef, testability: decision('testid-request') });
  const oldAnalysis = buildPrdAnalysis(old.ws);
  assert.deepEqual(oldAnalysis.testability, { decisions: 1, testid_requests: 1, missing_feature_bugs: 0, blocked_cases: 1 });
  assert.doesNotMatch(renderPrdAnalysisMarkdown(oldAnalysis), /Testability debt/);

  const judged = decision('testid-request');
  const [semanticMd, oldMd] = [renderTestIdsMd(judged, locatorPolicy(profileWith(ALLOWLIST))), renderTestIdsMd(judged)];
  assert.match(semanticMd, /# Suggested test IDs \(not blocking\)[\s\S]*Used by case\(s\)/);
  assert.doesNotMatch(semanticMd, /Blocks case/);
  assert.match(oldMd, /^# Missing test IDs\n\n\| Element \/ testID \| Screen \| Blocks case\(s\) \| Reason \|/);

  const cases = renderAreaCasesMd(supplierArea(caseDef));
  assert.match(cases, /\ngroup: suppliers-01\nui: \[ui: dialog "Add supplier"\] \[ui: main\]\n/);
  assert.match(cases, /\[ui: save-supplier\]/);
  assert.match(cases, /\[ui: textbox "Supplier name"\] \[ui: button "Save supplier"\]/);
  assert.doesNotMatch(renderAreaCasesMd(supplierArea(supplierCase())), /\nui: /, 'no line without shared targets');
  assert.match(testabilityDebtLines({ count: 1, items: debtOf(semantic.ws)!.items }).join('\n'), /\| testid-request \| suppliers-001 \| Add supplier \| Optional: add data-testid="save-supplier"/);
});

test('the exported bundle follows the stored profile: debt under semantic-first, blockers without it', () => {
  // The bundle layout needs a bench scenario, so the profile is stored in a bench workspace.
  const root = tmpDir('locator-bundle-');
  const ws = path.join(root, 'ws');
  initWorkspace('baseline-clean', ws);
  const controlDir = controlDirFor(ws);
  const write = (rel: string, value: unknown): void => {
    fs.mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true });
    fs.writeFileSync(path.join(ws, rel), JSON.stringify(value));
  };
  write('work/testability.json', decision('testid-request'));
  write(TESTABILITY_DEBT_FILE, {
    schema_version: 1, execution_id: 'exec-2', blocking: false,
    items: [{ id: 'testid-request:save-supplier', kind: 'testid-request', case_ids: ['suppliers-001'], evidence: 'Add | supplier', evidence_refs: [], suggestion: 'Optional' }],
  });
  const state = loadRunState(controlDir);
  state.executionSummary = { executionId: 'exec-2', total: 1, passed: 1, failed: 0, failingCases: [], caseOutcomes: { 'suppliers-001': 'passed' } } as unknown as typeof state.executionSummary;
  saveRunState(controlDir, state);
  const exported = (name: string): (file: string) => string | null => {
    const out = path.join(root, name);
    exportBundle(ws, out);
    return (file) => (fs.existsSync(path.join(out, file)) ? fs.readFileSync(path.join(out, file), 'utf8') : null);
  };

  const plain = exported('plain');
  assert.match(plain('testid-requests.md')!, /^# Missing test IDs\n\n\| Element \/ testID \| Screen \| Blocks case\(s\)/);
  assert.equal(plain('testability-debt.md'), null);
  assert.doesNotMatch(plain('prd-analysis.md')!, /Testability debt/);

  fs.writeFileSync(path.join(controlDir, 'profile.json'), JSON.stringify(fixtureRaw(NONE)));
  const semantic = exported('semantic');
  assert.match(semantic('testid-requests.md')!, /not blocking[\s\S]*Used by case\(s\)/);
  assert.match(semantic('testability-debt.md')!, /^# Testability debt \(not blocking\)\n\n1 suggestion\(s\)[\s\S]*\| testid-request \| suppliers-001 \| Add \\\| supplier \| Optional \|/);
  assert.match(semantic('run-report.md')!, /## Testability debt \(not blocking\)/);
  assert.match(semantic('prd-analysis.md')!, /\| Testability debt \(not blocking\) \| 1 \|/);
});

// ---------------------------------------------------------------- publication

test('only a well-formed test id request stops blocking publication, and only under semantic-first', async () => {
  const request = decision('testid-request').decisions[0];
  const pending = (controlDir: string, kind: 'testid-request' | 'audit-flag' | 'repair-proposal' | 'bug', payload: unknown): void => {
    upsertDecision(controlDir, { id: `dec-${kind}`, stage: 'findings', kind, title: kind, payload });
  };
  const semantic = await runScenario();
  pending(semantic.controlDir, 'testid-request', request);
  assert.deepEqual(publishable(semantic.ws), [SPEC_REL], 'debt left pending by an older run does not block');

  const blocking: Array<['testid-request' | 'audit-flag' | 'repair-proposal' | 'bug', unknown, RegExp]> = [
    ['testid-request', { ...request, blocks_cases: 'suppliers-001' }, /malformed testid-request/],
    ['audit-flag', { id: 'A1', severity: 'high', category: 'spec-fidelity', target_ref: `spec:${SPEC_REL}:9`, reason: 'r', suggested_fix: 'f' }, /dec-audit-flag/],
    ['repair-proposal', { case_id: 'suppliers-001', spec_file: SPEC_REL }, /dec-repair-proposal/],
    ['bug', { failing_cases: ['suppliers-001'], violated_sources: [] }, /dec-bug/],
  ];
  for (const [kind, payload, message] of blocking) {
    const run = await runScenario();
    pending(run.controlDir, kind, payload);
    assert.throws(() => publishable(run.ws), message, kind);
  }

  const old = await runScenario({ locators: TESTID_ONLY });
  assert.equal(old.exitCode, 0);
  pending(old.controlDir, 'testid-request', request);
  assert.throws(() => publishable(old.ws), /testid-request naming case suppliers-001/);
});
