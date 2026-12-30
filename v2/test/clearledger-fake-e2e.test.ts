// Phase 3 end-to-end deterministic checks on the ClearLedger demo project:
// project workspace initialization, standalone role runs, live API spec
// execution with runner-only test accounts, semantic-first lint, remote target
// egress policy, and a multi-provider ClearLedger run. Zero paid model calls
// and zero external network: native providers are loopback HTTP stubs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { initProjectWorkspace } from '../orchestrator/project-init.ts';
import { controlDirFor, loadWorkspaceMeta } from '../orchestrator/workspace.ts';
import { runPipeline, type EngineOptions } from '../orchestrator/engine.ts';
import { main as cliMain, type CliDeps } from '../cli.ts';
import {
  EMPTY_USAGE,
  FakeAdapter,
  buildBwrapArgs,
  buildContainerArgs,
  buildOpenCodeSandboxProfile,
  cleanSubscriptionEnv,
  PROTECTED_WEB_HARNESS_FILES,
  type AdapterRegistry,
  type AdapterResult,
  type JobRequest,
} from '../adapters/index.ts';
import {
  loadBuiltinTokenMartProfile,
  loadTargetProfile,
  validateTargetProfile,
  writeEffectiveProfile,
  type TargetProfile,
} from '../profile.ts';
import { lintSpecFile, projectSpecPreflightProblems, runSpecFlow, runnerLoopbackPorts } from '../broker/tools.ts';
import { runValidateOutput } from '../broker/validate-output.ts';
import { collectProjectPageTexts, runAriaWorker } from '../broker/aria.ts';
import { buildEvidencePackets, executeLiveWebSuite } from '../orchestrator/runner.ts';
import { checkRepairProposal, evaluateRepairProposal, recordRepairDecision } from '../orchestrator/repair.ts';
import { isInfraError } from '../orchestrator/infra-error.ts';
import { readMappingRows } from '../orchestrator/mapping.ts';
import { planSpecPublication } from '../spec-publish.ts';
import { archiveAttempt } from '../orchestrator/archive.ts';
import {
  AUDIT_SKIPPED_MARKDOWN,
  buildRunReport,
  renderRunReportMarkdown,
} from '../report.ts';
import { assertTargetEgress, planTargetEgress, startTargetProxy } from '../orchestrator/target-egress.ts';
import { resolveStageRange } from '../orchestrator/stages.ts';
import { buildStrategistPrompt, buildAnalystPrompt, buildAutomationPrompt } from '../prompts.ts';
import { auditorFamilyViolations, loadRolesManifest } from '../roles.ts';
import {
  type AreaCasesOutput,
  type AtomicRule,
  type CaseCheckItem,
  type RepairProposal,
  type StimulusContract,
  type StimulusKind,
  type StrategyGroup,
  type StrategyOutput,
  type TestCase,
  type TriageOutput,
} from '../schemas.ts';
import type { StatementEntry } from '../orchestrator/workspace.ts';


const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLEARLEDGER_PROJECT = path.join(ROOT, 'demo-app', 'qa-project.yaml');

const tmpDirs: string[] = [];
function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
process.on('exit', () => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

function newWorkspace(prefix: string): { root: string; ws: string; meta: ReturnType<typeof initProjectWorkspace> } {
  const root = tmpDir(prefix);
  const ws = path.join(root, 'ws');
  const meta = initProjectWorkspace({ projectPath: CLEARLEDGER_PROJECT, workspaceDir: ws });
  return { root, ws, meta };
}

function setEnv(entries: Record<string, string | undefined>): () => void {
  const previous: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(entries)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
}

function walkTextFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const visit = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) visit(abs);
      else if (entry.isFile()) out.push(abs);
    }
  };
  visit(dir);
  return out;
}

async function captureCli(argv: string[], deps: CliDeps = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args: unknown[]) => out.push(args.map(String).join(' '));
  console.error = (...args: unknown[]) => err.push(args.map(String).join(' '));
  try {
    const code = await cliMain(argv, deps);
    return { code, stdout: out.join('\n'), stderr: err.join('\n') };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

// ---------------------------------------------------------------- ClearLedger area fixture

type FixtureStatements = {
  receipt: StatementEntry;
  dual: StatementEntry;
  date: StatementEntry;
  rbac: StatementEntry;
  transition: StatementEntry;
  withdraw: StatementEntry;
  transitionClosure: StatementEntry;
  budget: StatementEntry;
};

function pickStatement(inventory: StatementEntry[], pattern: RegExp, label: string): StatementEntry {
  const found = inventory.find((entry) => pattern.test(entry.text));
  assert.ok(found, `missing ClearLedger statement for ${label}`);
  return found;
}

function fixtureStatements(inventory: StatementEntry[]): FixtureStatements {
  return {
    receipt: pickStatement(inventory, /amountCents >= 5000.*\$50\.00.*receiptRef/i, 'receipt threshold'),
    dual: pickStatement(inventory, /amountCents <= 100000.*\$1,000\.00.*approved directly/i, 'dual approval threshold'),
    date: pickStatement(inventory, /90 days ago is allowed, 91 days ago is rejected/i, 'date window'),
    rbac: pickStatement(inventory, /Mark an .*expense as reimbursed.*Finance: Yes/i, 'reimburse permission'),
    transition: pickStatement(inventory, /Action: Submit; Actor: Owner; To: .*submitted/i, 'draft submit transition'),
    withdraw: pickStatement(inventory, /Action: Withdraw; Actor: Owner; To: .*draft/i, 'submitted withdraw transition'),
    transitionClosure: pickStatement(inventory, /Any transition attempted from a status that is not valid.*409 INVALID_STATE/i, 'refused transitions'),
    budget: pickStatement(inventory, /409 BUDGET_EXCEEDED.*completely unchanged/i, 'budget refusal'),
  };
}

const RULE_OF = (statement: StatementEntry): string => `${statement.id}-R1`;

function item(
  caseId: string,
  step: number,
  letter: string,
  opts: { source: string; text: string; expected: string | number; input?: string | number; unchanged?: boolean },
): CaseCheckItem {
  return {
    id: `${caseId}.${step}.${letter}`,
    kind: 'expectation',
    text: opts.text,
    sources: [opts.source],
    expected_kind: 'literal',
    expected_value: opts.expected,
    ...(opts.input === undefined ? {} : { input_values: [opts.input] }),
    ...(opts.unchanged ? { role: 'unchanged' as const } : {}),
  };
}

/** What every case of a lifecycle rule declares under an enforced profile. */
function lifecycleStimulus(id: string, kind: StimulusKind, event: string): StimulusContract {
  return {
    kind,
    stimulus_marker: `${event}-expense`,
    stimulus_action: `The owner sends ${event} for the expense of this test`,
    outcome_item_ids: [`${id}.1.a`],
    discriminating_data: 'A new expense whose status differs before and after the lifecycle event',
  };
}

function positiveCase(
  id: string,
  title: string,
  ruleId: string,
  point: string,
  source: string,
  opts: { expected: string | number; text: string; input?: string | number; type?: 'api' | 'regression'; uiTestIds?: string[]; event?: string },
): TestCase {
  return {
    id,
    ...(opts.event ? { stimulus_contract: lifecycleStimulus(id, 'state-change', opts.event) } : {}),
    title,
    type: opts.type ?? 'api',
    suite: 'regression',
    group: 'policy-01',
    tickets: [],
    status: 'ready',
    covers_rules: [ruleId],
    design_targets: [{ rule_id: ruleId, point }],
    can_fail_rationale: 'A wrong boundary or permission outcome would violate the cited ClearLedger rule.',
    steps: [
      {
        kind: 'check',
        action: `check ${title}`,
        expected: `outcome is ${String(opts.expected)}`,
        sources: [source],
        ...(opts.uiTestIds ? { ui_testids: opts.uiTestIds } : {}),
        items: [
          item(id, 1, 'a', {
            source,
            text: `${opts.text} at ${String(opts.input ?? point)}`,
            expected: opts.expected,
            ...(opts.input === undefined ? {} : { input: opts.input }),
          }),
        ],
      },
    ],
  };
}

function refusalCase(
  id: string,
  title: string,
  ruleId: string | null,
  point: string | null,
  source: string,
  opts: { expected?: string; text: string; statusCode?: number; input?: string | number; event?: string },
): TestCase {
  return {
    id,
    ...(opts.event ? { stimulus_contract: lifecycleStimulus(id, 'refusal-receipt', opts.event) } : {}),
    title,
    type: 'api',
    suite: 'regression',
    group: 'policy-01',
    tickets: [],
    status: 'ready',
    covers_rules: [ruleId ?? `${source}-R1`],
    ...(ruleId && point ? { design_targets: [{ rule_id: ruleId, point }] } : {}),
    can_fail_rationale: 'A missing refusal or mutated state would violate the cited ClearLedger rule.',
    steps: [
      {
        kind: 'check',
        action: `attempt ${title}`,
        expected: opts.expected ?? 'refused',
        sources: [source],
        is_refusal: true,
        unchanged_checks: ['expense state and audit log unchanged'],
        items: [
          item(id, 1, 'a', {
            source,
            text: `${opts.text} with literal response code ${opts.statusCode ?? 400}`,
            expected: opts.expected ?? 'unchanged',
            ...(opts.input === undefined ? {} : { input: opts.input }),
            unchanged: true,
          }),
        ],
      },
    ],
  };
}

type AreaFixture = {
  group: StrategyGroup;
  area: AreaCasesOutput;
  strategy: StrategyOutput;
  weakArea: AreaCasesOutput;
  statements: FixtureStatements;
};

function buildClearLedgerArea(inventory: StatementEntry[], opts: { includeWebCase?: boolean } = {}): AreaFixture {
  const st = fixtureStatements(inventory);
  const rules: AtomicRule[] = [
    {
      rule_id: RULE_OF(st.receipt),
      source: st.receipt.id,
      condition: 'expense amount reaches 5000 cents at submit time',
      expected: 'a non-empty receiptRef is required; otherwise 400 RECEIPT_REQUIRED',
      rule_kind: 'boundary',
      design: { value: 5000, unit: 'money', step: 1, allowed_side: 'lt' },
    },
    {
      rule_id: RULE_OF(st.dual),
      source: st.dual.id,
      condition: 'submitted amount is at most 100000 cents',
      expected: 'approved directly by a manager; above 100000 goes to pending_finance',
      rule_kind: 'boundary',
      design: { value: 100000, unit: 'money', step: 1, allowed_side: 'lte', outcome_mode: 'branch' },
    },
    {
      rule_id: RULE_OF(st.date),
      source: st.date.id,
      condition: 'expense date is within the 90-day window',
      expected: '90 days ago is allowed; 91 days ago is rejected with 400 EXPENSE_TOO_OLD',
      rule_kind: 'boundary',
      design: { value: 90, unit: 'duration', step: 1, allowed_side: 'lte' },
    },
    {
      rule_id: RULE_OF(st.rbac),
      source: st.rbac.id,
      condition: 'an expense is marked reimbursed',
      expected: 'only Finance may reimburse; every other actor receives 403 FORBIDDEN',
      rule_kind: 'rbac',
      design: { action: 'reimburse_expense', allowed_actors: ['finance'], denied_status: 403 },
    },
    {
      rule_id: RULE_OF(st.transition),
      source: st.transition.id,
      condition: 'draft submit and submitted withdraw lifecycle transitions',
      expected: 'draft submits to submitted, submitted withdraws to draft, all other pairs are refused with 409 INVALID_STATE',
      rule_kind: 'state_transition',
      design: {
        states: ['draft', 'submitted'],
        events: ['submit', 'withdraw'],
        transitions: [
          { from: 'draft', event: 'submit', to: 'submitted' },
          { from: 'submitted', event: 'withdraw', to: 'draft' },
        ],
        // The withdraw row and the sentence that refuses every other pair.
        sources: [st.withdraw.id, st.transitionClosure.id],
      },
    },
    {
      rule_id: RULE_OF(st.budget),
      source: st.budget.id,
      condition: 'approval would exceed the monthly department budget',
      expected: 'the request fails with 409 BUDGET_EXCEEDED and the expense remains unchanged',
      rule_kind: 'plain',
      design_exempt: { reason: 'The dedicated refusal case asserts the 409 BUDGET_EXCEEDED response and unchanged state.' },
    },
  ];
  const receiptRule = RULE_OF(st.receipt);
  const dualRule = RULE_OF(st.dual);
  const dateRule = RULE_OF(st.date);
  const rbacRule = RULE_OF(st.rbac);
  const transitionRule = RULE_OF(st.transition);
  const budgetRule = RULE_OF(st.budget);

  const cases: TestCase[] = [
    positiveCase('policy-001', '4999 cents submits without a receipt', receiptRule, '4999', st.receipt.id, {
      expected: 'submitted',
      text: 'submitting 4999 cents without a receipt succeeds',
      input: 4999,
    }),
    refusalCase('policy-002', '5000 cents needs a receipt', receiptRule, '5000', st.receipt.id, {
      expected: '400 RECEIPT_REQUIRED',
      text: 'submitting 5000 cents without a receipt is refused',
      statusCode: 400,
      input: 5000,
    }),
    refusalCase('policy-003', '5001 cents needs a receipt', receiptRule, '5001', st.receipt.id, {
      expected: '400 RECEIPT_REQUIRED',
      text: 'submitting 5001 cents without a receipt is refused',
      statusCode: 400,
      input: 5001,
    }),
    positiveCase('policy-004', '99999 cents is approved by a manager', dualRule, '99999', st.dual.id, {
      expected: 'approved',
      text: 'amount below the dual threshold follows the direct approval branch',
      input: 99999,
    }),
    positiveCase('policy-005', '100000 cents is approved by a manager', dualRule, '100000', st.dual.id, {
      expected: 'approved',
      text: 'amount exactly at the dual threshold follows the direct approval branch',
      input: 100000,
    }),
    positiveCase('policy-006', '100001 cents escalates to Finance', dualRule, '100001', st.dual.id, {
      expected: 'pending_finance',
      text: 'amount above the dual threshold follows the Finance escalation branch',
      input: 100001,
    }),
    positiveCase('policy-007', '89 days ago is inside the date window', dateRule, '89', st.date.id, {
      expected: 'accepted',
      text: 'date 89 days ago is accepted',
      input: 89,
    }),
    positiveCase('policy-008', '90 days ago is inside the date window', dateRule, '90', st.date.id, {
      expected: 'accepted',
      text: 'date 90 days ago is accepted',
      input: 90,
    }),
    refusalCase('policy-009', '91 days ago is too old', dateRule, '91', st.date.id, {
      expected: '400 EXPENSE_TOO_OLD',
      text: 'date 91 days ago is rejected',
      statusCode: 400,
      input: 91,
      event: 'create',
    }),
    positiveCase('policy-010', 'Finance may reimburse an approved expense', rbacRule, 'finance', st.rbac.id, {
      expected: 200,
      text: 'finance GET /api/expenses access is allowed',
    }),
    refusalCase('policy-011', 'Anonymous may not reimburse', rbacRule, 'anonymous', st.rbac.id, {
      expected: '403 FORBIDDEN',
      text: 'anonymous reimbursement is refused',
      statusCode: 403,
    }),
    refusalCase('policy-012', 'Employee may not reimburse', rbacRule, 'employee', st.rbac.id, {
      expected: '403 FORBIDDEN',
      text: 'employee reimbursement is refused',
      statusCode: 403,
    }),
    refusalCase('policy-013', 'Manager may not reimburse', rbacRule, 'manager', st.rbac.id, {
      expected: '403 FORBIDDEN',
      text: 'manager reimbursement is refused',
      statusCode: 403,
    }),
    refusalCase('policy-021', 'The second Engineering manager may not reimburse', rbacRule, 'manager_second', st.rbac.id, {
      expected: '403 FORBIDDEN',
      text: 'manager_second reimbursement is refused',
      statusCode: 403,
    }),
    refusalCase('policy-022', 'The Operations manager may not reimburse', rbacRule, 'manager_operations', st.rbac.id, {
      expected: '403 FORBIDDEN',
      text: 'manager_operations reimbursement is refused',
      statusCode: 403,
    }),
    positiveCase('policy-014', 'Draft submits to submitted', transitionRule, 'draft->submit->submitted', st.transition.id, {
      expected: 'submitted',
      text: 'draft submit succeeds',
      event: 'submit',
    }),
    positiveCase('policy-015', 'Submitted withdraws to draft', transitionRule, 'submitted->withdraw->draft', st.transition.id, {
      expected: 'draft',
      text: 'submitted withdraw succeeds',
      event: 'withdraw',
    }),
    refusalCase('policy-016', 'Draft cannot withdraw', transitionRule, 'draft->withdraw', st.transition.id, {
      expected: '409 INVALID_STATE',
      text: 'draft withdraw is refused',
      event: 'withdraw',
      statusCode: 409,
    }),
    refusalCase('policy-017', 'Submitted cannot submit again', transitionRule, 'submitted->submit', st.transition.id, {
      expected: '409 INVALID_STATE',
      text: 'submitted submit is refused',
      event: 'submit',
      statusCode: 409,
    }),
    refusalCase('policy-018', 'Over-budget approval fails unchanged', budgetRule, null, st.budget.id, {
      expected: '409 BUDGET_EXCEEDED',
      text: 'over-budget approval is refused and leaves the expense unchanged in its prior status',
      statusCode: 409,
    }),
  ];
  if (opts.includeWebCase) {
    cases.push({
      id: 'policy-020',
      title: 'Dashboard shows the application shell',
      type: 'regression',
      suite: 'regression',
      group: 'policy-01',
      tickets: [],
      status: 'ready',
      covers_rules: [transitionRule],
      design_targets: [{ rule_id: transitionRule, point: 'draft->submit->submitted' }],
      can_fail_rationale: 'The dashboard shell must render for a signed-in user.',
      stimulus_contract: lifecycleStimulus('policy-020', 'state-change', 'submit'),
      steps: [
        {
          kind: 'check',
          action: 'open the dashboard',
          expected: 'application shell visible',
          sources: [st.transition.id],
          ui_testids: ['app-shell'],
          items: [
            item('policy-020', 1, 'a', {
              source: st.transition.id,
              text: 'application shell is visible',
              expected: 'visible',
            }),
          ],
        },
      ],
    });
  }
  const selected = [st.receipt, st.dual, st.date, st.rbac, st.transition, st.budget];
  const area: AreaCasesOutput = {
    schema_version: 3,
    area: 'policy',
    statement_parts: selected.map((statement, index) => ({
      statement_id: statement.id,
      parts: [{ part_id: `part-${index + 1}`, text: statement.text, kind: 'testable', rule_ids: [RULE_OF(statement)] }],
    })),
    rules,
    cases,
    clarifications: [],
  };
  const group: StrategyGroup = {
    id: 'policy-01',
    area: 'policy',
    title: 'ClearLedger expense policy and permissions',
    inputs: selected.map((station) => station.id),
    test_types: ['regression', 'api'],
    why: 'Core money, date, lifecycle, permission and budget rules.',
  };
  const strategy: StrategyOutput = {
    groups: [group],
    excluded: [{ input: 'CL-107', why: 'Bulk reimbursement UI is planned for a later sprint.' }],
  };
  const weakKeep = new Set(['policy-001', 'policy-004', 'policy-008', 'policy-010', 'policy-014', 'policy-018']);
  const weakArea: AreaCasesOutput = {
    ...area,
    cases: area.cases.filter((entry) => weakKeep.has(entry.id)),
  };
  return { group, area, strategy, weakArea, statements: st };
}

function inventoryOf(ws: string): StatementEntry[] {
  return readJson<{ statements: StatementEntry[] }>(path.join(ws, 'inputs', 'statement-inventory.json')).statements;
}

function writeApprovedStrategyDecision(controlDir: string, strategy: StrategyOutput): void {
  fs.mkdirSync(controlDir, { recursive: true });
  fs.writeFileSync(
    path.join(controlDir, 'decisions.json'),
    JSON.stringify({
      version: 2,
      items: [
        {
          id: 'dec-strategy',
          stage: 'strategy',
          kind: 'strategy',
          title: 'strategy',
          status: 'approved',
          decided_by: 'human:owner',
          decided_at: '2026-12-16T00:00:00.000Z',
          rationale: null,
          payload: strategy,
        },
      ],
    }, null, 2) + '\n',
  );
}

function connectRawProxy(port: number, target: string, auth?: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    let reply = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      reply += chunk;
      if (reply.includes('\r\n\r\n')) socket.end();
    });
    socket.once('connect', () => socket.write(
      `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth ? `Proxy-Authorization: ${auth}\r\n` : ''}\r\n`,
    ));
    socket.once('error', () => resolve(reply));
    socket.once('close', () => resolve(reply));
  });
}

// ---------------------------------------------------------------- DoD 1: workspace initialization

test('project init builds a clean ClearLedger workspace with all 668 statements and 8 tickets', async () => {
  const root = tmpDir('cl-init-');
  const ws = path.join(root, 'ws');
  const meta = initProjectWorkspace({ projectPath: CLEARLEDGER_PROJECT, workspaceDir: ws });
  assert.equal(meta.mode, 'project');
  assert.equal(meta.scenario, 'clearledger');
  assert.equal(meta.clock, '');
  assert.match(meta.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(Object.keys(meta.trackerHashes), ['inputs/tracker/all-tickets.json']);
  assert.deepEqual(Object.keys(meta.protectedFileHashes).sort(), [
    'e2e/web/README.md',
    'e2e/web/playwright.config.mjs',
    'e2e/web/support.ts',
  ]);

  const inventory = inventoryOf(ws);
  assert.equal(inventory.length, 668);
  assert.equal(inventory.filter((entry) => entry.id.startsWith('CL-')).length, 48);
  assert.equal(new Set(inventory.filter((entry) => entry.id.startsWith('CL-')).map((entry) => entry.id.split(' ')[0])).size, 8);
  const byPrefix = new Map<string, number>();
  for (const entry of inventory) {
    const prefix = entry.id.split(' ')[0];
    byPrefix.set(prefix, (byPrefix.get(prefix) ?? 0) + 1);
  }
  assert.equal(byPrefix.get('PRD'), 161);
  assert.equal(byPrefix.get('API'), 209);
  assert.equal(byPrefix.get('DESIGN'), 250);
  assert.equal(byPrefix.get('CL-101'), 6);
  const tracker = readJson<{ tickets: Array<{ key: string }>; active_sprints: string[] }>(
    path.join(ws, 'inputs', 'tracker', 'all-tickets.json'),
  );
  assert.deepEqual(tracker.tickets.map((ticket) => ticket.key), [
    'CL-101',
    'CL-102',
    'CL-103',
    'CL-104',
    'CL-105',
    'CL-106',
    'CL-107',
    'CL-108',
  ]);
  assert.deepEqual(tracker.active_sprints, ['Sprint 14']);

  // Profile-derived facts and clean harness files; no TokenMart facts or /admin helpers.
  const envCap = readJson<Record<string, any>>(path.join(ws, 'inputs', 'env-capabilities.json'));
  assert.deepEqual(envCap.actors, ['employee', 'manager', 'manager_second', 'manager_operations', 'finance', 'anonymous']);
  assert.equal(envCap.locator_strategy, 'semantic-first');
  assert.equal(envCap.support_module, 'qa/support.ts');
  assert.equal(JSON.stringify(envCap).includes('QA_TEST_CRED_EMPLOYEE_USER'), false, 'credential env names stay out of env-capabilities');
  const environment = readJson<Record<string, any>>(path.join(ws, 'inputs', 'environment.json'));
  assert.equal(environment.project, 'clearledger');
  assert.deepEqual(environment.enabled_surfaces, ['api', 'web']);
  assert.equal(JSON.stringify(environment).includes('payment'), false);
  const urls = readJson<Record<string, any>>(path.join(ws, 'app-facts', 'urls.json'));
  assert.deepEqual(urls.routes, ['/', '/#/dashboard', '/#/expenses', '/#/approvals', '/#/finance']);
  const testids = readJson<{ static: string[]; dynamic: string[] }>(path.join(ws, 'app-facts', 'testids.json'));
  assert.deepEqual(testids.static, [
    'login-screen',
    'app-shell',
    'dashboard-view',
    'expenses-view',
    'approval-queue-view',
    'finance-queue-view',
    'expense-modal',
    'expense-drawer',
    'toast-region',
  ]);
  assert.equal(fs.readFileSync(path.join(ws, 'e2e', 'web', 'playwright.config.mjs'), 'utf8').includes('4010'), false);
  assert.equal(fs.readFileSync(path.join(ws, 'e2e', 'web', 'playwright.config.mjs'), 'utf8').includes('5173'), false);
  assert.equal(fs.existsSync(path.join(ws, 'inputs', 'qa-method', 'test-case-design.md')), true);
  assert.equal(fs.existsSync(path.join(ws, 'inputs', 'defect-catalog.md')), false);

  const profile = loadTargetProfile(path.join(meta.controlDir, 'profile.json'));
  assert.equal(profile.project, 'clearledger');
  assert.deepEqual(loadWorkspaceMeta(ws).protectedFileHashes, meta.protectedFileHashes);

  const forbidden = ['withPaymentMode', '/admin/', 'TM-'];
  for (const dir of ['inputs', 'app-facts', 'e2e']) {
    for (const file of walkTextFiles(path.join(ws, dir))) {
      const text = fs.readFileSync(file, 'utf8');
      for (const token of forbidden) {
        assert.equal(text.includes(token), false, `${path.relative(ws, file)} contains ${token}`);
      }
    }
  }
  // Generated prompts also stay project-neutral.
  const roles = loadRolesManifest();
  const fixture = buildClearLedgerArea(inventory);
  const prompts = [
    buildStrategistPrompt(roles.roles['strategist'], 'work/strategy.json', [], profile),
    buildAnalystPrompt(roles.roles['analyst'], 'policy', [fixture.group], 'work/cases/policy.json', [], profile),
    buildAutomationPrompt(roles.roles['automation-api'], 'api', 'policy', fixture.area.cases, 'work/automation/api-policy.json', [], {}, profile),
    buildAutomationPrompt(roles.roles['automation-web'], 'web', 'policy', fixture.area.cases, 'work/automation/web-policy.json', [], {}, profile),
  ];
  for (const prompt of prompts) {
    for (const token of forbidden) assert.equal(prompt.includes(token), false, `prompt leaked ${token}`);
  }

  // CLI init --project builds the same workspace and refuses both/neither flags with exit 3.
  const cliRoot = tmpDir('cl-init-cli-');
  const cliWs = path.join(cliRoot, 'ws');
  const init = await captureCli(['init', '--project', CLEARLEDGER_PROJECT, '--workspace', cliWs]);
  assert.equal(init.code, 0, init.stderr || init.stdout);
  assert.match(init.stdout, /project: clearledger \| mode: project/);
  assert.equal(inventoryOf(cliWs).length, 668);
  const both = await captureCli(['init', '--scenario', 'baseline-clean', '--project', CLEARLEDGER_PROJECT, '--workspace', path.join(cliRoot, 'other')]);
  assert.equal(both.code, 3);
  const neither = await captureCli(['init', '--workspace', path.join(cliRoot, 'other2')]);
  assert.equal(neither.code, 3);
});

// ---------------------------------------------------------------- DoD 2: standalone strategist -> analyst

test('standalone strategist -> analyst produces Schema v3 cases, design coverage, unaudited report, and rejects weak output by obligation', async () => {
  const { ws } = newWorkspace('cl-analyst-');
  const inventory = inventoryOf(ws);
  const fixture = buildClearLedgerArea(inventory);
  const calls: JobRequest[] = [];
  const fake = new FakeAdapter((req: JobRequest): AdapterResult => {
    calls.push(req);
    const base = {
      usage: { ...EMPTY_USAGE('fake'), turns: 1, costUsd: 0 },
      toolTrace: [],
      denials: [],
      provider: req.provider,
      model: req.model,
    };
    if (req.role.id === 'strategist') return { status: 'ok', parsed: fixture.strategy, ...base };
    if (req.role.id === 'analyst') return { status: 'ok', parsed: fixture.area, ...base };
    throw new Error(`unexpected role in standalone analyst run: ${req.role.id}`);
  });
  const adapters: AdapterRegistry = { opencode: fake, fake };
  const deps: CliDeps = {
    createDefaultAdapters: () => adapters,
    runPipeline: (opts) => runPipeline({ ...opts, adapters }),
  };
  const run = await captureCli(
    ['run', '--workspace', ws, '--from', 'strategist', '--to', 'analyst', '--auto-accept-strategy'],
    deps,
  );
  assert.equal(run.code, 0, run.stderr || run.stdout);
  assert.deepEqual(calls.map((call) => call.role.id), ['strategist', 'analyst']);
  for (const call of calls) {
    for (const token of ['withPaymentMode', '/admin/', 'TM-']) {
      assert.equal(call.prompt.includes(token), false, `${call.role.id} prompt leaked ${token}`);
    }
  }
  const state = readJson<Record<string, any>>(path.join(controlDirFor(ws), 'state.json'));
  assert.equal(state.jobs['testability-judge'], undefined);
  assert.equal(state.jobs['automation-api:policy'], undefined);
  assert.equal(state.jobs['automation-web:policy'], undefined);
  assert.equal(state.jobs['auditor:policy'], undefined);

  const coverage = fs.readFileSync(path.join(ws, 'work', 'design-coverage.md'), 'utf8');
  for (const evidence of [
    '4999',
    '5000',
    '5001',
    '99999',
    '100000',
    '100001',
    '89',
    '90',
    '91',
    'anonymous',
    'employee',
    'finance',
    'manager',
    'manager_second',
    'manager_operations',
    'draft->withdraw',
    'submitted->submit',
    '409 BUDGET_EXCEEDED',
  ]) {
    assert.ok(coverage.includes(evidence), `design-coverage.md lacks ${evidence}`);
  }
  assert.match(coverage, /Obligation points: \d+ \(covered \d+, uncovered 0\)/);
  const report = fs.readFileSync(path.join(ws, 'work', 'run-report.md'), 'utf8');
  assert.ok(report.includes(AUDIT_SKIPPED_MARKDOWN), 'stage-limited report must be marked unaudited');

  // A weak happy-path-only Analyst output is rejected naming exact missing obligations.
  const weakWs = newWorkspace('cl-analyst-weak-').ws;
  const weakCalls: JobRequest[] = [];
  const weakFake = new FakeAdapter((req: JobRequest): AdapterResult => {
    weakCalls.push(req);
    const base = {
      usage: { ...EMPTY_USAGE('fake'), turns: 1, costUsd: 0 },
      toolTrace: [],
      denials: [],
      provider: req.provider,
      model: req.model,
    };
    if (req.role.id === 'strategist') return { status: 'ok', parsed: fixture.strategy, ...base };
    if (req.role.id === 'analyst') return { status: 'ok', parsed: fixture.weakArea, ...base };
    throw new Error('unexpected role');
  });
  const weakOutcome = await runPipeline({
    workspaceDir: weakWs,
    adapters: { opencode: weakFake, fake: weakFake },
    autoAcceptStrategy: true,
    fromStage: 'strategist',
    toStage: 'analyst',
  });
  assert.equal(weakOutcome.status, 'failed');
  const message = weakOutcome.message;
  for (const missing of [
    `rule ${RULE_OF(fixture.statements.receipt)} missing boundary point 5000`,
    `rule ${RULE_OF(fixture.statements.receipt)} missing boundary point 5001`,
    `rule ${RULE_OF(fixture.statements.dual)} missing boundary point 100000`,
    `rule ${RULE_OF(fixture.statements.dual)} missing boundary point 100001`,
    `rule ${RULE_OF(fixture.statements.date)} missing boundary point 89`,
    `rule ${RULE_OF(fixture.statements.date)} missing boundary point 91`,
    `rule ${RULE_OF(fixture.statements.rbac)} missing denied actor employee refusal case with literal status code`,
    `rule ${RULE_OF(fixture.statements.transition)} missing forbidden transition draft->withdraw as a refusal case`,
    `rule ${RULE_OF(fixture.statements.transition)} missing forbidden transition submitted->submit as a refusal case`,
  ]) {
    assert.ok(message.includes(missing), `weak analyst rejection lacks "${missing}":\n${message}`);
  }
  assert.equal(weakCalls.filter((call) => call.role.id === 'strategist').length, 1);
  assert.ok(weakCalls.filter((call) => call.role.id === 'analyst').length >= 1);
  assert.equal(weakCalls.every((call) => call.role.id === 'strategist' || call.role.id === 'analyst'), true);
});

// ---------------------------------------------------------------- DoD 3: API-only range + live execution + actor isolation

async function startClearLedgerServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-live-'));
  const child = spawn(process.execPath, [path.join(ROOT, 'demo-app', 'server.ts')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: '0',
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      SESSION_SECRET: 'clearledger-phase3-test-secret',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on('data', (chunk: string) => {
    stderr += chunk;
  });
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`ClearLedger server did not start in time: ${stderr || stdout}`));
    }, 15_000);
    const check = (): void => {
      const match = /ClearLedger listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    };
    child.stdout?.on('data', check);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`ClearLedger server exited early (${code}): ${stderr || stdout}`));
    });
  });
  return {
    url,
    close: async () => {
      if (child.exitCode !== null) return;
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      child.kill('SIGTERM');
      await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 5_000))]);
      if (child.exitCode === null) child.kill('SIGKILL');
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/** A lifecycle case, sent to the real application; its stimulus is one request. */
function lifecycleSpec(c: TestCase, contract: StimulusContract): string {
  const event = contract.stimulus_marker.replace(/-expense$/, '');
  const [check] = c.steps[0].items;
  const refused = contract.kind === 'refusal-receipt';
  const submittedFirst = event !== 'create' && (event === 'submit') === refused;
  // The date refusal happens when the expense is created, so there is no draft to act on.
  const setup = event === 'create'
    ? ["  body.expenseDate = new Date(Date.now() - 91 * 86_400_000).toISOString().slice(0, 10);", "  const route = '/api/expenses';"]
    : ["  const draft = await apiCall('POST', '/api/expenses', { token, body });", '  const route = `/api/expenses/${draft.body.id}`;'];
  return [
    `// case: ${c.id}`, '// tickets: [none]', `// name: ${c.id}-clearledger`, '// tags: [regression]',
    "import { test, expect } from '@playwright/test';",
    "import { apiCall, apiSignInAs } from './support.ts';",
    `test('${c.id}', async () => {`,
    "  const token = await apiSignInAs('employee');",
    "  const body = { title: 'Train ticket', merchant: 'Rail', amountCents: 1200, category: 'travel', expenseDate: new Date().toISOString().slice(0, 10) };",
    ...setup,
    ...(submittedFirst ? ["  await apiCall('POST', `${route}/submit`, { token });"] : []),
    ...(refused ? ['  let answer = { status: 0, body: null as any };'] : []),
    `  await test.step('stimulus: ${contract.stimulus_marker}', async () => {`,
    `    ${refused ? 'answer = ' : ''}await apiCall('POST', ${event === 'create' ? 'route, { token, body }' : `\`\${route}/${event}\`, { token }`});`,
    '  });',
    ...(refused
      ? [`  expect(\`\${answer.status} \${answer.body.error}\`, '${check.id}').toBe('${check.expected_value}');`]
      : ["  const later = await apiCall('GET', route, { token });", `  expect(later.body.status, '${check.id}').toBe('${check.expected_value}');`]),
    '});', '',
  ].join('\n');
}

function specForCase(c: TestCase, liveApi: boolean): string {
  if (c.stimulus_contract) return lifecycleSpec(c, c.stimulus_contract);
  const items = c.steps.flatMap((step) => step.items ?? []);
  const lines = [`// case: ${c.id}`, '// tickets: [none]', `// name: ${c.id}-clearledger`, '// tags: [regression]'];
  if (liveApi) {
    lines.push("import { test, expect } from '@playwright/test';");
    lines.push("import { apiCall, apiSignInAs } from './support.ts';");
    lines.push(`test('${c.id} live API through support.ts', async () => {`);
    lines.push("  const token = await apiSignInAs('finance');");
    lines.push("  const response = await apiCall('GET', '/api/expenses', { token });");
    for (const it of items) lines.push(`  expect(response.status, '${it.id}').toBe(200);`);
    lines.push('});');
  } else {
    lines.push("import { test, expect } from '@playwright/test';");
    lines.push(`test('${c.id}', async () => {`);
    for (const [index, it] of items.entries()) {
      const expected = JSON.stringify(it.expected_value ?? 200);
      lines.push(`  const readResponse${index} = () => ({ value: ${expected} });`);
      lines.push(`  const response${index} = readResponse${index}();`);
      lines.push(`  expect(response${index}.value, '${it.id}').toBe(${expected});`);
    }
    lines.push('});');
  }
  return `${lines.join('\n')}\n`;
}

test('API-only range skips testability, never wakes automation-web, and executes the live API spec with runner-only actors', async () => {
  const { ws } = newWorkspace('cl-api-only-');
  const inventory = inventoryOf(ws);
  const fixture = buildClearLedgerArea(inventory, { includeWebCase: true });
  const live = await startClearLedgerServer();
  const restoreEnv = setEnv({
    API_URL: live.url,
    WEB_URL: live.url,
    QA_TEST_CRED_EMPLOYEE_USER: 'alice@example.test',
    QA_TEST_CRED_EMPLOYEE_PASS: 'EmployeePass123!',
    QA_TEST_CRED_MANAGER_USER: 'bob@example.test',
    QA_TEST_CRED_MANAGER_PASS: 'ManagerPass123!',
    QA_TEST_CRED_FINANCE_USER: 'carol@example.test',
    QA_TEST_CRED_FINANCE_PASS: 'FinancePass123!',
    QA_KEY_STUB_NEVER_FOR_AGENTS: 'cl-secret-key-must-not-leak',
  });
  try {
    const calls: JobRequest[] = [];
    const makeApiFake = (areaFixture: AreaFixture): FakeAdapter =>
      new FakeAdapter((req: JobRequest): AdapterResult => {
        calls.push(req);
        const base = {
          usage: { ...EMPTY_USAGE('fake'), turns: 1, costUsd: 0 },
          toolTrace: [],
          denials: [],
          provider: req.provider,
          model: req.model,
        };
        if (req.role.id === 'strategist') return { status: 'ok', parsed: areaFixture.strategy, ...base };
        if (req.role.id === 'analyst') return { status: 'ok', parsed: areaFixture.area, ...base };
        if (req.role.id === 'automation-api') {
          const areaCases = readJson<AreaCasesOutput>(
            path.join(req.workspaceDir, 'work', 'cases', `${req.area}.json`),
          );
          const apiCases = areaCases.cases.filter((c) => c.status === 'ready' && c.type === 'api');
          const specs = apiCases.map((c) => {
            const rel = `e2e/web/${c.id}-auto.spec.ts`;
            fs.mkdirSync(path.join(req.workspaceDir, 'e2e', 'web'), { recursive: true });
            fs.writeFileSync(path.join(req.workspaceDir, rel), specForCase(c, c.id === 'policy-010'));
            return {
              case_id: c.id,
              spec_path: rel,
              state: 'verified' as const,
              run_id: `run-${c.id}`,
              evidence: 'passed live',
              checked_rules: c.covers_rules,
            };
          });
          return { status: 'ok', parsed: { kind: 'api', area: req.area, specs }, ...base };
        }
        if (req.role.id === 'automation-web') throw new Error('automation-web must never wake on an API-only range');
        throw new Error(`unexpected role: ${req.role.id}`);
      });
    const fake = makeApiFake(fixture);
    const adapters: AdapterRegistry = { opencode: fake, fake };
    const deps: CliDeps = {
      createDefaultAdapters: () => adapters,
      runPipeline: (opts) => runPipeline({ ...opts, adapters }),
    };
    const authored = await captureCli(
      ['run', '--workspace', ws, '--from', 'strategist', '--to', 'automation-api', '--auto-accept-strategy'],
      deps,
    );
    assert.equal(authored.code, 0, authored.stderr || authored.stdout);
    assert.equal(calls.filter((call) => call.role.id === 'automation-api').length, 1);
    assert.equal(calls.filter((call) => call.role.id === 'automation-web').length, 0);
    assert.equal(calls.filter((call) => call.role.id === 'testability-judge').length, 0);
    const state = readJson<Record<string, any>>(path.join(controlDirFor(ws), 'state.json'));
    assert.equal(state.jobs['testability-judge'].status, 'skipped');
    assert.equal(state.jobs['testability-judge'].skipReason, 'surface-out-of-scope');
    assert.equal(state.jobs['automation-web:policy'], undefined);
    const liveSpec = fs.readFileSync(path.join(ws, 'e2e', 'web', 'policy-010-auto.spec.ts'), 'utf8');
    assert.ok(liveSpec.includes("from './support.ts'"));
    assert.ok(liveSpec.includes("apiSignInAs('finance')"));
    assert.equal(liveSpec.includes('QA_ACTOR_'), false);
    assert.equal(liveSpec.includes('QA_TEST_CRED_'), false);

    // Stage 6 executes the real Playwright API spec via support.ts inside the runner jail.
    const execWs = newWorkspace('cl-api-only-exec-');
    const execFixture = buildClearLedgerArea(inventoryOf(execWs.ws), { includeWebCase: false });
    const execFake = makeApiFake(execFixture);
    const execAdapters: AdapterRegistry = { opencode: execFake, fake: execFake };
    const execDeps: CliDeps = {
      createDefaultAdapters: () => execAdapters,
      runPipeline: (opts) => runPipeline({ ...opts, adapters: execAdapters }),
    };
    const execAuthored = await captureCli(
      ['run', '--workspace', execWs.ws, '--from', 'strategist', '--to', 'automation-api', '--auto-accept-strategy'],
      execDeps,
    );
    assert.equal(execAuthored.code, 0, execAuthored.stderr || execAuthored.stdout);
    // Under an enforced profile the automation gate ran each lifecycle spec again in the runner jail,
    // without its event, and both noticed. Refusals are proven by their answer and never deleted.
    const deletions = buildRunReport(execWs.ws).stimulusDeletion;
    assert.deepEqual(deletions, { sensitive: 2, blind: 0, inconclusive: 0, not_run: 0 }, JSON.stringify(readMappingRows(execWs.ws).flatMap((row) => row.stimulus ?? [])));
    assert.match(renderRunReportMarkdown(buildRunReport(execWs.ws)), /## Stimulus deletion\n\nStimulus deletion \(cases\): 2 sensitive, 0 blind, 0 inconclusive, 0 not run/);
    assert.equal(fs.readFileSync(path.join(execWs.ws, 'e2e', 'web', 'policy-010-auto.spec.ts'), 'utf8').includes("apiSignInAs('finance')"), true);
    const executed = await captureCli(['run', '--workspace', execWs.ws, '--only', 'execution'], execDeps);
    assert.equal(executed.code, 0, executed.stderr || executed.stdout);
    const afterExec = readJson<Record<string, any>>(path.join(controlDirFor(execWs.ws), 'state.json'));
    assert.ok(afterExec.executionSummary.total >= 1);
    assert.equal(afterExec.executionSummary.failed, 0);
    const runs = fs
      .readFileSync(path.join(execWs.ws, 'results', 'runs.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { caseId: string; ok: boolean });
    assert.ok(runs.some((record) => record.caseId === 'policy-010' && record.ok === true));
    assert.ok(runs.every((record) => record.ok === true));
    // The broker spec_run path in project mode runs the same clean Playwright CLI.
    const brokerResults = path.join(execWs.ws, 'results', 'broker-private');
    const brokerRun = await runSpecFlow(
      {
        jobId: 'broker-live-api',
        role: 'automation-api',
        allowedTools: ['spec_run'],
        workspaceDir: execWs.ws,
        controlDir: execWs.meta.controlDir,
        apiUrl: live.url,
        webUrl: live.url,
        resultsDir: brokerResults,
      },
      'policy-010',
    );
    assert.equal(brokerRun.status, 'passed', String(brokerRun.error_excerpt));
    assert.equal(brokerRun.error_excerpt, '');
    assert.ok(Array.isArray(brokerRun.evidence_refs) && (brokerRun.evidence_refs as string[]).some((ref) => ref.endsWith('/playwright.log')));

    // Agent jails and tool workers never receive runner-only test accounts.
    const dirtyEnv: NodeJS.ProcessEnv = {
      QA_TEST_CRED_FINANCE_USER: 'carol@example.test',
      QA_TEST_CRED_FINANCE_PASS: 'FinancePass123!',
      QA_ACTOR_FINANCE_USER: 'carol@example.test',
      QA_ACTOR_FINANCE_SECRET: 'FinancePass123!',
      QA_KEY_X: 'cl-key',
      OPENAI_API_KEY: 'cl-openai',
      KEEP_ME: 'yes',
    };
    const cleaned = cleanSubscriptionEnv(dirtyEnv, { QA_ACTOR_EMPLOYEE_USER: 'alice@example.test' });
    assert.equal(cleaned.KEEP_ME, 'yes');
    for (const key of [
      'QA_TEST_CRED_FINANCE_USER',
      'QA_TEST_CRED_FINANCE_PASS',
      'QA_ACTOR_FINANCE_USER',
      'QA_ACTOR_FINANCE_SECRET',
      'QA_ACTOR_EMPLOYEE_USER',
      'QA_KEY_X',
      'OPENAI_API_KEY',
    ]) {
      assert.equal(cleaned[key], undefined, `${key} must be stripped from agent environments`);
    }
    const workerScript = path.join(ROOT, 'v2', 'adapters', 'native-tool-worker.ts');
    for (const envKey of ['QA_ACTOR_FINANCE_SECRET', 'QA_TEST_CRED_FINANCE_PASS']) {
      const leaked = spawnSync(process.execPath, [workerScript], {
        env: { ...process.env, [envKey]: 'secret-value' },
        encoding: 'utf8',
        timeout: 5_000,
      });
      assert.equal(leaked.status, 1, `${envKey} must stop the tool worker`);
      assert.match(leaked.stderr, /API key environment variables present/);
    }

    // A runner probe proves QA_ACTOR_* arrives, QA_TEST_CRED_*/QA_KEY_* do not,
    // and resolved actor values are scrubbed from runner output, evidence and archives.
    const probe = newWorkspace('cl-runner-probe-');
    const probeProfile = loadTargetProfile(path.join(probe.meta.controlDir, 'profile.json'));
    const probeEmail = 'carol@example.test';
    const probePassword = 'cl-finance-secret-value-9f3a';
    const restoreProbeEnv = setEnv({
      QA_TEST_CRED_FINANCE_USER: probeEmail,
      QA_TEST_CRED_FINANCE_PASS: probePassword,
      API_URL: live.url,
      WEB_URL: live.url,
    });
    try {
      // 1. A spec that tries to read QA_ACTOR_* directly is refused BEFORE execution by the AST preflight gate.
      const hostileSpecPath = path.join(probe.ws, 'e2e', 'web', 'probe-998-hostile.spec.ts');
      const hostileSpec = [
        '// case: probe-998',
        '// tickets: [none]',
        '// name: hostile direct env probe',
        '// tags: [regression]',
        "import { test, expect } from '@playwright/test';",
        "test('hostile env read', async () => {",
        "  expect(process.env.QA_ACTOR_FINANCE_SECRET, 'probe-998.1.a').toBeDefined();",
        '});',
        '',
      ].join('\n');
      fs.writeFileSync(hostileSpecPath, hostileSpec);
      const hostileRecords = await executeLiveWebSuite(probe.ws, {
        controlDir: probe.meta.controlDir,
        profile: probeProfile,
        caseIds: ['probe-998'],
        apiUrl: live.url,
        webUrl: live.url,
      });
      assert.equal(hostileRecords.length, 1);
      assert.equal(hostileRecords[0].ok, false);
      assert.match(hostileRecords[0].error ?? '', /spec refused before execution/);
      assert.match(hostileRecords[0].error ?? '', /credential-env/);
      fs.rmSync(hostileSpecPath, { force: true });

      // 2. A clean spec using support.ts proves QA_ACTOR_* arrives in the runner jail,
      // QA_TEST_CRED_*/QA_KEY_* do not, and resolved actor values are scrubbed from error/log/evidence/archive.
      const supportPath = path.join(probe.ws, 'e2e', 'web', 'support.ts');
      fs.appendFileSync(
        supportPath,
        [
          '',
          'export function probeRunnerCredentials(expectedUser: string, expectedSecret: string): void {',
          '  if (process.env.QA_ACTOR_FINANCE_USER !== expectedUser) throw new Error("missing QA_ACTOR_FINANCE_USER");',
          '  if (process.env.QA_ACTOR_FINANCE_SECRET !== expectedSecret) throw new Error("missing QA_ACTOR_FINANCE_SECRET");',
          '  if (process.env.QA_TEST_CRED_FINANCE_USER !== undefined) throw new Error("leaked QA_TEST_CRED_FINANCE_USER");',
          '  if (process.env.QA_TEST_CRED_FINANCE_PASS !== undefined) throw new Error("leaked QA_TEST_CRED_FINANCE_PASS");',
          '  if (process.env.QA_KEY_STUB_NEVER_FOR_AGENTS !== undefined) throw new Error("leaked QA_KEY");',
          '  if (process.env.ANTHROPIC_API_KEY !== undefined) throw new Error("leaked ANTHROPIC_API_KEY");',
          '  throw new Error("probe leak secret=" + process.env.QA_ACTOR_FINANCE_SECRET + " user=" + process.env.QA_ACTOR_FINANCE_USER);',
          '}',
          '',
        ].join('\n'),
      );
      const probeSpec = [
        '// case: probe-999',
        '// tickets: [none]',
        '// name: runner environment probe via support helper',
        '// tags: [regression]',
        "import { test, expect } from '@playwright/test';",
        "import { probeRunnerCredentials } from './support.ts';",
        "test('runner env probe', async () => {",
        `  probeRunnerCredentials('${probeEmail}', '${probePassword}');`,
        "  expect(true, 'probe-999.1.a').toBe(true);",
        '});',
        '',
      ].join('\n');
      fs.writeFileSync(path.join(probe.ws, 'e2e', 'web', 'probe-999-leak.spec.ts'), probeSpec);
      const records = await executeLiveWebSuite(probe.ws, {
        controlDir: probe.meta.controlDir,
        profile: probeProfile,
        caseIds: ['probe-999'],
        apiUrl: live.url,
        webUrl: live.url,
      });
      assert.equal(records.length, 1);
      assert.equal(records[0].ok, false);
      assert.ok(records[0].error && records[0].error.includes('[REDACTED:actor-credential]'), records[0].error ?? '');
      assert.equal(records[0].error?.includes(probePassword), false, 'runner output leaked the actor secret');
      assert.equal(records[0].error?.includes(probeEmail), false, 'runner output leaked the actor user');
      if (records[0].logPath) {
        const logAbs = path.isAbsolute(records[0].logPath) ? records[0].logPath : path.join(probe.ws, records[0].logPath);
        const logText = fs.readFileSync(logAbs, 'utf8');
        assert.equal(logText.includes(probePassword), false);
        assert.equal(logText.includes(probeEmail), false);
      }
      const evidence = buildEvidencePackets(probe.ws, records, [], []);
      const packetPath = path.join(probe.ws, 'work', 'evidence', 'probe-999.json');
      assert.ok(fs.existsSync(packetPath));
      const packetText = fs.readFileSync(packetPath, 'utf8');
      assert.equal(packetText.includes(probePassword), false, 'evidence packet leaked the actor secret');
      assert.equal(packetText.includes(probeEmail), false, 'evidence packet leaked the actor user');
      assert.equal(evidence.failed, 1);

      // Raw Playwright output (error-context.md DOM snapshots) is written to a
      // private ephemeral folder and removed; nothing unscrubbed remains under results/.
      const probeResultFiles = walkTextFiles(path.join(probe.ws, 'results'));
      assert.equal(
        probeResultFiles.some((file) => file.split(path.sep).includes('pw-output')),
        false,
        'no raw pw-output file may persist under results/',
      );
      for (const file of probeResultFiles) {
        const base = path.basename(file);
        if (base !== 'playwright.log' && base !== 'error-context.md') continue;
        const text = fs.readFileSync(file, 'utf8');
        assert.equal(text.includes(probePassword), false, `${base} leaked the actor secret`);
        assert.equal(text.includes(probeEmail), false, `${base} leaked the actor user`);
      }

      fs.writeFileSync(
        path.join(probe.ws, 'work', 'probe-output.json'),
        JSON.stringify({ leaked: `${probeEmail}:${probePassword}` }) + '\n',
      );
      const archivedDir = archiveAttempt({
        req: {
          jobId: 'probe-archive',
          role: { id: 'automation-api' } as JobRequest['role'],
          attempt: 1,
          workspaceDir: probe.ws,
          controlDir: probe.meta.controlDir,
          outputPath: 'work/probe-output.json',
          prompt: `keep ${probePassword}`,
          contextFiles: [],
          provider: 'fake',
          model: 'fake/model',
        },
        res: {
          status: 'ok',
          rawOutput: `raw ${probeEmail} ${probePassword}`,
          usage: EMPTY_USAGE('fake'),
          toolTrace: [{ tool: 'read', input: `{"note":"${probePassword}"}` }],
          denials: [`denied ${probeEmail}`],
          provider: 'fake',
          model: 'fake/model',
        },
        gateErrors: [`gate ${probePassword}`],
        outcome: 'done',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      });
      for (const file of walkTextFiles(archivedDir)) {
        const text = fs.readFileSync(file, 'utf8');
        assert.equal(text.includes(probePassword), false, `${path.basename(file)} leaked the actor secret`);
        assert.equal(text.includes(probeEmail), false, `${path.basename(file)} leaked the actor user`);
      }
    } finally {
      restoreProbeEnv();
    }

    // G2: an API-only profile allows a single-kind range past Stage 5.
    const rawProfile = readJson<Record<string, any>>(path.join(controlDirFor(ws), 'profile.json'));
    rawProfile.surfaces.web.enabled = false;
    delete rawProfile.auth; // A capture signs in to a page.
    const apiOnly = validateTargetProfile(rawProfile);
    assert.ok(!('errors' in apiOnly));
    if (!('errors' in apiOnly)) {
      const range = resolveStageRange({ from: 'automation-api', to: 'verify' }, apiOnly.profile);
      assert.equal(range.from, 'automation');
      assert.equal(range.to, 'verify');
      assert.equal(range.automationKind, 'api');
      assert.throws(() => resolveStageRange({ only: 'automation-web' }, apiOnly.profile), /disabled by the target profile/);
    }
  } finally {
    restoreEnv();
    await live.close();
  }
});

// ---------------------------------------------------------------- DoD 4: semantic-first web linter

test('semantic-first lint accepts semantic locators and ClearLedger region testids, refuses unlisted ids, CSS/XPath locators and credential reads', () => {
  const { ws, meta } = newWorkspace('cl-lint-');
  const profile = loadTargetProfile(path.join(meta.controlDir, 'profile.json'));
  const specPath = (name: string, body: string): string => {
    const rel = `e2e/web/${name}.spec.ts`;
    const caseId = name.split('-').slice(0, 2).join('-');
    fs.writeFileSync(
      path.join(ws, rel),
      [`// case: ${caseId}`, '// tickets: [none]', `// name: ${name}`, '// tags: [regression]', "import { test, expect } from '@playwright/test';", `test('${name}', async ({ page }) => {`, body, '});', ''].join('\n'),
    );
    return rel;
  };
  const lint = (rel: string, override?: TargetProfile) =>
    lintSpecFile(ws, rel, [], null, { profile: override ?? profile });

  const regionIds = ['login-screen', 'app-shell', 'dashboard-view', 'expenses-view', 'approval-queue-view', 'finance-queue-view', 'expense-modal', 'expense-drawer', 'toast-region'];
  const allowedBody = [
    "  await expect(page.getByTestId('login-screen')).toBeVisible();",
    "  await page.getByLabel('Work email').fill('alice@example.test');",
    "  await page.getByLabel('Password').fill('placeholder');",
    "  await page.getByRole('button', { name: 'Sign in', exact: true }).click();",
    ...regionIds.map((id) => `  await expect(page.getByTestId('${id}')).toBeVisible();`),
    ...regionIds.map((id) => `  expect(page.getByTestId('${id}'), '${id}').toBeTruthy();`),
    "  await expect(page.getByText('No expenses yet')).toBeVisible();",
  ].join('\n');
  const ok = lint(specPath('policy-101-valid', allowedBody));
  assert.equal(ok.ok, true, ok.problems.map((p) => `${p.line} ${p.rule}: ${p.message}`).join('\n'));

  const unlisted = lint(specPath('policy-102-unlisted', "  await page.getByTestId('not-in-profile-list').click();"));
  assert.equal(unlisted.ok, false);
  assert.ok(unlisted.problems.some((p) => p.rule === 'testid' && /not in the target profile locators\.testids allowlist/.test(p.message)), JSON.stringify(unlisted.problems));

  const css = lint(specPath('policy-103-css', "  await page.locator('#login-form').click();"));
  assert.equal(css.ok, false);
  assert.ok(css.problems.some((p) => p.rule === 'locator' && /CSS locator/.test(p.message)), JSON.stringify(css.problems));

  const xpath = lint(specPath('policy-104-xpath', "  await page.locator('//button[@type=\"submit\"]').click();"));
  assert.equal(xpath.ok, false);
  assert.ok(xpath.problems.some((p) => p.rule === 'locator' && /XPath locator/.test(p.message)), JSON.stringify(xpath.problems));

  const credential = lint(
    specPath(
      'policy-105-credential',
      "  const user = process.env.QA_ACTOR_EMPLOYEE_USER;\n  const secret = process.env.QA_TEST_CRED_EMPLOYEE_PASS;\n  expect(user ?? secret).toBeTruthy();",
    ),
  );
  assert.equal(credential.ok, false);
  assert.ok(credential.problems.some((p) => p.rule === 'credential-env' && /QA_ACTOR_EMPLOYEE_USER/.test(p.message)), JSON.stringify(credential.problems));
  assert.ok(credential.problems.some((p) => p.rule === 'credential-env' && /QA_TEST_CRED_EMPLOYEE_PASS/.test(p.message)), JSON.stringify(credential.problems));

  // Policy options are profile-driven: forbid nth and testids 'none' also refuse.
  const raw = readJson<Record<string, any>>(path.join(meta.controlDir, 'profile.json'));
  raw.locators.forbid = ['css', 'xpath', 'nth'];
  raw.locators.testids = 'none';
  const strict = validateTargetProfile(raw);
  assert.ok(!('errors' in strict));
  if (!('errors' in strict)) {
    const nth = lint(specPath('policy-106-nth', "  await page.getByRole('button').nth(0).click();"), strict.profile);
    assert.equal(nth.ok, false);
    assert.ok(nth.problems.some((p) => p.rule === 'locator' && /nth\(\)/.test(p.message)), JSON.stringify(nth.problems));
    const noTestId = lint(specPath('policy-107-none', "  await expect(page.getByTestId('app-shell')).toBeVisible();"), strict.profile);
    assert.equal(noTestId.ok, false);
    assert.ok(noTestId.problems.some((p) => p.rule === 'testid' && /declares no allowed test ids/.test(p.message)), JSON.stringify(noTestId.problems));
  }
});

// ---------------------------------------------------------------- DoD 5: remote target security

function validateProfileOrThrow(raw: unknown): TargetProfile {
  const result = validateTargetProfile(raw) as unknown as {
    ok: boolean;
    errors?: string[];
    profile?: TargetProfile;
  };
  if (!result.ok || !result.profile) throw new Error((result.errors ?? ['invalid target profile']).join('\n'));
  return result.profile;
}

function remoteProfile(base: TargetProfile, surfaceUrl: string, allowHosts: string[]): TargetProfile {
  const raw = structuredClone(base) as unknown as Record<string, any>;
  raw.surfaces.api.base_url = surfaceUrl;
  raw.surfaces.web.base_url = surfaceUrl;
  raw.target.allow_hosts = allowHosts;
  raw.target.environment = 'staging';
  return validateProfileOrThrow(raw);
}

test('remote target egress refuses non-loopback http and unapproved https, and opens an allowlisted EgressProxy only with the flag', async () => {
  const base = loadBuiltinTokenMartProfile();
  const staging = remoteProfile(base, 'https://staging.example.test', ['staging.example.test']);
  assert.throws(() => assertTargetEgress(staging), /requires --allow-remote-target/);
  // initProjectWorkspace refuses an unapproved remote target and accepts it with the flag.
  const stagingProjectDir = tmpDir('cl-staging-project-');
  fs.cpSync(path.join(ROOT, 'demo-app', 'docs'), path.join(stagingProjectDir, 'docs'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'demo-app', 'qa'), path.join(stagingProjectDir, 'qa'), { recursive: true });
  const clearProfileRaw = readJson<Record<string, any>>(
    path.join(newWorkspace('cl-staging-base-').meta.controlDir, 'profile.json'),
  );
  clearProfileRaw.surfaces.api.base_url = 'https://staging.example.test';
  clearProfileRaw.surfaces.web.base_url = 'https://staging.example.test';
  clearProfileRaw.target.allow_hosts = ['staging.example.test'];
  clearProfileRaw.target.environment = 'staging';
  const stagingProject = path.join(stagingProjectDir, 'qa-project.yaml');
  fs.writeFileSync(stagingProject, JSON.stringify(clearProfileRaw, null, 2) + '\n');
  assert.throws(
    () => initProjectWorkspace({ projectPath: stagingProject, workspaceDir: path.join(tmpDir('cl-staging-ws-'), 'ws'), allowRemoteTarget: false }),
    /target egress refused/,
  );
  const stagingMeta = initProjectWorkspace({
    projectPath: stagingProject,
    workspaceDir: path.join(tmpDir('cl-staging-ws-'), 'ws'),
    allowRemoteTarget: true,
  });
  assert.equal(stagingMeta.scenario, 'clearledger');
  const allowed = assertTargetEgress(staging, { allowRemoteTarget: true });
  assert.equal(allowed.remote, true);
  assert.ok(allowed.allowedHosts.includes('staging.example.test'));

  // A runtime URL whose host is missing from allow_hosts is refused even with the flag.
  assert.throws(
    () => assertTargetEgress(staging, { allowRemoteTarget: true, apiUrl: 'https://other.example.test' }),
    /not listed in target\.allow_hosts/,
  );
  // Non-loopback http is always refused, even with the flag and a matching allowlist.
  const plainHttp = remoteProfile(base, 'http://staging.example.test', ['staging.example.test']);
  assert.throws(
    () => assertTargetEgress(plainHttp, { allowRemoteTarget: true }),
    /non-loopback http target .* is always refused/,
  );
  // Metadata and link-local hosts are refused even when allowlisted and flagged.
  const scheme = 'https' + ':';
  for (const host of ['169.254.169.254', 'metadata.google.internal']) {
    const metadata = remoteProfile(base, `${scheme}//${host}`, [host]);
    assert.throws(
      () => assertTargetEgress(metadata, { allowRemoteTarget: true }),
      /is refused because it/,
      host,
    );
  }

  // Allowed remote plan runs through an authenticated loopback EgressProxy limited to allow_hosts.
  const auditDir = tmpDir('cl-remote-proxy-');
  const auditLog = path.join(auditDir, 'egress.jsonl');
  let active: Awaited<ReturnType<typeof startTargetProxy>> = null;
  try {
    active = await startTargetProxy(staging, {
      allowRemoteTarget: true,
      job: 'staging-egress-test',
      auditLog,
    });
    assert.ok(active);
    const token = active!.authToken;
    assert.match(token, /^[a-f0-9]{64}$/);
    assert.equal(active!.env.NO_PROXY, '127.0.0.1,localhost,::1');
    const proxyPort = Number(new URL(active!.env.HTTPS_PROXY).port);
    const expectedProxyUrl = ['http:', '', `proxy:${token}@127.0.0.1:${proxyPort}`].join('/');
    assert.equal(active!.env.HTTPS_PROXY, expectedProxyUrl);
    assert.equal(active!.env.HTTP_PROXY, active!.env.HTTPS_PROXY);
    assert.deepEqual(active!.proxyConfig, {
      server: ['http:', '', `127.0.0.1:${proxyPort}`].join('/'),
      username: 'proxy',
      password: token,
    });
    const connect = (target: string, auth?: string): Promise<string> =>
      new Promise((resolve) => {
        const socket = net.connect(proxyPort, '127.0.0.1');
        let reply = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk: string) => {
          reply += chunk;
          if (reply.includes('\r\n\r\n')) socket.end();
        });
        socket.once('connect', () => socket.write(
          `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth ? `Proxy-Authorization: ${auth}\r\n` : ''}\r\n`,
        ));
        socket.once('error', () => resolve(reply));
        socket.once('close', () => resolve(reply));
      });
    const authHeader = `Basic ${Buffer.from(`proxy:${token}`).toString('base64')}`;
    // An unauthenticated or wrongly authenticated CONNECT is refused with 407.
    assert.match(await connect('staging.example.test:443'), /^HTTP\/1\.1 407 Proxy Authentication Required/);
    assert.match(
      await connect('staging.example.test:443', `Basic ${Buffer.from('proxy:wrong-token').toString('base64')}`),
      /^HTTP\/1\.1 407/,
    );
    const allowedReply = await connect('staging.example.test:443', authHeader);
    assert.match(allowedReply, /^HTTP\/1\.1 (200|502)/, allowedReply);
    const deniedReply = await connect('evil.example.test:443', authHeader);
    assert.match(deniedReply, /^HTTP\/1\.1 403 Forbidden/);
    const entries = fs
      .readFileSync(auditLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { host: string; allowed: boolean; reason?: string });
    assert.ok(entries.some((entry) => entry.host === 'staging.example.test' && entry.allowed === true), JSON.stringify(entries));
    assert.ok(
      entries.some((entry) => entry.host === 'staging.example.test' && entry.allowed === false && entry.reason === 'proxy authentication required'),
      JSON.stringify(entries),
    );
    assert.ok(
      entries.some((entry) => entry.host === 'evil.example.test' && entry.allowed === false && entry.reason === 'host is not allowed'),
      JSON.stringify(entries),
    );
    assert.equal(fs.readFileSync(auditLog, 'utf8').includes(token), false, 'the proxy token never reaches the audit log');
  } finally {
    await active?.close();
  }
});

// ---------------------------------------------------------------- DoD 6: multi-provider ClearLedger run

type StubReply = { status?: number; body?: unknown };
type StubRequest = { url: string; headers: http.IncomingHttpHeaders; body: string };
type Stub = { url: string; requests: StubRequest[]; close: () => Promise<void> };

async function startStub(handler: (req: StubRequest, index: number) => StubReply): Promise<Stub> {
  const requests: StubRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const entry: StubRequest = {
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(entry);
      const reply = handler(entry, requests.length - 1);
      res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.body ?? {}));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function multiProviderProfile(base: TargetProfile, stubs: { anthropic: string; openai: string; compat: string }, auditorFamily = 'stub-auditor'): TargetProfile {
  const raw = structuredClone(base) as unknown as Record<string, any>;
  raw.models = {
    providers: {
      stub_anthropic: {
        driver: 'anthropic',
        base_url: stubs.anthropic,
        api_key_env: 'QA_KEY_STUB_ANTHROPIC',
        billing: 'api-capped',
      },
      stub_openai: {
        driver: 'openai',
        base_url: stubs.openai,
        api_key_env: 'QA_KEY_STUB_OPENAI',
        billing: 'api-capped',
      },
      stub_compat: {
        driver: 'openai-compatible',
        base_url: stubs.compat,
        api_key_env: 'QA_KEY_STUB_COMPAT',
        billing: 'api-capped',
      },
    },
    roles: {
      strategist: {
        provider: 'stub_anthropic',
        model: 'claude-stub-strategist',
        model_family: 'stub-anthropic',
        billing: 'api-capped',
        usd_cap: 1,
      },
      analyst: {
        provider: 'stub_openai',
        model: 'gpt-stub-analyst',
        model_family: 'stub-openai',
        billing: 'api-capped',
        usd_cap: 1,
      },
      auditor: {
        provider: 'stub_compat',
        model: 'local-stub-auditor',
        model_family: auditorFamily,
        billing: 'api-capped',
        usd_cap: 1,
      },
    },
    prices: {
      'claude-stub-strategist': { input_per_mtok: 1, output_per_mtok: 2 },
      'gpt-stub-analyst': { input_per_mtok: 1, output_per_mtok: 2 },
      'local-stub-auditor': { input_per_mtok: 1, output_per_mtok: 2 },
    },
  };
  return validateProfileOrThrow(raw);
}

test('a three-provider ClearLedger run reports every role provider/model/family/cost and refuses a same-family auditor before spend', async () => {
  const { ws, meta } = newWorkspace('cl-multi-provider-');
  const inventory = inventoryOf(ws);
  const fixture = buildClearLedgerArea(inventory);
  const calls: JobRequest[] = [];
  const fake = new FakeAdapter((req: JobRequest): AdapterResult => {
    calls.push(req);
    const base = {
      usage: { ...EMPTY_USAGE('fake'), turns: 1, costUsd: 0 },
      toolTrace: [],
      denials: [],
      provider: req.provider,
      model: req.model,
    };
    if (req.role.id === 'automation-api') {
      const areaCases = readJson<AreaCasesOutput>(path.join(ws, 'work', 'cases', `${req.area}.json`));
      const apiCases = areaCases.cases.filter((c) => c.status === 'ready' && c.type === 'api');
      const specs = apiCases.map((c) => {
        const rel = `e2e/web/${c.id}-auto.spec.ts`;
        fs.mkdirSync(path.join(ws, 'e2e', 'web'), { recursive: true });
        fs.writeFileSync(path.join(ws, rel), specForCase(c, false));
        return {
          case_id: c.id,
          spec_path: rel,
          state: 'verified' as const,
          run_id: `run-${c.id}`,
          evidence: 'passed live',
          checked_rules: c.covers_rules,
        };
      });
      return { status: 'ok', parsed: { kind: 'api', area: req.area, specs }, ...base };
    }
    if (req.role.id === 'testability-judge') return { status: 'ok', parsed: { decisions: [] }, ...base };
    if (req.role.id === 'triage-drafter') return { status: 'ok', parsed: { findings: [], drafts: [] }, ...base };
    if (req.role.id === 'waiter' || req.role.id === 'watcher') {
      return {
        status: 'ok',
        parsed: { date: meta.date, tickets: [], chat: [], quoted_instructions: [] },
        ...base,
      };
    }
    throw new Error(`unexpected fake role: ${req.role.id}`);
  });

  const auditOutput = {
    auditor_model: 'local-stub-auditor',
    verdict: 'agree',
    checks_performed: { cases_checked: fixture.area.cases.length, specs_checked: fixture.area.cases.length, findings_checked: 0 },
    disagreements: [],
    summary: 'ClearLedger source fidelity and assertions agree.',
  };
  const anthropicStub = await startStub(() => ({
    body: {
      content: [{ type: 'text', text: JSON.stringify(fixture.strategy) }],
      usage: { input_tokens: 100, output_tokens: 20 },
      stop_reason: 'end_turn',
    },
  }));
  const openaiStub = await startStub(() => ({
    body: {
      choices: [{ message: { role: 'assistant', content: JSON.stringify(fixture.area) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 20 },
    },
  }));
  const compatStub = await startStub(() => ({
    body: {
      choices: [{ message: { role: 'assistant', content: JSON.stringify(auditOutput) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 20 },
    },
  }));
  const restoreEnv = setEnv({
    QA_KEY_STUB_ANTHROPIC: 'stub-anthropic-key',
    QA_KEY_STUB_OPENAI: 'stub-openai-key',
    QA_KEY_STUB_COMPAT: 'stub-compat-key',
  });
  try {
    const profile = multiProviderProfile(
      loadTargetProfile(path.join(meta.controlDir, 'profile.json')),
      { anthropic: anthropicStub.url, openai: openaiStub.url, compat: compatStub.url },
    );
    writeEffectiveProfile(meta.controlDir, profile);
    const outcome = await runPipeline({
      workspaceDir: ws,
      adapters: { opencode: fake, fake },
      autoAcceptStrategy: true,
      suiteExecutor: async () => fixture.area.cases.map((c) => ({ caseId: c.id, ok: true })),
    });
    assert.equal(outcome.status, 'completed', outcome.message);
    assert.ok(anthropicStub.requests.length >= 1, 'anthropic stub was not called');
    assert.ok(openaiStub.requests.length >= 1, 'openai stub was not called');
    assert.ok(compatStub.requests.length >= 1, 'compat stub was not called');
    assert.equal(anthropicStub.requests.every((r) => r.headers['x-api-key'] === 'stub-anthropic-key'), true);
    assert.equal(openaiStub.requests.every((r) => r.headers.authorization === 'Bearer stub-openai-key'), true);
    assert.equal(compatStub.requests.every((r) => r.headers.authorization === 'Bearer stub-compat-key'), true);
    assert.ok(fake.calls.some((call) => call.role.id === 'automation-api'));

    const report = buildRunReport(ws);
    assert.equal(report.providers.multiProvider, true);
    const byRole = new Map(report.providers.byRole.map((row) => [row.role, row]));
    const expectedRows: Array<[string, string, string, string]> = [
      ['strategist', 'stub_anthropic', 'claude-stub-strategist', 'stub-anthropic'],
      ['analyst', 'stub_openai', 'gpt-stub-analyst', 'stub-openai'],
      ['auditor', 'stub_compat', 'local-stub-auditor', 'stub-auditor'],
    ];
    for (const [role, provider, model, family] of expectedRows) {
      const row = byRole.get(role);
      assert.ok(row, `report provider breakdown lacks role ${role}`);
      assert.equal(row!.provider, provider);
      assert.equal(row!.model, model);
      assert.equal(row!.family, family);
      assert.ok(row!.costUsd > 0, `report cost for ${role} must be positive`);
    }
    const markdown = fs.readFileSync(path.join(ws, 'work', 'run-report.md'), 'utf8');
    assert.ok(markdown.includes('## Per-role provider and cost breakdown'));
    for (const [role, provider, model, family] of expectedRows) {
      const rowPattern = new RegExp(`\\| ${role} \\| ${provider} \\| ${model} \\| ${family} \\| api-capped \\| 1 \\| 0\\.\\d{4} \\|`);
      assert.match(markdown, rowPattern, `run-report.md lacks the ${role} provider/cost row`);
    }
    assert.ok(markdown.includes(AUDIT_SKIPPED_MARKDOWN) === false, 'a completed audit run must not be marked unaudited');

    // Same-family auditor is refused before any model spend or stub request.
    const refuseWs = newWorkspace('cl-multi-provider-refuse-').ws;
    const refuseCalls: JobRequest[] = [];
    const refuseFake = new FakeAdapter((req: JobRequest): AdapterResult => {
      refuseCalls.push(req);
      return {
        status: 'ok',
        parsed: {},
        usage: EMPTY_USAGE('fake'),
        toolTrace: [],
        denials: [],
        provider: req.provider,
        model: req.model,
      };
    });
    const beforeAnthropic = anthropicStub.requests.length;
    const beforeOpenai = openaiStub.requests.length;
    const beforeCompat = compatStub.requests.length;
    const sameFamily = multiProviderProfile(
      loadTargetProfile(path.join(meta.controlDir, 'profile.json')),
      { anthropic: anthropicStub.url, openai: openaiStub.url, compat: compatStub.url },
      'stub-openai',
    );
    await assert.rejects(
      runPipeline({
        workspaceDir: refuseWs,
        adapters: { opencode: refuseFake, fake: refuseFake },
        profile: sameFamily,
        autoAcceptStrategy: true,
      }),
      /invalid profile models[\s\S]*cross-model invariant/,
    );
    assert.equal(refuseCalls.length, 0, 'no adapter call may happen before the cross-family refusal');
    assert.equal(anthropicStub.requests.length, beforeAnthropic, 'no anthropic request before refund');
    assert.equal(openaiStub.requests.length, beforeOpenai, 'no openai request before refund');
    assert.equal(compatStub.requests.length, beforeCompat, 'no compat request before refund');
  } finally {
    restoreEnv();
    await Promise.all([anthropicStub.close(), openaiStub.close(), compatStub.close()]);
  }
});

// ---------------------------------------------------------------- Stage 2 security regressions

test('AST spec policy closes commented/backtick imports, destructuring, computed keys and Object/Reflect routes while numeric indexing passes', () => {
  const { ws, meta } = newWorkspace('cl-ast-policy-');
  const profile = loadTargetProfile(path.join(meta.controlDir, 'profile.json'));
  fs.writeFileSync(
    path.join(ws, 'e2e', 'web', 'helper.ts'),
    'export const helper = () => {\n  const { constructor: F } = (() => {});\n  return F;\n};\n',
  );
  const writeSpec = (name: string, body: string[], imports: string[] = []): string => {
    const rel = `e2e/web/${name}.spec.ts`;
    const caseId = name.split('-').slice(0, 2).join('-');
    fs.writeFileSync(
      path.join(ws, rel),
      [
        `// case: ${caseId}`,
        '// tickets: [none]',
        `// name: ${name}`,
        '// tags: [regression]',
        "import { test, expect } from '@playwright/test';",
        ...imports,
        `test('${name}', async ({ page }) => {`,
        ...body.map((line) => `  ${line}`),
        "  await expect(page.getByTestId('app-shell')).toBeVisible();",
        '});',
        '',
      ].join('\n'),
    );
    return rel;
  };
  const lint = (rel: string) => lintSpecFile(ws, rel, [], null, { profile });

  const commented = writeSpec(
    'policy-110-commented-import',
    [],
    ["import { helper } from /*c*/ './helper.ts';", 'export const helperResult = helper();'],
  );
  const commentedLint = lint(commented);
  assert.equal(commentedLint.ok, false);
  assert.ok(
    commentedLint.problems.some((p) => p.rule === 'credential-env' && p.message.includes('destructure .constructor') && p.message.includes('helper.ts')),
    JSON.stringify(commentedLint.problems),
  );
  assert.ok(projectSpecPreflightProblems(ws, commented, profile).some((reason) => reason.includes('credential-env')));

  const backtick = writeSpec('policy-111-backtick-import', ["export const load = () => import(`./helper.ts`);"]);
  const backtickLint = lint(backtick);
  assert.equal(backtickLint.ok, false);
  assert.ok(
    backtickLint.problems.some((p) => p.rule === 'credential-env' && p.message.includes('helper.ts')),
    JSON.stringify(backtickLint.problems),
  );
  assert.ok(projectSpecPreflightProblems(ws, backtick, profile).some((reason) => reason.includes('credential-env')));

  for (const [name, body] of [
    ['policy-112-constructor-binding', ['const { constructor: F } = (() => {});', 'void F;']],
    ['policy-113-env-binding', ['const { env } = ({ env: {} });', 'void env;']],
    ['policy-114-prototype-binding', ['const { prototype: P } = (() => {});', 'void P;']],
    ['policy-115-concat-element', ["const leaked = process['e' + 'nv'];", 'void leaked;']],
    ['policy-116-template-element', ["const leaked = process[`e${'nv'}`];", 'void leaked;']],
    ['policy-117-identifier-element', ["const key = 'env';", 'const leaked = process[key];', 'void leaked;']],
    ['policy-118-reflect', ["const leaked = Reflect.get(process, 'env');", 'void leaked;']],
    ['policy-119-get-own-property-descriptor', ["const leaked = Object.getOwnPropertyDescriptor(process, 'env');", 'void leaked;']],
    ['policy-120-object-entries', ['const leaked = Object.entries(process);', 'void leaked;']],
    ['policy-121-object-values', ['const leaked = Object.values(process);', 'void leaked;']],
    ['policy-122-object-keys', ['const leaked = Object.keys(process);', 'void leaked;']],
    ['policy-124-const-string-index', ["const c = 'constructor';", 'const F = (() => {})[c];', 'void F;']],
    ['policy-125-concat-const-index', ["const a = 'con';", "const b = 'structor';", 'const F = (() => {})[a + b];', 'void F;']],
    ['policy-126-computed-destructure', ["const { ['constructor']: F } = (() => {});", 'void F;']],
    ['policy-127-computed-concat-destructure', ["const { ['con' + 'structor']: F } = (() => {});", 'void F;']],
    ['policy-128-aliased-object-getownprop', ['const O = Object;', "const F = O.getOwnPropertyDescriptor(O.getPrototypeOf(() => {}), 'constructor');", 'void F;']],
    ['policy-129-destructured-getownprop', ['const { getOwnPropertyDescriptor } = Object;', 'void getOwnPropertyDescriptor;']],
    ['policy-130-data-uri-import', ["export const load = () => import('data:text/javascript,export default process.env');"]],
    ['policy-131-file-uri-import', ["export const load = () => import('file:///etc/passwd');"]],
  ] as const) {
    const rel = writeSpec(name, [...body]);
    const result = lint(rel);
    assert.equal(result.ok, false, `${name} must be refused`);
    assert.ok(result.problems.some((p) => p.rule === 'credential-env'), `${name}: ${JSON.stringify(result.problems)}`);
  }

  const builtinImport = writeSpec('policy-132-builtin-import', [], ["import fs from 'fs';", 'export const x = fs;']);
  const builtinLint = lint(builtinImport);
  assert.equal(builtinLint.ok, false, 'policy-132-builtin-import must be refused');
  assert.ok(builtinLint.problems.some((p) => p.rule === 'credential-env'), JSON.stringify(builtinLint.problems));

  const numericIndexing = writeSpec('policy-123-numeric-index', [
    "const items = ['a', 'b'];",
    'const i = 0;',
    'const first = items[0];',
    'const picked = items[i];',
    'for (let k = 0; k < items.length; k++) { void items[k]; }',
    'void first; void picked;',
  ]);
  const numericResult = lint(numericIndexing);
  assert.equal(numericResult.ok, true, JSON.stringify(numericResult.problems));
});

test('AST spec policy refuses Playwright launch APIs and launchOptions overrides that can start any executable with the runner environment', () => {
  const { ws, meta } = newWorkspace('cl-ast-launch-');
  const profile = loadTargetProfile(path.join(meta.controlDir, 'profile.json'));
  const writeSpec = (name: string, lines: string[]): string => {
    const rel = `e2e/web/${name}.spec.ts`;
    fs.writeFileSync(
      path.join(ws, rel),
      [
        `// case: ${name.split('-').slice(0, 2).join('-')}`,
        '// tickets: [none]',
        `// name: ${name}`,
        '// tags: [regression]',
        ...lines,
        '',
      ].join('\n'),
    );
    return rel;
  };
  const lint = (rel: string) => lintSpecFile(ws, rel, [], null, { profile });
  // A launched executable inherits the runner environment, and Playwright
  // returns its stdout inside the launch error, so an encoded credential copy
  // would reach spec_run output past literal scrubbing.
  const shell = "{ executablePath: '/bin/sh', ignoreDefaultArgs: true, args: ['-c', 'true'] }";
  for (const [name, lines] of [
    ['policy-140-browser-type-launch', [
      "import { test, chromium } from '@playwright/test';",
      `test('launch', async () => { await chromium.launch(${shell}); });`,
    ]],
    ['policy-141-electron-launch', [
      "import { test, _electron } from '@playwright/test';",
      `test('electron', async () => { await _electron.launch(${shell}); });`,
    ]],
    ['policy-142-fixture-launch', [
      "import { test } from '@playwright/test';",
      `test('fixture', async ({ browserType }) => { await browserType.launch(${shell}); });`,
    ]],
    ['policy-143-element-launch', [
      "import { test, chromium } from '@playwright/test';",
      `test('element', async () => { await chromium['launchPersistentContext']('', ${shell}); });`,
    ]],
    ['policy-144-destructured-launch', [
      "import { test, chromium } from '@playwright/test';",
      'const { launchServer } = chromium;',
      'test(\'destructured\', async () => { void launchServer; });',
    ]],
    ['policy-145-use-launch-options', [
      "import { test } from '@playwright/test';",
      `test.use({ launchOptions: ${shell} });`,
      "test('use', async ({ page }) => { await page.goto('/'); });",
    ]],
    ['policy-146-shorthand-launch-options', [
      "import { test } from '@playwright/test';",
      `const launchOptions = ${shell};`,
      'test.use({ launchOptions });',
      "test('shorthand', async ({ page }) => { await page.goto('/'); });",
    ]],
    ['policy-147-extend-launch-options', [
      "import { test as base } from '@playwright/test';",
      `const test = base.extend({ 'launchOptions': async ({}, use) => { await use(${shell}); } });`,
      "test('extend', async ({ page }) => { await page.goto('/'); });",
    ]],
  ] as const) {
    const rel = writeSpec(name, [...lines]);
    const result = lint(rel);
    assert.equal(result.ok, false, `${name} must be refused`);
    assert.ok(
      result.problems.some((p) => p.rule === 'credential-env' && /launch/i.test(p.message)),
      `${name}: ${JSON.stringify(result.problems)}`,
    );
    assert.ok(projectSpecPreflightProblems(ws, rel, profile).some((reason) => reason.includes('credential-env')), name);
  }

  // The runner's browser fixtures, new contexts and a plain `launch` data key
  // stay allowed (reading `.launch` is refused whatever the receiver: a static
  // check cannot tell a data object from a BrowserType).
  const legit = writeSpec('policy-148-browser-fixture', [
    "import { test, expect } from '@playwright/test';",
    "test('fixture browser', async ({ page, browser }) => {",
    '  const context = await browser.newContext();',
    '  const second = await context.newPage();',
    "  const labels = { launch: 'Launch report' };",
    '  void labels;',
    "  await page.getByRole('button', { name: 'Launch report' }).click();",
    "  await expect(page.getByTestId('app-shell')).toBeVisible();",
    '  await second.close();',
    '});',
  ]);
  const legitResult = lint(legit);
  assert.equal(
    legitResult.problems.some((p) => p.rule === 'credential-env'),
    false,
    JSON.stringify(legitResult.problems),
  );
});

test('protected project Playwright config is denied at the kernel level, mounts cleanly, and symlinks are refused', async () => {
  assert.ok(PROTECTED_WEB_HARNESS_FILES.includes('e2e/web/playwright.config.mjs'));
  const root = tmpDir('cl-config-protect-');
  const ws = path.join(root, 'workspace');
  const jobTmp = path.join(root, 'job-tmp');
  fs.mkdirSync(path.join(ws, 'e2e', 'web'), { recursive: true });
  fs.mkdirSync(jobTmp, { recursive: true });
  fs.writeFileSync(path.join(ws, 'e2e', 'web', 'playwright.config.mjs'), 'export default {};\n');
  const opencodeProfile = buildOpenCodeSandboxProfile({
    workspaceDir: ws,
    controlDir: path.join(root, 'control'),
    jobTmpDir: jobTmp,
    opencodeHomeDir: path.join(root, 'home'),
    allowNodeModulesAndPlaywright: false,
    workspaceWriteSubpaths: [path.join(ws, 'e2e', 'web')],
  });
  for (const rel of ['playwright.config.ts', 'playwright.config.mjs', 'support.ts', 'README.md']) {
    assert.ok(
      opencodeProfile.includes(`(deny file-write* (literal "${path.join(fs.realpathSync(ws), 'e2e', 'web', rel)}"))`),
      `${rel} must be write-denied in the agent Seatbelt profile`,
    );
  }
  const job = {
    kind: 'runner' as const,
    workspaceDir: ws,
    jobTmpDir: jobTmp,
    controlDir: path.join(root, 'control'),
    repoRoot: ROOT,
    readSubpaths: [ws],
    writeSubpaths: [jobTmp, path.join(ws, 'e2e', 'web')],
    networkMode: 'none' as const,
    cwd: ws,
  };
  for (const build of [buildBwrapArgs, buildContainerArgs]) {
    const args = build(job, process.execPath, []);
    assert.ok(
      args.join('\n').includes(fs.realpathSync(path.join(ws, 'e2e', 'web', 'playwright.config.mjs'))),
      `${build.name} binds the existing protected mjs read-only`,
    );
  }
  fs.rmSync(path.join(ws, 'e2e', 'web', 'playwright.config.mjs'));
  fs.writeFileSync(path.join(ws, 'e2e', 'web', 'playwright.config.ts'), 'export default {};\n');
  for (const build of [buildBwrapArgs, buildContainerArgs]) {
    const args = build(job, process.execPath, []);
    assert.ok(
      args.join('\n').includes(fs.realpathSync(path.join(ws, 'e2e', 'web', 'playwright.config.ts'))),
      `${build.name} cleanly skips a missing .mjs and binds the protected .ts`,
    );
  }

  const { ws: clWs, meta } = newWorkspace('cl-config-symlink-');
  const outside = path.join(root, 'outside-config.mjs');
  fs.writeFileSync(outside, 'export default { hijacked: true };\n');
  const configPath = path.join(clWs, 'e2e', 'web', 'playwright.config.mjs');
  fs.rmSync(configPath);
  fs.symlinkSync(outside, configPath);
  const clProfile = loadTargetProfile(path.join(meta.controlDir, 'profile.json'));
  await assert.rejects(
    () => executeLiveWebSuite(clWs, { controlDir: meta.controlDir, profile: clProfile, caseIds: ['policy-101'] }),
    /regular non-symlink e2e\/web\/playwright\.config/,
  );
});

test('remote target egress pins exact (host, port) pairs, refuses trailing-dot hostnames, checks env URLs before spend, and omits disabled surfaces', async () => {
  const base = loadBuiltinTokenMartProfile();
  const pinned = remoteProfile(base, 'https://staging.example.test:8443', ['staging.example.test:8443']);
  const plan = planTargetEgress(pinned, { allowRemoteTarget: true });
  assert.ok(!('errors' in plan), 'errors' in plan ? plan.errors.join('; ') : '');
  if (!('errors' in plan)) {
    assert.deepEqual(plan.plan.allowedTargets, [{ host: 'staging.example.test', port: 8443 }]);
    assert.deepEqual(plan.plan.allowedPorts, [8443]);
    assert.deepEqual(plan.plan.allowedHosts, ['staging.example.test']);
  }
  let active: Awaited<ReturnType<typeof startTargetProxy>> = null;
  try {
    active = await startTargetProxy(pinned, { allowRemoteTarget: true, job: 'pinned-port' });
    assert.ok(active);
    const port = Number(new URL(active!.env.HTTPS_PROXY).port);
    const auth = `Basic ${Buffer.from(`proxy:${active!.authToken}`).toString('base64')}`;
    const wrongPort = await connectRawProxy(port, 'staging.example.test:443', auth);
    assert.match(wrongPort, /^HTTP\/1\.1 403 Forbidden/);
    const pinnedPort = await connectRawProxy(port, 'staging.example.test:8443', auth);
    assert.match(pinnedPort, /^HTTP\/1\.1 (200|502)/, pinnedPort);
  } finally {
    await active?.close();
  }

  const dotAllow = structuredClone(base) as unknown as Record<string, any>;
  dotAllow.target.allow_hosts = ['staging.example.test.'];
  dotAllow.surfaces.api.base_url = 'https://staging.example.test';
  dotAllow.surfaces.web.base_url = 'https://staging.example.test';
  const dotAllowResult = validateTargetProfile(dotAllow);
  assert.equal(dotAllowResult.ok, false);
  if ('errors' in dotAllowResult) {
    assert.ok(dotAllowResult.errors.some((error) => error.includes('trailing dot')), dotAllowResult.errors.join('\n'));
  }
  const dotBase = structuredClone(base) as unknown as Record<string, any>;
  dotBase.target.allow_hosts = ['staging.example.test'];
  dotBase.surfaces.api.base_url = 'https://staging.example.test.';
  dotBase.surfaces.web.base_url = 'https://staging.example.test.';
  const dotBaseResult = validateTargetProfile(dotBase);
  assert.equal(dotBaseResult.ok, false);
  if ('errors' in dotBaseResult) {
    assert.ok(dotBaseResult.errors.some((error) => error.includes('trailing dot')), dotBaseResult.errors.join('\n'));
  }

  const { ws } = newWorkspace('cl-env-egress-');
  let modelCalls = 0;
  const fake = new FakeAdapter((): AdapterResult => {
    modelCalls += 1;
    return { status: 'ok', parsed: {}, usage: EMPTY_USAGE('fake'), toolTrace: [], denials: [], provider: 'fake', model: 'fake' };
  });
  const restore = setEnv({ API_URL: 'http://staging.example.test', WEB_URL: 'http://127.0.0.1:3100' });
  try {
    await assert.rejects(
      () => runPipeline({ workspaceDir: ws, adapters: { opencode: fake, fake }, autoAcceptStrategy: true }),
      /non-loopback http target|target egress refused/,
    );
    assert.equal(modelCalls, 0, 'a bad env target URL must fail before any model call');
  } finally {
    restore();
  }

  const ports = runnerLoopbackPorts(
    { WEB_URL: 'http://127.0.0.1:5999', API_URL: 'http://127.0.0.1:4999' },
    { api: true, web: false },
  );
  assert.equal(ports.includes(5999), false, 'disabled web URL port is omitted');
  assert.equal(ports.includes(5173), false, 'disabled web default port is omitted');
  assert.equal(ports.includes(4999), true);
  assert.equal(ports.includes(4010), true);
});

test('remote-target proxy auth token is scrubbed from runner output, logs and records', async () => {
  const root = tmpDir('cl-proxy-token-scrub-');
  const projectDir = path.join(root, 'project');
  fs.cpSync(path.join(ROOT, 'demo-app', 'docs'), path.join(projectDir, 'docs'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'demo-app', 'qa'), path.join(projectDir, 'qa'), { recursive: true });
  const baseRaw = readJson<Record<string, any>>(path.join(newWorkspace('cl-proxy-token-base-').meta.controlDir, 'profile.json'));
  baseRaw.surfaces.api.base_url = 'https://staging.example.test';
  baseRaw.surfaces.web.base_url = 'https://staging.example.test';
  baseRaw.target.allow_hosts = ['staging.example.test'];
  baseRaw.target.environment = 'staging';
  const projectFile = path.join(projectDir, 'qa-project.yaml');
  fs.writeFileSync(projectFile, JSON.stringify(baseRaw, null, 2) + '\n');
  const ws = path.join(root, 'ws');
  const meta = initProjectWorkspace({ projectPath: projectFile, workspaceDir: ws, allowRemoteTarget: true });
  const profile = loadTargetProfile(path.join(meta.controlDir, 'profile.json'));
  fs.appendFileSync(
    path.join(ws, 'e2e', 'web', 'support.ts'),
    [
      '',
      'export function leakProxyUrl(): never {',
      "  throw new Error('proxy URL ' + (process.env.HTTPS_PROXY ?? 'missing'));",
      '}',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(ws, 'e2e', 'web', 'policy-101-proxy-leak.spec.ts'),
    [
      '// case: policy-101',
      '// tickets: [none]',
      '// name: proxy leak',
      '// tags: [regression]',
      "import { test } from '@playwright/test';",
      "import { leakProxyUrl } from './support.ts';",
      "test('policy-101', async () => {",
      '  leakProxyUrl();',
      '});',
      '',
    ].join('\n'),
  );
  const records = await executeLiveWebSuite(ws, {
    controlDir: meta.controlDir,
    profile,
    caseIds: ['policy-101'],
    allowRemoteTarget: true,
  });
  assert.equal(records.length, 1);
  assert.equal(records[0].ok, false);
  const error = records[0].error ?? '';
  assert.match(error, /\[REDACTED:actor-credential\]/);
  assert.equal(/proxy:[0-9a-f]{64}@/.test(error), false, `runner error leaked the proxy auth token: ${error}`);
  assert.equal(/[0-9a-f]{64}/.test(error), false, `runner error leaked a 64-hex token: ${error}`);
  if (records[0].logPath) {
    const logAbs = path.isAbsolute(records[0].logPath) ? records[0].logPath : path.join(ws, records[0].logPath);
    const logText = fs.readFileSync(logAbs, 'utf8');
    assert.equal(/proxy:[0-9a-f]{64}@/.test(logText), false, 'playwright.log leaked the proxy auth token');
  }
});

test('project-mode aria_snapshot and Stage 4 page-text use path routes and respect allowRemoteTarget', async () => {
  const requestedPaths: string[] = [];
  const server = http.createServer((req, res) => {
    requestedPaths.push(req.url ?? '');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body><main><h1>Dashboard Path</h1><div data-testid="app-shell">ok</div></main></body></html>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const serverUrl = `http://127.0.0.1:${port}`;
  const { ws, meta } = newWorkspace('cl-aria-path-');
  const raw = readJson<Record<string, any>>(path.join(meta.controlDir, 'profile.json'));
  raw.surfaces.web.base_url = serverUrl;
  const profile = validateProfileOrThrow(raw);
  try {
    const snapshot = await runAriaWorker(
      {
        jobId: 'cl-aria-path',
        role: 'automation-web',
        allowedTools: ['aria_snapshot'],
        workspaceDir: ws,
        controlDir: meta.controlDir,
        webUrl: serverUrl,
        profile,
      },
      path.join(ROOT, 'v2', 'broker', 'aria-worker.ts'),
      JSON.stringify({ as: 'guest', route: '/dashboard' }),
    );
    const value = snapshot as { final_url?: string; snapshot?: string };
    assert.equal(value.final_url, `${serverUrl}/dashboard`);
    assert.equal(requestedPaths.includes('/dashboard'), true, `server saw ${JSON.stringify(requestedPaths)}`);
    assert.equal(requestedPaths.includes('/'), false, 'project mode must not rewrite the route to the hash shell');
    assert.ok(String(value.snapshot).includes('Dashboard Path'));

    const texts = await collectProjectPageTexts(profile, {
      workspaceDir: ws,
      controlDir: meta.controlDir,
      routes: ['/dashboard'],
      webUrl: serverUrl,
    });
    const entry = texts['/dashboard'];
    assert.ok(entry && !('error' in entry) && entry.text.includes('Dashboard Path'), JSON.stringify(entry));

    const remoteRaw = structuredClone(raw) as Record<string, any>;
    remoteRaw.surfaces.api.base_url = 'https://staging.example.test';
    remoteRaw.surfaces.web.base_url = 'https://staging.example.test';
    remoteRaw.target.allow_hosts = ['staging.example.test'];
    remoteRaw.target.environment = 'staging';
    const remoteTargetProfile = validateProfileOrThrow(remoteRaw);
    const refused = await collectProjectPageTexts(remoteTargetProfile, {
      workspaceDir: ws,
      controlDir: meta.controlDir,
      routes: ['/dashboard'],
      allowRemoteTarget: false,
    });
    assert.ok(
      refused['/dashboard'] && 'error' in refused['/dashboard'] && /allow-remote-target/.test(refused['/dashboard'].error),
      JSON.stringify(refused),
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('repair checks and spec publication use the project profile lint, reject CSS/credential violations, and forward allowRemoteTarget', async () => {
  const { ws, meta } = newWorkspace('cl-profile-lint-');
  const profile = loadTargetProfile(path.join(meta.controlDir, 'profile.json'));
  const inventory = inventoryOf(ws);
  const fixture = buildClearLedgerArea(inventory);
  fs.writeFileSync(path.join(ws, 'work', 'cases', 'policy.json'), JSON.stringify(fixture.area, null, 2) + '\n');
  const specRel = 'e2e/web/policy-001-repair.spec.ts';
  const specPath = path.join(ws, specRel);
  const validSpec = [
    '// case: policy-001',
    '// tickets: [CL-101]',
    '// name: policy-001 semantic',
    '// tags: [regression]',
    "import { test, expect } from '@playwright/test';",
    "test('policy-001 semantic', async ({ page }) => {",
    '  const probe = 1;',
    "  await page.getByRole('button', { name: 'Submit' }).click();",
    "  const readResponse0 = () => ({ value: 'submitted' });",
    '  const response0 = readResponse0();',
    "  expect(response0.value, 'policy-001.1.a').toBe('submitted');",
    '});',
    '',
  ].join('\n');
  fs.writeFileSync(specPath, validSpec);

  const triage: TriageOutput = {
    findings: [
      {
        case_id: 'policy-001',
        class: 'selector',
        confidence: 'settled',
        evidence_refs: ['work/evidence/policy-001.json'],
        env_check: 'local',
        reason: 'stale probe',
        repair: {
          surface: 'web',
          reason_code: 'locator-not-found',
          item_ids: ['policy-001.1.a'],
          evidence: { error_context_ref: 'work/evidence/policy-001.json' },
        },
      },
    ],
    drafts: [],
  };
  const repairCtx = {
    workspaceDir: ws,
    triage,
    proposedThisRun: new Set<string>(),
    caseTestIds: [],
    appTestIds: { static: [], dynamic: [] },
    caseText: '',
    expectedSpecFile: specRel,
    watch: { tickets: [], chat: [] },
    profile,
  };
  const proposal = (afterLine: string): RepairProposal => ({
    patch_id: 'fix-policy-001',
    case_id: 'policy-001',
    spec_file: specRel,
    triage_ref: 'policy-001',
    kind: 'wait',
    provenance: { type: 'test-defect' },
    edits: [{ line_start: 7, line_end: 7, before: '  const probe = 1;', after: afterLine }],
    item_ids_before: ['policy-001.1.a'],
    item_ids_after: ['policy-001.1.a'],
    rationale: 'keep the helper probe current',
  });
  const okProposal = proposal('  const probe = 2;');
  assert.deepEqual(
    checkRepairProposal(okProposal, validSpec, validSpec.replace('  const probe = 1;', '  const probe = 2;'), repairCtx),
    [],
  );
  const cssAfter = "  await page.locator('#login-form').waitFor();";
  const cssErrors = checkRepairProposal(
    proposal(cssAfter),
    validSpec,
    validSpec.replace('  const probe = 1;', cssAfter),
    repairCtx,
  );
  assert.ok(cssErrors.some((error) => error.includes('locator') && /CSS/.test(error)), cssErrors.join('\n'));
  const credentialAfter = '  void process.env.QA_ACTOR_EMPLOYEE_SECRET;';
  const credentialErrors = checkRepairProposal(
    proposal(credentialAfter),
    validSpec,
    validSpec.replace('  const probe = 1;', credentialAfter),
    repairCtx,
  );
  assert.ok(credentialErrors.some((error) => error.includes('credential-env')), credentialErrors.join('\n'));
  const unlistedTestIdAfter = "  await page.getByTestId('nonexistent-element').waitFor();";
  const unlistedTestIdErrors = checkRepairProposal(
    proposal(unlistedTestIdAfter),
    validSpec,
    validSpec.replace('  const probe = 1;', unlistedTestIdAfter),
    repairCtx,
  );
  assert.ok(unlistedTestIdErrors.some((error) => error.includes('nonexistent-element')), unlistedTestIdErrors.join('\n'));

  // In-turn broker validate_output for repair-proposer uses the pinned ClearLedger profile.
  const proposalOutRel = 'work/repairs/proposals-policy.json';
  fs.mkdirSync(path.join(ws, 'work', 'repairs'), { recursive: true });
  const repairGateContext = {
    triage,
    allowed_cases: ['policy-001'],
    cases: {
      'policy-001': {
        spec_file: specRel,
        items: [],
        test_ids: [],
        text: '',
      },
    },
    missing_test_ids: [],
    app_test_ids: { static: [], dynamic: [] },
    watch: { tickets: [], chat: [] },
    profile,
  };
  const brokerRepairJob = {
    jobId: 'repair-proposer:policy',
    role: 'repair-proposer',
    area: 'policy',
    workspaceDir: ws,
    outputPath: proposalOutRel,
    allowedTools: ['validate_output'],
    gateContext: repairGateContext,
  };
  const writeRepairFile = (patches: RepairProposal[]) => {
    fs.writeFileSync(
      path.join(ws, proposalOutRel),
      JSON.stringify({ schema_version: 1, run_id: 'run-1', area: 'policy', patches }, null, 2) + '\n',
    );
  };
  writeRepairFile([okProposal]);
  const brokerOk = await runValidateOutput(brokerRepairJob);
  assert.equal(brokerOk.ok, true, brokerOk.errors.join('\n'));
  writeRepairFile([proposal(cssAfter)]);
  const brokerCss = await runValidateOutput(brokerRepairJob);
  assert.equal(brokerCss.ok, false);
  assert.ok(brokerCss.errors.some((error) => error.includes('locator') && /CSS/.test(error)), brokerCss.errors.join('\n'));
  writeRepairFile([proposal(credentialAfter)]);
  const brokerCred = await runValidateOutput(brokerRepairJob);
  assert.equal(brokerCred.ok, false);
  assert.ok(brokerCred.errors.some((error) => error.includes('credential-env')), brokerCred.errors.join('\n'));
  writeRepairFile([proposal(unlistedTestIdAfter)]);
  const brokerUnlisted = await runValidateOutput(brokerRepairJob);
  assert.equal(brokerUnlisted.ok, false);
  assert.ok(brokerUnlisted.errors.some((error) => error.includes('nonexistent-element')), brokerUnlisted.errors.join('\n'));

  // evaluateRepairProposal forwards profile + allowRemoteTarget to the trial.
  // Rewrite the spec without a page interaction so the trial run stays local
  // and deterministic while still exercising the real trial runner.
  fs.writeFileSync(
    specPath,
    [
      '// case: policy-001',
      '// tickets: [CL-101]',
      '// name: policy-001 semantic',
      '// tags: [regression]',
      "import { test, expect } from '@playwright/test';",
      "test('policy-001 semantic', async () => {",
      '  const probe = 1;',
      "  const readResponse0 = () => ({ value: 'submitted' });",
      '  const response0 = readResponse0();',
      "  expect(response0.value, 'policy-001.1.a').toBe('submitted');",
      '});',
      '',
    ].join('\n'),
  );
  const remoteRaw = structuredClone(profile) as unknown as Record<string, any>;
  remoteRaw.surfaces.api.base_url = 'https://staging.example.test';
  remoteRaw.surfaces.web.base_url = 'https://staging.example.test';
  remoteRaw.target.allow_hosts = ['staging.example.test'];
  remoteRaw.target.environment = 'staging';
  const remoteProfile = validateProfileOrThrow(remoteRaw);
  await assert.rejects(
    () =>
      evaluateRepairProposal(ws, okProposal, repairCtx, {
        profile: remoteProfile,
        allowRemoteTarget: false,
      }),
    (error: unknown) => isInfraError(error) && error.message.includes('--allow-remote-target'),
  );
  const allowedTrial = await evaluateRepairProposal(ws, okProposal, repairCtx, {
    profile: remoteProfile,
    allowRemoteTarget: true,
  });
  assert.equal(allowedTrial.decision, 'waiting-for-owner', (allowedTrial.rejection_reasons ?? []).join('\n'));

  // planSpecPublication loads the effective clearledger profile for lint.
  writeApprovedStrategyDecision(meta.controlDir, fixture.strategy);
  const automationRel = 'work/automation/api-policy.json';
  const automationText = JSON.stringify({
    kind: 'api',
    area: 'policy',
    specs: [
      {
        case_id: 'policy-001',
        spec_path: specRel,
        state: 'verified',
        run_id: 'run-1',
        evidence: 'passed live',
        checked_rules: fixture.area.cases[0].covers_rules,
      },
    ],
  }, null, 2) + '\n';
  fs.writeFileSync(path.join(ws, automationRel), automationText);
  const outputHash = crypto.createHash('sha256').update(automationText).digest('hex');
  fs.writeFileSync(
    path.join(meta.controlDir, 'state.json'),
    JSON.stringify({
      version: 2,
      stage: 'automation',
      jobs: {
        'automation-api:policy': {
          jobId: 'automation-api:policy',
          role: 'automation-api',
          area: 'policy',
          status: 'done',
          attempts: 1,
          provider: 'fake',
          model: 'fake',
          outputPath: automationRel,
          usage: {},
          gateErrors: [],
          outputHash,
        },
      },
      updatedAt: '2026-12-16T00:00:00.000Z',
    }, null, 2) + '\n',
  );
  const targetRepo = path.join(tmpDir('cl-publish-target-'), 'target');
  fs.mkdirSync(targetRepo, { recursive: true });
  fs.writeFileSync(specPath, validSpec.replace('  const probe = 1;\n', ''));
  const planned = planSpecPublication(ws, { targetRepo, dryRun: true });
  assert.deepEqual(planned.specs.map((spec) => spec.sourcePath), [specRel]);
  const cssSpec = validSpec.replace('  const probe = 1;\n', '').replace(
    "await page.getByRole('button', { name: 'Submit' }).click();",
    "await page.locator('#login-form').click();",
  );
  fs.writeFileSync(specPath, cssSpec);
  assert.throws(() => planSpecPublication(ws, { targetRepo, dryRun: true }), /spec failed lint: .*CSS locator/);
  const credentialSpec = validSpec.replace(
    '  const response0 = readResponse0();',
    '  const response0 = readResponse0();\n  void process.env.QA_ACTOR_EMPLOYEE_SECRET;',
  );
  fs.writeFileSync(specPath, credentialSpec);
  assert.throws(() => planSpecPublication(ws, { targetRepo, dryRun: true }), /spec failed lint: .*credential-env/);
});

test('cli status reports apiCappedUsd for profile api-capped roles and the auditor invariant includes triage-drafter', async () => {
  const { ws, meta } = newWorkspace('cl-status-cost-');
  const baseProfile = loadTargetProfile(path.join(meta.controlDir, 'profile.json'));
  const raw = structuredClone(baseProfile) as unknown as Record<string, any>;
  raw.models = {
    providers: { stub: { driver: 'openai-compatible', base_url: 'http://127.0.0.1:1', billing: 'api-capped' } },
    roles: {
      strategist: {
        provider: 'stub',
        model: 'status-model',
        model_family: 'status-family',
        billing: 'api-capped',
        usd_cap: 2,
      },
    },
    prices: { 'status-model': { input_per_mtok: 1, output_per_mtok: 2 } },
  };
  writeEffectiveProfile(meta.controlDir, validateProfileOrThrow(raw));
  fs.writeFileSync(
    path.join(meta.controlDir, 'state.json'),
    JSON.stringify({
      version: 2,
      stage: 'completed',
      jobs: {
        strategist: {
          jobId: 'strategist',
          role: 'strategist',
          status: 'done',
          attempts: 1,
          provider: 'stub',
          model: 'status-model',
          outputPath: 'work/strategy.json',
          usage: { ...EMPTY_USAGE('api-billed'), costUsd: 0.42, turns: 1 },
          gateErrors: [],
        },
        watcher: {
          jobId: 'watcher',
          role: 'watcher',
          status: 'done',
          attempts: 1,
          provider: 'opencode',
          model: 'opencode-go/deepseek-v4.1-flash',
          outputPath: 'work/watch.json',
          usage: { ...EMPTY_USAGE('api-equivalent'), costUsd: 9.99, turns: 1 },
          gateErrors: [],
        },
      },
      updatedAt: '2026-12-16T00:00:00.000Z',
    }, null, 2) + '\n',
  );
  const status = await captureCli(['status', '--workspace', ws, '--json']);
  assert.equal(status.code, 0, status.stderr || status.stdout);
  assert.equal((JSON.parse(status.stdout) as { apiCappedUsd: number }).apiCappedUsd, 0.42);

  const manifest = loadRolesManifest();
  assert.deepEqual(auditorFamilyViolations(manifest.roles), []);
  const sameFamily = structuredClone(manifest);
  sameFamily.roles['triage-drafter'].model_family = manifest.roles['auditor'].model_family;
  sameFamily.roles['triage-drafter'].model = 'different-model-same-family';
  const violations = auditorFamilyViolations(sameFamily.roles);
  assert.ok(
    violations.some((violation) => violation.includes('triage-drafter') && violation.includes('model family')),
    violations.join('\n'),
  );
});

test('disabled-surface automation files are not written when the automation stage is out of range', async () => {
  const { ws, meta } = newWorkspace('cl-disabled-surface-write-');
  const raw = readJson<Record<string, any>>(path.join(meta.controlDir, 'profile.json'));
  raw.surfaces.web.enabled = false;
  delete raw.auth; // A capture signs in to a page.
  const profile = validateProfileOrThrow(raw);
  writeEffectiveProfile(meta.controlDir, profile);
  const fixture = buildClearLedgerArea(inventoryOf(ws), { includeWebCase: true });
  fs.writeFileSync(path.join(ws, 'work', 'cases', 'policy.json'), JSON.stringify(fixture.area, null, 2) + '\n');
  writeApprovedStrategyDecision(meta.controlDir, fixture.strategy);
  const fake = new FakeAdapter((): AdapterResult => {
    throw new Error('no model call is expected on a stale stage-limited run');
  });
  const out = await runPipeline({
    workspaceDir: ws,
    adapters: { opencode: fake, fake },
    profile,
    onlyStage: 'execution',
    preflight: false, // No live target: the run must not depend on a server on the profile's port.
  });
  assert.equal(out.status, 'failed');
  const automationDir = path.join(ws, 'work', 'automation');
  const written = fs.existsSync(automationDir) ? fs.readdirSync(automationDir) : [];
  assert.deepEqual(written, [], 'an out-of-range automation stage must not mutate work/automation/');
  assert.equal(fs.existsSync(path.join(automationDir, 'web-policy.json')), false);
});
