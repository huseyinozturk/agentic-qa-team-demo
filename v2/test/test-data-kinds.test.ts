// Ticket #223: test data kinds per case and reset only where needed
// (docs/real-world-adoption.md section 1 "Test data", section 2, section 3).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  TEST_DATA_KINDS,
  validateAreaCasesOutput,
  type AuditOutput,
  type TestCase,
} from '../schemas.ts';
import {
  MAX_TEST_DATA_CONFIG_BYTES,
  RESET_POLICIES,
  TEST_DATA_CONFIG_PATH,
  planSpecResets,
  resolveWorkspaceTestDataPlan,
  validateResetPolicy,
  validateWorkspaceTestDataConfig,
  type ResetPolicy,
  type WorkspaceTestDataPlan,
} from '../orchestrator/test-data.ts';
import { main, reopenRepairTransition, type CliDeps } from '../cli.ts';
import {
  predictedSpecSequence,
  runPipeline,
  workspaceSpecCaseOrder,
  type EngineOptions,
  type EngineOutcome,
} from '../orchestrator/engine.ts';
import { EXIT_CODES, resolvePipelineExitCode } from '../exit-codes.ts';
import { loadRunState, saveRunState } from '../orchestrator/state.ts';
import { controlDirFor, initWorkspace } from '../orchestrator/workspace.ts';
import {
  EMPTY_USAGE,
  FakeAdapter,
  type AdapterRegistry,
  type AdapterResult,
  type JobRequest,
} from '../adapters/index.ts';
import {
  buildRunnerResetPlan,
  executeLiveWebSuite,
  resetPlanCases,
  type RunRecord,
  type SuiteSelectionContext,
} from '../orchestrator/runner.ts';
import { buildBwrapArgs } from '../adapters/sandbox-backend.ts';
import {
  effectiveResetBefore,
  resolveRunnerResetDecisions,
  shouldResetBeforeSpec,
  validateRunnerResetPolicy,
} from '../../runner/src/webrun.ts';
import { loadWebFlows } from '../../runner/src/webflows.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tmpDirs: string[] = [];
const tmpDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
};
process.on('exit', () => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

// ---------------------------------------------------------------- schema validation

function validAreaCases(caseExtra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    area: 'basket',
    rules: [{ rule_id: 'R1', source: 'PRD §1.1', condition: 'basket has an item', expected: 'item shown' }],
    cases: [{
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
      ...caseExtra,
    }],
    clarifications: [],
  };
}

test('TestCase.data_kind and needs_clean_state validate and stay optional', () => {
  assert.deepEqual([...TEST_DATA_KINDS], ['reusable', 'ephemeral', 'created-and-kept']);
  assert.equal(validateAreaCasesOutput(validAreaCases()).ok, true, 'omitted fields stay valid');
  for (const kind of TEST_DATA_KINDS) {
    const result = validateAreaCasesOutput(validAreaCases({ data_kind: kind, needs_clean_state: true }));
    assert.equal(result.ok, true, `${kind}: ${result.errors.join('; ')}`);
  }
  assert.equal(validateAreaCasesOutput(validAreaCases({ needs_clean_state: false })).ok, true);
  for (const bad of ['bogus', 'Reusable', '', 'created_and_kept', 42, null, true, '__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    const result = validateAreaCasesOutput(validAreaCases({ data_kind: bad }));
    assert.equal(result.ok, false, JSON.stringify(bad));
    assert.match(result.errors.join('; '), /data_kind invalid/, JSON.stringify(bad));
  }
  for (const bad of ['true', 1, 0, null, {}, []]) {
    const result = validateAreaCasesOutput(validAreaCases({ needs_clean_state: bad }));
    assert.equal(result.ok, false, JSON.stringify(bad));
    assert.match(result.errors.join('; '), /needs_clean_state must be boolean/, JSON.stringify(bad));
  }
});

// ---------------------------------------------------------------- reset policy and planning

test('validateResetPolicy defaults to per-spec and rejects unknown, prototype and non-string values', () => {
  assert.deepEqual([...RESET_POLICIES], ['per-spec', 'flow-aware']);
  assert.equal(validateResetPolicy(undefined), 'per-spec');
  assert.equal(validateResetPolicy('per-spec'), 'per-spec');
  assert.equal(validateResetPolicy('flow-aware'), 'flow-aware');
  for (const bad of ['', 'PER-SPEC', 'bogus', '__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty', 42, null, true, {}, []]) {
    assert.throws(() => validateResetPolicy(bad), /invalid reset policy/, String(bad));
  }
});

test('planSpecResets per-spec resets before every spec', () => {
  const specs = [
    { caseId: 'basket-001', flow: 'basket', dataKind: 'reusable' as const },
    { caseId: 'basket-002', flow: 'basket', dataKind: 'ephemeral' as const, needsCleanState: true },
    { caseId: 'basket-003' },
  ];
  const decisions = planSpecResets(specs, 'per-spec');
  assert.equal(decisions.length, 3);
  for (const decision of decisions) {
    assert.equal(decision.resetBefore, true);
    assert.equal(decision.reason, 'per-spec');
  }
  assert.deepEqual(decisions.map((d) => d.flow), ['basket', 'basket', null]);
  assert.deepEqual(decisions.map((d) => d.dataKind), ['reusable', 'ephemeral', null]);
  assert.equal(decisions[1].needsCleanState, true);
  assert.equal(decisions[0].needsCleanState, false);
});

test('planSpecResets flow-aware shares same-flow state, resets after created-and-kept and unclassified cases, and reuses clean state', () => {
  const sameFlowAfterCreated = planSpecResets([
    { caseId: 'checkout-001', flow: 'checkout', dataKind: 'created-and-kept' },
    { caseId: 'checkout-002', flow: 'checkout', dataKind: 'ephemeral' },
    { caseId: 'orders-001', flow: 'orders', dataKind: 'reusable' },
    { caseId: 'direct-001', dataKind: 'reusable' },
  ], 'flow-aware');
  assert.deepEqual(
    sameFlowAfterCreated.map((d) => [d.caseId, d.resetBefore, d.reason]),
    [
      ['checkout-001', true, 'batch-start'],
      ['checkout-002', false, 'shared-flow-state'],
      ['orders-001', true, 'prior-created-and-kept'],
      ['direct-001', false, 'clean-state-reused'],
    ],
  );

  const cleanReuse = planSpecResets([
    { caseId: 'basket-001', flow: 'basket', dataKind: 'reusable' },
    { caseId: 'checkout-001', flow: 'checkout', dataKind: 'ephemeral' },
    { caseId: 'direct-001', dataKind: 'reusable' },
  ], 'flow-aware');
  assert.deepEqual(
    cleanReuse.map((d) => [d.caseId, d.resetBefore, d.reason]),
    [
      ['basket-001', true, 'batch-start'],
      ['checkout-001', false, 'clean-state-reused'],
      ['direct-001', false, 'clean-state-reused'],
    ],
  );

  const needsClean = planSpecResets([
    { caseId: 'basket-001', flow: 'basket', dataKind: 'reusable' },
    { caseId: 'basket-002', flow: 'basket', dataKind: 'reusable', needsCleanState: true },
    { caseId: 'basket-003', flow: 'basket', dataKind: 'ephemeral' },
  ], 'flow-aware');
  assert.deepEqual(
    needsClean.map((d) => [d.caseId, d.resetBefore, d.reason]),
    [
      ['basket-001', true, 'batch-start'],
      ['basket-002', true, 'needs-clean-state'],
      ['basket-003', false, 'shared-flow-state'],
    ],
  );

  const unclassified = planSpecResets([
    { caseId: 'basket-001', flow: 'basket', dataKind: 'reusable' },
    { caseId: 'basket-002', flow: 'basket' },
    { caseId: 'checkout-001', flow: 'checkout', dataKind: 'reusable' },
    { caseId: 'orders-001', flow: 'orders', dataKind: 'ephemeral' },
  ], 'flow-aware');
  assert.deepEqual(
    unclassified.map((d) => [d.caseId, d.resetBefore, d.reason]),
    [
      ['basket-001', true, 'batch-start'],
      ['basket-002', false, 'shared-flow-state'],
      ['checkout-001', true, 'prior-unclassified-case'],
      ['orders-001', false, 'clean-state-reused'],
    ],
  );

  const unclassifiedFirst = planSpecResets([
    { caseId: 'basket-001', flow: 'basket', dataKind: 'reusable' },
    { caseId: 'checkout-001' },
    { caseId: 'orders-001', dataKind: 'reusable' },
  ], 'flow-aware');
  assert.deepEqual(
    unclassifiedFirst.map((d) => [d.caseId, d.resetBefore, d.reason]),
    [
      ['basket-001', true, 'batch-start'],
      ['checkout-001', true, 'unclassified-case'],
      ['orders-001', true, 'prior-unclassified-case'],
    ],
  );

  const createdThenFlowless = planSpecResets([
    { caseId: 'checkout-001', flow: 'checkout', dataKind: 'created-and-kept' },
    { caseId: 'direct-001', dataKind: 'reusable' },
  ], 'flow-aware');
  assert.deepEqual(
    createdThenFlowless.map((d) => [d.caseId, d.resetBefore, d.reason]),
    [
      ['checkout-001', true, 'batch-start'],
      ['direct-001', true, 'prior-created-and-kept'],
    ],
  );

  assert.throws(() => planSpecResets([{ caseId: 'basket-001' }], 'bogus' as ResetPolicy), /invalid reset policy/);
  assert.throws(
    () => planSpecResets([{ caseId: 'basket-001', dataKind: 'bogus' as never }], 'flow-aware'),
    /dataKind is invalid/,
  );
});

// ---------------------------------------------------------------- project config and workspace plan

function writeConfig(ws: string, value: unknown): string {
  const file = path.join(ws, ...TEST_DATA_CONFIG_PATH.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

function caseRecord(id: string, overrides: Partial<TestCase> = {}): TestCase {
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

const PLAN_CASES: TestCase[] = [
  caseRecord('basket-001', { flow: 'basket', data_kind: 'reusable' }),
  caseRecord('basket-002', { flow: 'basket', data_kind: 'ephemeral' }),
  caseRecord('checkout-001', { flow: 'checkout', data_kind: 'created-and-kept' }),
  caseRecord('direct-001'),
];

test('resolveWorkspaceTestDataPlan merges case fields with post-authoring inputs/test-data.json overrides and hashes canonically', () => {
  const ws = tmpDir('v2-test-data-plan-');
  const ids = PLAN_CASES.map((c) => c.id);

  const absent = resolveWorkspaceTestDataPlan(ws, ids, PLAN_CASES);
  assert.equal(absent.resetPolicy, 'per-spec');
  assert.equal(absent.configPresent, false);
  assert.equal(absent.configHash, 'none');
  assert.equal(absent.resets, 4);
  assert.equal(absent.sharedStateSpecs, 0);
  assert.match(absent.resetPlanHash, /^[a-f0-9]{64}$/);
  assert.deepEqual(absent.decisions.map((d) => d.reason), ['per-spec', 'per-spec', 'per-spec', 'per-spec']);
  assert.equal(validateWorkspaceTestDataConfig(ws), null);

  writeConfig(ws, {
    version: 1,
    reset_policy: 'flow-aware',
    cases: {
      'basket-002': { needs_clean_state: true },
      'direct-001': { data_kind: 'reusable' },
      'checkout-001': { data_kind: 'reusable' },
    },
  });
  const config = validateWorkspaceTestDataConfig(ws);
  assert.equal(config?.reset_policy, 'flow-aware');
  assert.deepEqual(config?.cases?.['basket-002'], { needs_clean_state: true });

  const flowAware = resolveWorkspaceTestDataPlan(ws, ids, PLAN_CASES);
  assert.equal(flowAware.resetPolicy, 'flow-aware', 'config default applies without a CLI policy');
  assert.equal(flowAware.configPresent, true);
  assert.match(flowAware.configHash, /^[a-f0-9]{64}$/);
  assert.deepEqual(
    flowAware.decisions.map((d) => [d.caseId, d.flow, d.dataKind, d.needsCleanState, d.resetBefore, d.reason]),
    [
      ['basket-001', 'basket', 'reusable', false, true, 'batch-start'],
      ['basket-002', 'basket', 'ephemeral', true, true, 'needs-clean-state'],
      ['checkout-001', 'checkout', 'reusable', false, false, 'clean-state-reused'],
      ['direct-001', null, 'reusable', false, false, 'clean-state-reused'],
    ],
  );
  assert.equal(flowAware.resets, 2);
  assert.equal(flowAware.sharedStateSpecs, 2);
  assert.match(flowAware.resetPlanHash, /^[a-f0-9]{64}$/);
  assert.notEqual(flowAware.resetPlanHash, absent.resetPlanHash);
  assert.equal(resolveWorkspaceTestDataPlan(ws, ids, PLAN_CASES).resetPlanHash, flowAware.resetPlanHash, 'deterministic');

  const explicitPerSpec = resolveWorkspaceTestDataPlan(ws, ids, PLAN_CASES, { resetPolicy: 'per-spec' });
  assert.equal(explicitPerSpec.resetPolicy, 'per-spec', 'explicit policy wins over config default');
  assert.notEqual(explicitPerSpec.resetPlanHash, flowAware.resetPlanHash);
  assert.equal(
    explicitPerSpec.resetPlanHash,
    resolveWorkspaceTestDataPlan(ws, ids, PLAN_CASES, { resetPolicy: 'per-spec' }).resetPlanHash,
  );

  // The raw config bytes are part of the hash: whitespace alone reruns Stage 6.
  const file = path.join(ws, ...TEST_DATA_CONFIG_PATH.split('/'));
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
  fs.writeFileSync(file, JSON.stringify(parsed, null, 2));
  const pretty = resolveWorkspaceTestDataPlan(ws, ids, PLAN_CASES, { resetPolicy: 'flow-aware' });
  assert.notEqual(pretty.resetPlanHash, flowAware.resetPlanHash);

  // Decision order is part of the hash.
  const reversed = resolveWorkspaceTestDataPlan(ws, [...ids].reverse(), PLAN_CASES, { resetPolicy: 'per-spec' });
  assert.notEqual(reversed.resetPlanHash, explicitPerSpec.resetPlanHash);

  assert.equal(validateResetPolicy('flow-aware'), 'flow-aware');
});

test('inputs/test-data.json fails closed on symlinks, special files, invalid UTF-8/JSON, unknown keys and prototype keys', () => {
  const ws = tmpDir('v2-test-data-config-');
  const file = path.join(ws, ...TEST_DATA_CONFIG_PATH.split('/'));
  const outside = path.join(ws, 'outside.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });

  // Missing file is the only accepted absence.
  assert.equal(validateWorkspaceTestDataConfig(ws), null);
  fs.symlinkSync(outside, file);
  fs.writeFileSync(outside, '{"version":1}\n');
  assert.throws(() => validateWorkspaceTestDataConfig(ws), /inputs\/test-data\.json: a symlink in the path is refused/);
  fs.unlinkSync(file);

  // A symlinked inputs directory is refused even when it points inside.
  fs.rmSync(path.join(ws, 'inputs'), { recursive: true, force: true });
  const realInputs = path.join(ws, 'real-inputs');
  fs.mkdirSync(realInputs);
  fs.writeFileSync(path.join(realInputs, 'test-data.json'), '{"version":1}\n');
  fs.symlinkSync(realInputs, path.join(ws, 'inputs'));
  assert.throws(() => validateWorkspaceTestDataConfig(ws), /symlink in the path is refused/);
  fs.unlinkSync(path.join(ws, 'inputs'));
  fs.renameSync(realInputs, path.join(ws, 'inputs'));
  const realFile = path.join(ws, 'inputs', 'test-data.json');

  // A directory is not a regular file.
  fs.rmSync(realFile);
  fs.mkdirSync(realFile);
  assert.throws(() => validateWorkspaceTestDataConfig(ws), /inputs\/test-data\.json: not a regular file/);
  fs.rmSync(realFile, { recursive: true, force: true });

  for (const bad of [
    '',
    '{"version":',
    '  \n',
  ]) {
    fs.writeFileSync(realFile, bad);
    assert.throws(() => validateWorkspaceTestDataConfig(ws), /inputs\/test-data\.json: not valid UTF-8 JSON/);
  }
  fs.writeFileSync(realFile, Buffer.from([0x22, 0xff, 0x22]));
  assert.throws(() => validateWorkspaceTestDataConfig(ws), /inputs\/test-data\.json: not valid UTF-8 JSON/);

  for (const [label, value, pattern] of [
    ['not an object', '[]', /root must be a JSON object/],
    ['version', { version: 2 }, /version must be 1/],
    ['unknown root field', { version: 1, extra: true }, /unknown field "extra"/],
    ['cases type', { version: 1, cases: [] }, /cases must be an object/],
    ['invalid case id', { version: 1, cases: { 'Bad-1': {} } }, /invalid case id/],
    ['unknown case field', { version: 1, cases: { 'basket-001': { flow: 'x' } } }, /unknown field "flow"/],
    ['invalid data_kind', { version: 1, cases: { 'basket-001': { data_kind: 'bogus' } } }, /data_kind invalid/],
    ['invalid needs_clean_state', { version: 1, cases: { 'basket-001': { needs_clean_state: 'yes' } } }, /needs_clean_state must be boolean/],
    ['invalid reset_policy', { version: 1, reset_policy: 'sometimes' }, /invalid reset policy/],
  ] as const) {
    writeConfig(ws, value);
    assert.throws(() => validateWorkspaceTestDataConfig(ws), pattern, label);
  }

  // Prototype keys are refused at every level, including JSON.parse's own key.
  for (const raw of [
    '{"version":1,"__proto__":{"polluted":true}}',
    '{"version":1,"cases":{"__proto__":{}}}',
    '{"version":1,"cases":{"basket-001":{"constructor":{}}}}',
    '{"version":1,"cases":{"basket-001":{"data_kind":"reusable","__proto__":{}}}}',
  ]) {
    fs.writeFileSync(realFile, raw);
    assert.throws(() => validateWorkspaceTestDataConfig(ws), /prototype key/, raw);
  }
  assert.equal(({} as Record<string, unknown>).polluted, undefined);

  // Size cap.
  writeConfig(ws, JSON.stringify({
    version: 1,
    cases: { 'basket-001': { data_kind: 'reusable' } },
    padding: 'x'.repeat(MAX_TEST_DATA_CONFIG_BYTES),
  }));
  assert.throws(() => validateWorkspaceTestDataConfig(ws), /exceeds 262144 byte limit/);
  fs.rmSync(realFile);
  writeConfig(ws, { version: 1 });
  assert.deepEqual(validateWorkspaceTestDataConfig(ws), { version: 1 });

  // A non-directory inputs path is fail-closed, not "missing".
  const ws2 = tmpDir('v2-test-data-config-file-');
  fs.writeFileSync(path.join(ws2, 'inputs'), 'not a directory');
  assert.throws(() => validateWorkspaceTestDataConfig(ws2), /parent segment is not a directory/);
});

// ---------------------------------------------------------------- engine integration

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

const ENGINE_CASES: TestCase[] = [
  caseRecord('basket-001', { flow: 'basket', data_kind: 'reusable' }),
  caseRecord('basket-002', { flow: 'basket', data_kind: 'ephemeral' }),
  caseRecord('checkout-001', { flow: 'checkout', data_kind: 'created-and-kept' }),
  caseRecord('direct-001', { data_kind: 'reusable' }),
  caseRecord('smoke-001', { suite: 'smoke', type: 'smoke', flow: 'home', data_kind: 'reusable' }),
];

type EngineHarness = {
  root: string;
  ws: string;
  calls: JobRequest[];
  plans: WorkspaceTestDataPlan[];
  selections: Array<SuiteSelectionContext | undefined>;
  get suiteRuns(): number;
  options: (extra?: Partial<EngineOptions>) => EngineOptions;
  cleanup: () => void;
};

function makeEngineHarness(): EngineHarness {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-test-data-e2e-'));
  tmpDirs.push(root);
  const ws = path.join(root, 'ws');
  initWorkspace('baseline-clean', ws);
  const active = activeTicketKeys(ws);
  const calls: JobRequest[] = [];
  const plans: WorkspaceTestDataPlan[] = [];
  const selections: Array<SuiteSelectionContext | undefined> = [];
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
        cases: ENGINE_CASES,
        clarifications: [],
      });
    }
    if (req.role.id === 'automation-web' || req.role.id === 'automation-api') {
      const kind = req.role.id === 'automation-web' ? 'web' : 'api';
      const readyCases = ENGINE_CASES.filter((c) => c.status === 'ready' && (kind === 'api' ? c.type === 'api' : c.type !== 'api'));
      const specs = readyCases.map((c) => {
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
    if (req.role.id === 'auditor') {
      const parsed: AuditOutput = {
        auditor_model: 'fake-auditor',
        verdict: 'agree',
        checks_performed: { cases_checked: 1, specs_checked: 1, findings_checked: 0 },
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
    plans,
    selections,
    get suiteRuns() { return suiteRuns; },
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
        const ids = selection?.caseIds ?? ENGINE_CASES.map((c) => c.id);
        return ids.map((caseId): RunRecord => ({ caseId, ok: true }));
      },
      onResetPlan: (plan) => plans.push(plan),
      ...extra,
    }),
  };
  return h;
}

test('runPipeline: Stage 6 reset policy and inputs/test-data.json changes rerun, unchanged plans reuse the checkpoint', async () => {
  const h = makeEngineHarness();
  try {
    const first = await runPipeline(h.options());
    assert.equal(first.status, 'completed', first.message);
    assert.equal(h.suiteRuns, 1);
    const sum1 = first.state.executionSummary!;
    assert.equal(sum1.resetPolicy, 'per-spec');
    assert.match(sum1.resetPlanHash!, /^[a-f0-9]{64}$/);
    assert.equal(h.selections.at(-1)?.resetPolicy, 'per-spec');
    assert.equal(h.selections.at(-1)?.resetPlan?.length, 5);
    assert.ok(h.selections.at(-1)?.resetPlan?.every((d) => d.resetBefore && d.reason === 'per-spec'));
    assert.equal(h.plans.at(-1)?.resetPlanHash, sum1.resetPlanHash);
    assert.equal(h.plans.at(-1)?.resets, 5);
    assert.equal(h.plans.at(-1)?.sharedStateSpecs, 0);
    const exec1 = sum1.executionId;
    const hashPerSpec = sum1.resetPlanHash!;

    const same = await runPipeline(h.options());
    assert.equal(same.status, 'completed', same.message);
    assert.equal(h.suiteRuns, 1, 'unchanged per-spec plan reuses the checkpoint');
    assert.equal(same.state.executionSummary!.executionId, exec1);

    const flowAware = await runPipeline(h.options({ resetPolicy: 'flow-aware' }));
    assert.equal(flowAware.status, 'completed', flowAware.message);
    assert.equal(h.suiteRuns, 2, 'switching reset policy reruns Stage 6');
    const sum2 = flowAware.state.executionSummary!;
    assert.equal(sum2.resetPolicy, 'flow-aware');
    assert.match(sum2.resetPlanHash!, /^[a-f0-9]{64}$/);
    assert.notEqual(sum2.resetPlanHash, hashPerSpec);
    assert.notEqual(sum2.executionId, exec1);
    const flowSelection = h.selections.at(-1)!;
    assert.equal(flowSelection.resetPolicy, 'flow-aware');
    assert.deepEqual(
      flowSelection.resetPlan?.map((d) => [d.caseId, d.resetBefore, d.reason]),
      [
        ['basket-001', true, 'batch-start'],
        ['basket-002', false, 'shared-flow-state'],
        ['checkout-001', false, 'clean-state-reused'],
        ['direct-001', true, 'prior-created-and-kept'],
        ['smoke-001', false, 'clean-state-reused'],
      ],
    );
    assert.equal(h.plans.at(-1)?.resets, 2);
    assert.equal(h.plans.at(-1)?.sharedStateSpecs, 3);
    const hashFlow = sum2.resetPlanHash!;
    const exec2 = sum2.executionId;

    const flowSame = await runPipeline(h.options({ resetPolicy: 'flow-aware' }));
    assert.equal(flowSame.status, 'completed', flowSame.message);
    assert.equal(h.suiteRuns, 2, 'unchanged flow-aware plan reuses the checkpoint');
    assert.equal(flowSame.state.executionSummary!.executionId, exec2);

    writeConfig(h.ws, { version: 1, cases: { 'basket-002': { needs_clean_state: true } } });
    const withConfig = await runPipeline(h.options({ resetPolicy: 'flow-aware' }));
    assert.equal(withConfig.status, 'completed', withConfig.message);
    assert.equal(h.suiteRuns, 3, 'inputs/test-data.json changes rerun Stage 6');
    const sum3 = withConfig.state.executionSummary!;
    assert.notEqual(sum3.resetPlanHash, hashFlow);
    assert.notEqual(sum3.executionId, exec2);
    assert.equal(h.plans.at(-1)?.configPresent, true);
    assert.deepEqual(
      h.selections.at(-1)?.resetPlan?.map((d) => [d.caseId, d.resetBefore, d.reason]),
      [
        ['basket-001', true, 'batch-start'],
        ['basket-002', true, 'needs-clean-state'],
        ['checkout-001', false, 'clean-state-reused'],
        ['direct-001', true, 'prior-created-and-kept'],
        ['smoke-001', false, 'clean-state-reused'],
      ],
    );
    const hashFlowConfig = sum3.resetPlanHash!;
    const exec3 = sum3.executionId;

    const configSame = await runPipeline(h.options({ resetPolicy: 'flow-aware' }));
    assert.equal(configSame.status, 'completed', configSame.message);
    assert.equal(h.suiteRuns, 3, 'unchanged config plan reuses the checkpoint');
    assert.equal(configSame.state.executionSummary!.executionId, exec3);

    const configDefaultPerSpec = await runPipeline(h.options());
    assert.equal(configDefaultPerSpec.status, 'completed', configDefaultPerSpec.message);
    assert.equal(h.suiteRuns, 4, 'config present changes the default plan identity');
    assert.equal(configDefaultPerSpec.state.executionSummary!.resetPolicy, 'per-spec');
    assert.notEqual(configDefaultPerSpec.state.executionSummary!.resetPlanHash, hashFlowConfig);

    const backToFlow = await runPipeline(h.options({ resetPolicy: 'flow-aware' }));
    assert.equal(backToFlow.status, 'completed', backToFlow.message);
    assert.equal(h.suiteRuns, 5);
    assert.equal(backToFlow.state.executionSummary!.resetPlanHash, hashFlowConfig, 'same policy and config reproduce the hash');
  } finally {
    h.cleanup();
  }
});

test('skipped Stage 6 detects test-data-reset-plan staleness and legacy summaries reuse only for the old default', async () => {
  const h = makeEngineHarness();
  try {
    const first = await runPipeline(h.options());
    assert.equal(first.status, 'completed', first.message);
    assert.equal(h.suiteRuns, 1);
    const controlDir = controlDirFor(h.ws);
    const hash1 = first.state.executionSummary!.resetPlanHash!;

    const fresh = await runPipeline(h.options({ fromStage: 'triage' }));
    assert.equal(fresh.status, 'completed', fresh.message);
    assert.equal(h.suiteRuns, 1);

    const changedPolicy = await runPipeline(h.options({ fromStage: 'triage', resetPolicy: 'flow-aware' }));
    assert.equal(changedPolicy.status, 'failed');
    assert.ok(changedPolicy.staleInputs?.some((item) => item.changedSources.includes('test-data-reset-plan')));
    assert.match(changedPolicy.message, /test-data-reset-plan/);
    const staleExit = resolvePipelineExitCode(changedPolicy);
    assert.equal(staleExit.code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.equal(staleExit.reason, 'stale_inputs');

    // A legacy summary without the hash is accepted only for per-spec with no config.
    const legacy = loadRunState(controlDir);
    delete legacy.executionSummary!.resetPlanHash;
    saveRunState(controlDir, legacy);
    const legacyFresh = await runPipeline(h.options({ fromStage: 'triage' }));
    assert.equal(legacyFresh.status, 'completed', legacyFresh.message);
    assert.equal(h.suiteRuns, 1, 'legacy per-spec summary without config is reusable');

    writeConfig(h.ws, { version: 1, cases: { 'basket-002': { data_kind: 'reusable' } } });
    const legacyWithConfig = await runPipeline(h.options({ fromStage: 'triage' }));
    assert.equal(legacyWithConfig.status, 'failed');
    assert.ok(legacyWithConfig.staleInputs?.some((item) => item.changedSources.includes('test-data-reset-plan')));

    fs.rmSync(path.join(h.ws, ...TEST_DATA_CONFIG_PATH.split('/')));
    const legacyFlow = loadRunState(controlDir);
    delete legacyFlow.executionSummary!.resetPlanHash;
    saveRunState(controlDir, legacyFlow);
    const legacyFlowAware = await runPipeline(h.options({ fromStage: 'triage', resetPolicy: 'flow-aware' }));
    assert.equal(legacyFlowAware.status, 'failed');
    assert.ok(legacyFlowAware.staleInputs?.some((item) => item.changedSources.includes('test-data-reset-plan')));

    const fullFlow = await runPipeline(h.options({ resetPolicy: 'flow-aware' }));
    assert.equal(fullFlow.status, 'completed', fullFlow.message);
    assert.equal(h.suiteRuns, 2);
    assert.notEqual(fullFlow.state.executionSummary!.resetPlanHash, hash1);

    // A resume that omits --reset-policy after a flow-aware run is per-spec: stale, never reused,
    // and the reset plan callback never fires for a stale failure.
    const plansBeforeOmitted = h.plans.length;
    const omitted = await runPipeline(h.options({ fromStage: 'triage' }));
    assert.equal(omitted.status, 'failed');
    assert.ok(omitted.staleInputs?.some((item) => item.changedSources.includes('test-data-reset-plan')));
    assert.equal(h.plans.length, plansBeforeOmitted, 'onResetPlan does not fire on a stale skipped Stage 6');

    // Config change after a flow-aware checkpoint is stale on a skipped Stage 6 too.
    writeConfig(h.ws, { version: 1, cases: { 'basket-001': { needs_clean_state: true } } });
    const configStale = await runPipeline(h.options({ fromStage: 'triage', resetPolicy: 'flow-aware' }));
    assert.equal(configStale.status, 'failed');
    assert.ok(configStale.staleInputs?.some((item) => item.changedSources.includes('test-data-reset-plan')));
    assert.equal(h.plans.length, plansBeforeOmitted);

    // inputs/test-data.json may choose flow-aware itself: an omitted --reset-policy then runs
    // flow-aware, and a legacy summary without the hash is never reused for it.
    writeConfig(h.ws, { version: 1, reset_policy: 'flow-aware' });
    const configPolicy = await runPipeline(h.options());
    assert.equal(configPolicy.status, 'completed', configPolicy.message);
    assert.equal(h.suiteRuns, 3);
    assert.equal(configPolicy.state.executionSummary!.resetPolicy, 'flow-aware');
    assert.equal(h.selections.at(-1)?.resetPolicy, 'flow-aware');
    const legacyConfigPolicy = loadRunState(controlDir);
    delete legacyConfigPolicy.executionSummary!.resetPlanHash;
    saveRunState(controlDir, legacyConfigPolicy);
    const legacyConfigFlow = await runPipeline(h.options({ fromStage: 'triage' }));
    assert.equal(legacyConfigFlow.status, 'failed');
    assert.ok(legacyConfigFlow.staleInputs?.some((item) => item.changedSources.includes('test-data-reset-plan')));
    const legacyConfigRerun = await runPipeline(h.options());
    assert.equal(legacyConfigRerun.status, 'completed', legacyConfigRerun.message);
    assert.equal(h.suiteRuns, 4, 'a legacy summary is never reused for a config-chosen flow-aware policy');
  } finally {
    h.cleanup();
  }
});

test('reopenRepairTransition preserves resetPolicy and resetPlanHash; same policy reuses the rerun checkpoint', async () => {
  const h = makeEngineHarness();
  try {
    writeConfig(h.ws, { version: 1, cases: { 'basket-002': { needs_clean_state: true } } });
    const first = await runPipeline(h.options({ resetPolicy: 'flow-aware' }));
    assert.equal(first.status, 'completed', first.message);
    assert.equal(h.suiteRuns, 1);
    const prior = first.state.executionSummary!;
    assert.equal(prior.resetPolicy, 'flow-aware');
    assert.match(prior.resetPlanHash!, /^[a-f0-9]{64}$/);

    const controlDir = controlDirFor(h.ws);
    const state = loadRunState(controlDir);
    const repairExecutionId = 'exec-repair-reset-plan';
    reopenRepairTransition(h.ws, state, {
      caseId: 'basket-001',
      area: 'shop',
      executionId: repairExecutionId,
      result: { caseId: 'basket-001', ok: true },
    });
    saveRunState(controlDir, state);

    const approved = loadRunState(controlDir).executionSummary!;
    assert.equal(approved.resetPolicy, 'flow-aware');
    assert.equal(approved.resetPlanHash, prior.resetPlanHash);
    assert.equal(approved.executionId, repairExecutionId);

    const resumed = await runPipeline(h.options({ resetPolicy: 'flow-aware' }));
    assert.equal(resumed.status, 'completed', resumed.message);
    assert.equal(h.suiteRuns, 1, 'same reset plan reuses the single-case rerun');
    assert.equal(resumed.state.executionSummary!.executionId, repairExecutionId);

    const changed = await runPipeline(h.options());
    assert.equal(changed.status, 'completed', changed.message);
    assert.equal(h.suiteRuns, 2, 'a changed reset policy reruns the full suite');
    assert.equal(changed.state.executionSummary!.resetPolicy, 'per-spec');
  } finally {
    h.cleanup();
  }
});

test('runPipeline fails fast on invalid reset policy or broken inputs/test-data.json before any model turn', async () => {
  const h = makeEngineHarness();
  try {
    await assert.rejects(
      runPipeline(h.options({ resetPolicy: 'bogus' as ResetPolicy })),
      /invalid reset policy/,
    );
    assert.equal(h.calls.length, 0, 'invalid reset policy spent no model turn');
    assert.equal(h.suiteRuns, 0);

    const file = path.join(h.ws, ...TEST_DATA_CONFIG_PATH.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"version":');
    await assert.rejects(runPipeline(h.options()), /inputs\/test-data\.json: not valid UTF-8 JSON/);
    fs.rmSync(file);
    const outside = path.join(h.root, 'outside-test-data.json');
    fs.writeFileSync(outside, '{"version":1}\n');
    fs.symlinkSync(outside, file);
    await assert.rejects(runPipeline(h.options()), /inputs\/test-data\.json: a symlink in the path is refused/);
    fs.unlinkSync(file);
    fs.writeFileSync(file, '{"version":1,"cases":{"basket-001":{"__proto__":{}}}}');
    await assert.rejects(runPipeline(h.options()), /prototype key/);
    assert.equal(h.calls.length, 0, 'no model turn was spent');
    assert.equal(h.suiteRuns, 0, 'Stage 6 never ran');
    assert.equal(loadRunState(controlDirFor(h.ws)).executionSummary, undefined);
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- runner helpers and CLI

test('runner reset helpers plan per-spec and fallback flow-aware decisions fail closed', () => {
  assert.equal(validateRunnerResetPolicy(undefined), 'per-spec');
  assert.equal(validateRunnerResetPolicy('per-spec'), 'per-spec');
  assert.equal(validateRunnerResetPolicy('flow-aware'), 'flow-aware');
  for (const bad of ['bogus', '__proto__', 'constructor', 'toString', '', 42, null]) {
    assert.throws(() => validateRunnerResetPolicy(bad), /invalid reset policy/, String(bad));
  }
  assert.equal(shouldResetBeforeSpec(undefined), true, 'missing decisions fail closed to a reset');
  assert.equal(shouldResetBeforeSpec({ caseId: 'a-001', resetBefore: true }), true);
  assert.equal(shouldResetBeforeSpec({ caseId: 'a-001', resetBefore: false }), false);

  const perSpec = resolveRunnerResetDecisions(
    [{ caseId: 'a-001' }, { caseId: 'a-002' }],
    'per-spec',
  );
  assert.ok(perSpec.every((d) => d.resetBefore && d.reason === 'per-spec'));

  const fallback = resolveRunnerResetDecisions(
    [{ caseId: 'a-001' }, { caseId: 'a-002' }],
    'flow-aware',
  );
  assert.deepEqual(
    fallback.map((d) => [d.caseId, d.resetBefore, d.reason]),
    [
      ['a-001', true, 'batch-start'],
      ['a-002', true, 'prior-unclassified-case'],
    ],
    'unclassified specs fail closed to a reset',
  );

  const sharedFlow = resolveRunnerResetDecisions(
    [
      { caseId: 'a-001', flow: 'basket', dataKind: 'created-and-kept' },
      { caseId: 'a-002', flow: 'basket', dataKind: 'ephemeral' },
    ],
    'flow-aware',
  );
  assert.deepEqual(
    sharedFlow.map((d) => [d.caseId, d.resetBefore, d.reason]),
    [['a-001', true, 'batch-start'], ['a-002', false, 'shared-flow-state']],
  );

  const fromPlan = resolveRunnerResetDecisions(
    [{ caseId: 'a-001' }, { caseId: 'a-002' }],
    'flow-aware',
    [
      { caseId: 'a-002', dataKind: 'ephemeral' },
      { caseId: 'a-001', dataKind: 'reusable' },
    ],
  );
  assert.deepEqual(
    fromPlan.map((d) => [d.caseId, d.resetBefore, d.dataKind, d.reason]),
    [
      ['a-001', true, 'reusable', 'batch-start'],
      ['a-002', false, 'ephemeral', 'clean-state-reused'],
    ],
    'the runner plans over the order it runs, not the order the plan lists',
  );
  assert.throws(
    () => resolveRunnerResetDecisions([{ caseId: 'a-001' }, { caseId: 'a-002' }], 'flow-aware', [
      { caseId: 'a-001' },
    ]),
    /missing case\(s\): a-002/,
  );
  assert.throws(
    () => resolveRunnerResetDecisions([{ caseId: 'a-001' }], 'flow-aware', [{ caseId: 'a-001' }, { caseId: 'a-001' }]),
    /duplicate case a-001/,
  );
  // Plan attributes replace spec header comments: a planted header cannot skip a reset.
  const planWins = resolveRunnerResetDecisions(
    [
      { caseId: 'a-001', dataKind: 'reusable' },
      { caseId: 'a-002', flow: 'basket', dataKind: 'reusable' },
    ],
    'flow-aware',
    [{ caseId: 'a-001', dataKind: 'created-and-kept' }, { caseId: 'a-002' }],
  );
  assert.deepEqual(
    planWins.map((d) => [d.caseId, d.resetBefore, d.reason]),
    [['a-001', true, 'batch-start'], ['a-002', true, 'prior-created-and-kept']],
  );
});

const RECORDED_RECORDING = {
  startedAt: '2026-12-16T08:00:00Z',
  platform: 'web-chromium',
  flows: {
    'signin-001': { ok: true, durationMs: 1 },
    'catalog-001': { ok: true, durationMs: 1 },
    'cart-001': { ok: true, durationMs: 1 },
  },
};

function runnerSpawn(
  dir: string,
  args: string[],
  extraEnv: NodeJS.ProcessEnv = {},
): { status: number | null; stdout: string; stderr: string } {
  return spawnSync(
    process.execPath,
    ['runner/src/cli.ts', 'run', '--surface', 'web', ...args],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        MOCK_RESULTS_DIR: path.join(dir, 'results'),
        MOCK_LOCK_FILE: path.join(dir, 'run.lock'),
        ...extraEnv,
      },
      encoding: 'utf8',
      timeout: 60000,
    },
  );
}

test('runner recorded mode validates --reset-policy/--reset-plan and records resetBefore and dataKind', () => {
  const dir = tmpDir('v2-runner-reset-plan-');
  const recording = path.join(dir, 'recording.json');
  fs.writeFileSync(recording, JSON.stringify(RECORDED_RECORDING));
  const planFile = path.join(dir, 'reset-plan.json');
  fs.writeFileSync(planFile, JSON.stringify({
    version: 1,
    policy: 'flow-aware',
    cases: [
      { caseId: 'catalog-001', dataKind: 'reusable' },
      { caseId: 'signin-001', dataKind: 'ephemeral' },
    ],
  }));
  const base = ['--mode', 'recorded', '--recording', recording];

  const ok = runnerSpawn(dir, [...base, '--cases', 'catalog-001,signin-001', '--reset-policy', 'flow-aware', '--reset-plan', planFile, '--label', 'plan-check']);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  type RunnerRecord = RunRecord & { suite?: string };
  const runs = fs
    .readFileSync(path.join(dir, 'results', 'runs.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as RunnerRecord);
  assert.deepEqual(
    runs.map((r) => [r.caseId, r.resetBefore, r.dataKind]),
    [
      ['catalog-001', true, 'reusable'],
      ['signin-001', false, 'ephemeral'],
    ],
  );

  // Plan only (without --reset-policy) uses the plan's policy; the default per-spec records a reset.
  const planOnly = runnerSpawn(dir, [...base, '--cases', 'catalog-001', '--reset-plan', planFile, '--label', 'plan-only']);
  assert.equal(planOnly.status, 0, planOnly.stdout + planOnly.stderr);
  const defaultRun = runnerSpawn(dir, [...base, '--cases', 'signin-001', '--label', 'default-policy']);
  assert.equal(defaultRun.status, 0, defaultRun.stdout + defaultRun.stderr);
  const fallback = runnerSpawn(dir, [...base, '--cases', 'catalog-001,signin-001', '--reset-policy', 'flow-aware', '--label', 'fallback-flow']);
  assert.equal(fallback.status, 0, fallback.stdout + fallback.stderr);
  const allRuns = fs
    .readFileSync(path.join(dir, 'results', 'runs.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as RunnerRecord);
  const byLabel = (label: string) => allRuns.filter((r) => r.suite === label);
  assert.deepEqual(byLabel('plan-only').map((r) => [r.caseId, r.resetBefore, r.dataKind]), [['catalog-001', true, 'reusable']]);
  assert.deepEqual(byLabel('default-policy').map((r) => [r.caseId, r.resetBefore, 'dataKind' in r]), [['signin-001', true, false]]);
  assert.deepEqual(
    byLabel('fallback-flow').map((r) => [r.caseId, r.resetBefore, r.dataKind]),
    [['catalog-001', true, undefined], ['signin-001', true, undefined]],
    'flow-aware without a plan fails closed to resets',
  );

  // Every invalid flag/plan form exits 2 and appends no record.
  const invalidDir = tmpDir('v2-runner-reset-invalid-');
  const invalidRecording = path.join(invalidDir, 'recording.json');
  fs.writeFileSync(invalidRecording, JSON.stringify(RECORDED_RECORDING));
  const corrupt = path.join(invalidDir, 'corrupt.json');
  fs.writeFileSync(corrupt, '{"version":1,');
  const wrongVersion = path.join(invalidDir, 'wrong-version.json');
  fs.writeFileSync(wrongVersion, JSON.stringify({ version: 2, policy: 'flow-aware', cases: [] }));
  const missingCase = path.join(invalidDir, 'missing-case.json');
  fs.writeFileSync(missingCase, JSON.stringify({
    version: 1,
    policy: 'flow-aware',
    cases: [{ caseId: 'signin-001' }],
  }));
  const mismatchPlan = path.join(invalidDir, 'mismatch.json');
  fs.writeFileSync(mismatchPlan, JSON.stringify({
    version: 1,
    policy: 'flow-aware',
    cases: [{ caseId: 'signin-001' }, { caseId: 'catalog-001' }],
  }));
  const badDecision = path.join(invalidDir, 'bad-decision.json');
  fs.writeFileSync(badDecision, JSON.stringify({
    version: 1,
    policy: 'flow-aware',
    cases: [{ caseId: 'signin-001', needsCleanState: 'yes' }],
  }));
  const legacyDecisions = path.join(invalidDir, 'legacy-decisions.json');
  fs.writeFileSync(legacyDecisions, JSON.stringify({
    version: 1,
    policy: 'flow-aware',
    decisions: [{ caseId: 'signin-001', resetBefore: false }],
  }));
  const decisionFields = path.join(invalidDir, 'decision-fields.json');
  fs.writeFileSync(decisionFields, JSON.stringify({
    version: 1,
    policy: 'flow-aware',
    cases: [{ caseId: 'signin-001', resetBefore: false }, { caseId: 'catalog-001' }],
  }));
  const duplicatePlan = path.join(invalidDir, 'duplicate.json');
  fs.writeFileSync(duplicatePlan, JSON.stringify({
    version: 1,
    policy: 'flow-aware',
    cases: [{ caseId: 'signin-001' }, { caseId: 'signin-001' }, { caseId: 'catalog-001' }],
  }));
  const badFlow = path.join(invalidDir, 'bad-flow.json');
  fs.writeFileSync(badFlow, JSON.stringify({
    version: 1,
    policy: 'flow-aware',
    cases: [{ caseId: 'signin-001', flow: 'Basket Flow' }, { caseId: 'catalog-001' }],
  }));
  const prototypePlan = path.join(invalidDir, 'prototype.json');
  fs.writeFileSync(prototypePlan, '{"version":1,"policy":"flow-aware","__proto__":{"x":1},"cases":[]}');
  const prototypeCase = path.join(invalidDir, 'prototype-case.json');
  fs.writeFileSync(prototypeCase, '{"version":1,"policy":"flow-aware","cases":[{"caseId":"signin-001","__proto__":{"x":1}}]}');
  const oversized = path.join(invalidDir, 'oversized.json');
  fs.writeFileSync(oversized, JSON.stringify({
    version: 1,
    policy: 'flow-aware',
    cases: [{ caseId: 'signin-001', flow: 'x'.repeat(300 * 1024) }],
  }));
  const nonUtf8 = path.join(invalidDir, 'non-utf8.json');
  fs.writeFileSync(nonUtf8, Buffer.from([0x7b, 0xff, 0x7d]));
  const symlinkPlan = path.join(invalidDir, 'symlink.json');
  fs.symlinkSync(planFile, symlinkPlan);
  const dirPlan = path.join(invalidDir, 'dir-plan');
  fs.mkdirSync(dirPlan);

  const invalidBase = ['--mode', 'recorded', '--recording', invalidRecording, '--cases', 'signin-001,catalog-001'];
  const invalidCases: Array<[string, string[], RegExp]> = [
    ['invalid policy', ['--reset-policy', 'bogus'], /invalid reset policy/],
    ['empty policy', ['--reset-policy', ''], /invalid reset policy/],
    ['missing policy value', ['--reset-policy'], /--reset-policy requires a value/],
    ['missing plan file', ['--reset-plan', path.join(invalidDir, 'no-such.json')], /reset plan file not readable/],
    ['directory plan', ['--reset-plan', dirPlan], /not a regular file/],
    ['symlinked plan', ['--reset-plan', symlinkPlan], /symlink \(refused\)/],
    ['corrupt plan', ['--reset-plan', corrupt], /not valid UTF-8 JSON/],
    ['non-utf8 plan', ['--reset-plan', nonUtf8], /not valid UTF-8 JSON/],
    ['wrong version', ['--reset-policy', 'flow-aware', '--reset-plan', wrongVersion], /version must be 1/],
    ['missing batch case', ['--reset-policy', 'flow-aware', '--reset-plan', missingCase], /missing case\(s\): catalog-001/],
    ['policy mismatch', ['--reset-policy', 'per-spec', '--reset-plan', mismatchPlan], /does not match/],
    ['bad case attribute', ['--reset-policy', 'flow-aware', '--reset-plan', badDecision], /needsCleanState must be boolean/],
    ['precomputed decisions', ['--reset-policy', 'flow-aware', '--reset-plan', legacyDecisions], /unknown field "decisions"/],
    ['decision fields', ['--reset-policy', 'flow-aware', '--reset-plan', decisionFields], /unknown field "resetBefore"/],
    ['duplicate case', ['--reset-policy', 'flow-aware', '--reset-plan', duplicatePlan], /duplicate case "signin-001"/],
    ['bad flow', ['--reset-policy', 'flow-aware', '--reset-plan', badFlow], /flow must be lowercase kebab-case/],
    ['prototype key', ['--reset-policy', 'flow-aware', '--reset-plan', prototypePlan], /prototype key/],
    ['prototype case key', ['--reset-policy', 'flow-aware', '--reset-plan', prototypeCase], /prototype key/],
    ['oversized plan', ['--reset-policy', 'flow-aware', '--reset-plan', oversized], /exceeds 262144 byte limit/],
    ['missing plan value', ['--reset-plan'], /--reset-plan requires a file path/],
  ];
  for (const [label, extra, pattern] of invalidCases) {
    const result = runnerSpawn(invalidDir, [...invalidBase, ...extra]);
    assert.equal(result.status, 2, `${label}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, pattern, label);
  }
  assert.equal(fs.existsSync(path.join(invalidDir, 'results', 'runs.jsonl')), false, 'invalid invocations write no runs');
});

test('runner flow-aware fallback reads optional spec header comments', () => {
  const dir = tmpDir('v2-runner-header-plan-');
  const specs = path.join(dir, 'specs');
  fs.mkdirSync(specs, { recursive: true });
  const spec = (id: string, flow: string, dataKind: string, needsClean = false) => [
    `// case: ${id}`,
    '// tickets: [TM-104]',
    `// name: ${id}`,
    '// tags: [regression]',
    `// flow: ${flow}`,
    `// data-kind: ${dataKind}`,
    `// needs-clean-state: ${needsClean ? 'true' : 'false'}`,
    "import { test, expect } from '@playwright/test';",
    `test('${id}', async ({ page }) => { await expect(page.getByTestId('cart-badge')).toHaveText('0'); });`,
  ].join('\n');
  fs.writeFileSync(path.join(specs, 'fake-001-header.spec.ts'), spec('fake-001', 'basket', 'created-and-kept'));
  fs.writeFileSync(path.join(specs, 'fake-002-header.spec.ts'), spec('fake-002', 'basket', 'ephemeral'));
  fs.writeFileSync(path.join(specs, 'fake-003-header.spec.ts'), spec('fake-003', 'checkout', 'reusable'));
  const recording = path.join(dir, 'recording.json');
  fs.writeFileSync(recording, JSON.stringify({
    startedAt: '2026-12-16T08:00:00Z',
    platform: 'web-chromium',
    flows: {
      'fake-001': { ok: true, durationMs: 1 },
      'fake-002': { ok: true, durationMs: 1 },
      'fake-003': { ok: true, durationMs: 1 },
    },
  }));
  const result = runnerSpawn(
    dir,
    ['--mode', 'recorded', '--recording', recording, '--cases', 'fake-001,fake-002,fake-003', '--reset-policy', 'flow-aware', '--label', 'headers'],
    { E2E_WEB_DIR: specs },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const runs = fs
    .readFileSync(path.join(dir, 'results', 'runs.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as RunRecord);
  assert.deepEqual(
    runs.map((r) => [r.caseId, r.resetBefore, r.dataKind]),
    [
      ['fake-001', true, 'created-and-kept'],
      ['fake-002', false, 'ephemeral'],
      ['fake-003', true, 'reusable'],
    ],
  );
});

test('runner live mode calls /admin/reset only for specs with resetBefore true', async () => {
  const dir = tmpDir('v2-runner-live-reset-');
  const specs = path.join(dir, 'specs');
  const results = path.join(dir, 'results');
  const output = path.join(dir, 'pw-output');
  const bin = path.join(dir, 'bin');
  const order = path.join(dir, 'order.log');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(specs, { recursive: true });
  const goodHeader = [
    '// case: fake-001',
    '// tickets: [TM-104]',
    '// name: A fake spec for lint tests',
    '// tags: [regression]',
  ].join('\n');
  const goodBody = "import { test, expect } from '@playwright/test';\ntest('fake', async ({ page }) => { await expect(page.getByTestId('cart-badge')).toHaveText('0'); });";
  for (const id of ['fake-001', 'fake-002', 'fake-003']) {
    fs.writeFileSync(
      path.join(specs, `${id}-live.spec.ts`),
      `${goodHeader.replace('fake-001', id)}\n${goodBody}\n`,
    );
  }
  fs.writeFileSync(
    path.join(bin, 'npx'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const file = process.argv.slice(2).find((a) => a.includes('fake-'));
fs.appendFileSync(${JSON.stringify(order)}, 'spec ' + path.basename(file) + '\\n');
fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_NAME, JSON.stringify({ suites: [{ specs: [{ tests: [{ results: [{ status: 'passed' }] }] }] }] }));
`,
    { mode: 0o755 },
  );

  const json = (res: ServerResponse, body: unknown): void => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const backend = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/admin/reset') {
      fs.appendFileSync(order, 'reset\n');
      json(res, { reset: true });
    } else if (req.method === 'GET' && req.url === '/flags') {
      json(res, { flags: {} });
    } else if (req.method === 'POST' && req.url === '/admin/sync') {
      json(res, { imported: 0, updated: 0, skipped: 0 });
    } else if (req.method === 'GET' && req.url === '/admin/config') {
      json(res, { paymentUrl: 'http://127.0.0.1:1', shippingUrl: 'http://127.0.0.1:1', sellersUrl: 'http://127.0.0.1:1' });
    } else if (req.method === 'POST' && req.url === '/admin/config') {
      json(res, { ok: true });
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  const service = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/admin/state') {
      json(res, { mode: 'none' });
    } else if (req.method === 'POST' && req.url === '/admin/clear') {
      json(res, { cleared: true });
    } else if (req.method === 'POST' && req.url === '/admin/mode') {
      json(res, { mode: 'none' });
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve));
  await new Promise<void>((resolve) => service.listen(0, '127.0.0.1', resolve));
  const backendPort = (backend.address() as AddressInfo).port;
  const servicePort = (service.address() as AddressInfo).port;
  const planFile = path.join(dir, 'plan.json');
  fs.writeFileSync(planFile, JSON.stringify({
    version: 1,
    policy: 'flow-aware',
    cases: [
      { caseId: 'fake-001', dataKind: 'reusable' },
      { caseId: 'fake-002', dataKind: 'ephemeral' },
      { caseId: 'fake-003', dataKind: 'reusable', needsCleanState: true },
    ],
  }));
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    MOCK_RESULTS_DIR: results,
    MOCK_LOCK_FILE: path.join(dir, 'run.lock'),
    PW_OUTPUT_DIR: output,
    E2E_WEB_DIR: specs,
    BE_PORT: String(backendPort),
    PAYMENT_PORT: String(servicePort),
    SELLERS_PORT: String(servicePort),
    SHIPPING_PORT: String(servicePort),
  };
  const cli = (args: string[]) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['runner/src/cli.ts', 'run', '--surface', 'web', ...args],
        { cwd: ROOT, env },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });
  try {
    const r = await cli([
      '--cases', 'fake-001,fake-002,fake-003',
      '--mode', 'live',
      '--reset-policy', 'flow-aware',
      '--reset-plan', planFile,
      '--label', 'live-reset',
    ]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const entries = fs.readFileSync(order, 'utf8').trim().split('\n');
    assert.deepEqual(entries, [
      'reset', 'spec fake-001-live.spec.ts',
      'spec fake-002-live.spec.ts',
      'reset', 'spec fake-003-live.spec.ts',
    ], 'the backend resets only before specs whose decision asks for it');
    const runs = fs
      .readFileSync(path.join(results, 'runs.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as RunRecord);
    assert.deepEqual(
      runs.map((rec) => [rec.caseId, rec.ok, rec.resetBefore, rec.dataKind]),
      [
        ['fake-001', true, true, 'reusable'],
        ['fake-002', true, false, 'ephemeral'],
        ['fake-003', true, true, 'reusable'],
      ],
    );
  } finally {
    await new Promise<void>((resolve) => backend.close(() => resolve()));
    await new Promise<void>((resolve) => service.close(() => resolve()));
  }
});

// ---------------------------------------------------------------- v2 CLI wiring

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

function cliOutcome(extra: Record<string, unknown> = {}): EngineOutcome {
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
        resetPolicy: 'per-spec',
        resetPlanHash: 'p'.repeat(64),
        ranAt: '2026-12-16T00:00:00.000Z',
        ...extra,
      },
    },
  };
}

test('CLI run and resume forward --reset-policy, print a flow-aware plan and reject invalid values with exit 3', async () => {
  const ws = tmpDir('v2-test-data-cli-');
  fs.mkdirSync(ws, { recursive: true });
  const calls: EngineOptions[] = [];
  const plan: WorkspaceTestDataPlan = {
    resetPolicy: 'flow-aware',
    configPresent: false,
    configHash: 'none',
    decisions: [],
    resets: 1,
    sharedStateSpecs: 1,
    resetPlanHash: 'h'.repeat(64),
    unknownConfigCaseIds: [],
  };
  const deps: CliDeps = {
    createDefaultAdapters: () => ({}) as AdapterRegistry,
    runPipeline: async (opts) => {
      calls.push(opts);
      if (opts.resetPolicy === 'flow-aware') opts.onResetPlan?.(plan);
      return cliOutcome();
    },
  };

  const run = await captureMain(['run', '--workspace', ws, '--reset-policy', 'flow-aware'], deps);
  assert.equal(run.code, 0, run.stderr || run.stdout);
  assert.equal(calls.at(-1)?.resetPolicy, 'flow-aware');
  assert.match(run.stdout, /^reset policy: flow-aware \(1 reset\(s\), 1 shared-state spec\(s\) planned\)$/m);

  const resume = await captureMain(['resume', '--workspace', ws, '--reset-policy', 'flow-aware'], deps);
  assert.equal(resume.code, 0, resume.stderr || resume.stdout);
  assert.equal(calls.at(-1)?.resetPolicy, 'flow-aware');
  assert.match(resume.stdout, /^reset policy: flow-aware \(1 reset\(s\), 1 shared-state spec\(s\) planned\)$/m);

  const defaultRun = await captureMain(['run', '--workspace', ws], deps);
  assert.equal(defaultRun.code, 0, defaultRun.stderr || defaultRun.stdout);
  assert.equal(calls.at(-1)?.resetPolicy, undefined);
  assert.doesNotMatch(defaultRun.stdout, /^reset policy:/m);

  const explicitPerSpec = await captureMain(['run', '--workspace', ws, '--reset-policy', 'per-spec'], deps);
  assert.equal(explicitPerSpec.code, 0, explicitPerSpec.stderr || explicitPerSpec.stdout);
  assert.equal(calls.at(-1)?.resetPolicy, 'per-spec');
  assert.doesNotMatch(explicitPerSpec.stdout, /^reset policy:/m);

  const before = calls.length;
  for (const args of [
    ['run', '--workspace', ws, '--reset-policy', 'bogus'],
    ['run', '--workspace', ws, '--reset-policy', ''],
    ['run', '--workspace', ws, '--reset-policy', '__proto__'],
    ['resume', '--workspace', ws, '--reset-policy', 'bogus'],
  ]) {
    const result = await captureMain(args, deps);
    assert.equal(result.code, EXIT_CODES.INFRA_OR_PAUSED, `${args.join(' ')}: ${result.stderr}`);
    assert.match(result.stderr, /invalid reset policy/, args.join(' '));
  }
  assert.equal(calls.length, before, 'invalid --reset-policy never reaches the pipeline');
});

test('CLI status prints the recorded reset policy and status --json includes it', async () => {
  const root = tmpDir('v2-test-data-status-');
  const ws = path.join(root, 'ws');
  initWorkspace('baseline-clean', ws);
  const controlDir = controlDirFor(ws);
  const state = loadRunState(controlDir);
  state.executionSummary = {
    total: 1,
    passed: 1,
    failed: 0,
    failingCases: [],
    executionId: 'exec-status',
    specHash: 's',
    flagsHash: 'f',
    resetPolicy: 'flow-aware',
    resetPlanHash: 'a'.repeat(64),
    ranAt: '2026-12-16T00:00:00.000Z',
  };
  saveRunState(controlDir, state);

  const human = await captureMain(['status', '--workspace', ws]);
  assert.equal(human.code, 0, human.stderr || human.stdout);
  assert.match(human.stdout, /^reset policy: flow-aware$/m);

  const json = await captureMain(['status', '--workspace', ws, '--json']);
  assert.equal(json.code, 0, json.stderr || json.stdout);
  const parsed = JSON.parse(json.stdout) as {
    state: { executionSummary: { resetPolicy?: string; resetPlanHash?: string } };
  };
  assert.equal(parsed.state.executionSummary.resetPolicy, 'flow-aware');
  assert.equal(parsed.state.executionSummary.resetPlanHash, 'a'.repeat(64));
});

test('CLI subprocess: invalid --reset-policy exits 3 and --help lists the flag', () => {
  for (const cmd of ['run', 'resume']) {
    const result = spawnSync(
      process.execPath,
      ['v2/cli.ts', cmd, '--workspace', '/nonexistent', '--reset-policy', 'bogus'],
      { cwd: ROOT, encoding: 'utf8' },
    );
    assert.equal(result.status, 3, `${cmd}: ${result.stderr}`);
    assert.match(result.stderr, /v2 error: .*invalid reset policy/);
  }
  const help = spawnSync(process.execPath, ['v2/cli.ts', '--help'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(help.status, 0);
  for (const flag of ['--reset-policy', 'per-spec|flow-aware']) {
    assert.ok(help.stderr.includes(flag), `usage lacks ${flag}`);
  }
});

// ---------------------------------------------------------------- Stage 1 review regressions

function plainSpec(caseId: string, tags = '[regression]'): string {
  return [
    `// case: ${caseId}`,
    '// tickets: [TM-104]',
    `// name: ${caseId}`,
    `// tags: ${tags}`,
    "import { test, expect } from '@playwright/test';",
    `test('${caseId}', async ({ page }) => { await expect(page.getByTestId('cart-badge')).toHaveText('0'); });`,
    '',
  ].join('\n');
}

function readRuns(dir: string): Array<RunRecord & { suite?: string; resetReason?: string }> {
  return fs
    .readFileSync(path.join(dir, 'results', 'runs.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as RunRecord & { suite?: string; resetReason?: string });
}

test('the engine-built reset plan is accepted by the runner and carries attributes, not decisions', () => {
  const decisions = planSpecResets(
    [
      { caseId: 'catalog-001', flow: 'shop', dataKind: 'reusable' },
      { caseId: 'signin-001', flow: 'shop', dataKind: 'ephemeral', needsCleanState: true },
      { caseId: 'cart-001' },
    ],
    'flow-aware',
  );
  const plan = buildRunnerResetPlan(decisions);
  assert.deepEqual(plan, {
    version: 1,
    policy: 'flow-aware',
    cases: [
      { caseId: 'catalog-001', flow: 'shop', dataKind: 'reusable' },
      { caseId: 'signin-001', flow: 'shop', dataKind: 'ephemeral', needsCleanState: true },
      { caseId: 'cart-001' },
    ],
  });
  for (const item of plan.cases) {
    assert.equal('resetBefore' in item, false, 'precomputed decisions never reach the runner');
  }

  const dir = tmpDir('v2-runner-engine-plan-');
  const recording = path.join(dir, 'recording.json');
  fs.writeFileSync(recording, JSON.stringify(RECORDED_RECORDING));
  const planFile = path.join(dir, 'reset-plan.json');
  fs.writeFileSync(planFile, JSON.stringify(plan, null, 2) + '\n');
  const result = runnerSpawn(dir, [
    '--mode', 'recorded', '--recording', recording,
    '--cases', 'signin-001,catalog-001,cart-001',
    '--reset-policy', 'flow-aware', '--reset-plan', planFile, '--label', 'engine-plan',
  ]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(
    readRuns(dir).map((r) => [r.caseId, r.resetBefore, r.resetReason]),
    [
      ['signin-001', true, 'batch-start'],
      ['catalog-001', false, 'shared-flow-state'],
      ['cart-001', true, 'unclassified-case'],
    ],
    'the runner plans over its own order (signin-001 first), not the engine order',
  );

  // Duplicate decisions of one case collapse to one entry; conflicting ones fail closed.
  const duplicated = planSpecResets([{ caseId: 'dup-001', dataKind: 'reusable' }, { caseId: 'dup-001', dataKind: 'reusable' }], 'flow-aware');
  assert.deepEqual(resetPlanCases(duplicated), [{ caseId: 'dup-001', dataKind: 'reusable' }]);
  assert.throws(
    () => resetPlanCases([...duplicated, { ...duplicated[0], dataKind: 'created-and-kept' }]),
    /conflicting attributes for dup-001/,
  );
  assert.throws(() => resetPlanCases([{ ...duplicated[0], caseId: '' }]), /has no caseId/);
});

test('runner flow-aware resets follow the executed spec order, every duplicate spec and failures', () => {
  // 1. Execution order differs from the plan order: the first executed spec always resets.
  const orderDir = tmpDir('v2-runner-order-');
  const orderSpecs = path.join(orderDir, 'specs');
  fs.mkdirSync(orderSpecs, { recursive: true });
  fs.writeFileSync(path.join(orderSpecs, 'alpha-001.spec.ts'), plainSpec('alpha-001'));
  fs.writeFileSync(path.join(orderSpecs, 'beta-001.spec.ts'), plainSpec('beta-001'));
  const orderRecording = path.join(orderDir, 'recording.json');
  fs.writeFileSync(orderRecording, JSON.stringify({
    startedAt: '2026-12-16T08:00:00Z',
    platform: 'web-chromium',
    flows: { 'alpha-001': { ok: true, durationMs: 1 }, 'beta-001': { ok: true, durationMs: 1 } },
  }));
  const orderPlan = path.join(orderDir, 'plan.json');
  fs.writeFileSync(orderPlan, JSON.stringify({
    version: 1,
    policy: 'flow-aware',
    // Listed beta first: a plan computed in this order would let alpha run with no reset.
    cases: [{ caseId: 'beta-001', dataKind: 'reusable' }, { caseId: 'alpha-001', dataKind: 'created-and-kept' }],
  }));
  const ordered = runnerSpawn(
    orderDir,
    ['--mode', 'recorded', '--recording', orderRecording, '--suite', 'regression', '--reset-policy', 'flow-aware', '--reset-plan', orderPlan],
    { E2E_WEB_DIR: orderSpecs },
  );
  assert.equal(ordered.status, 0, ordered.stdout + ordered.stderr);
  assert.deepEqual(
    readRuns(orderDir).map((r) => [r.caseId, r.resetBefore, r.resetReason]),
    [['alpha-001', true, 'batch-start'], ['beta-001', true, 'prior-created-and-kept']],
  );

  // 2. Two specs carrying one case id: the second spec sees the first one's kept data.
  const dupDir = tmpDir('v2-runner-dup-');
  const dupSpecs = path.join(dupDir, 'specs');
  fs.mkdirSync(dupSpecs, { recursive: true });
  fs.writeFileSync(path.join(dupSpecs, 'dup-001-a.spec.ts'), plainSpec('dup-001'));
  fs.writeFileSync(path.join(dupSpecs, 'dup-001-b.spec.ts'), plainSpec('dup-001'));
  fs.writeFileSync(path.join(dupSpecs, 'zed-001.spec.ts'), plainSpec('zed-001'));
  const dupRecording = path.join(dupDir, 'recording.json');
  fs.writeFileSync(dupRecording, JSON.stringify({
    startedAt: '2026-12-16T08:00:00Z',
    platform: 'web-chromium',
    flows: { 'dup-001': { ok: true, durationMs: 1 }, 'zed-001': { ok: true, durationMs: 1 } },
  }));
  const dupPlan = path.join(dupDir, 'plan.json');
  fs.writeFileSync(dupPlan, JSON.stringify({
    version: 1,
    policy: 'flow-aware',
    cases: [{ caseId: 'zed-001', dataKind: 'reusable' }, { caseId: 'dup-001', dataKind: 'created-and-kept' }],
  }));
  const dup = runnerSpawn(
    dupDir,
    ['--mode', 'recorded', '--recording', dupRecording, '--cases', 'zed-001,dup-001', '--reset-policy', 'flow-aware', '--reset-plan', dupPlan],
    { E2E_WEB_DIR: dupSpecs },
  );
  assert.equal(dup.status, 0, dup.stdout + dup.stderr);
  assert.deepEqual(
    readRuns(dupDir).map((r) => [r.caseId, r.resetBefore, r.resetReason]),
    [
      ['zed-001', true, 'batch-start'],
      ['dup-001', false, 'clean-state-reused'],
      ['dup-001', true, 'prior-created-and-kept'],
    ],
  );

  // 3. A failed spec may skip its own clean-up: the next spec resets unless it continues the flow.
  const failDir = tmpDir('v2-runner-fail-');
  const failSpecs = path.join(failDir, 'specs');
  fs.mkdirSync(failSpecs, { recursive: true });
  for (const id of ['fail-001', 'next-001', 'flowa-001', 'flowb-001']) {
    fs.writeFileSync(path.join(failSpecs, `${id}.spec.ts`), plainSpec(id));
  }
  const failRecording = path.join(failDir, 'recording.json');
  fs.writeFileSync(failRecording, JSON.stringify({
    startedAt: '2026-12-16T08:00:00Z',
    platform: 'web-chromium',
    flows: {
      'fail-001': { ok: false, durationMs: 1, error: 'boom' },
      'next-001': { ok: true, durationMs: 1 },
      'flowa-001': { ok: false, durationMs: 1, error: 'boom' },
      'flowb-001': { ok: true, durationMs: 1 },
    },
  }));
  const failPlan = path.join(failDir, 'plan.json');
  fs.writeFileSync(failPlan, JSON.stringify({
    version: 1,
    policy: 'flow-aware',
    cases: [
      { caseId: 'fail-001', dataKind: 'ephemeral' },
      { caseId: 'next-001', dataKind: 'reusable' },
      { caseId: 'flowa-001', flow: 'order', dataKind: 'created-and-kept' },
      { caseId: 'flowb-001', flow: 'order', dataKind: 'reusable' },
    ],
  }));
  const failed = runnerSpawn(
    failDir,
    [
      '--mode', 'recorded', '--recording', failRecording,
      '--cases', 'fail-001,next-001,flowa-001,flowb-001',
      '--reset-policy', 'flow-aware', '--reset-plan', failPlan,
    ],
    { E2E_WEB_DIR: failSpecs },
  );
  assert.equal(failed.status, 0, failed.stdout + failed.stderr);
  assert.deepEqual(
    readRuns(failDir).map((r) => [r.caseId, r.ok, r.resetBefore, r.resetReason]),
    [
      ['fail-001', false, true, 'batch-start'],
      ['next-001', true, true, 'prior-spec-failed'],
      ['flowa-001', false, false, 'clean-state-reused'],
      ['flowb-001', true, false, 'shared-flow-state'],
    ],
  );

  assert.deepEqual(effectiveResetBefore(undefined, false), { resetBefore: true, reason: 'no-decision' });
  assert.deepEqual(
    effectiveResetBefore({ caseId: 'a-001', resetBefore: false, reason: 'clean-state-reused' }, true),
    { resetBefore: true, reason: 'prior-spec-failed' },
  );
  assert.deepEqual(
    effectiveResetBefore({ caseId: 'a-001', resetBefore: false, reason: 'shared-flow-state' }, true),
    { resetBefore: false, reason: 'shared-flow-state' },
  );
});

test('the engine predicts the runner spec order: code-unit file order and every duplicate spec', () => {
  const ws = tmpDir('v2-spec-order-');
  const web = path.join(ws, 'e2e', 'web');
  fs.mkdirSync(path.join(web, 'nested'), { recursive: true });
  fs.mkdirSync(path.join(web, 'node_modules'), { recursive: true });
  // Locale order would put checkout_a-001 first and Zeta last; the runner sorts by code unit.
  fs.writeFileSync(path.join(web, 'checkout_a-001.spec.ts'), plainSpec('checkout-002'));
  fs.writeFileSync(path.join(web, 'checkout-001.spec.ts'), plainSpec('checkout-001'));
  fs.writeFileSync(path.join(web, 'checkout-001-extra.spec.ts'), plainSpec('checkout-001'));
  fs.writeFileSync(path.join(web, 'Zeta-001.spec.ts'), plainSpec('zeta-001'));
  fs.writeFileSync(path.join(web, 'nested', 'basket-001.spec.ts'), plainSpec('basket-001'));
  fs.writeFileSync(path.join(web, 'node_modules', 'skip-001.spec.ts'), plainSpec('skip-001'));
  const order = workspaceSpecCaseOrder(ws);
  assert.deepEqual(order, ['zeta-001', 'checkout-001', 'checkout-001', 'checkout-002', 'basket-001']);

  const previous = process.env.E2E_WEB_DIR;
  process.env.E2E_WEB_DIR = web;
  try {
    assert.deepEqual(loadWebFlows().map((f) => f.caseId), order, 'engine prediction matches the runner walk');
  } finally {
    if (previous === undefined) delete process.env.E2E_WEB_DIR;
    else process.env.E2E_WEB_DIR = previous;
  }

  assert.deepEqual(predictedSpecSequence(order, null), order);
  assert.deepEqual(
    predictedSpecSequence(order, ['checkout-002', 'checkout-001']),
    ['checkout-002', 'checkout-001', 'checkout-001'],
    '--cases runs every spec of each id in the given order',
  );
  const plan = resolveWorkspaceTestDataPlan(ws, predictedSpecSequence(order, ['checkout-001']), [
    caseRecord('checkout-001', { data_kind: 'created-and-kept' }),
  ], { resetPolicy: 'flow-aware' });
  assert.deepEqual(
    plan.decisions.map((d) => [d.caseId, d.resetBefore, d.reason]),
    [['checkout-001', true, 'batch-start'], ['checkout-001', true, 'prior-created-and-kept']],
  );
});

test('inputs/test-data.json case ids that match no case are reported and the CLI warns', async () => {
  const ws = tmpDir('v2-test-data-unknown-');
  writeConfig(ws, { version: 1, cases: { 'basket-001': { needs_clean_state: true }, 'baskte-002': { data_kind: 'reusable' } } });
  const plan = resolveWorkspaceTestDataPlan(ws, ['basket-001'], [caseRecord('basket-001')], { resetPolicy: 'flow-aware' });
  assert.deepEqual(plan.unknownConfigCaseIds, ['baskte-002']);
  assert.deepEqual(
    resolveWorkspaceTestDataPlan(ws, ['basket-001'], [caseRecord('basket-001'), caseRecord('baskte-002')]).unknownConfigCaseIds,
    [],
  );

  const cliWs = tmpDir('v2-test-data-unknown-cli-');
  const deps: CliDeps = {
    createDefaultAdapters: () => ({}) as AdapterRegistry,
    runPipeline: async (opts) => {
      opts.onResetPlan?.({ ...plan, resetPolicy: 'per-spec' });
      return cliOutcome();
    },
  };
  const run = await captureMain(['run', '--workspace', cliWs], deps);
  assert.equal(run.code, 0, run.stderr || run.stdout);
  assert.match(run.stdout, /^warning: inputs\/test-data\.json names case\(s\) that match no case and are not applied: baskte-002$/m);
});

test('CLI decide and ingest-decision: --reset-policy is resume-only, validated before the decision, and forwarded', async () => {
  const root = tmpDir('v2-test-data-decide-');
  const ws = path.join(root, 'ws');
  initWorkspace('baseline-clean', ws);
  const controlDir = controlDirFor(ws);
  const state = loadRunState(controlDir);
  state.stage = 'awaiting_findings_decision';
  state.executionSummary = {
    total: 1,
    passed: 0,
    failed: 1,
    failingCases: ['cart-001'],
    executionId: 'exec-decide',
    specHash: 's',
    flagsHash: 'f',
    ranAt: '2026-12-16T00:00:00.000Z',
  };
  saveRunState(controlDir, state);
  const bug = (id: string) => ({
    id,
    stage: 'findings',
    kind: 'bug',
    title: id,
    status: 'pending',
    decided_by: null,
    decided_at: null,
    rationale: null,
    payload: {
      id: `bug-${id}`,
      kind: 'bug',
      title: id,
      failing_cases: ['cart-001'],
      violated_sources: [],
      expected_behavior: 'works',
      observed_symptom: 'broken',
      evidence_refs: ['work/evidence/cart-001.json'],
      body: 'draft',
    },
  });
  const inboxFile = path.join(controlDir, 'decisions.json');
  const writeInbox = (ids: string[]) => fs.writeFileSync(inboxFile, JSON.stringify({ version: 2, items: ids.map(bug) }, null, 2) + '\n');
  const statusOf = (id: string) =>
    (JSON.parse(fs.readFileSync(inboxFile, 'utf8')) as { items: Array<{ id: string; status: string }> }).items.find((i) => i.id === id)?.status;
  writeInbox(['dec-a', 'dec-b']);

  const calls: EngineOptions[] = [];
  const deps: CliDeps = {
    createDefaultAdapters: () => ({}) as AdapterRegistry,
    runPipeline: async (opts) => {
      calls.push(opts);
      return cliOutcome();
    },
  };

  await assert.rejects(
    () => captureMain(['decide', '--workspace', ws, '--id', 'dec-a', '--status', 'approved', '--reset-policy', 'flow-aware'], deps),
    /resume-only flag\(s\) require --resume: --reset-policy/,
  );
  const ingestNoResume = await captureMain([
    'ingest-decision', '--workspace', ws, '--source', 'pr', '--by', 'alice', '--comment', '/qa decide dec-a approve',
    '--reset-policy', 'flow-aware',
  ], deps);
  assert.equal(ingestNoResume.code, EXIT_CODES.INFRA_OR_PAUSED);
  assert.match(ingestNoResume.stderr, /resume-only flag\(s\) require --resume: --reset-policy/);

  const bogus = await captureMain(
    ['decide', '--workspace', ws, '--id', 'dec-a', '--status', 'approved', '--resume', '--reset-policy', 'bogus'],
    deps,
  );
  assert.equal(bogus.code, EXIT_CODES.INFRA_OR_PAUSED);
  assert.match(bogus.stderr, /invalid reset policy/);
  const bogusIngest = await captureMain([
    'ingest-decision', '--workspace', ws, '--source', 'pr', '--by', 'alice', '--comment', '/qa decide dec-a approve',
    '--resume', '--reset-policy', 'bogus',
  ], deps);
  assert.equal(bogusIngest.code, EXIT_CODES.INFRA_OR_PAUSED);
  assert.match(bogusIngest.stderr, /invalid reset policy/);
  assert.equal(statusOf('dec-a'), 'pending', 'an invalid --reset-policy never applies the decision');
  assert.equal(calls.length, 0);

  // One pending item at a time, so no other pending decision blocks the resume.
  writeInbox(['dec-a']);
  const decided = await captureMain(
    ['decide', '--workspace', ws, '--id', 'dec-a', '--status', 'approved', '--resume', '--reset-policy', 'flow-aware'],
    deps,
  );
  assert.notEqual(decided.code, EXIT_CODES.INFRA_OR_PAUSED, decided.stderr || decided.stdout);
  assert.equal(statusOf('dec-a'), 'approved');
  assert.equal(calls.at(-1)?.resetPolicy, 'flow-aware');

  writeInbox(['dec-b']);
  const ingested = await captureMain([
    'ingest-decision', '--workspace', ws, '--source', 'pr', '--by', 'alice', '--comment', '/qa decide dec-b approve',
    '--resume', '--reset-policy', 'per-spec',
  ], deps);
  assert.notEqual(ingested.code, EXIT_CODES.INFRA_OR_PAUSED, ingested.stderr || ingested.stdout);
  assert.equal(statusOf('dec-b'), 'approved');
  assert.equal(calls.at(-1)?.resetPolicy, 'per-spec');
  assert.equal(calls.length, 2);
});

test('Stage 2 regressions (MUST-FIX-1..2, SHOULD-FIX-3..5): failedSinceReset across flow boundary, malformed standalone headers, symlink parent plan, regression tag filter, executeLiveWebSuite jail & $HOME TMPDIR bwrap', async () => {
  // 1. MUST-FIX-1: [order-001 (flow=order, ephemeral, FAIL), order-002 (flow=order, reusable, PASS), next-001 (reusable, PASS)]
  const root = tmpDir('v2-test-data-s2-');
  const specsDir = path.join(root, 'specs');
  fs.mkdirSync(specsDir, { recursive: true });
  for (const id of ['order-001', 'order-002', 'next-001']) {
    fs.writeFileSync(path.join(specsDir, `${id}.spec.ts`), plainSpec(id));
  }
  const recFile = path.join(root, 'rec.json');
  fs.writeFileSync(recFile, JSON.stringify({
    startedAt: '2026-12-16T00:00:00.000Z',
    platform: 'web-chromium',
    flows: {
      'order-001': { ok: false, durationMs: 10, error: 'boom' },
      'order-002': { ok: true, durationMs: 10 },
      'next-001': { ok: true, durationMs: 10 },
    },
  }));
  const planFile = path.join(root, 'plan.json');
  fs.writeFileSync(planFile, JSON.stringify({
    version: 1,
    policy: 'flow-aware',
    cases: [
      { caseId: 'order-001', flow: 'order', dataKind: 'ephemeral' },
      { caseId: 'order-002', flow: 'order', dataKind: 'reusable' },
      { caseId: 'next-001', dataKind: 'reusable' },
    ],
  }));
  const resultsDir = path.join(root, 'res-1');
  const res1 = runnerSpawn(
    resultsDir,
    ['--mode', 'recorded', '--recording', recFile, '--cases', 'order-001,order-002,next-001', '--reset-policy', 'flow-aware', '--reset-plan', planFile],
    { E2E_WEB_DIR: specsDir },
  );
  assert.equal(res1.status, 0, res1.stdout + res1.stderr);
  assert.deepEqual(
    readRuns(resultsDir).map((r) => [r.caseId, r.ok, r.resetBefore, r.resetReason]),
    [
      ['order-001', false, true, 'batch-start'],
      ['order-002', true, false, 'shared-flow-state'],
      ['next-001', true, true, 'prior-spec-failed'],
    ],
    'failedSinceReset must persist across a passing shared-flow-state spec and reset after the flow boundary',
  );

  // 2. MUST-FIX-2: standalone --reset-policy flow-aware (no --reset-plan) fails closed on malformed spec headers.
  for (const [label, headerLine] of [
    ['needs-clean-state', '// needs-clean-state: TRUE'],
    ['flow', '// flow: [none]'],
    ['data-kind', '// data-kind: bogus'],
  ] as const) {
    const badDir = path.join(root, `bad-${label}`);
    fs.mkdirSync(badDir, { recursive: true });
    fs.writeFileSync(
      path.join(badDir, 'bad-001.spec.ts'),
      ['// case: bad-001', '// tickets: [none]', '// name: bad', '// tags: [regression]', headerLine, "import { test } from '@playwright/test';", ''].join('\n'),
    );
    const badRec = path.join(root, `bad-${label}.json`);
    fs.writeFileSync(badRec, JSON.stringify({ startedAt: '2026-12-16T00:00:00.000Z', platform: 'web-chromium', flows: { 'bad-001': { ok: true, durationMs: 5 } } }));
    const badRes = runnerSpawn(
      path.join(root, `res-bad-${label}`),
      ['--mode', 'recorded', '--recording', badRec, '--cases', 'bad-001', '--reset-policy', 'flow-aware'],
      { E2E_WEB_DIR: badDir },
    );
    assert.equal(badRes.status, 2, `standalone flow-aware must reject invalid ${label} header`);
    assert.match(badRes.stderr, /invalid \/\//);
  }

  // 3. SHOULD-FIX-4: --reset-plan traversing a symlinked parent directory via relative path is refused.
  const realSub = path.join(root, 'real-sub');
  fs.mkdirSync(realSub, { recursive: true });
  fs.copyFileSync(planFile, path.join(realSub, 'plan.json'));
  const linkSub = path.join(root, 'link-sub');
  fs.symlinkSync(realSub, linkSub);
  const relPlan = path.relative(process.cwd(), path.join(linkSub, 'plan.json'));
  const symRes = runnerSpawn(
    path.join(root, 'res-sym'),
    ['--mode', 'recorded', '--recording', recFile, '--cases', 'order-001', '--reset-policy', 'flow-aware', '--reset-plan', relPlan],
    { E2E_WEB_DIR: specsDir },
  );
  assert.equal(symRes.status, 2, 'symlinked parent directory on relative --reset-plan must be refused');
  assert.match(symRes.stderr, /symlink/);

  // 4. SHOULD-FIX-5: workspaceSpecCaseOrder(ws, { suite: 'regression' }) filters by suites.regression.tags.
  const tagWs = tmpDir('v2-test-data-tags-');
  fs.mkdirSync(path.join(tagWs, 'e2e', 'web'), { recursive: true });
  fs.writeFileSync(
    path.join(tagWs, 'e2e', 'e2e.config.json'),
    JSON.stringify({ suites: { regression: { tags: ['regression', 'smoke'] } } }),
  );
  fs.writeFileSync(path.join(tagWs, 'e2e', 'web', 'a-001.spec.ts'), plainSpec('a-001'));
  fs.writeFileSync(
    path.join(tagWs, 'e2e', 'web', 'b-001.spec.ts'),
    ['// case: b-001', '// tickets: [none]', '// name: quarantined', '// tags: [quarantine]', "import { test } from '@playwright/test';", ''].join('\n'),
  );
  assert.deepEqual(workspaceSpecCaseOrder(tagWs), ['a-001', 'b-001']);
  assert.deepEqual(workspaceSpecCaseOrder(tagWs, { suite: 'regression' }), ['a-001']);

  // 5. SHOULD-FIX-3: executeLiveWebSuite passes --reset-policy flow-aware --reset-plan into the jail read-only and cleans up;
  //    and buildBwrapArgs permits a temp dir inside $HOME when TMPDIR is under $HOME.
  const fakeHome = path.join(root, 'home');
  const homeTmp = path.join(fakeHome, 'work', '_temp');
  const homePlanDir = path.join(homeTmp, 'v2-reset-plan-abc');
  const homeJobTmp = path.join(homeTmp, 'job-tmp');
  const fakeWs = path.join(root, 'bwrap-ws');
  const fakeCtrl = path.join(root, 'bwrap-ws.control');
  fs.mkdirSync(homePlanDir, { recursive: true });
  fs.mkdirSync(homeJobTmp, { recursive: true });
  fs.mkdirSync(fakeWs, { recursive: true });
  fs.mkdirSync(fakeCtrl, { recursive: true });
  const prevHome = process.env.HOME;
  const prevTmp = process.env.TMPDIR;
  process.env.HOME = fakeHome;
  process.env.TMPDIR = homeTmp;
  try {
    const bwrapArgs = buildBwrapArgs(
      {
        kind: 'runner',
        workspaceDir: fakeWs,
        controlDir: fakeCtrl,
        jobTmpDir: homeJobTmp,
        extraReadSubpaths: [homePlanDir],
      },
      'node',
      ['-v'],
    );
    assert.ok(bwrapArgs.includes(fs.realpathSync(homePlanDir)), 'bwrap must allow dedicated temp dir inside $HOME TMPDIR');
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmp;
  }

  const jailWs = tmpDir('v2-test-data-jail-ws-');
  fs.mkdirSync(path.join(jailWs, 'runner', 'src'), { recursive: true });
  fs.mkdirSync(path.join(jailWs, 'results'), { recursive: true });
  const runnerScript = path.join(jailWs, 'runner', 'src', 'cli.ts');
  fs.writeFileSync(
    runnerScript,
    [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      'const args = process.argv.slice(2);',
      "const planIdx = args.indexOf('--reset-plan');",
      "if (planIdx < 0) { console.error('missing --reset-plan'); process.exit(2); }",
      'const planPath = args[planIdx + 1];',
      'const plan = JSON.parse(fs.readFileSync(planPath, "utf8"));',
      'let writeBlocked = false;',
      'try { fs.writeFileSync(planPath, "tampered"); } catch { writeBlocked = true; }',
      'const resultsDir = process.env.MOCK_RESULTS_DIR || path.join(process.cwd(), "results");',
      'fs.mkdirSync(resultsDir, { recursive: true });',
      'fs.writeFileSync(path.join(resultsDir, "plan-path.txt"), planPath);',
      'fs.appendFileSync(path.join(resultsDir, "runs.jsonl"), JSON.stringify({ caseId: "a-001", ok: true, resetBefore: true, dataKind: plan.cases[0]?.dataKind, error: writeBlocked ? null : "plan-writable" }) + "\\n");',
    ].join('\n'),
  );
  const planDecisions = resolveWorkspaceTestDataPlan(jailWs, ['a-001'], [caseRecord('a-001', { data_kind: 'reusable' })], { resetPolicy: 'flow-aware' }).decisions;
  const liveRecords = await executeLiveWebSuite(jailWs, {
    caseIds: ['a-001'],
    resetPolicy: 'flow-aware',
    resetPlan: planDecisions,
  });
  assert.equal(liveRecords.length, 1);
  assert.equal(liveRecords[0].caseId, 'a-001');
  assert.equal(liveRecords[0].dataKind, 'reusable');
  assert.equal(liveRecords[0].error, null, 'reset-plan.json must be read-only inside the runner jail');
  const seenPlanPath = fs.readFileSync(path.join(jailWs, 'results', 'plan-path.txt'), 'utf8').trim();
  assert.equal(fs.existsSync(path.dirname(seenPlanPath)), false, 'temp resetPlanDir must be cleaned up after executeLiveWebSuite');
});
