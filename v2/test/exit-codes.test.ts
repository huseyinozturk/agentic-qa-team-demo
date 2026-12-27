// Ticket #219: exit-code contract for v2/cli.ts and per-project
// decision-blocking policy (docs/real-world-adoption.md section 1).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  DECISION_BLOCKING_POLICIES,
  EXIT_CODES,
  parseDecisionBlockingPolicy,
  resolvePipelineExitCode,
  type DecisionBlockingPolicy,
} from '../exit-codes.ts';
import { main, type CliDeps } from '../cli.ts';
import { controlDirFor, initWorkspace } from '../orchestrator/workspace.ts';
import { EMPTY_USAGE, FakeAdapter, type AdapterRegistry, type JobRequest } from '../adapters/index.ts';
import { runPipeline, type EngineOptions, type EngineOutcome } from '../orchestrator/engine.ts';
import type { DecisionItem, DecisionKind, DecisionStatus } from '../schemas.ts';

// ---------------------------------------------------------------- helpers

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

function makeWorkspace(prefix = 'v2-exit-codes-'): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const ws = path.join(root, 'ws');
  fs.mkdirSync(path.join(ws, 'work', 'cases'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'work', 'automation'), { recursive: true });
  return ws;
}

function cleanupWorkspace(ws: string): void {
  fs.rmSync(path.dirname(ws), { recursive: true, force: true });
}

function makeOutcome(
  status: EngineOutcome['status'],
  stage: EngineOutcome['stage'],
  opts: { failed?: number; failingCases?: string[]; message?: string; pendingExternalJobs?: string[] } = {},
): EngineOutcome {
  const state: EngineOutcome['state'] = {
    version: 2,
    stage,
    jobs: {},
    updatedAt: '2026-12-15T00:00:00.000Z',
  };
  if (opts.failed !== undefined || opts.failingCases !== undefined) {
    const failed = opts.failed ?? opts.failingCases?.length ?? 0;
    state.executionSummary = {
      total: failed,
      passed: 0,
      failed,
      failingCases: opts.failingCases ?? [],
      executionId: 'exec-1',
      specHash: 's',
      flagsHash: 'f',
      ranAt: '2026-12-15T00:00:00.000Z',
    };
  }
  return {
    status,
    stage,
    message: opts.message ?? 'fixture',
    state,
    ...(opts.pendingExternalJobs ? { pendingExternalJobs: opts.pendingExternalJobs } : {}),
  };
}

function decisionItem(
  id: string,
  kind: DecisionKind,
  payload: unknown,
  opts: { stage?: 'strategy' | 'findings'; status?: DecisionStatus } = {},
): DecisionItem {
  const status = opts.status ?? 'pending';
  return {
    id,
    stage: opts.stage ?? 'findings',
    kind,
    title: id,
    status,
    decided_by: status === 'pending' ? null : 'human:owner',
    decided_at: status === 'pending' ? null : '2026-12-15T00:00:00.000Z',
    rationale: null,
    payload,
  };
}

function writeDecisions(ws: string, items: DecisionItem[]): void {
  writeJson(path.join(controlDirFor(ws), 'decisions.json'), { version: 2, items });
}

function makeCase(opts: {
  id: string;
  area: string;
  source: string;
  suite?: 'smoke' | 'regression';
  status?: 'ready' | 'blocked';
  blockedReason?: string;
}): Record<string, unknown> {
  const suite = opts.suite ?? 'regression';
  return {
    id: opts.id,
    title: `${opts.id} case`,
    type: suite === 'smoke' ? 'smoke' : 'regression',
    suite,
    group: opts.area,
    tickets: [],
    status: opts.status ?? 'ready',
    ...(opts.blockedReason ? { blocked_reason: opts.blockedReason } : {}),
    covers_rules: [],
    can_fail_rationale: 'The assertion fails on a wrong result.',
    steps: [{
      kind: 'check',
      action: 'open the screen',
      expected: 'result visible',
      sources: [opts.source],
      items: [{
        id: `${opts.id}.1.a`,
        kind: 'expectation',
        text: 'result visible',
        source: opts.source,
        expected_kind: 'literal',
        expected_value: true,
      }],
    }],
  };
}

function makeAreaCases(
  area: string,
  source: string,
  cases: Record<string, unknown>[],
  opts: { clarificationIds?: string[] } = {},
): Record<string, unknown> {
  const ruleId = `${source}-R1`;
  return {
    schema_version: 2,
    area,
    statement_parts: [{
      statement_id: source,
      parts: [
        { part_id: `${area}-p1`, text: `${area} statement`, kind: 'testable', rule_ids: [ruleId] },
        ...(opts.clarificationIds ?? []).map((cid, index) => ({
          part_id: `${area}-c${index + 1}`,
          text: `clarification ${cid}`,
          kind: 'needs_clarification',
          clarification_id: cid,
        })),
      ],
    }],
    rules: [{ rule_id: ruleId, source, condition: 'screen opens', expected: 'result visible' }],
    cases: cases.map((entry) => ({ ...entry, covers_rules: [ruleId] })),
    clarifications: (opts.clarificationIds ?? []).map((cid) => ({
      id: cid,
      title: `Clarification ${cid}`,
      kind: 'gap',
      gap: 'unclear',
    })),
  };
}

/**
 * Workspace fixture:
 *   cart: smoke cases cart-001 (ready) and cart-003 (blocked on C2), plus
 *         regression cart-002; statement_parts reference clarification C1.
 *         Sources: cart-001/cart-003 cite PRD §1.1; cart-002 cites PRD §1.3.
 *   auth: regression-only auth-001 citing PRD §2.1; clarification C9.
 * Automation specs map cart-001, cart-002, cart-003 (with a non-canonical
 * spec_path spelling to test path normalization) and auth-001.
 * Triage drafts: bug-smoke -> cart-001, bug-auth -> auth-001.
 */
function setupSmokeWorkspace(): string {
  const ws = makeWorkspace('v2-exit-codes-smoke-');
  writeJson(
    path.join(ws, 'work', 'cases', 'cart.json'),
    makeAreaCases(
      'cart',
      'PRD §1.1',
      [
        makeCase({ id: 'cart-001', area: 'cart', source: 'PRD §1.1', suite: 'smoke' }),
        makeCase({ id: 'cart-003', area: 'cart', source: 'PRD §1.1', suite: 'smoke', status: 'blocked', blockedReason: 'Blocked on C2' }),
        makeCase({ id: 'cart-002', area: 'cart', source: 'PRD §1.3', suite: 'regression' }),
      ],
      { clarificationIds: ['C1'] },
    ),
  );
  writeJson(
    path.join(ws, 'work', 'cases', 'auth.json'),
    makeAreaCases(
      'auth',
      'PRD §2.1',
      [makeCase({ id: 'auth-001', area: 'auth', source: 'PRD §2.1', suite: 'regression' })],
      { clarificationIds: ['C9'] },
    ),
  );
  writeJson(path.join(ws, 'work', 'automation', 'web-cart.json'), {
    kind: 'web',
    area: 'cart',
    specs: [
      { case_id: 'cart-001', spec_path: 'e2e/web/cart-001.spec.ts', state: 'verified', evidence: 'ok', checked_rules: ['PRD §1.1-R1'] },
      { case_id: 'cart-002', spec_path: 'e2e/web/cart-002.spec.ts', state: 'verified', evidence: 'ok', checked_rules: ['PRD §1.3-R1'] },
      { case_id: 'cart-003', spec_path: './e2e//web/cart-003.spec.ts', state: 'verified', evidence: 'ok', checked_rules: ['PRD §1.1-R1'] },
    ],
  });
  writeJson(path.join(ws, 'work', 'automation', 'web-auth.json'), {
    kind: 'web',
    area: 'auth',
    specs: [
      { case_id: 'auth-001', spec_path: 'e2e/web/auth-001.spec.ts', state: 'verified', evidence: 'ok', checked_rules: ['PRD §2.1-R1'] },
    ],
  });
  writeJson(path.join(ws, 'work', 'triage.json'), {
    findings: [],
    drafts: [
      draftPayload('bug-smoke', ['cart-001'], { violated_sources: ['PRD §1.1'] }),
      draftPayload('bug-auth', ['auth-001'], { violated_sources: ['PRD §2.1'] }),
    ],
  });
  return ws;
}

function draftPayload(id: string, failingCases: string[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    kind: 'bug',
    title: id,
    failing_cases: failingCases,
    violated_sources: [],
    expected_behavior: 'works',
    observed_symptom: 'broken',
    evidence_refs: ['work/evidence/cart-001.json'],
    body: 'draft',
    ...extra,
  };
}

async function captureMain(argv: string[], deps: CliDeps): Promise<{ code: number; stdout: string; stderr: string }> {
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

function fakeDeps(outcome: EngineOutcome, calls: EngineOptions[] = []): CliDeps {
  return {
    createDefaultAdapters: () => ({}) as AdapterRegistry,
    runPipeline: async (opts) => {
      calls.push(opts);
      return outcome;
    },
  };
}

// ---------------------------------------------------------------- policy parsing

test('parseDecisionBlockingPolicy accepts the allowed values and rejects anything else', () => {
  assert.deepEqual(DECISION_BLOCKING_POLICIES, ['all', 'smoke-only']);
  assert.equal(parseDecisionBlockingPolicy(undefined), 'all');
  assert.equal(parseDecisionBlockingPolicy('all'), 'all');
  assert.equal(parseDecisionBlockingPolicy('smoke-only'), 'smoke-only');
  for (const invalid of ['', 'smoke', 'none', 'ALL', 'smoke_only']) {
    assert.throws(
      () => parseDecisionBlockingPolicy(invalid),
      (error: Error) => error.message.includes('all') && error.message.includes('smoke-only'),
    );
  }
});

// ---------------------------------------------------------------- outcome statuses

test('resolvePipelineExitCode maps all six EngineOutcome statuses', () => {
  assert.deepEqual(
    resolvePipelineExitCode(makeOutcome('completed', 'completed')),
    { code: EXIT_CODES.GREEN, reason: 'completed', policy: 'all', blockingDecisions: [], nonBlockingDecisions: [] },
  );
  const failedTests = resolvePipelineExitCode(makeOutcome('completed', 'completed', { failed: 2, failingCases: ['cart-001', 'cart-002'] }));
  assert.equal(failedTests.code, EXIT_CODES.FAILURE);
  assert.equal(failedTests.reason, 'failing_tests');

  const failed = resolvePipelineExitCode(makeOutcome('failed', 'automation', { message: 'gate failed' }));
  assert.equal(failed.code, EXIT_CODES.FAILURE);
  assert.equal(failed.reason, 'pipeline_failed');

  for (const [status, stage, reason, pendingJobs] of [
    ['paused_rate_limit', 'automation', 'paused_rate_limit', undefined],
    ['paused_budget', 'automation', 'paused_budget', undefined],
    ['pending_external', 'watch_and_strategy', 'pending_external', ['watcher']],
  ] as const) {
    const res = resolvePipelineExitCode(makeOutcome(status, stage, { pendingExternalJobs: pendingJobs ? [...pendingJobs] : undefined }));
    assert.equal(res.code, EXIT_CODES.INFRA_OR_PAUSED, status);
    assert.equal(res.reason, reason, status);
    assert.equal(res.policy, 'all');
  }
});

test('awaiting strategy decision blocks under both policies and names pending strategy items', () => {
  const ws = makeWorkspace();
  try {
    const withoutInbox = resolvePipelineExitCode(makeOutcome('awaiting_decision', 'awaiting_strategy_decision'), {
      workspaceDir: ws,
      policy: 'smoke-only',
    });
    assert.equal(withoutInbox.code, EXIT_CODES.AWAITING_DECISION);
    assert.equal(withoutInbox.reason, 'awaiting_strategy_decision');
    assert.equal(withoutInbox.policy, 'smoke-only');
    assert.deepEqual(withoutInbox.blockingDecisions, ['strategy']);
    assert.deepEqual(withoutInbox.nonBlockingDecisions, []);
    assert.equal(fs.existsSync(path.join(controlDirFor(ws), 'decisions.json')), false, 'must not create decisions.json');

    writeDecisions(ws, [
      decisionItem('dec-strategy', 'strategy', { groups: [] }, { stage: 'strategy' }),
      decisionItem('dec-old-strategy', 'strategy', { groups: [] }, { stage: 'strategy', status: 'approved' }),
    ]);
    const withInbox = resolvePipelineExitCode(makeOutcome('awaiting_decision', 'awaiting_strategy_decision'), {
      workspaceDir: ws,
      policy: 'smoke-only',
    });
    assert.equal(withInbox.code, EXIT_CODES.AWAITING_DECISION);
    assert.equal(withInbox.reason, 'awaiting_strategy_decision');
    assert.deepEqual(withInbox.blockingDecisions, ['dec-strategy']);
  } finally {
    cleanupWorkspace(ws);
  }
});

test('awaiting findings decision is conservative when the inbox is absent, unreadable or missing a workspace', () => {
  const ws = makeWorkspace();
  try {
    const noWorkspace = resolvePipelineExitCode(makeOutcome('awaiting_decision', 'awaiting_findings_decision'));
    assert.equal(noWorkspace.code, EXIT_CODES.AWAITING_DECISION);
    assert.equal(noWorkspace.reason, 'awaiting_decision');

    const missingInbox = resolvePipelineExitCode(makeOutcome('awaiting_decision', 'awaiting_findings_decision'), { workspaceDir: ws });
    assert.equal(missingInbox.code, EXIT_CODES.AWAITING_DECISION);
    assert.equal(missingInbox.reason, 'awaiting_decision');
    assert.equal(fs.existsSync(path.join(controlDirFor(ws), 'decisions.json')), false, 'must not create decisions.json');

    fs.mkdirSync(controlDirFor(ws), { recursive: true });
    fs.writeFileSync(path.join(controlDirFor(ws), 'decisions.json'), '{ not json');
    const unreadable = resolvePipelineExitCode(makeOutcome('awaiting_decision', 'awaiting_findings_decision'), {
      workspaceDir: ws,
      policy: 'smoke-only',
    });
    assert.equal(unreadable.code, EXIT_CODES.AWAITING_DECISION);
    assert.equal(unreadable.reason, 'awaiting_decision');
  } finally {
    cleanupWorkspace(ws);
  }
});

test('awaiting findings decision with policy all blocks on pending items and is green when all are resolved', () => {
  const ws = makeWorkspace();
  try {
    writeDecisions(ws, [
      decisionItem('dec-bug', 'bug', draftPayload('bug-1', ['cart-001'])),
      decisionItem('dec-done', 'bug', draftPayload('bug-2', ['cart-001']), { status: 'approved' }),
      decisionItem('dec-stale', 'bug', draftPayload('bug-3', ['cart-001']), { status: 'superseded' }),
    ]);
    const blocked = resolvePipelineExitCode(makeOutcome('awaiting_decision', 'awaiting_findings_decision'), { workspaceDir: ws });
    assert.equal(blocked.code, EXIT_CODES.AWAITING_DECISION);
    assert.equal(blocked.reason, 'awaiting_decision');
    assert.deepEqual(blocked.blockingDecisions, ['dec-bug']);
    assert.deepEqual(blocked.nonBlockingDecisions, []);

    writeDecisions(ws, [
      decisionItem('dec-done', 'bug', draftPayload('bug-2', ['cart-001']), { status: 'approved' }),
      decisionItem('dec-stale', 'bug', draftPayload('bug-3', ['cart-001']), { status: 'superseded' }),
    ]);
    const resolved = resolvePipelineExitCode(makeOutcome('awaiting_decision', 'awaiting_findings_decision'), { workspaceDir: ws });
    assert.equal(resolved.code, EXIT_CODES.GREEN);
    assert.equal(resolved.reason, 'all_decisions_resolved');

    const stillFailing = resolvePipelineExitCode(
      makeOutcome('awaiting_decision', 'awaiting_findings_decision', { failed: 1, failingCases: ['cart-001'] }),
      { workspaceDir: ws, policy: 'smoke-only' },
    );
    assert.equal(stillFailing.code, EXIT_CODES.FAILURE);
    assert.equal(stillFailing.reason, 'failing_tests');
  } finally {
    cleanupWorkspace(ws);
  }
});

// ---------------------------------------------------------------- smoke-only policy

test('smoke-only fails safe when no valid case metadata exists', () => {
  const ws = makeWorkspace();
  try {
    writeDecisions(ws, [
      decisionItem('dec-auth', 'bug', draftPayload('bug-auth', ['auth-001'])),
      decisionItem('dec-smoke', 'bug', draftPayload('bug-smoke', ['cart-001'])),
    ]);
    const res = resolvePipelineExitCode(makeOutcome('awaiting_decision', 'awaiting_findings_decision'), {
      workspaceDir: ws,
      policy: 'smoke-only',
    });
    assert.equal(res.code, EXIT_CODES.AWAITING_DECISION);
    assert.equal(res.reason, 'awaiting_smoke_decision_unknown_cases');
    assert.equal(res.policy, 'smoke-only');
    assert.deepEqual(res.blockingDecisions, ['dec-auth', 'dec-smoke']);
    assert.deepEqual(res.nonBlockingDecisions, []);
  } finally {
    cleanupWorkspace(ws);
  }
});

test('smoke-only blocks smoke-tied decisions of every kind with exit code 2', () => {
  const ws = setupSmokeWorkspace();
  try {
    const outcome = makeOutcome('awaiting_decision', 'awaiting_findings_decision');
    const tied: Array<[string, DecisionKind, unknown]> = [
      ['bug failing_cases', 'bug', draftPayload('bug-smoke', ['cart-001'])],
      ['env-note failing_cases', 'env-note', draftPayload('note-smoke', ['cart-003'], { kind: 'env-note', service_mode: 'payment=outage' })],
      ['clarification by statement_parts C1', 'clarification', draftPayload('clar-c1', [], { kind: 'clarification', clarification_id: 'C1' })],
      ['clarification by blocked_reason C2', 'clarification', draftPayload('clar-c2', [], { kind: 'clarification', clarification_id: 'C2' })],
      ['clarification by smoke source', 'clarification', draftPayload('clar-source', [], { kind: 'clarification', violated_sources: ['PRD §1.1'] })],
      ['testid-request blocks smoke case', 'testid-request', { test_id: 'total', screen: 'Cart', route: '/cart', blocks_cases: ['cart-001'], verdict: 'testid-request', page_text_evidence: 'missing', reason: 'r' }],
      ['repair-proposal case_id', 'repair-proposal', { patch_id: 'fix-1', case_id: 'cart-001', spec_file: 'e2e/web/unmapped.spec.ts' }],
      ['repair-proposal spec_file maps to smoke', 'repair-proposal', { patch_id: 'fix-2', case_id: 'cart-002', spec_file: 'e2e/web/cart-001.spec.ts' }],
      ['repair-proposal normalized spec_file', 'repair-proposal', { patch_id: 'fix-3', case_id: 'cart-002', spec_file: 'e2e/web/cart-003.spec.ts' }],
      ['audit-flag case', 'audit-flag', { id: 'A1', target_ref: 'case:cart-001' }],
      ['audit-flag finding', 'audit-flag', { id: 'A2', target_ref: 'finding:cart-003' }],
      ['audit-flag draft', 'audit-flag', { id: 'A3', target_ref: 'draft:bug-smoke' }],
      ['audit-flag spec with line', 'audit-flag', { id: 'A4', target_ref: 'spec:e2e/web/cart-001.spec.ts:40' }],
      ['audit-flag normalized spec', 'audit-flag', { id: 'A5', target_ref: 'spec:./e2e/web/cart-003.spec.ts:12' }],
      ['audit-flag area', 'audit-flag', { id: 'A6', target_ref: 'area:cart' }],
    ];
    for (const [label, kind, payload] of tied) {
      writeDecisions(ws, [decisionItem('dec-item', kind, payload)]);
      for (const policy of ['smoke-only', 'all'] as DecisionBlockingPolicy[]) {
        const res = resolvePipelineExitCode(outcome, { workspaceDir: ws, policy });
        assert.equal(res.code, EXIT_CODES.AWAITING_DECISION, `${label} under ${policy}`);
        assert.equal(res.reason, policy === 'smoke-only' ? 'awaiting_smoke_decision' : 'awaiting_decision', `${label} under ${policy}`);
        assert.deepEqual(res.blockingDecisions, ['dec-item'], `${label} under ${policy}`);
        assert.deepEqual(res.nonBlockingDecisions, [], `${label} under ${policy}`);
      }
    }

    // draft:<id> also resolves through an inbox item payload, not only triage.json.
    writeDecisions(ws, [
      decisionItem('dec-inbox-draft', 'bug', draftPayload('inbox-smoke', ['cart-001']), { status: 'approved' }),
      decisionItem('dec-audit', 'audit-flag', { id: 'A7', target_ref: 'draft:inbox-smoke' }),
    ]);
    const fromInbox = resolvePipelineExitCode(outcome, { workspaceDir: ws, policy: 'smoke-only' });
    assert.equal(fromInbox.code, EXIT_CODES.AWAITING_DECISION);
    assert.equal(fromInbox.reason, 'awaiting_smoke_decision');
    assert.deepEqual(fromInbox.blockingDecisions, ['dec-audit']);
  } finally {
    cleanupWorkspace(ws);
  }
});

test('smoke-only knows the specs an accepted audit rework added to a case', () => {
  const ws = setupSmokeWorkspace();
  try {
    const file = path.join(ws, 'work', 'automation', 'web-cart.json');
    const output = JSON.parse(fs.readFileSync(file, 'utf8'));
    const add = (caseId: string): string => {
      const extra = `e2e/web/${caseId}-more.spec.ts`;
      output.specs.find((entry: { case_id: string }) => entry.case_id === caseId).extra_spec_paths = [extra];
      return extra;
    };
    const smoke = add('cart-001');
    const regression = add('cart-002');
    writeJson(file, output);
    const outcome = makeOutcome('awaiting_decision', 'awaiting_findings_decision');
    const judge = (spec: string) => {
      writeDecisions(ws, [decisionItem('dec-flag', 'audit-flag', { id: 'A1', target_ref: `spec:${spec}:9` })]);
      return resolvePipelineExitCode(outcome, { workspaceDir: ws, policy: 'smoke-only' });
    };
    assert.equal(judge(smoke).reason, 'awaiting_smoke_decision');
    assert.deepEqual(judge(regression).blockingDecisions, []);
    assert.equal(judge('e2e/web/cart-001-unknown.spec.ts').reason, 'awaiting_unresolved_decision');
  } finally {
    cleanupWorkspace(ws);
  }
});

test('smoke-only does not block regression-only decisions and reports them as non-blocking', () => {
  const ws = setupSmokeWorkspace();
  try {
    const outcome = makeOutcome('awaiting_decision', 'awaiting_findings_decision');
    const nonBlocking: Array<[string, DecisionKind, unknown]> = [
      ['bug failing_cases', 'bug', draftPayload('bug-auth', ['auth-001'])],
      ['env-note failing_cases', 'env-note', draftPayload('note-reg', ['cart-002'], { kind: 'env-note', service_mode: 'payment=outage' })],
      ['clarification by statement_parts C9', 'clarification', draftPayload('clar-c9', [], { kind: 'clarification', clarification_id: 'C9' })],
      ['clarification by regression source', 'clarification', draftPayload('clar-reg', [], { kind: 'clarification', violated_sources: ['PRD §1.3'] })],
      ['clarification by auth source', 'clarification', draftPayload('clar-auth', [], { kind: 'clarification', violated_sources: ['PRD §2.1'] })],
      ['testid-request blocks regression case', 'testid-request', { test_id: 'total', screen: 'Cart', route: '/cart', blocks_cases: ['cart-002'], verdict: 'testid-request', page_text_evidence: 'missing', reason: 'r' }],
      ['repair-proposal regression case', 'repair-proposal', { patch_id: 'fix-1', case_id: 'cart-002', spec_file: 'e2e/web/cart-002.spec.ts' }],
      ['repair-proposal auth case', 'repair-proposal', { patch_id: 'fix-2', case_id: 'auth-001', spec_file: 'e2e/web/auth-001.spec.ts' }],
      ['audit-flag case', 'audit-flag', { id: 'A1', target_ref: 'case:cart-002' }],
      ['audit-flag finding', 'audit-flag', { id: 'A2', target_ref: 'finding:auth-001' }],
      ['audit-flag draft', 'audit-flag', { id: 'A3', target_ref: 'draft:bug-auth' }],
      ['audit-flag spec', 'audit-flag', { id: 'A4', target_ref: 'spec:e2e/web/cart-002.spec.ts:10' }],
      ['audit-flag auth spec', 'audit-flag', { id: 'A5', target_ref: 'spec:e2e/web/auth-001.spec.ts:10' }],
      ['audit-flag area', 'audit-flag', { id: 'A6', target_ref: 'area:auth' }],
    ];
    for (const [label, kind, payload] of nonBlocking) {
      writeDecisions(ws, [decisionItem('dec-item', kind, payload)]);
      const res = resolvePipelineExitCode(outcome, { workspaceDir: ws, policy: 'smoke-only' });
      assert.equal(res.code, EXIT_CODES.GREEN, label);
      assert.equal(res.reason, 'non_blocking_decisions_only', label);
      assert.equal(res.policy, 'smoke-only', label);
      assert.deepEqual(res.blockingDecisions, [], label);
      assert.deepEqual(res.nonBlockingDecisions, ['dec-item'], label);
    }
  } finally {
    cleanupWorkspace(ws);
  }
});

test('smoke-only splits mixed pending items into blocking and non-blocking lists', () => {
  const ws = setupSmokeWorkspace();
  try {
    writeDecisions(ws, [
      decisionItem('dec-smoke-bug', 'bug', draftPayload('bug-smoke', ['cart-001'])),
      decisionItem('dec-auth-bug', 'bug', draftPayload('bug-auth', ['auth-001'])),
      decisionItem('dec-auth-audit', 'audit-flag', { id: 'A1', target_ref: 'area:auth' }),
    ]);
    const res = resolvePipelineExitCode(makeOutcome('awaiting_decision', 'awaiting_findings_decision', { failed: 1, failingCases: ['cart-001'] }), {
      workspaceDir: ws,
      policy: 'smoke-only',
    });
    assert.equal(res.code, EXIT_CODES.AWAITING_DECISION);
    assert.equal(res.reason, 'awaiting_smoke_decision');
    assert.deepEqual(res.blockingDecisions, ['dec-smoke-bug']);
    assert.deepEqual(res.nonBlockingDecisions, ['dec-auth-bug', 'dec-auth-audit']);
  } finally {
    cleanupWorkspace(ws);
  }
});

test('smoke-only returns failure for a failing smoke case and green for covered non-smoke failures', () => {
  const ws = setupSmokeWorkspace();
  try {
    writeDecisions(ws, [decisionItem('dec-auth', 'bug', draftPayload('bug-auth', ['auth-001']))]);
    const smokeFailed = resolvePipelineExitCode(
      makeOutcome('awaiting_decision', 'awaiting_findings_decision', { failed: 1, failingCases: ['cart-001'] }),
      { workspaceDir: ws, policy: 'smoke-only' },
    );
    assert.equal(smokeFailed.code, EXIT_CODES.FAILURE);
    assert.equal(smokeFailed.reason, 'smoke_case_failed');
    assert.deepEqual(smokeFailed.blockingDecisions, []);
    assert.deepEqual(smokeFailed.nonBlockingDecisions, ['dec-auth']);

    const regressionFailed = resolvePipelineExitCode(
      makeOutcome('awaiting_decision', 'awaiting_findings_decision', { failed: 1, failingCases: ['auth-001'] }),
      { workspaceDir: ws, policy: 'smoke-only' },
    );
    assert.equal(regressionFailed.code, EXIT_CODES.GREEN);
    assert.equal(regressionFailed.reason, 'non_blocking_decisions_only');
    assert.deepEqual(regressionFailed.nonBlockingDecisions, ['dec-auth']);
  } finally {
    cleanupWorkspace(ws);
  }
});

// ---------------------------------------------------------------- CLI wiring

test('main run/resume maps injected pipeline outcomes to exit codes 0, 1, 2 and 3', async () => {
  const ws = makeWorkspace('v2-exit-codes-cli-');
  try {
    const calls: EngineOptions[] = [];
    const completed = await captureMain(['run', '--workspace', ws, '--concurrency', '3'], fakeDeps(makeOutcome('completed', 'completed'), calls));
    assert.equal(completed.code, EXIT_CODES.GREEN);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].workspaceDir, ws);
    assert.equal(calls[0].concurrency, 3);
    assert.match(completed.stdout, /v2 run: status=completed stage=completed/);
    assert.match(completed.stdout, /message: fixture/);

    const resumed = await captureMain(['resume', '--workspace', ws], fakeDeps(makeOutcome('completed', 'completed')));
    assert.equal(resumed.code, EXIT_CODES.GREEN);
    assert.match(resumed.stdout, /v2 resume: status=completed stage=completed/);

    const failingTests = await captureMain(
      ['run', '--workspace', ws],
      fakeDeps(makeOutcome('completed', 'completed', { failed: 1, failingCases: ['cart-001'] })),
    );
    assert.equal(failingTests.code, EXIT_CODES.FAILURE);

    const failed = await captureMain(['run', '--workspace', ws], fakeDeps(makeOutcome('failed', 'automation', { message: 'boom' })));
    assert.equal(failed.code, EXIT_CODES.FAILURE);

    writeDecisions(ws, [decisionItem('dec-bug', 'bug', draftPayload('bug-1', ['cart-001']))]);
    const awaiting = await captureMain(
      ['run', '--workspace', ws],
      fakeDeps(makeOutcome('awaiting_decision', 'awaiting_findings_decision')),
    );
    assert.equal(awaiting.code, EXIT_CODES.AWAITING_DECISION);

    const pausedBudget = await captureMain(['run', '--workspace', ws], fakeDeps(makeOutcome('paused_budget', 'automation')));
    assert.equal(pausedBudget.code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.match(pausedBudget.stdout, /paused for budget/);

    const pausedRate = await captureMain(['run', '--workspace', ws], fakeDeps(makeOutcome('paused_rate_limit', 'automation')));
    assert.equal(pausedRate.code, EXIT_CODES.INFRA_OR_PAUSED);

    const pendingExternal = await captureMain(
      ['run', '--workspace', ws],
      fakeDeps(makeOutcome('pending_external', 'analysis', { pendingExternalJobs: ['watcher'] })),
    );
    assert.equal(pendingExternal.code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.match(pendingExternal.stdout, /pending external jobs: watcher/);

    const thrown = await captureMain(['run', '--workspace', ws], {
      createDefaultAdapters: () => ({}) as AdapterRegistry,
      runPipeline: async () => { throw new Error('workspace is unavailable'); },
    });
    assert.equal(thrown.code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.match(thrown.stderr, /v2 error: workspace is unavailable/);

    const missingWorkspaceCalls: EngineOptions[] = [];
    const missingWorkspace = await captureMain(['run'], fakeDeps(makeOutcome('completed', 'completed'), missingWorkspaceCalls));
    assert.equal(missingWorkspace.code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.equal(missingWorkspaceCalls.length, 0);
    assert.match(missingWorkspace.stderr, /usage: node v2\/cli\.ts/);

    const missingWorkspaceResume = await captureMain(['resume'], fakeDeps(makeOutcome('completed', 'completed')));
    assert.equal(missingWorkspaceResume.code, EXIT_CODES.INFRA_OR_PAUSED);

    const invalidPolicy = await captureMain(
      ['run', '--workspace', ws, '--block-on-decision', 'every'],
      fakeDeps(makeOutcome('completed', 'completed')),
    );
    assert.equal(invalidPolicy.code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.match(invalidPolicy.stderr, /v2 error: .*all, smoke-only/);

    const invalidCap = await captureMain(
      ['run', '--workspace', ws, '--role-usd-cap', 'bogus'],
      fakeDeps(makeOutcome('completed', 'completed')),
    );
    assert.equal(invalidCap.code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.match(invalidCap.stderr, /v2 error: --role-usd-cap must use role=N/);

    const unknownFlag = await captureMain(
      ['run', '--workspace', ws, '--not-a-real-flag'],
      fakeDeps(makeOutcome('completed', 'completed')),
    );
    assert.equal(unknownFlag.code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.match(unknownFlag.stderr, /v2 error: .*(unknown option|unrecognized option)/i);
  } finally {
    cleanupWorkspace(ws);
  }
});

test('main accepts --block-on-decision=smoke-only and prints non-blocking decisions only when green', async () => {
  const ws = setupSmokeWorkspace();
  try {
    const outcome = makeOutcome('awaiting_decision', 'awaiting_findings_decision');
    writeDecisions(ws, [decisionItem('dec-auth', 'bug', draftPayload('bug-auth', ['auth-001']))]);

    const defaultPolicy = await captureMain(['run', '--workspace', ws], fakeDeps(outcome));
    assert.equal(defaultPolicy.code, EXIT_CODES.AWAITING_DECISION);

    const smokeOnlyRun = await captureMain(['run', '--workspace', ws, '--block-on-decision=smoke-only'], fakeDeps(outcome));
    assert.equal(smokeOnlyRun.code, EXIT_CODES.GREEN);
    assert.match(smokeOnlyRun.stdout, /non-blocking pending decisions \(policy=smoke-only\): dec-auth/);

    const smokeOnlyResume = await captureMain(['resume', '--workspace', ws, '--block-on-decision', 'smoke-only'], fakeDeps(outcome));
    assert.equal(smokeOnlyResume.code, EXIT_CODES.GREEN);
    assert.match(smokeOnlyResume.stdout, /non-blocking pending decisions \(policy=smoke-only\): dec-auth/);

    writeDecisions(ws, [decisionItem('dec-smoke', 'bug', draftPayload('bug-smoke', ['cart-001']))]);
    const smokeBlocks = await captureMain(['run', '--workspace', ws, '--block-on-decision=smoke-only'], fakeDeps(outcome));
    assert.equal(smokeBlocks.code, EXIT_CODES.AWAITING_DECISION);
    assert.doesNotMatch(smokeBlocks.stdout, /non-blocking pending decisions/);
  } finally {
    cleanupWorkspace(ws);
  }
});

// ---------------------------------------------------------------- subprocess contract

test('CLI subprocesses: broken run/resume invocation and missing workspace exit 3; report still exits 2', () => {
  const root = path.resolve(import.meta.dirname, '..', '..');
  const runCli = (args: string[]) => spawnSync(process.execPath, ['v2/cli.ts', ...args], { cwd: root, encoding: 'utf8' });

  const missingWorkspace = runCli(['run']);
  assert.equal(missingWorkspace.status, 3, missingWorkspace.stderr);
  assert.match(missingWorkspace.stderr, /usage: node v2\/cli\.ts/);

  const invalidPolicy = runCli(['run', '--block-on-decision', 'invalid', '--workspace', '/tmp/x']);
  assert.equal(invalidPolicy.status, 3, invalidPolicy.stderr);
  assert.match(invalidPolicy.stderr, /v2 error: .*all, smoke-only/);

  const missingDir = runCli(['run', '--workspace', '/nonexistent']);
  assert.equal(missingDir.status, 3, missingDir.stderr);
  assert.match(missingDir.stderr, /v2 error:/);

  const missingDirResume = runCli(['resume', '--workspace', '/nonexistent']);
  assert.equal(missingDirResume.status, 3, missingDirResume.stderr);
  assert.match(missingDirResume.stderr, /v2 error:/);

  const report = runCli(['report', '--workspace', '/nonexistent']);
  assert.equal(report.status, 2, report.stderr);
});

// ---------------------------------------------------------------- Stage 1 review regressions

const findingsOutcome = (opts: { failed?: number; failingCases?: string[] } = {}) =>
  makeOutcome('awaiting_decision', 'awaiting_findings_decision', opts);

const testidPayload = (blocksCases: string[]) => ({
  test_id: 'total',
  screen: 'Cart',
  route: '/cart',
  blocks_cases: blocksCases,
  verdict: 'testid-request',
  page_text_evidence: 'missing',
  reason: 'r',
});

test('smoke-only: an unrelated non-blocking decision never masks a failing case whose decision is settled', () => {
  const ws = setupSmokeWorkspace();
  try {
    const failingAuth = findingsOutcome({ failed: 1, failingCases: ['auth-001'] });
    const unrelated = decisionItem('dec-testid', 'testid-request', testidPayload(['cart-002']));

    // Draft still pending: the failure waits on a non-blocking decision -> green.
    writeDecisions(ws, [decisionItem('dec-auth', 'bug', draftPayload('bug-auth', ['auth-001'])), unrelated]);
    const pending = resolvePipelineExitCode(failingAuth, { workspaceDir: ws, policy: 'smoke-only' });
    assert.equal(pending.code, EXIT_CODES.GREEN);
    assert.equal(pending.reason, 'non_blocking_decisions_only');
    assert.deepEqual(pending.nonBlockingDecisions, ['dec-auth', 'dec-testid']);

    // Draft approved or rejected: the failure is no longer waiting -> 1, even
    // though an unrelated non-blocking item is still pending.
    for (const status of ['approved', 'rejected', 'edited'] as const) {
      writeDecisions(ws, [decisionItem('dec-auth', 'bug', draftPayload('bug-auth', ['auth-001']), { status }), unrelated]);
      const settled = resolvePipelineExitCode(failingAuth, { workspaceDir: ws, policy: 'smoke-only' });
      assert.equal(settled.code, EXIT_CODES.FAILURE, status);
      assert.equal(settled.reason, 'failing_tests', status);
      assert.deepEqual(settled.nonBlockingDecisions, ['dec-testid'], status);
    }

    // Same outcome under policy all: pending -> 2, settled and nothing pending -> 1.
    writeDecisions(ws, [decisionItem('dec-auth', 'bug', draftPayload('bug-auth', ['auth-001']), { status: 'approved' })]);
    for (const policy of DECISION_BLOCKING_POLICIES) {
      const res = resolvePipelineExitCode(failingAuth, { workspaceDir: ws, policy });
      assert.equal(res.code, EXIT_CODES.FAILURE, policy);
      assert.equal(res.reason, 'failing_tests', policy);
    }

    // A failure count without case ids cannot be covered by any decision.
    writeDecisions(ws, [decisionItem('dec-auth', 'bug', draftPayload('bug-auth', ['auth-001']))]);
    const anonymous = resolvePipelineExitCode(findingsOutcome({ failed: 2, failingCases: [] }), { workspaceDir: ws, policy: 'smoke-only' });
    assert.equal(anonymous.code, EXIT_CODES.FAILURE);
    assert.equal(anonymous.reason, 'failing_tests');

    // A failing case that is in no case file is never treated as covered.
    const ghost = resolvePipelineExitCode(findingsOutcome({ failingCases: ['ghost-001'] }), { workspaceDir: ws, policy: 'smoke-only' });
    assert.equal(ghost.code, EXIT_CODES.FAILURE);
  } finally {
    cleanupWorkspace(ws);
  }
});

test('smoke-only resolves the auditor target_ref forms the audit gate accepts (item:, finding:<draft id>)', () => {
  const ws = setupSmokeWorkspace();
  try {
    const outcome = findingsOutcome();
    const blocking: Array<[string, string]> = [
      ['item on a smoke case', 'item:cart-001.1.a'],
      ['item on a blocked smoke case', 'item:cart-003.2.b'],
      ['finding on a smoke draft id', 'finding:bug-smoke'],
      ['backslash spec path', 'spec:e2e\\web\\cart-001.spec.ts:4'],
      ['spec without a line', 'spec:e2e/web/cart-001.spec.ts'],
      ['spec with a line range', 'spec:e2e/web/cart-001.spec.ts:4-9'],
    ];
    for (const [label, targetRef] of blocking) {
      writeDecisions(ws, [decisionItem('dec-audit', 'audit-flag', { id: 'A1', target_ref: targetRef })]);
      const res = resolvePipelineExitCode(outcome, { workspaceDir: ws, policy: 'smoke-only' });
      assert.equal(res.code, EXIT_CODES.AWAITING_DECISION, label);
      assert.equal(res.reason, 'awaiting_smoke_decision', label);
      assert.deepEqual(res.blockingDecisions, ['dec-audit'], label);
    }
    const nonBlocking: Array<[string, string]> = [
      ['item on a regression case', 'item:auth-001.1.a'],
      ['finding on a regression draft id', 'finding:bug-auth'],
      ['dot-relative regression spec', 'spec:./e2e/web/auth-001.spec.ts:2'],
    ];
    for (const [label, targetRef] of nonBlocking) {
      writeDecisions(ws, [decisionItem('dec-audit', 'audit-flag', { id: 'A1', target_ref: targetRef })]);
      const res = resolvePipelineExitCode(outcome, { workspaceDir: ws, policy: 'smoke-only' });
      assert.equal(res.code, EXIT_CODES.GREEN, label);
      assert.deepEqual(res.nonBlockingDecisions, ['dec-audit'], label);
    }

    // finding:<draft id> of a repair-raised clarification resolves through its inbox payload.
    writeDecisions(ws, [
      decisionItem('dec-repair-finding-auth-001', 'clarification', draftPayload('repair-finding-auth-001', ['auth-001'], { kind: 'clarification' })),
      decisionItem('dec-audit', 'audit-flag', { id: 'A2', target_ref: 'finding:repair-finding-auth-001' }),
    ]);
    const viaInbox = resolvePipelineExitCode(outcome, { workspaceDir: ws, policy: 'smoke-only' });
    assert.equal(viaInbox.code, EXIT_CODES.GREEN);
    assert.deepEqual(viaInbox.nonBlockingDecisions, ['dec-repair-finding-auth-001', 'dec-audit']);
  } finally {
    cleanupWorkspace(ws);
  }
});

test('smoke-only blocks every decision whose references do not resolve to known non-smoke cases', () => {
  const ws = setupSmokeWorkspace();
  try {
    const outcome = findingsOutcome();
    const unresolved: Array<[string, DecisionKind, unknown]> = [
      ['audit case not in any case file', 'audit-flag', { id: 'A1', target_ref: 'case:ghost-001' }],
      ['audit item not in any case file', 'audit-flag', { id: 'A1', target_ref: 'item:ghost-001.1.a' }],
      ['audit item without a step', 'audit-flag', { id: 'A1', target_ref: 'item:' }],
      ['audit spec not mapped', 'audit-flag', { id: 'A1', target_ref: 'spec:e2e/web/unknown.spec.ts:3' }],
      ['audit absolute spec path', 'audit-flag', { id: 'A1', target_ref: `spec:${path.join(ws, 'e2e', 'web', 'auth-001.spec.ts')}:2` }],
      ['audit unknown draft', 'audit-flag', { id: 'A1', target_ref: 'draft:missing' }],
      ['audit unknown finding', 'audit-flag', { id: 'A1', target_ref: 'finding:missing' }],
      ['audit unknown area', 'audit-flag', { id: 'A1', target_ref: 'area:ghost' }],
      ['audit unknown prefix', 'audit-flag', { id: 'A1', target_ref: 'screen:cart' }],
      ['audit untyped ref', 'audit-flag', { id: 'A1', target_ref: 'cart-002' }],
      ['audit missing ref', 'audit-flag', { id: 'A1' }],
      ['audit non-string ref', 'audit-flag', { id: 'A1', target_ref: 42 }],
      ['bug with only a ticket key', 'bug', draftPayload('bug-ticket', [], { ticket_key: 'SHOP-1' })],
      ['bug on an unknown case', 'bug', draftPayload('bug-ghost', ['ghost-001'])],
      ['bug mixing a regression and an unknown case', 'bug', draftPayload('bug-mixed', ['auth-001', 'ghost-001'])],
      ['env-note without failing cases', 'env-note', draftPayload('note-env', [], { kind: 'env-note', service_mode: 'payment=outage' })],
      ['clarification with nothing to resolve', 'clarification', draftPayload('clar-empty', [], { kind: 'clarification' })],
      ['clarification with an unknown id', 'clarification', draftPayload('clar-c77', [], { kind: 'clarification', clarification_id: 'C77' })],
      ['clarification with an uncited source', 'clarification', draftPayload('clar-src', [], { kind: 'clarification', violated_sources: ['PRD §9.9'] })],
      ['clarification with known id but uncited source', 'clarification', draftPayload('clar-mix', [], { kind: 'clarification', clarification_id: 'C9', violated_sources: ['PRD §9.9'] })],
      ['testid-request without cases', 'testid-request', testidPayload([])],
      ['testid-request on an unknown case', 'testid-request', testidPayload(['ghost-001'])],
      ['repair-proposal on an unknown case', 'repair-proposal', { patch_id: 'fix-1', case_id: 'ghost-001', spec_file: 'e2e/web/auth-001.spec.ts' }],
      ['repair-proposal with an unmapped spec', 'repair-proposal', { patch_id: 'fix-2', case_id: 'auth-001', spec_file: 'e2e/web/unmapped.spec.ts' }],
      ['repair-proposal without a case id', 'repair-proposal', { patch_id: 'fix-3', spec_file: 'e2e/web/auth-001.spec.ts' }],
    ];
    for (const [label, kind, payload] of unresolved) {
      writeDecisions(ws, [decisionItem('dec-item', kind, payload), decisionItem('dec-auth', 'bug', draftPayload('bug-auth', ['auth-001']))]);
      const res = resolvePipelineExitCode(outcome, { workspaceDir: ws, policy: 'smoke-only' });
      assert.equal(res.code, EXIT_CODES.AWAITING_DECISION, label);
      assert.equal(res.reason, 'awaiting_unresolved_decision', label);
      assert.deepEqual(res.blockingDecisions, ['dec-item'], label);
      assert.deepEqual(res.nonBlockingDecisions, ['dec-auth'], label);
    }

    // A smoke reference outranks an unresolved one in the reason.
    writeDecisions(ws, [
      decisionItem('dec-ghost', 'audit-flag', { id: 'A1', target_ref: 'case:ghost-001' }),
      decisionItem('dec-smoke', 'bug', draftPayload('bug-smoke', ['cart-001'])),
    ]);
    const mixed = resolvePipelineExitCode(outcome, { workspaceDir: ws, policy: 'smoke-only' });
    assert.equal(mixed.reason, 'awaiting_smoke_decision');
    assert.deepEqual(mixed.blockingDecisions, ['dec-ghost', 'dec-smoke']);
  } finally {
    cleanupWorkspace(ws);
  }
});

test('smoke-only treats a clarification that blocks a smoke case in another area as smoke', () => {
  const ws = setupSmokeWorkspace();
  try {
    const authPath = path.join(ws, 'work', 'cases', 'auth.json');
    const auth = JSON.parse(fs.readFileSync(authPath, 'utf8')) as { clarifications: Array<Record<string, unknown>> };
    auth.clarifications[0].blocks_cases = ['cart-001'];
    writeJson(authPath, auth);
    writeDecisions(ws, [decisionItem('dec-c9', 'clarification', draftPayload('clar-c9', [], { kind: 'clarification', clarification_id: 'C9' }))]);
    const res = resolvePipelineExitCode(findingsOutcome(), { workspaceDir: ws, policy: 'smoke-only' });
    assert.equal(res.code, EXIT_CODES.AWAITING_DECISION);
    assert.equal(res.reason, 'awaiting_smoke_decision');
  } finally {
    cleanupWorkspace(ws);
  }
});

test('smoke-only fails closed on a symlinked, corrupt or invalid case, automation or triage file', (t) => {
  const tamper: Array<[string, (ws: string) => void]> = [
    ['corrupt case file', (ws) => fs.writeFileSync(path.join(ws, 'work', 'cases', 'broken.json'), '{ not json')],
    ['schema-invalid case file', (ws) => writeJson(path.join(ws, 'work', 'cases', 'broken.json'), { area: 'x', cases: 'nope' })],
    ['symlinked case file', (ws) => {
      const outside = path.join(path.dirname(ws), 'outside-cart.json');
      fs.renameSync(path.join(ws, 'work', 'cases', 'cart.json'), outside);
      fs.symlinkSync(outside, path.join(ws, 'work', 'cases', 'cart.json'));
    }],
    ['symlinked cases directory', (ws) => {
      const outside = path.join(path.dirname(ws), 'outside-cases');
      fs.renameSync(path.join(ws, 'work', 'cases'), outside);
      fs.symlinkSync(outside, path.join(ws, 'work', 'cases'));
    }],
    ['cases path is a file', (ws) => {
      fs.rmSync(path.join(ws, 'work', 'cases'), { recursive: true });
      fs.writeFileSync(path.join(ws, 'work', 'cases'), '{}');
    }],
    ['corrupt automation output', (ws) => fs.writeFileSync(path.join(ws, 'work', 'automation', 'web-cart.json'), '[')],
    ['schema-invalid automation output', (ws) => writeJson(path.join(ws, 'work', 'automation', 'web-cart.json'), { kind: 'web', area: 'cart', specs: [{ spec_path: 'e2e/web/cart-001.spec.ts' }] })],
    ['symlinked automation directory', (ws) => {
      const outside = path.join(path.dirname(ws), 'outside-automation');
      fs.renameSync(path.join(ws, 'work', 'automation'), outside);
      fs.symlinkSync(outside, path.join(ws, 'work', 'automation'));
    }],
    ['corrupt triage output', (ws) => fs.writeFileSync(path.join(ws, 'work', 'triage.json'), '{')],
    ['schema-invalid triage output', (ws) => writeJson(path.join(ws, 'work', 'triage.json'), { findings: [], drafts: [{ id: 'bug-auth' }] })],
    ['symlinked triage output', (ws) => {
      const outside = path.join(path.dirname(ws), 'outside-triage.json');
      fs.renameSync(path.join(ws, 'work', 'triage.json'), outside);
      fs.symlinkSync(outside, path.join(ws, 'work', 'triage.json'));
    }],
    ['symlinked work directory', (ws) => {
      const outside = path.join(path.dirname(ws), 'outside-work');
      fs.renameSync(path.join(ws, 'work'), outside);
      fs.symlinkSync(outside, path.join(ws, 'work'));
    }],
  ];
  for (const [label, apply] of tamper) {
    const ws = setupSmokeWorkspace();
    try {
      writeDecisions(ws, [decisionItem('dec-auth', 'bug', draftPayload('bug-auth', ['auth-001']))]);
      // Control: the untampered workspace lets the regression decision through.
      assert.equal(resolvePipelineExitCode(findingsOutcome(), { workspaceDir: ws, policy: 'smoke-only' }).code, EXIT_CODES.GREEN, label);
      try {
        apply(ws);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EPERM') {
          t.diagnostic(`${label}: symlinks unavailable (${(error as Error).message})`);
          continue;
        }
        throw error;
      }
      const res = resolvePipelineExitCode(findingsOutcome(), { workspaceDir: ws, policy: 'smoke-only' });
      // An automation manifest can also hide an unverified case, and no decision settles that.
      const isManifest = /automation|work directory/.test(label) && !label.includes('triage');
      assert.equal(res.code, isManifest ? EXIT_CODES.INFRA_OR_PAUSED : EXIT_CODES.AWAITING_DECISION, label);
      assert.equal(res.reason, isManifest ? 'automation_manifests_unreadable' : 'awaiting_smoke_decision_unreadable_metadata', label);
      assert.deepEqual(res.blockingDecisions, ['dec-auth'], label);
    } finally {
      cleanupWorkspace(ws);
    }
  }
});

test('a symlinked or schema-invalid decisions.json is never read as resolved', () => {
  const ws = setupSmokeWorkspace();
  try {
    const control = controlDirFor(ws);
    const inbox = path.join(control, 'decisions.json');
    // All decided in the real file, but the inbox is a symlink: refused -> 2.
    const outside = path.join(path.dirname(ws), 'outside-decisions.json');
    writeJson(outside, { version: 2, items: [decisionItem('dec-auth', 'bug', draftPayload('bug-auth', ['auth-001']), { status: 'approved' })] });
    fs.mkdirSync(control, { recursive: true });
    fs.symlinkSync(outside, inbox);
    for (const policy of DECISION_BLOCKING_POLICIES) {
      const res = resolvePipelineExitCode(findingsOutcome(), { workspaceDir: ws, policy });
      assert.equal(res.code, EXIT_CODES.AWAITING_DECISION, policy);
      assert.equal(res.reason, 'awaiting_decision', policy);
    }
    fs.rmSync(inbox);

    // A status outside the schema (e.g. "PENDING") must not be read as "not pending".
    writeJson(inbox, { version: 2, items: [{ ...decisionItem('dec-auth', 'bug', draftPayload('bug-auth', ['auth-001'])), status: 'PENDING' }] });
    const invalid = resolvePipelineExitCode(findingsOutcome(), { workspaceDir: ws, policy: 'all' });
    assert.equal(invalid.code, EXIT_CODES.AWAITING_DECISION);
    assert.equal(invalid.reason, 'awaiting_decision');

    // Resolution only reads: nothing new appears in the control directory or the workspace.
    const before = [...fs.readdirSync(control), ...fs.readdirSync(path.join(ws, 'work'))].sort();
    resolvePipelineExitCode(findingsOutcome(), { workspaceDir: ws, policy: 'smoke-only' });
    assert.deepEqual([...fs.readdirSync(control), ...fs.readdirSync(path.join(ws, 'work'))].sort(), before);
  } finally {
    cleanupWorkspace(ws);
  }
});

test('unknown statuses and unexpected awaiting stages never resolve to green', () => {
  const ws = setupSmokeWorkspace();
  try {
    const unknown = resolvePipelineExitCode({ ...makeOutcome('completed', 'completed'), status: 'exploded' as EngineOutcome['status'] });
    assert.equal(unknown.code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.equal(unknown.reason, 'unknown_status');

    writeDecisions(ws, []);
    const oddStage = resolvePipelineExitCode(makeOutcome('awaiting_decision', 'automation'), { workspaceDir: ws, policy: 'smoke-only' });
    assert.equal(oddStage.code, EXIT_CODES.AWAITING_DECISION);
    assert.equal(oddStage.reason, 'awaiting_decision');

    // completed with failing case ids but a zero count is still a failure.
    const inconsistent = makeOutcome('completed', 'completed', { failed: 0, failingCases: ['cart-002'] });
    assert.equal(resolvePipelineExitCode(inconsistent).code, EXIT_CODES.FAILURE);
  } finally {
    cleanupWorkspace(ws);
  }
});

test('a rejected strategy keeps the run waiting and is named as the blocking decision', () => {
  const ws = makeWorkspace();
  try {
    writeDecisions(ws, [decisionItem('dec-strategy', 'strategy', { groups: [] }, { stage: 'strategy', status: 'rejected' })]);
    const res = resolvePipelineExitCode(makeOutcome('awaiting_decision', 'awaiting_strategy_decision'), { workspaceDir: ws, policy: 'all' });
    assert.equal(res.code, EXIT_CODES.AWAITING_DECISION);
    assert.deepEqual(res.blockingDecisions, ['dec-strategy']);
  } finally {
    cleanupWorkspace(ws);
  }
});

test('main run/resume exits 3 when exit-code resolution throws and prints the resolved code', async () => {
  const ws = setupSmokeWorkspace();
  try {
    const exploding = {
      status: 'completed',
      stage: 'completed',
      message: 'fixture',
      get state(): EngineOutcome['state'] {
        throw new Error('state is unreadable');
      },
    } as unknown as EngineOutcome;
    for (const cmd of ['run', 'resume']) {
      const res = await captureMain([cmd, '--workspace', ws], fakeDeps(exploding));
      assert.equal(res.code, EXIT_CODES.INFRA_OR_PAUSED, cmd);
      assert.match(res.stderr, /v2 error: exit-code resolution failed: state is unreadable/, cmd);
    }

    writeDecisions(ws, [decisionItem('dec-smoke', 'bug', draftPayload('bug-smoke', ['cart-001']))]);
    const blocked = await captureMain(['run', '--workspace', ws, '--block-on-decision', 'smoke-only'], fakeDeps(findingsOutcome()));
    assert.equal(blocked.code, EXIT_CODES.AWAITING_DECISION);
    assert.match(blocked.stdout, /blocking pending decisions \(policy=smoke-only\): dec-smoke/);
    assert.match(blocked.stdout, /exit code: 2 \(awaiting_smoke_decision\)/);

    const green = await captureMain(['resume', '--workspace', ws], fakeDeps(makeOutcome('completed', 'completed')));
    assert.match(green.stdout, /exit code: 0 \(completed\)/);
  } finally {
    cleanupWorkspace(ws);
  }
});

// ---------------------------------------------------------------- Stage 2 audit regressions

test('smoke-only: audit-flag and stopped-by-checks repair-proposal never mask failing tests', () => {
  const ws = setupSmokeWorkspace();
  try {
    // Also map cart-002 onto auth-001's spec to test multi-case repair coverage isolation.
    writeJson(path.join(ws, 'work', 'automation', 'web-auth.json'), {
      kind: 'web',
      area: 'auth',
      specs: [
        { case_id: 'auth-001', spec_path: 'e2e/web/auth-001.spec.ts', state: 'verified', evidence: 'ok', checked_rules: ['PRD §2.1-R1'] },
        { case_id: 'cart-002', spec_path: 'e2e/web/auth-001.spec.ts', state: 'verified', evidence: 'ok', checked_rules: ['PRD §1.3-R1'] },
      ],
    });
    const authFailed = makeOutcome('awaiting_decision', 'awaiting_findings_decision', {
      failed: 1,
      failingCases: ['auth-001'],
    });

    // Settled bug draft + pending audit-flag on every target_ref form must still exit 1.
    const auditTargets = [
      'case:auth-001',
      'item:auth-001.1.a',
      'spec:e2e/web/auth-001.spec.ts:10',
      'finding:auth-001',
      'finding:bug-auth',
      'draft:bug-auth',
    ];
    for (const targetRef of auditTargets) {
      writeDecisions(ws, [
        decisionItem('dec-draft-bug-auth', 'bug', draftPayload('bug-auth', ['auth-001']), { status: 'approved' }),
        decisionItem('dec-audit-a1', 'audit-flag', { id: 'A1', target_ref: targetRef }),
      ]);
      const res = resolvePipelineExitCode(authFailed, { workspaceDir: ws, policy: 'smoke-only' });
      assert.equal(res.code, EXIT_CODES.FAILURE, `audit-flag ${targetRef} must not mask settled failure`);
      assert.equal(res.reason, 'failing_tests', targetRef);
      assert.deepEqual(res.nonBlockingDecisions, ['dec-audit-a1'], targetRef);
    }

    // Untriaged failure + static area audit-flag must still exit 1.
    writeDecisions(ws, [decisionItem('dec-audit-static', 'audit-flag', { id: 'A2', target_ref: 'item:auth-001.1.a' })]);
    const untriaged = resolvePipelineExitCode(authFailed, { workspaceDir: ws, policy: 'smoke-only' });
    assert.equal(untriaged.code, EXIT_CODES.FAILURE);
    assert.equal(untriaged.reason, 'failing_tests');

    // A stopped-by-checks repair-proposal cannot be approved and must not mask a failing test.
    writeDecisions(ws, [
      decisionItem('dec-repair-stopped', 'repair-proposal', {
        patch_id: 'fix-auth-001',
        case_id: 'auth-001',
        spec_file: 'e2e/web/auth-001.spec.ts',
        decision: 'stopped-by-checks',
      }),
    ]);
    const stopped = resolvePipelineExitCode(authFailed, { workspaceDir: ws, policy: 'smoke-only' });
    assert.equal(stopped.code, EXIT_CODES.FAILURE);
    assert.equal(stopped.reason, 'failing_tests');

    // An actionable repair-proposal covers only its own case_id, not other cases in spec_file.
    writeDecisions(ws, [
      decisionItem('dec-repair-ok', 'repair-proposal', {
        patch_id: 'fix-auth-001',
        case_id: 'auth-001',
        spec_file: 'e2e/web/auth-001.spec.ts',
        decision: 'waiting-for-owner',
      }),
    ]);
    const otherCaseFailed = makeOutcome('awaiting_decision', 'awaiting_findings_decision', {
      failed: 1,
      failingCases: ['cart-002'],
    });
    const isolated = resolvePipelineExitCode(otherCaseFailed, { workspaceDir: ws, policy: 'smoke-only' });
    assert.equal(isolated.code, EXIT_CODES.FAILURE);
    assert.equal(isolated.reason, 'failing_tests');
    assert.equal(resolvePipelineExitCode(authFailed, { workspaceDir: ws, policy: 'smoke-only' }).code, EXIT_CODES.GREEN);
  } finally {
    cleanupWorkspace(ws);
  }
});

test('smoke-only blocks smoke-conflict clarifications, zero-case areas, and smoke strategy groups', () => {
  // 1. Conflict clarification in a regression-only area citing a smoke source.
  const ws = setupSmokeWorkspace();
  try {
    const authPath = path.join(ws, 'work', 'cases', 'auth.json');
    const auth = JSON.parse(fs.readFileSync(authPath, 'utf8')) as { clarifications: Array<Record<string, unknown>> };
    auth.clarifications[0] = {
      id: 'C9',
      title: 'Conflict with smoke requirement',
      kind: 'conflict',
      sources: ['PRD §1.1', 'PRD §2.1'],
      resolution: 'confirm intended behavior',
    };
    writeJson(authPath, auth);
    writeDecisions(ws, [
      decisionItem('dec-c9', 'clarification', draftPayload('clar-c9', [], { kind: 'clarification', clarification_id: 'C9' })),
    ]);
    const conflictRes = resolvePipelineExitCode(findingsOutcome(), { workspaceDir: ws, policy: 'smoke-only' });
    assert.equal(conflictRes.code, EXIT_CODES.AWAITING_DECISION);
    assert.equal(conflictRes.reason, 'awaiting_smoke_decision');

    // 2. Smoke strategy group in work/strategy.json marks an area and its clarification as smoke
    //    even when no smoke case exists in that area yet.
    writeJson(path.join(ws, 'work', 'strategy.json'), {
      groups: [
        { id: 'auth-flow', area: 'auth', title: 'Auth', inputs: ['PRD §2.1'], test_types: ['smoke', 'regression'], why: 'smoke entry' },
      ],
      excluded: [],
    });
    writeDecisions(ws, [decisionItem('dec-audit-auth', 'audit-flag', { id: 'A1', target_ref: 'area:auth' })]);
    const strategySmoke = resolvePipelineExitCode(findingsOutcome(), { workspaceDir: ws, policy: 'smoke-only' });
    assert.equal(strategySmoke.code, EXIT_CODES.AWAITING_DECISION);
    assert.equal(strategySmoke.reason, 'awaiting_smoke_decision');

    // Corrupt work/strategy.json fails closed as unreadable metadata.
    fs.writeFileSync(path.join(ws, 'work', 'strategy.json'), '{ corrupt');
    const corruptStrategy = resolvePipelineExitCode(findingsOutcome(), { workspaceDir: ws, policy: 'smoke-only' });
    assert.equal(corruptStrategy.code, EXIT_CODES.AWAITING_DECISION);
    assert.equal(corruptStrategy.reason, 'awaiting_smoke_decision_unreadable_metadata');
  } finally {
    cleanupWorkspace(ws);
  }

  // 3. Zero-case schema-v2 AreaCasesOutput has no case metadata and must fail closed.
  const zeroWs = makeWorkspace('v2-exit-codes-zero-cases-');
  try {
    writeJson(path.join(zeroWs, 'work', 'cases', 'auth.json'), {
      schema_version: 2,
      area: 'auth',
      statement_parts: [
        {
          statement_id: 'PRD §2.1',
          parts: [{ part_id: 'auth-c1', text: 'unclear', kind: 'needs_clarification', clarification_id: 'C1' }],
        },
      ],
      rules: [],
      cases: [],
      clarifications: [{ id: 'C1', title: 'Gap', kind: 'gap', gap: 'missing spec' }],
    });
    writeDecisions(zeroWs, [
      decisionItem('dec-c1', 'clarification', draftPayload('clar-c1', [], { kind: 'clarification', clarification_id: 'C1' })),
    ]);
    const zeroRes = resolvePipelineExitCode(findingsOutcome(), { workspaceDir: zeroWs, policy: 'smoke-only' });
    assert.equal(zeroRes.code, EXIT_CODES.AWAITING_DECISION);
    assert.equal(zeroRes.reason, 'awaiting_smoke_decision_unknown_cases');
  } finally {
    cleanupWorkspace(zeroWs);
  }
});

test('smoke-only rejects malformed payload lists, combines multi-target finding refs, and rejects traversal/malformed items', () => {
  const ws = setupSmokeWorkspace();
  try {
    const malformed: Array<[string, DecisionKind, Record<string, unknown>]> = [
      ['bug non-string element', 'bug', draftPayload('b1', ['auth-001', 123 as unknown as string])],
      ['testid non-string element', 'testid-request', testidPayload(['auth-001', { id: 'cart-001' } as unknown as string])],
      ['clarification failing_cases string', 'clarification', { ...draftPayload('c1', [], { kind: 'clarification', clarification_id: 'C9' }), failing_cases: 'cart-001' }],
      ['clarification violated_sources string', 'clarification', { ...draftPayload('c2', [], { kind: 'clarification', clarification_id: 'C9' }), violated_sources: 'PRD §1.1' }],
      ['clarification numeric id', 'clarification', { ...draftPayload('c3', [], { kind: 'clarification', violated_sources: ['PRD §2.1'] }), clarification_id: 42 }],
      ['spec traversal ..', 'audit-flag', { id: 'A1', target_ref: 'spec:work/../e2e/web/auth-001.spec.ts' }],
      ['item trailing dot', 'audit-flag', { id: 'A2', target_ref: 'item:auth-001.' }],
      ['item non-matching suffix', 'audit-flag', { id: 'A3', target_ref: 'item:auth-001.invalid' }],
      ['item numeric letter', 'audit-flag', { id: 'A4', target_ref: 'item:auth-001.1.2' }],
    ];
    for (const [label, kind, payload] of malformed) {
      writeDecisions(ws, [decisionItem('dec-bad', kind, payload)]);
      const res = resolvePipelineExitCode(findingsOutcome(), { workspaceDir: ws, policy: 'smoke-only' });
      assert.equal(res.code, EXIT_CODES.AWAITING_DECISION, label);
      assert.equal(res.reason, 'awaiting_unresolved_decision', label);
    }

    // finding:auth-001 must not short-circuit on auth-001 when a shared draft also covers smoke cart-001.
    writeJson(path.join(ws, 'work', 'triage.json'), {
      findings: [],
      drafts: [draftPayload('bug-shared', ['auth-001', 'cart-001'])],
    });
    writeDecisions(ws, [
      decisionItem('dec-draft-bug-shared', 'bug', draftPayload('bug-shared', ['auth-001', 'cart-001']), { status: 'approved' }),
      decisionItem('dec-audit-finding', 'audit-flag', { id: 'A5', target_ref: 'finding:auth-001' }),
    ]);
    const shared = resolvePipelineExitCode(findingsOutcome(), { workspaceDir: ws, policy: 'smoke-only' });
    assert.equal(shared.code, EXIT_CODES.AWAITING_DECISION);
    assert.equal(shared.reason, 'awaiting_smoke_decision');

    // Multi-reference partial resolution matrix.
    writeDecisions(ws, [decisionItem('dec-tid-mix-smoke', 'testid-request', testidPayload(['auth-001', 'cart-001']))]);
    assert.equal(resolvePipelineExitCode(findingsOutcome(), { workspaceDir: ws, policy: 'smoke-only' }).reason, 'awaiting_smoke_decision');

    writeDecisions(ws, [decisionItem('dec-tid-mix-ghost', 'testid-request', testidPayload(['auth-001', 'ghost-001']))]);
    assert.equal(resolvePipelineExitCode(findingsOutcome(), { workspaceDir: ws, policy: 'smoke-only' }).reason, 'awaiting_unresolved_decision');

    writeDecisions(ws, [
      decisionItem('dec-clar-mix-smoke', 'clarification', draftPayload('clar-mix', [], {
        kind: 'clarification',
        clarification_id: 'C9',
        violated_sources: ['PRD §1.1'],
      })),
    ]);
    assert.equal(resolvePipelineExitCode(findingsOutcome(), { workspaceDir: ws, policy: 'smoke-only' }).reason, 'awaiting_smoke_decision');

    // Multi-case spec_path mapping [regression, smoke] blocks as smoke.
    writeJson(path.join(ws, 'work', 'automation', 'web-auth.json'), {
      kind: 'web',
      area: 'auth',
      specs: [
        { case_id: 'auth-001', spec_path: 'e2e/web/shared.spec.ts', state: 'verified', evidence: 'ok', checked_rules: ['PRD §2.1-R1'] },
        { case_id: 'cart-001', spec_path: 'e2e/web/shared.spec.ts', state: 'verified', evidence: 'ok', checked_rules: ['PRD §1.1-R1'] },
      ],
    });
    writeDecisions(ws, [decisionItem('dec-shared-spec', 'audit-flag', { id: 'A6', target_ref: 'spec:e2e/web/shared.spec.ts:5' })]);
    assert.equal(resolvePipelineExitCode(findingsOutcome(), { workspaceDir: ws, policy: 'smoke-only' }).reason, 'awaiting_smoke_decision');
  } finally {
    cleanupWorkspace(ws);
  }
});

test('empty inbox, unapproved strategy under findings, caseOutcomes failures, ENOTDIR and --help behave safely', async () => {
  const ws = setupSmokeWorkspace();
  try {
    // Empty inbox (as created by `v2/cli.ts inbox`) never resolves to green under awaiting_findings_decision.
    writeDecisions(ws, []);
    for (const policy of DECISION_BLOCKING_POLICIES) {
      const empty = resolvePipelineExitCode(findingsOutcome(), { workspaceDir: ws, policy });
      assert.equal(empty.code, EXIT_CODES.AWAITING_DECISION, policy);
      assert.equal(empty.reason, 'awaiting_decision', policy);
    }

    // Unapproved strategy present during awaiting_findings_decision blocks as strategy.
    writeDecisions(ws, [
      decisionItem('dec-strategy', 'strategy', { groups: [] }, { stage: 'strategy', status: 'pending' }),
      decisionItem('dec-auth', 'bug', draftPayload('bug-auth', ['auth-001']), { status: 'approved' }),
    ]);
    const stratPending = resolvePipelineExitCode(findingsOutcome(), { workspaceDir: ws, policy: 'smoke-only' });
    assert.equal(stratPending.code, EXIT_CODES.AWAITING_DECISION);
    assert.equal(stratPending.reason, 'awaiting_strategy_decision');
    assert.deepEqual(stratPending.blockingDecisions, ['dec-strategy']);

    // caseOutcomes recording a failed smoke case overrides an empty failingCases list.
    writeDecisions(ws, [decisionItem('dec-auth', 'bug', draftPayload('bug-auth', ['auth-001']))]);
    const outcomeWithMap = makeOutcome('awaiting_decision', 'awaiting_findings_decision', { failed: 0, failingCases: [] });
    outcomeWithMap.state.executionSummary!.caseOutcomes = { 'cart-001': 'failed', 'auth-001': 'passed' };
    const mapFail = resolvePipelineExitCode(outcomeWithMap, { workspaceDir: ws, policy: 'smoke-only' });
    assert.equal(mapFail.code, EXIT_CODES.FAILURE);
    assert.equal(mapFail.reason, 'smoke_case_failed');

    // Corrupt summary.failed or failed > failingCases.length cannot be masked.
    const corruptSummary = makeOutcome('awaiting_decision', 'awaiting_findings_decision', { failed: 2, failingCases: ['auth-001'] });
    assert.equal(resolvePipelineExitCode(corruptSummary, { workspaceDir: ws, policy: 'smoke-only' }).code, EXIT_CODES.FAILURE);
    const nanSummary = makeOutcome('completed', 'completed', { failed: Number.NaN, failingCases: [] });
    assert.equal(resolvePipelineExitCode(nanSummary).code, EXIT_CODES.FAILURE);

    // status=completed with non-completed stage exits 3 (inconsistent_stage).
    const inconsistentStage = resolvePipelineExitCode(makeOutcome('completed', 'verify'));
    assert.equal(inconsistentStage.code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.equal(inconsistentStage.reason, 'inconsistent_stage');

    // ENOTDIR when `ws/work` is replaced by a regular file fails closed: nobody can read the automation manifests either.
    fs.rmSync(path.join(ws, 'work'), { recursive: true, force: true });
    fs.writeFileSync(path.join(ws, 'work'), 'not a directory');
    const enotdir = resolvePipelineExitCode(findingsOutcome(), { workspaceDir: ws, policy: 'smoke-only' });
    assert.equal(enotdir.code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.equal(enotdir.reason, 'automation_manifests_unreadable');

    // --help on run/resume returns 0.
    assert.equal((await captureMain(['run', '--help'], fakeDeps(makeOutcome('completed', 'completed')))).code, EXIT_CODES.GREEN);
    assert.equal((await captureMain(['resume', '--help'], fakeDeps(makeOutcome('completed', 'completed')))).code, EXIT_CODES.GREEN);
  } finally {
    cleanupWorkspace(ws);
  }
});

test('integration: real runPipeline through CLI run -> decide -> resume follows the exit-code contract', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-exit-codes-int-'));
  const ws = path.join(root, 'ws');
  try {
    initWorkspace('baseline-clean', ws);
    const tracker = JSON.parse(fs.readFileSync(path.join(ws, 'inputs', 'tracker', 'all-tickets.json'), 'utf8')) as {
      tickets: Array<{ key: string; status: string; type: string }>;
    };
    const activeKeys = tracker.tickets
      .filter((t) => t.status !== 'done' && t.type !== 'chore' && t.type !== 'task')
      .map((t) => t.key);
    const authTicket = activeKeys[0];
    const restExcluded = activeKeys.slice(1).map((k) => ({ input: k, why: 'deferred in integration test' }));

    const fake = new FakeAdapter((req: JobRequest) => {
      const base = {
        usage: { ...EMPTY_USAGE('fake'), costUsd: 0.01, turns: 1 },
        toolTrace: [],
        denials: [],
        provider: req.provider,
        model: req.model,
      };
      if (req.role.id === 'watcher') {
        const wd = JSON.parse(fs.readFileSync(path.join(ws, req.contextFiles[0]), 'utf8')) as {
          changedTickets?: Array<{ key: string }>;
        };
        return {
          status: 'ok' as const,
          parsed: {
            date: req.contextFiles[0].match(/(\d{4}-\d{2}-\d{2})/)?.[1] ?? '2026-03-09',
            tickets: (wd.changedTickets ?? []).map((t) => ({ key: t.key, group: 'no-test-impact', summary: 'Seen', next_step: 'None' })),
            chat: [],
            quoted_instructions: [],
          },
          ...base,
        };
      }
      if (req.role.id === 'strategist') {
        return {
          status: 'ok' as const,
          parsed: {
            groups: [
              {
                id: 'sign-in',
                area: 'auth',
                title: 'Sign in',
                inputs: ['PRD §1.1', ...(authTicket ? [authTicket] : [])],
                test_types: ['smoke', 'regression'],
                why: 'Core entry path',
              },
            ],
            excluded: restExcluded,
          },
          ...base,
        };
      }
      if (req.role.id === 'analyst') {
        return {
          status: 'ok' as const,
          parsed: {
            area: 'auth',
            rules: [{ rule_id: 'R1', source: 'PRD §1.1', condition: 'valid sign-in', expected: 'signed in' }],
            cases: [
              {
                id: 'signin-001',
                title: 'Sign in works',
                type: 'smoke',
                suite: 'smoke',
                group: 'sign-in',
                tickets: authTicket ? [authTicket] : [],
                status: 'ready',
                covers_rules: ['R1'],
                can_fail_rationale: 'Fails if sign-in rejects valid credentials.',
                steps: [
                  {
                    kind: 'check',
                    action: 'sign in',
                    expected: 'signed in',
                    sources: ['PRD §1.1'],
                    items: [{ id: 'signin-001.1.a', kind: 'expectation', text: 'signed in', source: 'PRD §1.1' }],
                  },
                ],
              },
            ],
            clarifications: [],
          },
          ...base,
        };
      }
      if (req.role.id === 'automation-web') {
        const specPath = 'e2e/web/signin-001-auto.spec.ts';
        const full = path.join(ws, specPath);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(
          full,
          "// case: signin-001\n// tickets: [none]\n// name: auto\n// tags: [regression]\ntest('signin-001', async () => {\n  expect(res.status, 'signin-001.1.a').toBe(200);\n});\n",
        );
        return {
          status: 'ok' as const,
          parsed: {
            kind: 'web',
            area: 'auth',
            specs: [{ case_id: 'signin-001', spec_path: specPath, state: 'verified', run_id: 'run-signin-001', evidence: 'passed live', checked_rules: ['R1'] }],
          },
          ...base,
        };
      }
      if (req.role.id === 'auditor') {
        return {
          status: 'ok' as const,
          parsed: {
            auditor_model: req.model,
            verdict: 'agree',
            checks_performed: { cases_checked: 1, specs_checked: 1, findings_checked: 0 },
            disagreements: [],
            summary: 'clean',
          },
          ...base,
        };
      }
      throw new Error(`unexpected role in integration test: ${req.role.id}`);
    });

    const registry: AdapterRegistry = { opencode: fake, fake };
    const deps: CliDeps = {
      createDefaultAdapters: () => registry,
      runPipeline: (opts) =>
        runPipeline({
          ...opts,
          suiteExecutor: async () => [{ caseId: 'signin-001', ok: true }],
        }),
    };

    // 1. Initial run pauses at dec-strategy -> exit 2 even under smoke-only.
    const first = await captureMain(['run', '--workspace', ws, '--block-on-decision', 'smoke-only'], deps);
    assert.equal(first.code, EXIT_CODES.AWAITING_DECISION, first.stderr || first.stdout);
    assert.match(first.stdout, /blocking pending decisions \(policy=smoke-only\): dec-strategy/);
    assert.match(first.stdout, /exit code: 2 \(awaiting_strategy_decision\)/);

    // 2. Owner approves dec-strategy via CLI decide -> exit 0.
    const decided = await captureMain(['decide', '--workspace', ws, '--id', 'dec-strategy', '--status', 'approved'], deps);
    assert.equal(decided.code, EXIT_CODES.GREEN, decided.stderr || decided.stdout);

    // 3. Resume completes cleanly -> exit 0.
    const second = await captureMain(['resume', '--workspace', ws], deps);
    assert.equal(second.code, EXIT_CODES.GREEN, second.stderr || second.stdout);
    assert.match(second.stdout, /exit code: 0 \(completed\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
