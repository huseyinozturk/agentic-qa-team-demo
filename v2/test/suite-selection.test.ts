// Ticket #218: Suite selection — flow tags on cases, smoke + related flows on
// merge, nightly full regression, release candidate hard gate
// (docs/real-world-adoption.md section 1 "Triggers" and "Suites", section 2,
// section 3 "Suite selection").
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  main,
  reopenRepairTransition,
  type CliDeps,
} from '../cli.ts';
import {
  runPipeline,
  type EngineOptions,
  type EngineOutcome,
} from '../orchestrator/engine.ts';
import {
  EXIT_CODES,
  resolvePipelineExitCode,
} from '../exit-codes.ts';
import { loadRunState, saveRunState } from '../orchestrator/state.ts';
import { controlDirFor, initWorkspace } from '../orchestrator/workspace.ts';
import {
  validateAreaCasesOutput,
  type AuditOutput,
  type TestCase,
} from '../schemas.ts';
import {
  SUITE_MODES,
  extractTicketKeys,
  ticketProjects,
  selectSuiteCases,
  validateSuiteSelectionInput,
  type SuiteMode,
  type SuiteSelectionResult,
} from '../orchestrator/suite-selection.ts';
import { executeLiveWebSuite, type RunRecord, type SuiteSelectionContext } from '../orchestrator/runner.ts';
import { workspaceSpecCaseIds } from '../orchestrator/engine.ts';
import { isSandboxExecAvailable } from '../adapters/sandbox.ts';
import {
  EMPTY_USAGE,
  FakeAdapter,
  type AdapterRegistry,
  type AdapterResult,
  type JobRequest,
} from '../adapters/index.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

async function captureMain(
  argv: string[],
  deps: CliDeps = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args: unknown[]) => { out.push(args.map(String).join(' ')); };
  console.error = (...args: unknown[]) => { err.push(args.map(String).join(' ')); };
  try {
    const code = await main(argv, deps);
    return { code, stdout: out.join('\n'), stderr: err.join('\n') };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

// ---------------------------------------------------------------- flow schema

function validAreaCases(flow?: unknown): Record<string, unknown> {
  const testCase: Record<string, unknown> = {
    id: 'basket-001',
    title: 'Basket updates',
    type: 'regression',
    suite: 'regression',
    group: 'basket',
    tickets: ['SHOP-1'],
    status: 'ready',
    covers_rules: ['R1'],
    can_fail_rationale: 'The basket can drop an item.',
    steps: [{
      kind: 'check',
      action: 'open the basket',
      expected: 'the basket shows the item',
      sources: ['PRD §1.1'],
      items: [{ id: 'basket-001.1.a', kind: 'expectation', text: 'item visible', source: 'PRD §1.1' }],
    }],
  };
  if (flow !== undefined) testCase.flow = flow;
  return {
    area: 'basket',
    rules: [{ rule_id: 'R1', source: 'PRD §1.1', condition: 'basket has an item', expected: 'item shown' }],
    cases: [testCase],
    clarifications: [],
  };
}

test('TestCase.flow validates lowercase kebab-case and stays optional', () => {
  assert.equal(validateAreaCasesOutput(validAreaCases()).ok, true, 'cases without flow remain valid');
  for (const good of ['basket', 'basket-checkout', 'checkout2', '0-flow']) {
    const result = validateAreaCasesOutput(validAreaCases(good));
    assert.equal(result.ok, true, `${good}: ${result.errors.join('; ')}`);
  }
  for (const bad of ['', 'Basket', 'basket_flow', 'basket flow', '-basket', 'basket.flow', 42, null]) {
    const result = validateAreaCasesOutput(validAreaCases(bad));
    assert.equal(result.ok, false, JSON.stringify(bad));
    assert.match(result.errors.join('; '), /flow must be lowercase kebab-case/);
  }
});

// ---------------------------------------------------------------- input validation

test('validateSuiteSelectionInput validates modes, selectors and merge-only flags', () => {
  assert.deepEqual(validateSuiteSelectionInput({}), { mode: 'regression', flows: [], tickets: [] });
  for (const mode of SUITE_MODES) {
    const validated = validateSuiteSelectionInput({ suite: mode });
    assert.equal(validated.mode, mode);
    assert.deepEqual(validated.flows, []);
    assert.deepEqual(validated.tickets, []);
  }
  for (const invalid of ['bogus', 'REGRESSION', '', 'constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    assert.throws(() => validateSuiteSelectionInput({ suite: invalid }), /invalid suite mode/, invalid);
  }
  for (const invalid of [42, null, true, {}, []]) {
    assert.throws(
      () => validateSuiteSelectionInput({ suite: invalid as unknown as string }),
      /invalid suite mode/,
      String(invalid),
    );
  }

  const merge = validateSuiteSelectionInput({
    suite: 'merge',
    flows: ['checkout', 'basket', 'basket'],
    tickets: [' SHOP-2 ', 'SHOP-1', 'SHOP-1'],
    prRef: '  feat/SHOP-3-basket-edit  ',
  });
  assert.deepEqual(merge, {
    mode: 'merge',
    flows: ['basket', 'checkout'],
    tickets: ['SHOP-1', 'SHOP-2'],
    prRef: 'feat/SHOP-3-basket-edit',
  });

  for (const bad of ['', 'Basket', 'basket_flow', 'basket flow', '-basket', 'basket.flow']) {
    assert.throws(() => validateSuiteSelectionInput({ suite: 'merge', flows: [bad] }), /invalid flow/, bad);
  }
  assert.throws(
    () => validateSuiteSelectionInput({ suite: 'merge', flows: [7 as unknown as string] }),
    /invalid flow/,
  );
  for (const bad of ['', 'SHOP', 'SHOP-', 'SHOP-1a', 'shop-1', 'A-1', '1SHOP-2', 'SHOP-1 extra']) {
    assert.throws(
      () => validateSuiteSelectionInput({ suite: 'merge', tickets: [bad] }),
      /invalid ticket key/,
      bad,
    );
  }
  assert.throws(
    () => validateSuiteSelectionInput({ suite: 'merge', tickets: [12 as unknown as string] }),
    /invalid ticket key/,
  );

  assert.equal(validateSuiteSelectionInput({ suite: 'merge', prRef: 'x'.repeat(512) }).prRef?.length, 512);
  assert.throws(
    () => validateSuiteSelectionInput({ suite: 'merge', prRef: 'x'.repeat(513) }),
    /prRef must be at most 512/,
  );
  for (const bad of ['', '   ', 'line1\nline2', 'line1\rline2', 'tab\there', 'nul\0here']) {
    assert.throws(() => validateSuiteSelectionInput({ suite: 'merge', prRef: bad }), /prRef/, JSON.stringify(bad));
  }
  assert.throws(
    () => validateSuiteSelectionInput({ suite: 'merge', prRef: 42 as unknown as string }),
    /prRef must be a string/,
  );

  for (const mode of ['smoke', 'regression', 'nightly', 'release'] as const) {
    assert.throws(
      () => validateSuiteSelectionInput({ suite: mode, flows: ['basket'] }),
      /--flow is only valid with --suite merge/,
      mode,
    );
    assert.throws(
      () => validateSuiteSelectionInput({ suite: mode, tickets: ['SHOP-1'] }),
      /--ticket is only valid with --suite merge/,
      mode,
    );
    assert.throws(
      () => validateSuiteSelectionInput({ suite: mode, prRef: 'feat/SHOP-1-basket' }),
      /--pr-ref is only valid with --suite merge/,
      mode,
    );
  }
  assert.deepEqual(
    validateSuiteSelectionInput({ suite: 'smoke', flows: [], tickets: [] }),
    { mode: 'smoke', flows: [], tickets: [] },
    'empty selector lists are not selectors',
  );
  assert.throws(
    () => validateSuiteSelectionInput({ suite: 'merge', flows: 'basket' as unknown as string[] }),
    /flows must be an array/,
  );
  assert.throws(
    () => validateSuiteSelectionInput({ suite: 'merge', tickets: 'SHOP-1' as unknown as string[] }),
    /tickets must be an array/,
  );
});

test('extractTicketKeys extracts unique sorted keys from PR branch names and titles', () => {
  assert.deepEqual(extractTicketKeys('feat/SHOP-12-basket-edit'), ['SHOP-12']);
  assert.deepEqual(
    extractTicketKeys('SHOP-42: fix basket; also SHOP-7 and TEAM2-9'),
    ['SHOP-42', 'SHOP-7', 'TEAM2-9'],
  );
  assert.deepEqual(extractTicketKeys('SHOP-1 SHOP-1 shop-2 TM-x A-1'), ['SHOP-1']);
  assert.deepEqual(extractTicketKeys(''), []);
  assert.deepEqual(extractTicketKeys('no ticket here'), []);
});

// ---------------------------------------------------------------- selection

function caseDef(id: string, overrides: Partial<TestCase> = {}): TestCase {
  return {
    id,
    title: id,
    type: 'regression',
    suite: 'regression',
    group: id.replace(/-\d{3}$/, ''),
    tickets: [],
    status: 'ready',
    covers_rules: ['R1'],
    can_fail_rationale: 'The screen can fail.',
    steps: [{
      kind: 'check',
      action: 'open the screen',
      expected: 'visible',
      sources: ['PRD §1.1'],
      items: [{ id: `${id}.1.a`, kind: 'expectation', text: 'visible', source: 'PRD §1.1' }],
    }],
    ...overrides,
  };
}

const SELECTION_CASES: TestCase[] = [
  caseDef('basket-001', { flow: 'basket', tickets: ['SHOP-1'] }),
  caseDef('basket-002', { flow: 'basket', tickets: ['SHOP-42'] }),
  caseDef('basket-003', { flow: 'basket' }),
  caseDef('profile-001', { flow: 'profile', tickets: ['SHOP-7'] }),
  caseDef('checkout-001', { flow: 'checkout' }),
  caseDef('checkout-900', { flow: 'checkout', tickets: ['SHOP-3'], status: 'blocked', blocked_reason: 'blocked' }),
  caseDef('direct-001', { tickets: ['SHOP-5'] }),
  caseDef('smoke-001', { suite: 'smoke', type: 'smoke', flow: 'home' }),
  caseDef('smoke-002', { suite: 'smoke', type: 'smoke', flow: 'profile' }),
  caseDef('smoke-blocked-001', { suite: 'smoke', type: 'smoke', flow: 'home', status: 'blocked', blocked_reason: 'blocked' }),
];

function assertSelectionHash(result: SuiteSelectionResult): void {
  assert.match(result.selectionHash, /^[a-f0-9]{64}$/);
  const expected = crypto
    .createHash('sha256')
    .update(JSON.stringify({
      mode: result.mode,
      selectedCaseIds: result.selectedCaseIds,
      selectedFlows: result.selectedFlows,
      matchedTickets: result.matchedTickets,
      hardGate: result.hardGate,
    }))
    .digest('hex');
  assert.equal(result.selectionHash, expected);
}

test('selectSuiteCases covers regression, nightly, release and smoke modes', () => {
  const regression = selectSuiteCases(SELECTION_CASES, validateSuiteSelectionInput({}));
  assert.equal(regression.mode, 'regression');
  assert.equal(regression.selectedCaseIds, null);
  assert.equal(regression.hardGate, false);
  assert.equal(regression.missingTicketLink, false);
  assert.deepEqual(regression.selectedFlows, []);
  assert.deepEqual(regression.matchedTickets, []);
  assert.deepEqual(regression.warnings, []);
  assertSelectionHash(regression);

  const nightly = selectSuiteCases(SELECTION_CASES, validateSuiteSelectionInput({ suite: 'nightly' }));
  assert.equal(nightly.mode, 'nightly');
  assert.equal(nightly.selectedCaseIds, null);
  assert.equal(nightly.hardGate, false);
  assert.equal(nightly.missingTicketLink, false);
  assertSelectionHash(nightly);
  assert.notEqual(nightly.selectionHash, regression.selectionHash, 'mode is part of the selection hash');

  const release = selectSuiteCases(SELECTION_CASES, validateSuiteSelectionInput({ suite: 'release' }));
  assert.equal(release.mode, 'release');
  assert.equal(release.selectedCaseIds, null);
  assert.equal(release.hardGate, true);
  assert.equal(release.missingTicketLink, false);
  assertSelectionHash(release);
  assert.notEqual(release.selectionHash, regression.selectionHash);

  const smoke = selectSuiteCases(SELECTION_CASES, validateSuiteSelectionInput({ suite: 'smoke' }));
  assert.equal(smoke.mode, 'smoke');
  assert.deepEqual(smoke.selectedCaseIds, ['smoke-001', 'smoke-002']);
  assert.deepEqual(smoke.selectedFlows, []);
  assert.deepEqual(smoke.matchedTickets, []);
  assert.deepEqual(smoke.warnings, []);
  assert.equal(smoke.hardGate, false);
  assert.equal(smoke.missingTicketLink, false);
  assertSelectionHash(smoke);
  const smokeAgain = selectSuiteCases(SELECTION_CASES, validateSuiteSelectionInput({ suite: 'smoke' }));
  assert.equal(smokeAgain.selectionHash, smoke.selectionHash, 'selection hash is deterministic');

  const noSmoke = SELECTION_CASES.filter((c) => c.suite !== 'smoke');
  const emptySmoke = selectSuiteCases(noSmoke, validateSuiteSelectionInput({ suite: 'smoke' }));
  assert.deepEqual(emptySmoke.selectedCaseIds, []);
  assertSelectionHash(emptySmoke);
});

test('selectSuiteCases merge expands ticket flows, handles PR refs, missing links, warnings and blocked flow cases', () => {
  const byTicket = selectSuiteCases(SELECTION_CASES, validateSuiteSelectionInput({ suite: 'merge', tickets: ['SHOP-1'] }));
  assert.equal(byTicket.mode, 'merge');
  assert.equal(byTicket.hardGate, false);
  assert.equal(byTicket.missingTicketLink, false);
  assert.deepEqual(byTicket.matchedTickets, ['SHOP-1']);
  assert.deepEqual(byTicket.selectedFlows, ['basket']);
  assert.deepEqual(
    byTicket.selectedCaseIds,
    ['basket-001', 'basket-002', 'basket-003', 'smoke-001', 'smoke-002'],
  );
  assert.deepEqual(byTicket.warnings, []);
  assert.equal(byTicket.selectedCaseIds?.includes('profile-001'), false, 'unrelated flow excluded');
  assert.equal(byTicket.selectedCaseIds?.includes('smoke-blocked-001'), false, 'blocked smoke case excluded');
  assertSelectionHash(byTicket);

  const byPr = selectSuiteCases(
    SELECTION_CASES,
    validateSuiteSelectionInput({ suite: 'merge', prRef: 'feat/SHOP-42-basket-edit' }),
  );
  assert.deepEqual(byPr.matchedTickets, ['SHOP-42']);
  assert.deepEqual(byPr.selectedFlows, ['basket']);
  assert.deepEqual(byPr.selectedCaseIds, ['basket-001', 'basket-002', 'basket-003', 'smoke-001', 'smoke-002']);
  assert.deepEqual(byPr.warnings, []);
  assertSelectionHash(byPr);

  const missing = selectSuiteCases(SELECTION_CASES, validateSuiteSelectionInput({ suite: 'merge' }));
  assert.equal(missing.missingTicketLink, true);
  assert.deepEqual(missing.matchedTickets, []);
  assert.deepEqual(missing.selectedFlows, []);
  assert.deepEqual(missing.selectedCaseIds, ['smoke-001', 'smoke-002']);
  assert.deepEqual(missing.warnings, [
    'pull request / merge run has no linked ticket or flow; flagged and running smoke suite',
  ]);
  assert.equal(missing.hardGate, false);
  assertSelectionHash(missing);

  const unmatched = selectSuiteCases(
    SELECTION_CASES,
    validateSuiteSelectionInput({ suite: 'merge', tickets: ['SHOP-999'] }),
  );
  assert.equal(unmatched.missingTicketLink, false);
  assert.deepEqual(unmatched.matchedTickets, ['SHOP-999']);
  assert.deepEqual(unmatched.selectedCaseIds, ['smoke-001', 'smoke-002']);
  assert.deepEqual(unmatched.selectedFlows, []);
  assert.deepEqual(unmatched.warnings, [
    'ticket SHOP-999 matched no cases; running smoke + other matched flows',
  ]);
  assertSelectionHash(unmatched);

  const viaBlocked = selectSuiteCases(
    SELECTION_CASES,
    validateSuiteSelectionInput({ suite: 'merge', tickets: ['SHOP-3'] }),
  );
  assert.deepEqual(viaBlocked.selectedFlows, ['checkout']);
  assert.deepEqual(viaBlocked.selectedCaseIds, ['checkout-001', 'smoke-001', 'smoke-002']);
  assert.equal(viaBlocked.selectedCaseIds?.includes('checkout-900'), false, 'blocked case not selected');
  assert.deepEqual(viaBlocked.warnings, []);

  const direct = selectSuiteCases(
    SELECTION_CASES,
    validateSuiteSelectionInput({ suite: 'merge', tickets: ['SHOP-5'] }),
  );
  assert.deepEqual(direct.selectedFlows, []);
  assert.deepEqual(direct.selectedCaseIds, ['direct-001', 'smoke-001', 'smoke-002']);
  assert.deepEqual(direct.warnings, []);

  const byFlow = selectSuiteCases(
    SELECTION_CASES,
    validateSuiteSelectionInput({ suite: 'merge', flows: ['checkout'] }),
  );
  assert.deepEqual(byFlow.selectedFlows, ['checkout']);
  assert.deepEqual(byFlow.selectedCaseIds, ['checkout-001', 'smoke-001', 'smoke-002']);
  assert.deepEqual(byFlow.matchedTickets, []);
  assert.equal(byFlow.missingTicketLink, false);
  assert.deepEqual(byFlow.warnings, []);

  const ghostFlow = selectSuiteCases(
    SELECTION_CASES,
    validateSuiteSelectionInput({ suite: 'merge', flows: ['ghost-flow'] }),
  );
  assert.deepEqual(ghostFlow.selectedFlows, ['ghost-flow']);
  assert.deepEqual(ghostFlow.selectedCaseIds, ['smoke-001', 'smoke-002']);
  assert.deepEqual(ghostFlow.warnings, [
    'flow ghost-flow matched no ready cases; running smoke + other matched flows',
  ]);

  const mixed = selectSuiteCases(
    SELECTION_CASES,
    validateSuiteSelectionInput({ suite: 'merge', flows: ['profile'], tickets: ['SHOP-1'] }),
  );
  assert.deepEqual(mixed.selectedFlows, ['basket', 'profile']);
  assert.deepEqual(mixed.matchedTickets, ['SHOP-1']);
  assert.deepEqual(
    mixed.selectedCaseIds,
    ['basket-001', 'basket-002', 'basket-003', 'profile-001', 'smoke-001', 'smoke-002'],
  );
  assert.deepEqual(mixed.warnings, []);

  const multi = selectSuiteCases(
    SELECTION_CASES,
    validateSuiteSelectionInput({ suite: 'merge', tickets: ['SHOP-7'], prRef: 'fix/SHOP-1-basket' }),
  );
  assert.deepEqual(multi.matchedTickets, ['SHOP-1', 'SHOP-7']);
  assert.deepEqual(multi.selectedFlows, ['basket', 'profile']);
  assertSelectionHash(multi);
});

// ---------------------------------------------------------------- engine integration

const ENGINE_CASES: TestCase[] = [
  caseDef('basket-001', { flow: 'basket', tickets: ['SHOP-1'] }),
  caseDef('basket-002', { flow: 'basket' }),
  caseDef('basket-003', { flow: 'basket' }),
  caseDef('profile-001', { flow: 'profile', tickets: ['SHOP-7'] }),
  caseDef('checkout-001', { flow: 'checkout' }),
  caseDef('direct-001', { tickets: ['SHOP-5'] }),
  caseDef('smoke-001', { suite: 'smoke', type: 'smoke', flow: 'home' }),
  caseDef('smoke-002', { suite: 'smoke', type: 'smoke', flow: 'profile' }),
];

function activeTicketKeys(ws: string): string[] {
  const tracker = JSON.parse(fs.readFileSync(path.join(ws, 'inputs', 'tracker', 'all-tickets.json'), 'utf8')) as {
    tickets: Array<{ key: string; status: string; type: string }>;
  };
  return tracker.tickets
    .filter((t) => t.status !== 'done' && t.type !== 'chore' && t.type !== 'task')
    .map((t) => t.key);
}

function engineWebSpec(c: TestCase): string {
  const lines = [
    `// case: ${c.id}`,
    '// tickets: [none]',
    `// name: ${c.id}`,
    '// tags: [regression]',
    "import { test, expect } from '@playwright/test';",
    `test('${c.id}', async ({ page }) => {`,
    "  await page.goto('/cart');",
    "  await page.getByTestId('cart-total-text').click();",
  ];
  for (const step of c.steps) {
    for (const item of step.items ?? []) {
      lines.push(`  await expect(page.getByTestId('cart-total-text'), '${item.id}').toBeVisible();`);
    }
  }
  lines.push('});', '');
  return lines.join('\n');
}

type EngineHarness = {
  root: string;
  ws: string;
  calls: JobRequest[];
  suiteRuns: number;
  selections: Array<SuiteSelectionContext | undefined>;
  options: (extra?: Partial<EngineOptions>) => EngineOptions;
  cleanup: () => void;
};

function makeEngineHarness(setup: {
  cases: TestCase[];
  failingCaseIds?: string[];
  triageDraft?: boolean;
  /** Ready cases the automation role reports as not-in-app: no spec on disk. */
  notInApp?: string[];
}): EngineHarness {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-suite-selection-e2e-'));
  const ws = path.join(root, 'ws');
  initWorkspace('baseline-clean', ws);
  const active = activeTicketKeys(ws);
  const calls: JobRequest[] = [];
  const selections: Array<SuiteSelectionContext | undefined> = [];
  const failing = new Set(setup.failingCaseIds ?? []);
  let suiteRuns = 0;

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
      const wdPath = path.join(ws, req.contextFiles[0]);
      const wd = fs.existsSync(wdPath)
        ? JSON.parse(fs.readFileSync(wdPath, 'utf8')) as { changedTickets?: Array<{ key: string }> }
        : {};
      return ok({
        date: req.contextFiles[0].match(/(\d{4}-\d{2}-\d{2})/)?.[1] ?? '2026-03-16',
        tickets: (wd.changedTickets ?? []).map((t) => ({
          key: t.key,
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
        groups: [{
          id: 'shop',
          area: 'shop',
          title: 'Shop',
          inputs: ['PRD §1.1', ...(active[0] ? [active[0]] : [])],
          test_types: ['regression'],
          why: 'coverage',
        }],
        excluded: active.slice(1).map((key) => ({ input: key, why: 'deferred in test' })),
      });
    }
    if (req.role.id === 'analyst') {
      return ok({
        area: 'shop',
        rules: [{ rule_id: 'R1', source: 'PRD §1.1', condition: 'screen opens', expected: 'visible' }],
        cases: setup.cases,
        clarifications: [],
      });
    }
    if (req.role.id === 'automation-web' || req.role.id === 'automation-api') {
      const kind = req.role.id === 'automation-web' ? 'web' : 'api';
      const readyCases = setup.cases.filter((c) => c.status === 'ready' && (kind === 'api' ? c.type === 'api' : c.type !== 'api'));
      const specs = readyCases.map((c) => {
        if (setup.notInApp?.includes(c.id)) {
          return {
            case_id: c.id,
            state: 'not-in-app',
            missing_need: 'the screen this case needs is not in the app build',
            evidence: 'page text has no such screen',
            checked_rules: ['R1'],
          };
        }
        const rel = `e2e/web/${c.id}-auto.spec.ts`;
        fs.mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true });
        fs.writeFileSync(path.join(ws, rel), engineWebSpec(c));
        return {
          case_id: c.id,
          spec_path: rel,
          state: 'verified',
          run_id: `run-${c.id}`,
          evidence: 'ok',
          checked_rules: ['R1'],
        };
      });
      return ok({ kind, area: 'shop', specs });
    }
    if (req.role.id === 'triage-drafter') {
      const failingCases = req.contextFiles
        .filter((file) => /^work\/evidence\/[^/]+\.json$/.test(file))
        .map((file) => path.basename(file, '.json'));
      return ok({
        findings: failingCases.map((caseId) => ({
          case_id: caseId,
          class: 'app' as const,
          confidence: 'settled' as const,
          evidence_refs: [`work/evidence/${caseId}.json`],
          env_check: 'payment=none',
          reason: 'app failure',
        })),
        drafts: setup.triageDraft && failingCases[0]
          ? [{
              id: `bug-${failingCases[0]}`,
              kind: 'bug' as const,
              title: `Bug in ${failingCases[0]}`,
              failing_cases: [failingCases[0]],
              violated_sources: [],
              expected_behavior: 'the screen works',
              observed_symptom: 'the screen fails',
              observed_quote: 'locator.click: Timeout 5000ms exceeded.',
              evidence_refs: [`work/evidence/${failingCases[0]}.json`],
              body: 'The failing case shows a product bug.',
            }]
          : [],
      });
    }
    if (req.role.id === 'auditor') {
      const parsed: AuditOutput = {
        auditor_model: 'fake-auditor',
        verdict: 'agree',
        checks_performed: { cases_checked: 1, specs_checked: 1, findings_checked: 1 },
        disagreements: [],
        summary: 'ok',
      };
      return ok(parsed);
    }
    throw new Error(`unexpected role ${req.role.id}`);
  });
  const registry: AdapterRegistry = { opencode: fake, fake };
  const h: EngineHarness = {
    root,
    ws,
    calls,
    get suiteRuns() { return suiteRuns; },
    selections,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
    options: (extra = {}) => ({
      workspaceDir: ws,
      adapters: registry,
      concurrency: 2,
      autoAcceptStrategy: true,
      flagsProvider: () => ({ 'WEB-flag': false }),
      suiteExecutor: async (_dir: string, selection?: SuiteSelectionContext) => {
        suiteRuns += 1;
        selections.push(selection);
        const ids = selection?.caseIds ?? setup.cases.map((c) => c.id);
        return ids.map((caseId): RunRecord => failing.has(caseId)
          ? {
              caseId,
              ok: false,
              error: "locator.click: Timeout 5000ms exceeded.\nwaiting for getByTestId('cart-total-text')",
              failureClass: 'app',
            }
          : { caseId, ok: true });
      },
      ...extra,
    }),
  };
  return h;
}

test('runPipeline validates suite flags before any model turn', async () => {
  const h = makeEngineHarness({ cases: ENGINE_CASES });
  try {
    await assert.rejects(
      runPipeline(h.options({ suite: 'bogus' as SuiteMode })),
      /invalid suite mode/,
    );
    await assert.rejects(
      runPipeline(h.options({ suite: 'smoke', flows: ['basket'] })),
      /--flow is only valid with --suite merge/,
    );
    await assert.rejects(
      runPipeline(h.options({ suite: 'release', tickets: ['SHOP-1'] })),
      /--ticket is only valid with --suite merge/,
    );
    assert.equal(h.calls.length, 0, 'no model turn was spent');
    assert.equal(h.suiteRuns, 0, 'Stage 6 never ran');
    assert.equal(loadRunState(controlDirFor(h.ws)).executionSummary, undefined);
  } finally {
    h.cleanup();
  }
});

test('runPipeline switches suites, reruns Stage 6 with exact caseIds and reuses unchanged checkpoints', async () => {
  const h = makeEngineHarness({ cases: ENGINE_CASES });
  try {
    const smoke = await runPipeline(h.options({ suite: 'smoke' }));
    assert.equal(smoke.status, 'completed', smoke.message);
    assert.equal(h.suiteRuns, 1);
    assert.deepEqual(
      { ...h.selections.at(-1), resetPolicy: undefined, resetPlan: undefined },
      {
        mode: 'smoke',
        caseIds: ['smoke-001', 'smoke-002'],
        flows: [],
        hardGate: false,
        resetPolicy: undefined,
        resetPlan: undefined,
      },
    );
    assert.equal(h.selections.at(-1)?.resetPolicy, 'per-spec');
    assert.equal(h.selections.at(-1)?.resetPlan?.length, 2);
    const smokeSummary = smoke.state.executionSummary!;
    assert.equal(smokeSummary.suiteMode, 'smoke');
    assert.deepEqual(smokeSummary.selectedCases, ['smoke-001', 'smoke-002']);
    assert.deepEqual(smokeSummary.selectedFlows, []);
    assert.equal(smokeSummary.hardGate, false);
    assert.equal(smokeSummary.missingTicketLink, false);
    assert.match(smokeSummary.suiteSelectionHash!, /^[a-f0-9]{64}$/);
    assert.deepEqual(Object.keys(smokeSummary.caseOutcomes!).sort(), ['smoke-001', 'smoke-002']);

    const smokeAgain = await runPipeline(h.options({ suite: 'smoke' }));
    assert.equal(smokeAgain.status, 'completed', smokeAgain.message);
    assert.equal(h.suiteRuns, 1, 'unchanged smoke selection reuses the checkpoint');
    assert.equal(smokeAgain.state.executionSummary!.executionId, smokeSummary.executionId);
    assert.equal(smokeAgain.state.executionSummary!.suiteSelectionHash, smokeSummary.suiteSelectionHash);

    const merge = await runPipeline(h.options({ suite: 'merge', tickets: ['SHOP-1'] }));
    assert.equal(merge.status, 'completed', merge.message);
    assert.equal(h.suiteRuns, 2, 'switching to merge reruns Stage 6');
    assert.deepEqual(
      { ...h.selections.at(-1), resetPolicy: undefined, resetPlan: undefined },
      {
        mode: 'merge',
        caseIds: ['basket-001', 'basket-002', 'basket-003', 'smoke-001', 'smoke-002'],
        flows: ['basket'],
        hardGate: false,
        resetPolicy: undefined,
        resetPlan: undefined,
      },
    );
    assert.equal(h.selections.at(-1)?.resetPolicy, 'per-spec');
    assert.equal(h.selections.at(-1)?.resetPlan?.length, 5);
    const mergeSummary = merge.state.executionSummary!;
    assert.equal(mergeSummary.suiteMode, 'merge');
    assert.notEqual(mergeSummary.executionId, smokeSummary.executionId);
    assert.notEqual(mergeSummary.suiteSelectionHash, smokeSummary.suiteSelectionHash);
    assert.deepEqual(
      mergeSummary.selectedCases,
      ['basket-001', 'basket-002', 'basket-003', 'smoke-001', 'smoke-002'],
    );
    assert.deepEqual(mergeSummary.selectedFlows, ['basket']);
    assert.equal(mergeSummary.missingTicketLink, false);

    const mergeMissing = await runPipeline(h.options({ suite: 'merge' }));
    assert.equal(mergeMissing.status, 'completed', mergeMissing.message);
    assert.equal(h.suiteRuns, 3);
    assert.deepEqual(
      { ...h.selections.at(-1), resetPolicy: undefined, resetPlan: undefined },
      {
        mode: 'merge',
        caseIds: ['smoke-001', 'smoke-002'],
        flows: [],
        hardGate: false,
        resetPolicy: undefined,
        resetPlan: undefined,
      },
    );
    assert.equal(h.selections.at(-1)?.resetPolicy, 'per-spec');
    assert.equal(h.selections.at(-1)?.resetPlan?.length, 2);
    assert.equal(mergeMissing.state.executionSummary!.missingTicketLink, true);
    assert.notEqual(
      mergeMissing.state.executionSummary!.suiteSelectionHash,
      mergeSummary.suiteSelectionHash,
    );

    const regression = await runPipeline(h.options({ suite: 'regression' }));
    assert.equal(regression.status, 'completed', regression.message);
    assert.equal(h.suiteRuns, 4, 'switching to regression reruns Stage 6');
    assert.deepEqual(
      { ...h.selections.at(-1), resetPolicy: undefined, resetPlan: undefined },
      {
        mode: 'regression',
        caseIds: null,
        flows: [],
        hardGate: false,
        resetPolicy: undefined,
        resetPlan: undefined,
      },
    );
    assert.equal(h.selections.at(-1)?.resetPolicy, 'per-spec');
    assert.equal(h.selections.at(-1)?.resetPlan?.length, 8);
    const regressionSummary = regression.state.executionSummary!;
    assert.equal(regressionSummary.suiteMode, 'regression');
    assert.equal(regressionSummary.selectedCases, null);
    assert.equal(regressionSummary.hardGate, false);
    assert.notEqual(regressionSummary.suiteSelectionHash, mergeSummary.suiteSelectionHash);

    const release = await runPipeline(h.options({ suite: 'release' }));
    assert.equal(release.status, 'completed', release.message);
    assert.equal(h.suiteRuns, 5, 'switching to release reruns Stage 6');
    assert.deepEqual(
      { ...h.selections.at(-1), resetPolicy: undefined, resetPlan: undefined },
      {
        mode: 'release',
        caseIds: null,
        flows: [],
        hardGate: true,
        resetPolicy: undefined,
        resetPlan: undefined,
      },
    );
    assert.equal(h.selections.at(-1)?.resetPolicy, 'per-spec');
    assert.equal(h.selections.at(-1)?.resetPlan?.length, 8);
    const releaseSummary = release.state.executionSummary!;
    assert.equal(releaseSummary.suiteMode, 'release');
    assert.equal(releaseSummary.selectedCases, null);
    assert.equal(releaseSummary.hardGate, true);
    assert.notEqual(releaseSummary.suiteSelectionHash, regressionSummary.suiteSelectionHash);

    const releaseAgain = await runPipeline(h.options({ suite: 'release' }));
    assert.equal(releaseAgain.status, 'completed', releaseAgain.message);
    assert.equal(h.suiteRuns, 5, 'unchanged release selection reuses the checkpoint');
    assert.equal(releaseAgain.state.executionSummary!.suiteSelectionHash, releaseSummary.suiteSelectionHash);

    const nightly = await runPipeline(h.options({ suite: 'nightly' }));
    assert.equal(nightly.status, 'completed', nightly.message);
    assert.equal(h.suiteRuns, 6);
    assert.equal(nightly.state.executionSummary!.suiteMode, 'nightly');
    assert.equal(nightly.state.executionSummary!.selectedCases, null);
    assert.equal(nightly.state.executionSummary!.hardGate, false);
    assert.notEqual(nightly.state.executionSummary!.suiteSelectionHash, regressionSummary.suiteSelectionHash);
  } finally {
    h.cleanup();
  }
});

test('runPipeline fails closed when smoke suite selection matches zero ready cases', async () => {
  const h = makeEngineHarness({ cases: ENGINE_CASES.filter((c) => c.suite !== 'smoke') });
  try {
    const outcome = await runPipeline(h.options({ suite: 'smoke' }));
    assert.equal(outcome.status, 'failed');
    assert.match(outcome.message, /suite selection for mode "smoke" matched zero runnable ready cases/);
    assert.equal(h.suiteRuns, 0, 'Stage 6 executor never ran');
    assert.equal(outcome.state.executionSummary, undefined);
    assert.equal(resolvePipelineExitCode(outcome).code, EXIT_CODES.FAILURE);
  } finally {
    h.cleanup();
  }
});

test('release hard gate overrides smoke-only so a non-smoke pending decision still exits 2', async () => {
  const h = makeEngineHarness({
    cases: ENGINE_CASES,
    failingCaseIds: ['profile-001'],
    triageDraft: true,
  });
  try {
    const release = await runPipeline(h.options({ suite: 'release' }));
    assert.equal(release.status, 'awaiting_decision', release.message);
    const summary = release.state.executionSummary!;
    assert.equal(summary.hardGate, true);
    assert.equal(summary.suiteMode, 'release');
    assert.deepEqual(summary.failingCases, ['profile-001']);

    const blocked = resolvePipelineExitCode(release, { workspaceDir: h.ws, policy: 'smoke-only' });
    assert.equal(blocked.code, EXIT_CODES.AWAITING_DECISION);
    assert.equal(blocked.policy, 'all', 'hard gate forces effective policy all');
    assert.equal(blocked.reason, 'awaiting_decision');
    assert.equal(blocked.blockingDecisions.length, 1);

    // Control: the same pending non-smoke decision is non-blocking without the hard gate.
    const withoutHardGate: EngineOutcome = {
      ...release,
      state: {
        ...release.state,
        executionSummary: { ...summary, hardGate: false },
      },
    };
    const smokeOnly = resolvePipelineExitCode(withoutHardGate, { workspaceDir: h.ws, policy: 'smoke-only' });
    assert.equal(smokeOnly.code, EXIT_CODES.GREEN);
    assert.equal(smokeOnly.reason, 'non_blocking_decisions_only');
    assert.equal(smokeOnly.policy, 'smoke-only');

    const deps: CliDeps = {
      createDefaultAdapters: () => ({}) as AdapterRegistry,
      runPipeline: async () => release,
    };
    const cli = await captureMain(
      ['resume', '--workspace', h.ws, '--suite', 'release', '--block-on-decision', 'smoke-only'],
      deps,
    );
    assert.equal(cli.code, EXIT_CODES.AWAITING_DECISION);
    assert.match(cli.stdout, /blocking pending decisions \(policy=all\)/);
    assert.match(cli.stdout, /exit code: 2/);
  } finally {
    h.cleanup();
  }
});

test('reopenRepairTransition preserves suite fields; same-suite resume reuses the rerun and another suite reruns', async () => {
  const h = makeEngineHarness({ cases: ENGINE_CASES });
  try {
    const first = await runPipeline(h.options({ suite: 'merge', tickets: ['SHOP-1'] }));
    assert.equal(first.status, 'completed', first.message);
    assert.equal(h.suiteRuns, 1);
    const prior = first.state.executionSummary!;
    assert.equal(prior.suiteMode, 'merge');
    assert.deepEqual(prior.selectedCases, ['basket-001', 'basket-002', 'basket-003', 'smoke-001', 'smoke-002']);
    assert.deepEqual(prior.selectedFlows, ['basket']);
    assert.equal(prior.hardGate, false);
    assert.equal(prior.missingTicketLink, false);

    const controlDir = controlDirFor(h.ws);
    const state = loadRunState(controlDir);
    const repairExecutionId = 'exec-repair-test';
    reopenRepairTransition(h.ws, state, {
      caseId: 'basket-001',
      area: 'shop',
      executionId: repairExecutionId,
      result: { caseId: 'basket-001', ok: true },
    });
    saveRunState(controlDir, state);

    const approved = loadRunState(controlDir).executionSummary!;
    assert.equal(approved.suiteMode, 'merge');
    assert.deepEqual(approved.selectedCases, prior.selectedCases);
    assert.deepEqual(approved.selectedFlows, prior.selectedFlows);
    assert.equal(approved.suiteSelectionHash, prior.suiteSelectionHash);
    assert.equal(approved.hardGate, false);
    assert.equal(approved.missingTicketLink, false);
    assert.equal(approved.executionId, repairExecutionId);
    assert.equal(h.suiteRuns, 1);

    const sameSuite = await runPipeline(h.options({ suite: 'merge', tickets: ['SHOP-1'] }));
    assert.equal(sameSuite.status, 'completed', sameSuite.message);
    assert.equal(h.suiteRuns, 1, 'same suite reuses the single-case rerun checkpoint');
    assert.equal(sameSuite.state.executionSummary!.executionId, repairExecutionId);
    assert.equal(sameSuite.state.executionSummary!.suiteSelectionHash, prior.suiteSelectionHash);

    const otherSuite = await runPipeline(h.options({ suite: 'regression' }));
    assert.equal(otherSuite.status, 'completed', otherSuite.message);
    assert.equal(h.suiteRuns, 2, 'a different suite reruns the full selected suite');
    assert.equal(h.selections.at(-1)?.mode, 'regression');
    assert.equal(h.selections.at(-1)?.caseIds, null);
    assert.notEqual(otherSuite.state.executionSummary!.executionId, repairExecutionId);
    assert.equal(otherSuite.state.executionSummary!.suiteMode, 'regression');
  } finally {
    h.cleanup();
  }
});

test('skipped Stage 6 detects suite-selection staleness and missing hashes fail closed outside regression', async () => {
  const h = makeEngineHarness({ cases: ENGINE_CASES });
  try {
    const first = await runPipeline(h.options({ suite: 'regression' }));
    assert.equal(first.status, 'completed', first.message);
    assert.equal(h.suiteRuns, 1);
    const controlDir = controlDirFor(h.ws);

    const fresh = await runPipeline(h.options({ suite: 'regression', fromStage: 'triage' }));
    assert.equal(fresh.status, 'completed', fresh.message);
    assert.equal(h.suiteRuns, 1);

    const mismatched = await runPipeline(h.options({ suite: 'smoke', fromStage: 'triage' }));
    assert.equal(mismatched.status, 'failed');
    assert.ok(mismatched.staleInputs?.some((item) => item.changedSources.includes('suite-selection')));
    assert.match(mismatched.message, /suite-selection/);
    const staleExit = resolvePipelineExitCode(mismatched);
    assert.equal(staleExit.code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.equal(staleExit.reason, 'stale_inputs');

    // A legacy summary without suiteSelectionHash is accepted only for regression.
    const legacy = loadRunState(controlDir);
    delete legacy.executionSummary!.suiteSelectionHash;
    saveRunState(controlDir, legacy);
    const legacyFull = await runPipeline(h.options({ suite: 'regression' }));
    assert.equal(legacyFull.status, 'completed', legacyFull.message);
    assert.equal(h.suiteRuns, 1, 'legacy regression summary is reused');
    assert.match(legacyFull.state.executionSummary!.suiteSelectionHash!, /^[a-f0-9]{64}$/);

    const legacyAgain = loadRunState(controlDir);
    delete legacyAgain.executionSummary!.suiteSelectionHash;
    saveRunState(controlDir, legacyAgain);
    const missingHashSmoke = await runPipeline(h.options({ suite: 'smoke', fromStage: 'triage' }));
    assert.equal(missingHashSmoke.status, 'failed');
    assert.ok(missingHashSmoke.staleInputs?.some((item) => item.changedSources.includes('suite-selection')));

    const legacyRegression = await runPipeline(h.options({ suite: 'regression', fromStage: 'triage' }));
    assert.equal(legacyRegression.status, 'completed', legacyRegression.message);
    assert.equal(h.suiteRuns, 1);

    const fullSmoke = await runPipeline(h.options({ suite: 'smoke' }));
    assert.equal(fullSmoke.status, 'completed', fullSmoke.message);
    assert.equal(h.suiteRuns, 2, 'a legacy summary without suiteSelectionHash is not reused outside regression');
    assert.match(fullSmoke.state.executionSummary!.suiteSelectionHash!, /^[a-f0-9]{64}$/);
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- runner --cases

test('runner --cases validates ids/conflicts and recorded mode runs exact selected cases in order', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-cases-runner-'));
  const env = {
    ...process.env,
    MOCK_RESULTS_DIR: path.join(dir, 'results'),
    MOCK_LOCK_FILE: path.join(dir, 'run.lock'),
  };
  const recording = path.join(dir, 'recording.json');
  fs.writeFileSync(recording, JSON.stringify({
    startedAt: '2026-12-16T08:00:00Z',
    platform: 'web-chromium',
    flows: {
      'cart-001': { ok: true, durationMs: 100 },
      'catalog-001': { ok: true, durationMs: 100 },
      'signin-001': { ok: true, durationMs: 100 },
    },
  }));
  const run = (args: string[]) => spawnSync(
    process.execPath,
    ['runner/src/cli.ts', 'run', '--surface', 'web', '--mode', 'recorded', '--recording', recording, ...args],
    { cwd: ROOT, env, encoding: 'utf8', timeout: 60000 },
  );
  try {
    const invalid: Array<[string, string[], RegExp]> = [
      ['unknown', ['--cases', 'signin-001,nope-999'], /unknown case id/i],
      ['conflict suite', ['--cases', 'signin-001', '--suite', 'regression'], /cannot be combined/],
      ['conflict flow', ['--cases', 'signin-001', '--flow', 'signin-001'], /cannot be combined/],
      ['duplicate', ['--cases', 'signin-001,signin-001'], /duplicate case id/i],
      ['empty', ['--cases', ''], /non-empty comma-separated|empty case id/i],
      ['blank entries', ['--cases', ' , '], /empty case id/i],
      ['empty entry', ['--cases', 'signin-001,,cart-001'], /empty case id/i],
    ];
    for (const [label, args, pattern] of invalid) {
      const result = run(args);
      assert.equal(result.status, 2, `${label}: ${result.stdout}${result.stderr}`);
      assert.match(result.stderr, pattern, label);
    }
    assert.equal(fs.existsSync(path.join(dir, 'results', 'runs.jsonl')), false, 'invalid invocations write no runs');

    const ok = run(['--cases', ' catalog-001 , signin-001 ', '--label', 'cases-check']);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    const runs = fs
      .readFileSync(path.join(dir, 'results', 'runs.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { caseId: string; mode: string; ok: boolean; suite: string });
    assert.deepEqual(runs.map((record) => record.caseId), ['catalog-001', 'signin-001']);
    assert.ok(runs.every((record) => record.mode === 'recorded' && record.ok === true));
    assert.ok(runs.every((record) => record.suite === 'cases-check'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- CLI flags

function cliOutcome(
  summaryExtra: Partial<NonNullable<EngineOutcome['state']['executionSummary']>> = {},
): EngineOutcome {
  return {
    status: 'completed',
    stage: 'completed',
    message: 'done',
    state: {
      version: 2,
      stage: 'completed',
      jobs: {},
      updatedAt: '2026-12-16T00:00:00.000Z',
      executionSummary: {
        total: 1,
        passed: 1,
        failed: 0,
        failingCases: [],
        executionId: 'exec-cli',
        specHash: 's',
        flagsHash: 'f',
        suiteMode: 'regression',
        selectedCases: null,
        selectedFlows: [],
        suiteSelectionHash: 'h'.repeat(64),
        hardGate: false,
        missingTicketLink: false,
        ranAt: '2026-12-16T00:00:00.000Z',
        ...summaryExtra,
      },
    },
  };
}

test('CLI run/resume forwards suite, flow, ticket and pr-ref flags and prints non-default suite and warnings', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-suite-cli-'));
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const calls: EngineOptions[] = [];
  let outcome = cliOutcome();
  // What the fake engine reports as this run's selection (undefined: the run
  // stopped before Stage 6 and reports none).
  let reported: SuiteSelectionResult | undefined;
  const deps: CliDeps = {
    createDefaultAdapters: () => ({}) as AdapterRegistry,
    runPipeline: async (opts) => {
      calls.push(opts);
      if (reported) opts.onSuiteSelection?.(reported);
      return outcome;
    },
  };
  try {
    const merge = await captureMain([
      'run',
      '--workspace', ws,
      '--suite', 'merge',
      '--flow', 'checkout',
      '--flow', 'basket',
      '--flow', 'basket',
      '--ticket', ' SHOP-2 ',
      '--ticket', 'SHOP-1',
      '--ticket', 'SHOP-1',
      '--pr-ref', '  feat/SHOP-3-basket-edit  ',
    ], deps);
    assert.equal(merge.code, 0, merge.stderr || merge.stdout);
    const forwarded = calls.at(-1)!;
    assert.equal(forwarded.suite, 'merge');
    assert.deepEqual(forwarded.flows, ['basket', 'checkout']);
    assert.deepEqual(forwarded.tickets, ['SHOP-1', 'SHOP-2']);
    assert.equal(forwarded.prRef, 'feat/SHOP-3-basket-edit');
    assert.match(merge.stdout, /^suite: merge$/m);

    const resume = await captureMain(['resume', '--workspace', ws, '--suite', 'smoke'], deps);
    assert.equal(resume.code, 0, resume.stderr || resume.stdout);
    assert.equal(calls.at(-1)?.suite, 'smoke');
    assert.match(resume.stdout, /^suite: smoke$/m);

    const defaultRun = await captureMain(['run', '--workspace', ws], deps);
    assert.equal(defaultRun.code, 0, defaultRun.stderr || defaultRun.stdout);
    assert.equal(calls.at(-1)?.suite, 'regression');
    assert.deepEqual(calls.at(-1)?.flows, []);
    assert.deepEqual(calls.at(-1)?.tickets, []);
    assert.doesNotMatch(defaultRun.stdout, /^suite:/m);

    outcome = cliOutcome({ missingTicketLink: true, suiteMode: 'merge' });
    reported = selectSuiteCases(SELECTION_CASES, validateSuiteSelectionInput({ suite: 'merge' }));
    const mergeNoLink = await captureMain(['run', '--workspace', ws, '--suite', 'merge'], deps);
    assert.equal(mergeNoLink.code, 0, mergeNoLink.stderr || mergeNoLink.stdout);
    assert.match(mergeNoLink.stdout, /^suite: merge$/m);
    assert.match(mergeNoLink.stdout, /^suite selection: merge: 2 case\(s\)$/m);
    assert.match(
      mergeNoLink.stdout,
      /warning: pull request \/ merge run has no linked ticket or flow; flagged and running smoke suite/,
    );

    // Every selection warning of this run is printed, with flows and tickets.
    reported = selectSuiteCases(
      SELECTION_CASES,
      validateSuiteSelectionInput({ suite: 'merge', tickets: ['SHOP-1', 'SHOP-999'] }),
      { runnableCaseIds: ['basket-001', 'basket-002', 'smoke-001', 'smoke-002'] },
    );
    outcome = cliOutcome({ suiteMode: 'merge' });
    const warned = await captureMain(['run', '--workspace', ws, '--suite', 'merge', '--ticket', 'SHOP-1', '--ticket', 'SHOP-999'], deps);
    assert.equal(warned.code, 0, warned.stderr || warned.stdout);
    assert.match(warned.stdout, /^suite selection: merge: 4 case\(s\); flows: basket; tickets: SHOP-1, SHOP-999$/m);
    assert.match(warned.stdout, /^warning: ticket SHOP-999 matched no cases; running smoke \+ other matched flows$/m);
    assert.match(warned.stdout, /^warning: 1 selected ready case\(s\) have no automated spec in e2e\/web and are not run: basket-003$/m);

    // A run that stopped before Stage 6 reports no selection: an older
    // execution's flag in the stored summary is never printed as this run's.
    reported = undefined;
    outcome = cliOutcome({ missingTicketLink: true, suiteMode: 'merge' });
    const stale = await captureMain(['run', '--workspace', ws, '--suite', 'merge', '--ticket', 'SHOP-1'], deps);
    assert.equal(stale.code, 0, stale.stderr || stale.stdout);
    assert.doesNotMatch(stale.stdout, /warning:/);
    assert.doesNotMatch(stale.stdout, /^suite selection:/m);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CLI rejects invalid suite flags with exit code 3 and never calls the pipeline', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-suite-cli-invalid-'));
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const calls: EngineOptions[] = [];
  const deps: CliDeps = {
    createDefaultAdapters: () => ({}) as AdapterRegistry,
    runPipeline: async (opts) => {
      calls.push(opts);
      return cliOutcome();
    },
  };
  const cases: Array<{ args: string[]; pattern: RegExp }> = [
    { args: ['run', '--workspace', ws, '--suite', 'bogus'], pattern: /invalid suite mode/ },
    { args: ['run', '--workspace', ws, '--suite', 'smoke', '--flow', 'basket'], pattern: /--flow is only valid with --suite merge/ },
    { args: ['resume', '--workspace', ws, '--suite', 'regression', '--ticket', 'SHOP-1'], pattern: /--ticket is only valid with --suite merge/ },
    { args: ['run', '--workspace', ws, '--suite', 'nightly', '--pr-ref', 'feat/SHOP-1-basket'], pattern: /--pr-ref is only valid with --suite merge/ },
    { args: ['run', '--workspace', ws, '--suite', 'merge', '--flow', 'Basket'], pattern: /invalid flow/ },
    { args: ['run', '--workspace', ws, '--suite', 'merge', '--flow', ''], pattern: /invalid flow/ },
    { args: ['run', '--workspace', ws, '--suite', 'merge', '--ticket', 'shop-1'], pattern: /invalid ticket key/ },
    { args: ['run', '--workspace', ws, '--suite', 'merge', '--pr-ref', 'line\nbreak'], pattern: /prRef/ },
    { args: ['run', '--workspace', ws, '--suite', 'merge', '--pr-ref', ''], pattern: /prRef/ },
  ];
  try {
    for (const { args, pattern } of cases) {
      const result = await captureMain(args, deps);
      assert.equal(result.code, EXIT_CODES.INFRA_OR_PAUSED, `${args.join(' ')}: ${result.stderr}`);
      assert.match(result.stderr, pattern, args.join(' '));
      assert.equal(result.stdout, '', `${args.join(' ')} must not emit stdout`);
    }
    assert.equal(calls.length, 0, 'invalid suite flags never reach the pipeline');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CLI subprocess: invalid suite flags exit 3 and --help lists the suite flags', () => {
  for (const args of [
    ['run', '--workspace', '/nonexistent', '--suite', 'bogus'],
    ['resume', '--workspace', '/nonexistent', '--suite', 'smoke', '--flow', 'basket'],
    ['run', '--workspace', '/nonexistent', '--suite', 'merge', '--ticket', 'bad'],
    ['run', '--workspace', '/nonexistent', '--suite', 'merge', '--pr-ref', ''],
  ]) {
    const result = spawnSync(process.execPath, ['v2/cli.ts', ...args], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(result.status, 3, `${args.join(' ')}: ${result.stderr}`);
    assert.match(result.stderr, /v2 error:/, args.join(' '));
  }
  const help = spawnSync(process.execPath, ['v2/cli.ts', '--help'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(help.status, 0);
  for (const flag of ['--suite', '--flow', '--ticket', '--pr-ref']) {
    assert.ok(help.stderr.includes(flag), `usage lacks ${flag}`);
  }
});

// ---------------------------------------------------------------- Stage 1 review fixes

test('PR ref ticket keys: known projects only, case-insensitive; UTF-8 / SHA-256 never count as a linked ticket', () => {
  assert.deepEqual(ticketProjects(['SHOP-1', 'TM-12', 'shop-2', 'bad', 'SHOP-9']), ['SHOP', 'TM']);
  assert.deepEqual(extractTicketKeys('feat/shop-12-basket', ['SHOP']), ['SHOP-12']);
  assert.deepEqual(extractTicketKeys('fix/SHOP-12', ['SHOP']), ['SHOP-12']);
  assert.deepEqual(extractTicketKeys('Shop-3 and shop-3 and SHOP-3', ['shop']), ['SHOP-3']);
  assert.deepEqual(extractTicketKeys('fix: UTF-8 decoding, SHA-256 checksum, ISO-8601 dates', ['SHOP']), []);
  assert.deepEqual(extractTicketKeys('XSHOP-1 SHOP-1x TEAM2-9 SHOP-4', ['SHOP']), ['SHOP-4']);
  assert.deepEqual(extractTicketKeys('SHOP-1', []), [], 'no known project: nothing is extracted');
  // Without known projects the strict uppercase form is kept.
  assert.deepEqual(extractTicketKeys('UTF-8'), ['UTF-8']);

  const utf = selectSuiteCases(
    SELECTION_CASES,
    validateSuiteSelectionInput({ suite: 'merge', prRef: 'fix: UTF-8 decoding and SHA-256 checksum' }),
  );
  assert.deepEqual(utf.matchedTickets, []);
  assert.equal(utf.missingTicketLink, true, 'a non-ticket token never suppresses the missing-link flag');
  assert.deepEqual(utf.selectedCaseIds, ['smoke-001', 'smoke-002']);

  const lower = selectSuiteCases(
    SELECTION_CASES,
    validateSuiteSelectionInput({ suite: 'merge', prRef: 'feat/shop-42-basket-edit' }),
  );
  assert.deepEqual(lower.matchedTickets, ['SHOP-42']);
  assert.deepEqual(lower.selectedFlows, ['basket']);
  assert.equal(lower.missingTicketLink, false);

  // An explicit --ticket makes its project known for the PR ref too.
  const explicitProject = selectSuiteCases(
    SELECTION_CASES,
    validateSuiteSelectionInput({ suite: 'merge', tickets: ['OPS-1'], prRef: 'ops-2: rotate keys' }),
  );
  assert.deepEqual(explicitProject.matchedTickets, ['OPS-1', 'OPS-2']);
});

test('prRef rejects invisible formatting, bidi, BOM and non-ASCII spaces like the app build id', () => {
  // A leading or trailing BOM / whitespace is trimmed first (String.prototype.trim), as for the app build id.
  for (const bad of ['SHOP-1​fix', 'feat/‮SHOP-1', 'SHOP﻿-1', 'SHOP-1 fix', 'SHOP-1 fix', 'a\tb', 'x\u0085y']) {
    assert.throws(
      () => validateSuiteSelectionInput({ suite: 'merge', prRef: bad }),
      /prRef must be a single-line string without control, invisible formatting or non-ASCII space characters/,
      JSON.stringify(bad),
    );
  }
  assert.equal(validateSuiteSelectionInput({ suite: 'merge', prRef: '  feat/SHOP-1 basket edit  ' }).prRef, 'feat/SHOP-1 basket edit');
});

test('merge warns when a ticket matches only blocked cases or a flow with no ready case', () => {
  const cases: TestCase[] = [
    ...SELECTION_CASES,
    caseDef('legal-900', { tickets: ['SHOP-60'], status: 'blocked', blocked_reason: 'blocked' }),
    caseDef('refund-900', { flow: 'refund', tickets: ['SHOP-61'], status: 'blocked', blocked_reason: 'blocked' }),
  ];
  const blockedOnly = selectSuiteCases(cases, validateSuiteSelectionInput({ suite: 'merge', tickets: ['SHOP-60', 'SHOP-61'] }));
  assert.deepEqual(blockedOnly.selectedCaseIds, ['smoke-001', 'smoke-002']);
  assert.deepEqual(blockedOnly.selectedFlows, ['refund']);
  assert.equal(blockedOnly.missingTicketLink, false);
  assert.deepEqual(blockedOnly.warnings, [
    'ticket SHOP-60 matched no ready cases; running smoke + other matched flows',
    'ticket SHOP-61 matched no ready cases; running smoke + other matched flows',
  ]);
  // A blocked case in a flow that has ready cases still pulls the flow in, silently.
  const viaBlocked = selectSuiteCases(cases, validateSuiteSelectionInput({ suite: 'merge', tickets: ['SHOP-3'] }));
  assert.deepEqual(viaBlocked.warnings, []);
});

test('subset suites keep only cases with a spec on disk and warn about every ready case left out', () => {
  const runnable = ['basket-001', 'basket-002', 'smoke-001', 'direct-001'];
  const smoke = selectSuiteCases(SELECTION_CASES, validateSuiteSelectionInput({ suite: 'smoke' }), { runnableCaseIds: runnable });
  assert.deepEqual(smoke.selectedCaseIds, ['smoke-001']);
  assert.deepEqual(smoke.warnings, ['1 selected ready case(s) have no automated spec in e2e/web and are not run: smoke-002']);
  assertSelectionHash(smoke);

  const merge = selectSuiteCases(
    SELECTION_CASES,
    validateSuiteSelectionInput({ suite: 'merge', tickets: ['SHOP-1'] }),
    { runnableCaseIds: runnable },
  );
  assert.deepEqual(merge.selectedCaseIds, ['basket-001', 'basket-002', 'smoke-001']);
  assert.deepEqual(merge.warnings, ['2 selected ready case(s) have no automated spec in e2e/web and are not run: basket-003, smoke-002']);
  assertSelectionHash(merge);

  const none = selectSuiteCases(SELECTION_CASES, validateSuiteSelectionInput({ suite: 'smoke' }), { runnableCaseIds: [] });
  assert.deepEqual(none.selectedCaseIds, []);

  // The full suites are never filtered: the runner picks their specs itself.
  const regression = selectSuiteCases(SELECTION_CASES, validateSuiteSelectionInput({}), { runnableCaseIds: [] });
  assert.equal(regression.selectedCaseIds, null);
  assert.deepEqual(regression.warnings, []);
});

test('workspaceSpecCaseIds reads spec headers and skips node_modules, .mock-state and symlinks', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-spec-case-ids-'));
  try {
    const web = path.join(ws, 'e2e', 'web');
    fs.mkdirSync(path.join(web, 'node_modules', 'x'), { recursive: true });
    fs.mkdirSync(path.join(web, '.mock-state'), { recursive: true });
    const spec = (id: string) => `// case: ${id}\n// tickets: [none]\n// name: ${id}\n// tags: [regression]\n`;
    fs.writeFileSync(path.join(web, 'basket-001.spec.ts'), spec('basket-001'));
    fs.writeFileSync(path.join(web, 'basket-001-copy.spec.ts'), spec('basket-001'));
    fs.writeFileSync(path.join(web, 'support.ts'), spec('support-001'));
    fs.writeFileSync(path.join(web, 'node_modules', 'x', 'dep-001.spec.ts'), spec('dep-001'));
    fs.writeFileSync(path.join(web, '.mock-state', 'state-001.spec.ts'), spec('state-001'));
    const outside = path.join(ws, 'outside-001.spec.ts');
    fs.writeFileSync(outside, spec('outside-001'));
    fs.symlinkSync(outside, path.join(web, 'outside-001.spec.ts'));
    fs.writeFileSync(path.join(web, 'noheader.spec.ts'), "import { test } from '@playwright/test';\n");
    assert.deepEqual(workspaceSpecCaseIds(ws), ['basket-001']);
    assert.deepEqual(workspaceSpecCaseIds(path.join(ws, 'missing')), []);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('runPipeline never passes a ready case without a spec to the runner and reports the selection once', async () => {
  const h = makeEngineHarness({ cases: ENGINE_CASES, notInApp: ['smoke-002', 'basket-003'] });
  try {
    const reported: SuiteSelectionResult[] = [];
    const smoke = await runPipeline(h.options({ suite: 'smoke', onSuiteSelection: (s) => reported.push(s) }));
    assert.equal(smoke.status, 'completed', smoke.message);
    assert.deepEqual(h.selections.at(-1)?.caseIds, ['smoke-001']);
    assert.deepEqual(smoke.state.executionSummary!.selectedCases, ['smoke-001']);
    assert.equal(reported.length, 1);
    assert.deepEqual(reported[0].warnings, ['1 selected ready case(s) have no automated spec in e2e/web and are not run: smoke-002']);

    const merge = await runPipeline(h.options({ suite: 'merge', tickets: ['SHOP-1'], onSuiteSelection: (s) => reported.push(s) }));
    assert.equal(merge.status, 'completed', merge.message);
    assert.deepEqual(h.selections.at(-1)?.caseIds, ['basket-001', 'basket-002', 'smoke-001']);
    assert.deepEqual(reported.at(-1)?.warnings, [
      '2 selected ready case(s) have no automated spec in e2e/web and are not run: basket-003, smoke-002',
    ]);

    // A skipped Stage 6 reports the same selection it checks for staleness.
    const fromTriage = await runPipeline(h.options({
      suite: 'merge',
      tickets: ['SHOP-1'],
      fromStage: 'triage',
      onSuiteSelection: (s) => reported.push(s),
    }));
    assert.equal(fromTriage.status, 'completed', fromTriage.message);
    assert.equal(reported.at(-1)?.selectionHash, merge.state.executionSummary!.suiteSelectionHash);

    // A run that stops before Stage 6 reports no selection.
    const before = reported.length;
    const early = await runPipeline(h.options({ suite: 'merge', toStage: 'automation', onSuiteSelection: (s) => reported.push(s) }));
    assert.equal(early.status, 'completed', early.message);
    assert.equal(reported.length, before);
  } finally {
    h.cleanup();
  }
});

test('runPipeline fails closed when every selected smoke case lacks a spec', async () => {
  const h = makeEngineHarness({ cases: ENGINE_CASES, notInApp: ['smoke-001', 'smoke-002'] });
  try {
    const outcome = await runPipeline(h.options({ suite: 'smoke' }));
    assert.equal(outcome.status, 'failed');
    assert.match(outcome.message, /matched zero runnable ready cases; refusing to run an empty suite/);
    assert.equal(h.suiteRuns, 0);
    assert.equal(resolvePipelineExitCode(outcome).code, EXIT_CODES.FAILURE);
  } finally {
    h.cleanup();
  }
});

test('executeLiveWebSuite refuses an empty or ambiguous case list before starting the runner', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-live-suite-guard-'));
  try {
    await assert.rejects(executeLiveWebSuite(ws, { caseIds: [] }), /caseIds must be a non-empty list/);
    await assert.rejects(executeLiveWebSuite(ws, { caseIds: ['a-001'], suite: 'regression' }), /mutually exclusive/);
    assert.equal(fs.existsSync(path.join(ws, 'results')), false, 'no runner started');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

const FAKE_CASES_CLI = `import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const results = process.env.MOCK_RESULTS_DIR;
fs.writeFileSync(path.join(results, 'argv.json'), JSON.stringify(args));
const i = args.indexOf('--cases');
const ids = i >= 0 ? args[i + 1].split(',') : ['full-001'];
const out = path.join(results, 'runs.jsonl');
const mode = fs.readFileSync(path.join(process.cwd(), 'fake-mode.txt'), 'utf8').trim();
const run = mode === 'drop' ? ids.slice(1) : mode === 'extra' ? [...ids, 'extra-001'] : ids;
for (const caseId of run) fs.appendFileSync(out, JSON.stringify({ caseId, ok: true, batchId: 'b' }) + '\\n');
`;

test('executeLiveWebSuite passes --cases and refuses records that differ from the selection', async (t) => {
  if (!isSandboxExecAvailable()) {
    t.skip('runner jail requires macOS sandbox-exec');
    return;
  }
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-live-suite-cases-'));
  try {
    fs.mkdirSync(path.join(ws, 'runner', 'src'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'runner', 'src', 'cli.ts'), FAKE_CASES_CLI);
    fs.mkdirSync(path.join(ws, 'results'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'fake-mode.txt'), 'exact');
    const records = await executeLiveWebSuite(ws, { caseIds: ['smoke-001', 'basket-001'] });
    assert.deepEqual(records.map((r) => r.caseId), ['smoke-001', 'basket-001']);
    const argv = JSON.parse(fs.readFileSync(path.join(ws, 'results', 'argv.json'), 'utf8')) as string[];
    assert.deepEqual(argv, ['run', '--surface', 'web', '--cases', 'smoke-001,basket-001', '--label', 'selected', '--mode', 'live']);

    fs.writeFileSync(path.join(ws, 'fake-mode.txt'), 'drop');
    await assert.rejects(
      executeLiveWebSuite(ws, { caseIds: ['smoke-001', 'basket-001'] }),
      /missing: smoke-001; unexpected: none\); refusing a partial suite/,
    );
    fs.writeFileSync(path.join(ws, 'fake-mode.txt'), 'extra');
    await assert.rejects(
      executeLiveWebSuite(ws, { caseIds: ['smoke-001'] }),
      /missing: none; unexpected: extra-001\); refusing a partial suite/,
    );

    // The full suite is unchanged: --suite regression, no case check.
    fs.writeFileSync(path.join(ws, 'fake-mode.txt'), 'exact');
    const full = await executeLiveWebSuite(ws);
    assert.deepEqual(full.map((r) => r.caseId), ['full-001']);
    const fullArgv = JSON.parse(fs.readFileSync(path.join(ws, 'results', 'argv.json'), 'utf8')) as string[];
    assert.deepEqual(fullArgv, ['run', '--surface', 'web', '--suite', 'regression', '--mode', 'live']);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('runner --cases runs every spec that carries a selected case id', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-cases-dup-'));
  try {
    const specs = path.join(dir, 'specs');
    fs.mkdirSync(specs, { recursive: true });
    const spec = (id: string, name: string) => `// case: ${id}\n// tickets: [none]\n// name: ${name}\n// tags: [regression]\n`;
    fs.writeFileSync(path.join(specs, 'a-basket-001.spec.ts'), spec('basket-001', 'first'));
    fs.writeFileSync(path.join(specs, 'b-basket-001.spec.ts'), spec('basket-001', 'second'));
    fs.writeFileSync(path.join(specs, 'smoke-001.spec.ts'), spec('smoke-001', 'smoke'));
    const recording = path.join(dir, 'recording.json');
    fs.writeFileSync(recording, JSON.stringify({
      startedAt: '2026-12-16T08:00:00Z',
      platform: 'web-chromium',
      flows: { 'basket-001': { ok: true, durationMs: 1 }, 'smoke-001': { ok: true, durationMs: 1 } },
    }));
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    childEnv.E2E_WEB_DIR = specs;
    childEnv.MOCK_RESULTS_DIR = path.join(dir, 'results');
    childEnv.MOCK_LOCK_FILE = path.join(dir, 'run.lock');
    const result = spawnSync(
      process.execPath,
      ['runner/src/cli.ts', 'run', '--surface', 'web', '--mode', 'recorded', '--recording', recording, '--cases', 'smoke-001,basket-001'],
      { cwd: ROOT, env: childEnv, encoding: 'utf8', timeout: 60000 },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const runs = fs
      .readFileSync(path.join(dir, 'results', 'runs.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { caseId: string; flow: string });
    assert.deepEqual(runs.map((r) => [r.caseId, r.flow]), [
      ['smoke-001', 'smoke-001.spec.ts'],
      ['basket-001', 'a-basket-001.spec.ts'],
      ['basket-001', 'b-basket-001.spec.ts'],
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the release hard gate holds for the requested --suite release even before Stage 6 records it', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-suite-hard-gate-'));
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  try {
    // A completed run under smoke-only: the requested hard gate alone forces policy all.
    const outcome = cliOutcome({ suiteMode: 'merge', hardGate: false });
    assert.equal(resolvePipelineExitCode(outcome, { policy: 'smoke-only' }).policy, 'smoke-only');
    assert.equal(resolvePipelineExitCode(outcome, { policy: 'smoke-only', hardGate: true }).policy, 'all');
    assert.equal(resolvePipelineExitCode(outcome, { policy: 'smoke-only', hardGate: false }).policy, 'smoke-only');

    const deps: CliDeps = {
      createDefaultAdapters: () => ({}) as AdapterRegistry,
      runPipeline: async () => outcome,
    };
    const release = await captureMain(['run', '--workspace', ws, '--suite', 'release', '--block-on-decision', 'smoke-only'], deps);
    assert.equal(release.code, 0, release.stderr || release.stdout);
    assert.match(release.stdout, /^release hard gate: decision policy all enforced \(requested smoke-only\)$/m);
    const merge = await captureMain(['run', '--workspace', ws, '--suite', 'merge', '--block-on-decision', 'smoke-only'], deps);
    assert.doesNotMatch(merge.stdout, /release hard gate/);
    const releaseAll = await captureMain(['run', '--workspace', ws, '--suite', 'release'], deps);
    assert.doesNotMatch(releaseAll.stdout, /release hard gate: decision policy/, 'nothing overridden under policy all');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('status prints the last execution suite, hard gate and missing-link flag', async () => {
  const h = makeEngineHarness({ cases: ENGINE_CASES });
  try {
    const merge = await runPipeline(h.options({ suite: 'merge' }));
    assert.equal(merge.status, 'completed', merge.message);
    const status = await captureMain(['status', '--workspace', h.ws]);
    assert.equal(status.code, 0, status.stderr);
    assert.match(status.stdout, /^last execution suite: merge: 2 case\(s\); flagged: no linked ticket or flow$/m);

    const release = await runPipeline(h.options({ suite: 'release' }));
    assert.equal(release.status, 'completed', release.message);
    const releaseStatus = await captureMain(['status', '--workspace', h.ws]);
    assert.match(releaseStatus.stdout, /^last execution suite: release: full regression suite; release hard gate$/m);
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- Stage 2 audit regressions

test('Stage 2 regressions: underscore PR branch keys, non-object input guards, executeLiveWebSuite caseId validation, symlinked e2e/web', async () => {
  // Underscore-separated branch names extract ticket keys cleanly (both with and without knownProjects).
  assert.deepEqual(extractTicketKeys('feat/SHOP-12_basket'), ['SHOP-12']);
  assert.deepEqual(extractTicketKeys('SHOP-12_fix_cart'), ['SHOP-12']);
  assert.deepEqual(extractTicketKeys('feature_SHOP-12'), ['SHOP-12']);
  assert.deepEqual(extractTicketKeys('feat/shop-12_basket', ['SHOP']), ['SHOP-12']);
  assert.deepEqual(extractTicketKeys('feature_shop-99_cleanup', ['SHOP']), ['SHOP-99']);
  assert.deepEqual(extractTicketKeys('feat/utf-8_sha-256_cleanup', ['SHOP']), []);

  // Non-plain-object inputs fail closed.
  assert.throws(() => validateSuiteSelectionInput(null as unknown as Record<string, never>), /must be an object/);
  assert.throws(() => validateSuiteSelectionInput([] as unknown as Record<string, never>), /must be an object/);

  // executeLiveWebSuite validates individual caseIds before spawning runner jail.
  await assert.rejects(executeLiveWebSuite('/tmp/unused', { caseIds: ['a-001,b-001'] }), /invalid case id/);
  await assert.rejects(executeLiveWebSuite('/tmp/unused', { caseIds: [' '] }), /invalid case id/);

  // workspaceSpecCaseIds refuses a symlinked e2e/web parent directory.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-suite-symlink-parent-'));
  try {
    const outside = path.join(root, 'outside-web');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'leak.spec.ts'), '// case: leak-001\n// tickets: []\n// name: leak\n// tags: [smoke]\n');
    const ws = path.join(root, 'ws');
    fs.mkdirSync(path.join(ws, 'e2e'), { recursive: true });
    fs.symlinkSync(outside, path.join(ws, 'e2e', 'web'));
    assert.deepEqual(workspaceSpecCaseIds(ws), [], 'symlinked e2e/web parent must not be followed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Stage 2 regressions: tracker project keys in --pr-ref, skipped Stage 6 empty subset exit 3 without callback, duplicate-caseId aggregation', async () => {
  // 1. --pr-ref matches workspace tracker project prefix even when allCases has zero ticket links.
  const noTicketCases = ENGINE_CASES.map((c) => ({ ...c, tickets: [] }));
  const h1 = makeEngineHarness({ cases: noTicketCases });
  try {
    const tracker = JSON.parse(fs.readFileSync(path.join(h1.ws, 'inputs', 'tracker', 'all-tickets.json'), 'utf8')) as {
      tickets: Array<{ key: string }>;
    };
    const trackerKey = tracker.tickets[0]?.key;
    assert.ok(trackerKey, 'fixture workspace has at least one tracker ticket');
    let seenSelection: SuiteSelectionResult | undefined;
    const res = await runPipeline(
      h1.options({
        suite: 'merge',
        prRef: `feat/${trackerKey.toLowerCase()}_refactor`,
        onSuiteSelection: (s) => {
          seenSelection = s;
        },
      }),
    );
    assert.equal(res.status, 'completed', res.message);
    assert.ok(seenSelection);
    assert.deepEqual(seenSelection.matchedTickets, [trackerKey]);
    assert.equal(seenSelection.missingTicketLink, false);
    assert.ok(seenSelection.warnings.some((w) => w.includes(`ticket ${trackerKey} matched no cases`)));
  } finally {
    h1.cleanup();
  }

  // 2. Skipped Stage 6 (--from triage --suite smoke) with 0 runnable smoke cases returns exit 3 (stale_inputs) and never fires onSuiteSelection.
  const regressionOnlyCases = ENGINE_CASES.map((c) => ({ ...c, suite: 'regression' as const, type: 'regression' as const }));
  const h2 = makeEngineHarness({ cases: regressionOnlyCases });
  try {
    const reg = await runPipeline(h2.options({ suite: 'regression' }));
    assert.equal(reg.status, 'completed', reg.message);
    let callbackFired = false;
    const skipped = await runPipeline(
      h2.options({
        fromStage: 'triage',
        suite: 'smoke',
        onSuiteSelection: () => {
          callbackFired = true;
        },
      }),
    );
    assert.equal(skipped.status, 'failed');
    assert.equal(callbackFired, false, 'onSuiteSelection must not fire when skipped Stage 6 fails staleness');
    assert.equal(resolvePipelineExitCode(skipped, { workspaceDir: h2.ws }).code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.equal(resolvePipelineExitCode(skipped, { workspaceDir: h2.ws }).reason, 'stale_inputs');
  } finally {
    h2.cleanup();
  }

  // 3. Duplicate-caseId specs: mixed (fail + pass) and dual-fail aggregate fail-wins without corrupting caseOutcomes or failingCases.
  const h3 = makeEngineHarness({ cases: ENGINE_CASES, triageDraft: true });
  try {
    // Mixed outcome: first spec fails, second spec for the same caseId passes.
    const mixed = await runPipeline(
      h3.options({
        suite: 'smoke',
        suiteExecutor: async () => [
          { caseId: 'smoke-001', ok: false, error: 'locator.click: Timeout 5000ms exceeded. (first spec)' },
          { caseId: 'smoke-001', ok: true },
          { caseId: 'smoke-002', ok: true },
        ],
      }),
    );
    assert.equal(mixed.status, 'awaiting_decision', mixed.message);
    assert.equal(mixed.state.executionSummary!.failed, 1);
    assert.deepEqual(mixed.state.executionSummary!.failingCases, ['smoke-001']);
    assert.equal(mixed.state.executionSummary!.caseOutcomes?.['smoke-001'], 'failed', 'fail must win over later pass');

    // Dual failure on same caseId: deduplicated failingCases, skipped Stage 6 stays consistent.
    const dual = await runPipeline(
      h3.options({
        suite: 'smoke',
        appBuild: 'sha-dual',
        suiteExecutor: async () => [
          { caseId: 'smoke-001', ok: false, error: 'locator.click: Timeout 5000ms exceeded. (err-a)' },
          { caseId: 'smoke-001', ok: false, error: 'locator.click: Timeout 5000ms exceeded. (err-b)' },
          { caseId: 'smoke-002', ok: true },
        ],
      }),
    );
    assert.equal(dual.status, 'awaiting_decision', dual.message);
    assert.equal(dual.state.executionSummary!.failed, 1);
    assert.deepEqual(dual.state.executionSummary!.failingCases, ['smoke-001']);
    assert.equal(dual.state.executionSummary!.total, 2);

    // Skipping Stage 6 (--only verify) on the dual-failure summary succeeds without false evidence staleness.
    const verifyAfterDual = await runPipeline(h3.options({ onlyStage: 'verify', suite: 'smoke', appBuild: 'sha-dual' }));
    assert.equal(verifyAfterDual.status, 'awaiting_decision', verifyAfterDual.message);
    assert.equal(verifyAfterDual.staleInputs, undefined);
  } finally {
    h3.cleanup();
  }
});
