// Ticket #221: decision delivery (PR check, chat and tracker connectors) and
// inbound decisions that resume the waiting run
// (docs/real-world-adoption.md sections 1 and 3).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { controlDirFor, initWorkspace } from '../orchestrator/workspace.ts';
import { loadRunState } from '../orchestrator/state.ts';
import {
  EXIT_CODES,
  inspectPendingDecisions,
} from '../exit-codes.ts';
import {
  DECISION_CHANNELS,
  DECISION_SOURCES,
  applyDecisionAndResume,
  buildDecisionNotification,
  createFileDeliveryConnector,
  createWebhookDeliveryConnector,
  decisionDeliveriesPath,
  deliverPendingDecisions,
  parseDecisionCommand,
  parseInboundDecisionEvent,
  readDecisionInputFile,
  renderChatPayload,
  renderPrCheckPayload,
  renderTrackerPayload,
  validateDecisionChannel,
  validateWebhookUrl,
  type ApplyDecisionResult,
  type DecisionChannel,
  type DecisionConnector,
  type DecisionNotification,
  type InboundDecisionEvent,
} from '../decision-delivery.ts';
import { main, type CliDeps } from '../cli.ts';
import {
  runPipeline,
  type EngineOptions,
  type EngineOutcome,
} from '../orchestrator/engine.ts';
import {
  EMPTY_USAGE,
  FakeAdapter,
  type AdapterRegistry,
  type AdapterResult,
  type JobRequest,
} from '../adapters/index.ts';
import type {
  DecisionInbox,
  DecisionItem,
  DecisionKind,
  DecisionStatus,
  RepairProposalsOutput,
  TestCase,
  TriageOutput,
} from '../schemas.ts';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');

// ---------------------------------------------------------------- helpers

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function makeWorkspace(prefix = 'v2-decision-delivery-'): { root: string; ws: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const ws = path.join(root, 'ws');
  fs.mkdirSync(path.join(ws, 'work', 'cases'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'work', 'automation'), { recursive: true });
  return { root, ws };
}

function cleanupWorkspace(ws: string): void {
  fs.rmSync(path.dirname(ws), { recursive: true, force: true });
}

function decisionItem(
  id: string,
  kind: DecisionKind,
  payload: unknown,
  opts: { stage?: 'strategy' | 'findings'; status?: DecisionStatus; title?: string } = {},
): DecisionItem {
  const status = opts.status ?? 'pending';
  return {
    id,
    stage: opts.stage ?? 'findings',
    kind,
    title: opts.title ?? id,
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

function readInbox(ws: string): DecisionInbox {
  return JSON.parse(fs.readFileSync(path.join(controlDirFor(ws), 'decisions.json'), 'utf8')) as DecisionInbox;
}

function writeMeta(ws: string, scenario = 'demo'): void {
  writeJson(path.join(controlDirFor(ws), 'meta.json'), {
    version: 2,
    scenario,
    clock: '2026-12-16T00:00:00.000Z',
    date: '2026-12-16',
    workspaceDir: ws,
    controlDir: controlDirFor(ws),
    trackerHashes: {},
    protectedFileHashes: {},
    inputsFingerprint: 'fixture',
    createdAt: '2026-12-16T00:00:00.000Z',
  });
}

function writeState(
  ws: string,
  opts: { stage?: string; hardGate?: boolean; suiteMode?: string; executionId?: string; appBuild?: string } = {},
): void {
  writeJson(path.join(controlDirFor(ws), 'state.json'), {
    version: 2,
    stage: opts.stage ?? 'awaiting_findings_decision',
    jobs: {},
    updatedAt: '2026-12-16T00:00:00.000Z',
    executionSummary: {
      total: 2,
      passed: 0,
      failed: 2,
      failingCases: ['cart-001', 'auth-001'],
      executionId: opts.executionId ?? 'exec-1',
      specHash: 'spec-hash',
      flagsHash: 'flags-hash',
      appBuild: opts.appBuild ?? 'build-1',
      suiteMode: opts.suiteMode ?? 'merge',
      hardGate: opts.hardGate === true,
      ranAt: '2026-12-16T00:00:00.000Z',
    },
  });
}

function makeCase(opts: {
  id: string;
  area: string;
  source: string;
  suite?: 'smoke' | 'regression';
  status?: 'ready' | 'blocked';
  blockedReason?: string;
  tickets?: string[];
}): Record<string, unknown> {
  const suite = opts.suite ?? 'regression';
  return {
    id: opts.id,
    title: `${opts.id} case`,
    type: suite === 'smoke' ? 'smoke' : 'regression',
    suite,
    group: opts.area,
    tickets: opts.tickets ?? [],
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

function testidPayload(blocksCases: string[]): Record<string, unknown> {
  return {
    test_id: 'total',
    screen: 'Cart',
    route: '/cart',
    blocks_cases: blocksCases,
    verdict: 'testid-request',
    page_text_evidence: 'missing',
    reason: 'r',
  };
}

/** Valid smoke metadata: cart-001 is smoke, cart-002 and auth-001 are regression. */
function writeSmokeMetadata(ws: string): void {
  writeJson(
    path.join(ws, 'work', 'cases', 'cart.json'),
    makeAreaCases('cart', 'PRD §1.1', [
      makeCase({ id: 'cart-001', area: 'cart', source: 'PRD §1.1', suite: 'smoke', tickets: ['SHOP-12'] }),
      makeCase({ id: 'cart-002', area: 'cart', source: 'PRD §1.3', suite: 'regression' }),
    ]),
  );
  writeJson(
    path.join(ws, 'work', 'cases', 'auth.json'),
    makeAreaCases('auth', 'PRD §2.1', [
      makeCase({ id: 'auth-001', area: 'auth', source: 'PRD §2.1', suite: 'regression' }),
    ]),
  );
}

function completedOutcome(failingCases: string[] = []): EngineOutcome {
  return {
    status: 'completed',
    stage: 'completed',
    message: 'done',
    state: {
      version: 2,
      stage: 'completed',
      jobs: {},
      updatedAt: '2026-12-16T00:00:00.000Z',
      ...(failingCases.length > 0
        ? {
            executionSummary: {
              total: failingCases.length,
              passed: 0,
              failed: failingCases.length,
              failingCases,
              executionId: 'exec-test',
              specHash: 's',
              flagsHash: 'f',
              ranAt: '2026-12-16T00:00:00.000Z',
            },
          }
        : {}),
    },
  };
}

async function captureMain(argv: string[], deps: CliDeps = {}): Promise<{ code: number; stdout: string; stderr: string }> {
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

function awaitingFindingsOutcome(failingCases: string[] = []): EngineOutcome {
  return {
    status: 'awaiting_decision',
    stage: 'awaiting_findings_decision',
    message: 'Findings ready in Decision Inbox for owner approval',
    state: {
      version: 2,
      stage: 'awaiting_findings_decision',
      jobs: {},
      updatedAt: '2026-12-16T00:00:00.000Z',
      ...(failingCases.length > 0
        ? {
            executionSummary: {
              total: failingCases.length,
              passed: 0,
              failed: failingCases.length,
              failingCases,
              executionId: 'exec-test',
              specHash: 's',
              flagsHash: 'f',
              ranAt: '2026-12-16T00:00:00.000Z',
            },
          }
        : {}),
    },
  };
}

// ---------------------------------------------------------------- inspectPendingDecisions

test('inspectPendingDecisions classifies all, smoke-only, hardGate and rejects corrupt or symlinked state', () => {
  const { ws } = makeWorkspace();
  try {
    // No inbox: pure read, no decisions.json created.
    const empty = inspectPendingDecisions(ws);
    assert.equal(empty.effectivePolicy, 'all');
    assert.equal(empty.hardGate, false);
    assert.equal(empty.intact, true);
    assert.equal(empty.inbox, null);
    assert.deepEqual(empty.pendingItems, []);
    assert.deepEqual(empty.blockingItems, []);
    assert.deepEqual(empty.nonBlockingItems, []);
    assert.equal(empty.strategyRejected, false);
    assert.equal(fs.existsSync(path.join(controlDirFor(ws), 'decisions.json')), false);

    writeSmokeMetadata(ws);
    const smoke = decisionItem('dec-smoke', 'bug', draftPayload('bug-smoke', ['cart-001']));
    const regression = decisionItem('dec-auth', 'bug', draftPayload('bug-auth', ['auth-001']));
    writeDecisions(ws, [smoke, regression]);

    const all = inspectPendingDecisions(ws);
    assert.equal(all.effectivePolicy, 'all');
    assert.equal(all.intact, true);
    assert.deepEqual(all.pendingItems.map((item) => item.id), ['dec-smoke', 'dec-auth']);
    assert.deepEqual(all.blockingItems.map((item) => item.id), ['dec-smoke', 'dec-auth']);
    assert.deepEqual(all.nonBlockingItems, []);

    const smokeOnly = inspectPendingDecisions(ws, { policy: 'smoke-only' });
    assert.equal(smokeOnly.effectivePolicy, 'smoke-only');
    assert.equal(smokeOnly.intact, true);
    assert.deepEqual(smokeOnly.blockingItems.map((item) => item.id), ['dec-smoke']);
    assert.deepEqual(smokeOnly.nonBlockingItems.map((item) => item.id), ['dec-auth']);

    const hardGate = inspectPendingDecisions(ws, { policy: 'smoke-only', hardGate: true });
    assert.equal(hardGate.effectivePolicy, 'all');
    assert.equal(hardGate.hardGate, true);
    assert.deepEqual(hardGate.blockingItems.map((item) => item.id), ['dec-smoke', 'dec-auth']);
    assert.deepEqual(hardGate.nonBlockingItems, []);

    // Rejected strategy is reported; pending strategy always blocks under both policies.
    writeDecisions(ws, [
      decisionItem('dec-strategy', 'strategy', { groups: [] }, { stage: 'strategy', status: 'rejected' }),
      smoke,
      regression,
    ]);
    const withRejected = inspectPendingDecisions(ws, { policy: 'smoke-only' });
    assert.equal(withRejected.strategyRejected, true);
    assert.deepEqual(withRejected.blockingItems.map((item) => item.id), ['dec-smoke']);

    writeDecisions(ws, [
      decisionItem('dec-strategy', 'strategy', { groups: [] }, { stage: 'strategy' }),
      smoke,
    ]);
    assert.deepEqual(inspectPendingDecisions(ws, { policy: 'smoke-only' }).blockingItems.map((item) => item.id), ['dec-strategy', 'dec-smoke']);
    // stage: 'strategy' ignores findings; stage: 'findings' still blocks an unapproved strategy.
    const strategyStage = inspectPendingDecisions(ws, { policy: 'smoke-only', stage: 'strategy' });
    assert.deepEqual(strategyStage.pendingItems.map((item) => item.id), ['dec-strategy']);
    assert.deepEqual(strategyStage.blockingItems.map((item) => item.id), ['dec-strategy']);
    const findingsStage = inspectPendingDecisions(ws, { policy: 'smoke-only', stage: 'findings' });
    assert.ok(findingsStage.blockingItems.some((item) => item.id === 'dec-strategy'));
    assert.ok(findingsStage.blockingItems.some((item) => item.id === 'dec-smoke'));

    // Corrupt and symlinked inbox fail closed.
    const controlDir = controlDirFor(ws);
    const inboxPath = path.join(controlDir, 'decisions.json');
    fs.writeFileSync(inboxPath, '{ not json');
    const corruptInbox = inspectPendingDecisions(ws, { policy: 'smoke-only' });
    assert.equal(corruptInbox.intact, false);
    assert.equal(corruptInbox.inbox, null);
    assert.deepEqual(corruptInbox.pendingItems, []);

    fs.rmSync(inboxPath);
    const outside = path.join(path.dirname(ws), 'outside-decisions.json');
    writeDecisions(ws, [smoke]);
    fs.renameSync(inboxPath, outside);
    fs.symlinkSync(outside, inboxPath);
    const symlinkInbox = inspectPendingDecisions(ws, { policy: 'smoke-only' });
    assert.equal(symlinkInbox.intact, false);
    assert.equal(symlinkInbox.inbox, null);
    fs.rmSync(inboxPath);

    // Schema-invalid inbox status fails closed.
    writeJson(inboxPath, { version: 2, items: [{ ...smoke, status: 'PENDING' }] });
    assert.equal(inspectPendingDecisions(ws).intact, false);

    // Corrupt or symlinked workspace metadata fails closed and makes every pending item block.
    writeDecisions(ws, [decisionItem('dec-smoke', 'bug', draftPayload('bug-smoke', ['cart-001'])), regression]);
    fs.writeFileSync(path.join(ws, 'work', 'cases', 'auth.json'), '{ broken');
    const corruptMeta = inspectPendingDecisions(ws, { policy: 'smoke-only' });
    assert.equal(corruptMeta.intact, false);
    assert.deepEqual(corruptMeta.blockingItems.map((item) => item.id), ['dec-smoke', 'dec-auth']);
    assert.deepEqual(corruptMeta.nonBlockingItems, []);

    const { ws: ws2 } = makeWorkspace();
    try {
      writeSmokeMetadata(ws2);
      writeDecisions(ws2, [regression]);
      const outsideCase = path.join(path.dirname(ws2), 'outside-auth.json');
      fs.renameSync(path.join(ws2, 'work', 'cases', 'auth.json'), outsideCase);
      fs.symlinkSync(outsideCase, path.join(ws2, 'work', 'cases', 'auth.json'));
      const symlinkMeta = inspectPendingDecisions(ws2, { policy: 'smoke-only' });
      assert.equal(symlinkMeta.intact, false);
      assert.deepEqual(symlinkMeta.blockingItems.map((item) => item.id), ['dec-auth']);
    } finally {
      cleanupWorkspace(ws2);
    }

    // Corrupt control state is reported as not intact.
    writeMeta(ws);
    writeDecisions(ws, [smoke]);
    fs.writeFileSync(path.join(controlDir, 'state.json'), '{ broken');
    assert.equal(inspectPendingDecisions(ws).intact, false);
  } finally {
    cleanupWorkspace(ws);
  }
});

// ---------------------------------------------------------------- notification and renderers

function buildNotificationFixture(opts: { policy?: 'all' | 'smoke-only'; hardGate?: boolean } = {}): {
  root: string;
  ws: string;
} {
  const { root, ws } = makeWorkspace('v2-decision-notify-');
  writeMeta(ws, 'baseline-clean');
  writeState(ws, { hardGate: opts.hardGate });
  writeSmokeMetadata(ws);
  writeDecisions(ws, [
    decisionItem('dec-smoke', 'bug', draftPayload('bug-smoke', ['cart-001'], { ticket_key: 'SHOP-12' }), { title: 'Smoke | bug <script>' }),
    decisionItem('dec-auth', 'bug', draftPayload('bug-auth', ['auth-001'])),
  ]);
  return { root, ws };
}

test('buildDecisionNotification is deterministic, carries affected refs and fails closed', () => {
  const { root: rootA, ws } = buildNotificationFixture();
  const { root: rootB, ws: ws2 } = buildNotificationFixture({ policy: 'smoke-only' });
  try {
    const beforeFiles = fs.readdirSync(controlDirFor(ws)).sort();
    const notification = buildDecisionNotification(ws, { policy: 'all', prRef: 'PR-42', runUrl: 'https://example.test/runs/1' });
    assert.deepEqual(fs.readdirSync(controlDirFor(ws)).sort(), beforeFiles, 'build is a pure read');
    assert.equal(notification.workspaceDir, ws);
    assert.equal(notification.scenario, 'baseline-clean');
    assert.equal(notification.stage, 'awaiting_findings_decision');
    assert.equal(notification.executionId, 'exec-1');
    assert.equal(notification.appBuild, 'build-1');
    assert.equal(notification.suiteMode, 'merge');
    assert.equal(notification.hardGate, false);
    assert.equal(notification.policy, 'all');
    assert.equal(notification.prRef, 'PR-42');
    assert.equal(notification.runUrl, 'https://example.test/runs/1');
    assert.deepEqual(notification.blockingIds, ['dec-smoke', 'dec-auth']);
    assert.deepEqual(notification.nonBlockingIds, []);
    assert.equal(notification.items.length, 2);
    const smoke = notification.items[0];
    assert.equal(smoke.id, 'dec-smoke');
    assert.equal(smoke.stage, 'findings');
    assert.equal(smoke.kind, 'bug');
    assert.equal(smoke.blocking, true);
    assert.equal(smoke.title, 'Smoke | bug <script>');
    assert.match(smoke.summary, /Expected: works; Observed: broken/);
    assert.deepEqual(smoke.affectedCases, ['cart-001']);
    assert.deepEqual(smoke.affectedTickets, ['SHOP-12']);
    assert.deepEqual([...smoke.commands], ['/qa decide dec-smoke approve', '/qa decide dec-smoke reject <rationale>']);
    assert.equal(smoke.commands.approve, '/qa decide dec-smoke approve');
    assert.equal(smoke.commands.reject, '/qa decide dec-smoke reject <rationale>');
    assert.match(notification.contentHash, /^[a-f0-9]{64}$/);
    assert.equal(
      buildDecisionNotification(ws, { policy: 'all', prRef: 'PR-42', runUrl: 'https://example.test/runs/1' }).contentHash,
      notification.contentHash,
      'deterministic content hash',
    );
    assert.notEqual(
      buildDecisionNotification(ws, { policy: 'smoke-only' }).contentHash,
      notification.contentHash,
      'policy is part of the notification content',
    );

    const smokeOnly = buildDecisionNotification(ws, { policy: 'smoke-only' });
    assert.equal(smokeOnly.policy, 'smoke-only');
    assert.deepEqual(smokeOnly.blockingIds, ['dec-smoke']);
    assert.deepEqual(smokeOnly.nonBlockingIds, ['dec-auth']);
    assert.equal(smokeOnly.items[0].blocking, true);
    assert.equal(smokeOnly.items[1].blocking, false);

    // State hardGate forces policy all even under smoke-only.
    const hard = buildDecisionNotification(ws, { policy: 'smoke-only', hardGate: true });
    assert.equal(hard.hardGate, true);
    assert.equal(hard.policy, 'all');
    assert.deepEqual(hard.blockingIds, ['dec-smoke', 'dec-auth']);

    // A change in the inbox changes the content hash.
    writeDecisions(ws, [
      decisionItem('dec-smoke', 'bug', draftPayload('bug-smoke', ['cart-001'], { ticket_key: 'SHOP-12' }), { title: 'Smoke | bug <script>' }),
      decisionItem('dec-auth', 'bug', draftPayload('bug-auth', ['auth-001']), { status: 'approved' }),
    ]);
    assert.notEqual(buildDecisionNotification(ws, { policy: 'all' }).contentHash, notification.contentHash);

    // Secrets in payload text are redacted in summaries.
    writeDecisions(ws, [
      decisionItem('dec-secret', 'bug', draftPayload('bug-secret', ['cart-001'], { observed_symptom: 'token=supersecretvalue' })),
    ]);
    const redacted = buildDecisionNotification(ws);
    assert.doesNotMatch(redacted.items[0].summary, /supersecretvalue/);
    assert.match(redacted.items[0].summary, /REDACTED/i);

    // Corrupt/symlinked inbox or metadata and missing workspace fail closed.
    fs.writeFileSync(path.join(controlDirFor(ws), 'decisions.json'), '{ broken');
    assert.throws(() => buildDecisionNotification(ws), /unreadable|invalid|symlink/i);
    writeDecisions(ws, []);
    const casesPath = path.join(ws, 'work', 'cases', 'cart.json');
    fs.renameSync(casesPath, path.join(rootA, 'outside-cart.json'));
    fs.symlinkSync(path.join(rootA, 'outside-cart.json'), casesPath);
    assert.throws(() => buildDecisionNotification(ws), /unreadable|invalid|symlink/i);
    // A workspace without a control directory never reports "no pending decisions".
    assert.throws(() => buildDecisionNotification(path.join(rootA, 'missing-ws')), /no control directory/i);
    const { root: prefRoot, ws: prefWs } = makeWorkspace('v2-decision-pref-');
    try {
      writeDecisions(prefWs, []);
      assert.throws(() => buildDecisionNotification(prefWs, { prRef: 'bad\nref' }), /single-line|control/i);
    } finally {
      cleanupWorkspace(prefWs);
      fs.rmSync(prefRoot, { recursive: true, force: true });
    }

    // Non-blocking only notification fixture.
    const nbRoot = rootB;
    try {
      writeDecisions(ws2, [decisionItem('dec-auth', 'bug', draftPayload('bug-auth', ['auth-001']))]);
      const nonBlocking = buildDecisionNotification(ws2, { policy: 'smoke-only' });
      assert.deepEqual(nonBlocking.blockingIds, []);
      assert.deepEqual(nonBlocking.nonBlockingIds, ['dec-auth']);
    } finally {
      fs.rmSync(nbRoot, { recursive: true, force: true });
    }
  } finally {
    cleanupWorkspace(ws);
  }
});

test('renderPrCheckPayload, renderChatPayload and renderTrackerPayload cover blocking, non-blocking and resolved states', () => {
  const { root, ws } = buildNotificationFixture();
  try {
    const all = buildDecisionNotification(ws, { policy: 'all' });
    const prBlocking = renderPrCheckPayload(all);
    assert.equal(prBlocking.channel, 'pr-check');
    assert.equal(prBlocking.conclusion, 'action_required');
    assert.equal(prBlocking.blockingCount, 2);
    assert.equal(prBlocking.nonBlockingCount, 0);
    assert.equal(prBlocking.items, all.items);
    assert.match(prBlocking.title, /QA decisions required/);
    assert.match(prBlocking.markdown, /### Blocking decisions/);
    assert.match(prBlocking.markdown, /### Non-blocking decisions/);
    assert.match(prBlocking.markdown, /\| ID \| Stage \| Kind \| Title \| Blocking \| Summary \| Affected cases \| Commands \|/);
    assert.match(prBlocking.markdown, /\/qa decide <id> approve/);
    assert.match(prBlocking.markdown, /\/qa decide <id> reject <rationale>/);
    assert.ok(prBlocking.markdown.includes('`/qa decide dec-smoke approve`'));
    assert.ok(prBlocking.markdown.includes('SHOP-12') === false, 'ticket key is not in the PR check table');

    const chatBlocking = renderChatPayload(all);
    assert.equal(chatBlocking.channel, 'chat');
    assert.equal(chatBlocking.severity, 'blocking');
    assert.match(chatBlocking.headline, /blocking/);
    assert.ok(chatBlocking.blocks.length >= 4);
    assert.ok(chatBlocking.blocks.some((block) => block.type === 'header'));
    assert.ok(chatBlocking.blocks.some((block) => block.type === 'section' && block.text.includes('dec-smoke')));
    assert.match(chatBlocking.text, /\/qa decide dec-smoke approve/);
    assert.match(chatBlocking.text, /\/qa decide <id> reject <rationale>/);

    const trackerBlocking = renderTrackerPayload(all);
    assert.equal(trackerBlocking.channel, 'tracker');
    assert.deepEqual(trackerBlocking.ticketKeys, ['SHOP-12']);
    assert.equal(trackerBlocking.blockingCount, 2);
    assert.equal(trackerBlocking.nonBlockingCount, 0);
    assert.ok(trackerBlocking.commentMarkdown.includes('SHOP-12'));
    assert.match(trackerBlocking.commentMarkdown, /\/qa decide dec-smoke approve/);

    // Smoke-only: one blocking and one non-blocking.
    const mixed = buildDecisionNotification(ws, { policy: 'smoke-only' });
    const prMixed = renderPrCheckPayload(mixed);
    assert.equal(prMixed.conclusion, 'action_required');
    assert.equal(prMixed.blockingCount, 1);
    assert.equal(prMixed.nonBlockingCount, 1);
    assert.match(prMixed.markdown, /dec-auth/);
    const chatMixed = renderChatPayload(mixed);
    assert.equal(chatMixed.severity, 'blocking');
    assert.match(chatMixed.text, /non-blocking: dec-auth/);

    // Non-blocking only: neutral PR check and info chat.
    writeDecisions(ws, [decisionItem('dec-auth', 'bug', draftPayload('bug-auth', ['auth-001']))]);
    const nonBlocking = buildDecisionNotification(ws, { policy: 'smoke-only' });
    const prNeutral = renderPrCheckPayload(nonBlocking);
    assert.equal(prNeutral.conclusion, 'neutral');
    assert.equal(prNeutral.blockingCount, 0);
    assert.equal(prNeutral.nonBlockingCount, 1);
    assert.match(prNeutral.title, /non-blocking/);
    const chatInfo = renderChatPayload(nonBlocking);
    assert.equal(chatInfo.severity, 'info');
    assert.match(chatInfo.headline, /non-blocking/);
    const trackerNeutral = renderTrackerPayload(nonBlocking);
    assert.equal(trackerNeutral.blockingCount, 0);
    assert.equal(trackerNeutral.nonBlockingCount, 1);

    // An empty inbox while the run state awaits findings is inconsistent: fail closed, never a green check.
    writeDecisions(ws, []);
    assert.throws(() => buildDecisionNotification(ws), /awaits a findings decision/i);

    // Zero pending decisions (every finding decided): green PR check, resolved chat/tracker.
    writeDecisions(ws, [decisionItem('dec-auth', 'bug', draftPayload('bug-auth', ['auth-001']), { status: 'approved' })]);
    const resolved = buildDecisionNotification(ws);
    const prResolved = renderPrCheckPayload(resolved);
    assert.equal(prResolved.conclusion, 'success');
    assert.equal(prResolved.blockingCount, 0);
    assert.equal(prResolved.nonBlockingCount, 0);
    assert.match(prResolved.markdown, /No pending QA decisions/);
    assert.match(prResolved.markdown, /_None_/);
    const chatResolved = renderChatPayload(resolved);
    assert.equal(chatResolved.severity, 'resolved');
    assert.match(chatResolved.text, /No pending decisions/);
    const trackerResolved = renderTrackerPayload(resolved);
    assert.match(trackerResolved.title, /resolved/i);
    assert.deepEqual(trackerResolved.ticketKeys, []);

    // Markdown-safe: pipes and HTML are escaped in the table; newlines and secrets do not leak.
    writeDecisions(ws, [
      decisionItem(
        'dec-x',
        'bug',
        draftPayload('bug-x', ['cart-001'], { observed_symptom: 'token=topsecret12345' }),
        { title: 'Bad | title <script> `x`\u202e' },
      ),
    ]);
    const dangerous = renderPrCheckPayload(buildDecisionNotification(ws));
    assert.ok(dangerous.markdown.includes('Bad \\| title &lt;script&gt;'));
    assert.doesNotMatch(dangerous.markdown, /<script>/);
    assert.doesNotMatch(dangerous.markdown, /topsecret12345/);
    assert.match(dangerous.markdown, /REDACTED/);
  } finally {
    cleanupWorkspace(ws);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- file connector and ledger

test('file connector writes json and md atomically and deliverPendingDecisions is idempotent', async () => {
  const { root, ws } = makeWorkspace('v2-decision-files-');
  try {
    assert.deepEqual([...DECISION_CHANNELS], ['pr-check', 'chat', 'tracker']);
    for (const invalid of ['', 'toString', '__proto__', 'email', 'PR-CHECK', null, undefined, 42]) {
      assert.throws(() => validateDecisionChannel(invalid));
    }
    assert.equal(validateDecisionChannel('pr-check'), 'pr-check');

    writeDecisions(ws, [decisionItem('dec-smoke', 'bug', draftPayload('bug-smoke', ['cart-001'], { ticket_key: 'SHOP-12' }))]);
    const notification = buildDecisionNotification(ws);

    const out = path.join(root, 'deliveries');
    const prCheck = createFileDeliveryConnector('pr-check', out);
    assert.equal(prCheck.channel, 'pr-check');
    const receipt = await prCheck.deliver(notification);
    assert.equal(receipt.channel, 'pr-check');
    assert.equal(receipt.status, 'delivered');
    assert.equal(receipt.target, path.resolve(out));
    assert.equal(receipt.contentHash, notification.contentHash);
    assert.deepEqual(receipt.itemIds, ['dec-smoke']);
    assert.match(receipt.deliveredAt, /^\d{4}-\d{2}-\d{2}T/);
    const prJson = JSON.parse(fs.readFileSync(path.join(out, 'pr-check.json'), 'utf8')) as { channel: string; conclusion: string };
    assert.equal(prJson.channel, 'pr-check');
    assert.equal(prJson.conclusion, 'action_required');
    assert.match(fs.readFileSync(path.join(out, 'pr-check.md'), 'utf8'), /\/qa decide <id> approve/);

    // Invalid channel names and unsafe output directories are rejected.
    for (const invalid of ['toString', '__proto__', '', 'chatroom']) {
      assert.throws(() => createFileDeliveryConnector(invalid as DecisionChannel, out));
    }
    const linkDir = path.join(root, 'link-dir');
    fs.symlinkSync(out, linkDir);
    assert.throws(() => createFileDeliveryConnector('chat', linkDir), /symlink|directory/i);

    // Existing symlinked target file is refused, never written through.
    const chatOut = path.join(root, 'chat-out');
    const chat = createFileDeliveryConnector('chat', chatOut);
    await chat.deliver(notification);
    const outside = path.join(root, 'outside.md');
    fs.rmSync(path.join(chatOut, 'chat.md'));
    fs.writeFileSync(outside, 'outside\n');
    fs.symlinkSync(outside, path.join(chatOut, 'chat.md'));
    await assert.rejects(() => chat.deliver(notification), /symlink|regular file/i);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'outside\n');
    fs.rmSync(path.join(chatOut, 'chat.md'));

    // Orchestration: default channels deliver, unchanged second call is skipped, force redelivers.
    const ledgerPath = decisionDeliveriesPath(ws);
    let fileName = 0;
    const makeSpy = (channel: DecisionChannel, count: string[]): DecisionConnector => {
      const inner = createFileDeliveryConnector(channel, path.join(root, `run-${fileName++}`));
      return {
        channel,
        async deliver(n) {
          count.push(channel);
          return inner.deliver(n);
        },
      };
    };
    const calls: string[] = [];
    const connectors = [
      makeSpy('pr-check', calls),
      makeSpy('chat', calls),
      makeSpy('tracker', calls),
    ];
    const first = await deliverPendingDecisions(ws, connectors);
    assert.equal(first.ledgerPath, ledgerPath);
    assert.equal(first.notification.contentHash, notification.contentHash);
    assert.deepEqual(first.results.map((result) => result.status), ['delivered', 'delivered', 'delivered']);
    assert.deepEqual(calls, ['pr-check', 'chat', 'tracker']);
    assert.equal(fs.existsSync(ledgerPath), true);
    const ledger1 = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as {
      version: number;
      deliveries: Array<{ channel: string; contentHash: string; target: string }>;
      inboundEvents: unknown[];
    };
    assert.equal(ledger1.version, 1);
    assert.equal(ledger1.deliveries.length, 3);
    assert.deepEqual(ledger1.deliveries.map((delivery) => delivery.channel), ['pr-check', 'chat', 'tracker']);
    assert.deepEqual(ledger1.inboundEvents, []);
    assert.equal(
      fs.readdirSync(controlDirFor(ws)).some((name) => name.startsWith('.decision-deliveries')),
      false,
      'no temporary ledger file left behind',
    );

    const second = await deliverPendingDecisions(ws, connectors);
    assert.deepEqual(second.results.map((result) => result.status), ['skipped-unchanged', 'skipped-unchanged', 'skipped-unchanged']);
    assert.deepEqual(calls, ['pr-check', 'chat', 'tracker'], 'skipped connectors are not invoked');
    const ledger2 = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as { deliveries: unknown[] };
    assert.equal(ledger2.deliveries.length, 3);

    // Changing the notification content delivers again without force.
    writeDecisions(ws, [
      decisionItem('dec-smoke', 'bug', draftPayload('bug-smoke', ['cart-001'], { ticket_key: 'SHOP-12' })),
      decisionItem('dec-auth', 'bug', draftPayload('bug-auth', ['auth-001'])),
    ]);
    const changed = await deliverPendingDecisions(ws, [makeSpy('pr-check', calls)]);
    assert.equal(changed.results[0].status, 'delivered');
    const ledger3 = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as { deliveries: unknown[] };
    assert.equal(ledger3.deliveries.length, 4);

    // force redelivers unchanged content.
    const forced = await deliverPendingDecisions(ws, [makeSpy('pr-check', calls)], { force: true });
    assert.equal(forced.results[0].status, 'delivered');
    const ledger4 = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as { deliveries: unknown[] };
    assert.equal(ledger4.deliveries.length, 5);

    // Corrupt ledger fails closed before invoking a connector.
    fs.writeFileSync(ledgerPath, '{ not json');
    const callsBefore = calls.length;
    await assert.rejects(() => deliverPendingDecisions(ws, [makeSpy('chat', calls)]), /ledger/i);
    assert.equal(calls.length, callsBefore);

    // Symlinked ledger fails closed.
    writeJson(path.join(root, 'outside-ledger.json'), { version: 1, deliveries: [], inboundEvents: [] });
    fs.rmSync(ledgerPath);
    fs.symlinkSync(path.join(root, 'outside-ledger.json'), ledgerPath);
    await assert.rejects(() => deliverPendingDecisions(ws, [makeSpy('chat', calls)]), /ledger/i);
    assert.equal(calls.length, callsBefore);
  } finally {
    cleanupWorkspace(ws);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- webhook connector

test('webhook connector accepts https and loopback http, rejects unsafe URLs, and never leaks headers', async () => {
  const { root, ws } = makeWorkspace('v2-decision-webhook-');
  try {
    writeDecisions(ws, [decisionItem('dec-smoke', 'bug', draftPayload('bug-smoke', ['cart-001']))]);
    const notification = buildDecisionNotification(ws);

    const validUrls = [
      'https://example.test/hooks/qa',
      'http://127.0.0.1:8080/hooks/qa',
      'http://localhost:3000/hooks/qa',
      'http://' + '[::1]:4100/hooks/qa',
    ];
    for (const url of validUrls) {
      assert.equal(validateWebhookUrl(url), url);
    }
    const invalidUrls: unknown[] = [
      '',
      'not a url',
      'ftp://example.test/hooks/qa',
      'http://example.test/hooks/qa',
      'http://localhost.example.test/hooks/qa',
      'http://' + '127.0.0.2:8080/hooks/qa',
      'https://' + 'user:pass@' + 'example.test/hooks/qa',
      'https://' + 'user@' + 'example.test/hooks/qa',
      'https://' + '@' + 'example.test/hooks/qa',
      'https://example.test/hooks/qa\n',
      'https://example.test/hooks/qa\x00',
      'https://example.test/hooks/qa with space',
      null,
      42,
    ];
    for (const invalid of invalidUrls) {
      assert.throws(() => validateWebhookUrl(invalid), /webhook url/i, JSON.stringify(invalid));
    }

    const requests: Array<{ url: string; init: RequestInit }> = [];
    let nextResponse: Response | (() => Promise<Response>) = new Response(null, { status: 204 });
    const transport = (async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      requests.push({ url: String(url), init: init ?? {} });
      if (typeof nextResponse === 'function') return nextResponse();
      return nextResponse;
    }) as unknown as typeof fetch;

    const connector = createWebhookDeliveryConnector('chat', {
      url: 'https://example.test/hooks/qa',
      headers: { authorization: 'Bearer super-secret-token', 'x-team': 'qa' },
      transport,
      timeoutMs: 1000,
    });
    assert.equal(connector.channel, 'chat');
    const receipt = await connector.deliver(notification);
    assert.equal(receipt.channel, 'chat');
    assert.equal(receipt.status, 'delivered');
    // The webhook URL's path can be its credential: the receipt keeps only the origin and a digest.
    assert.match(receipt.target, /^https:\/\/example\.test\/\[redacted:[a-f0-9]{12}\]$/);
    assert.equal(connector.target, receipt.target);
    assert.equal(receipt.contentHash, notification.contentHash);
    assert.deepEqual(receipt.itemIds, ['dec-smoke']);
    assert.doesNotMatch(JSON.stringify(receipt), /super-secret-token|authorization|hooks\/qa/i);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'https://example.test/hooks/qa');
    assert.equal(requests[0].init.method, 'POST');
    assert.equal((requests[0].init.headers as Record<string, string>)['authorization'], 'Bearer super-secret-token');
    assert.equal((requests[0].init.headers as Record<string, string>)['x-team'], 'qa');
    assert.equal((requests[0].init.headers as Record<string, string>)['content-type'], 'application/json');
    assert.ok(requests[0].init.signal instanceof AbortSignal);
    const body = JSON.parse(String(requests[0].init.body)) as { channel: string; severity: string };
    assert.equal(body.channel, 'chat');
    assert.equal(body.severity, 'blocking');

    // Transport error containing the secret token never leaks it.
    nextResponse = async () => {
      throw new Error('request failed with Bearer super-secret-token and super-secret-token');
    };
    await assert.rejects(
      () => connector.deliver(notification),
      (error: Error) => /webhook delivery failed for chat/.test(error.message)
        && !error.message.includes('super-secret-token')
        && !error.message.includes('authorization'),
    );

    // HTTP error includes status only, never header values.
    nextResponse = new Response('{"error":"secret"}', { status: 503 });
    await assert.rejects(
      () => connector.deliver(notification),
      (error: Error) => /HTTP 503/.test(error.message) && !error.message.includes('super-secret-token'),
    );

    // Timeout aborts and rejects even when the transport never settles.
    nextResponse = () => new Promise<Response>(() => {});
    const timedOut = createWebhookDeliveryConnector('tracker', {
      url: 'http://127.0.0.1:4321/hook',
      transport,
      headers: { 'x-api-key': 'key-secret-value' },
      timeoutMs: 25,
    });
    const started = Date.now();
    await assert.rejects(() => timedOut.deliver(notification), (error: Error) => /timed out/i.test(error.message) && !error.message.includes('key-secret-value'));
    assert.ok(Date.now() - started < 2000, 'timeout rejects promptly');

    // Invalid headers, timeout and channels are rejected at creation without leaking values.
    assert.throws(() => createWebhookDeliveryConnector('chat', { url: 'https://example.test/x', headers: { 'x-test': 'bad\nvalue' } }), /header/i);
    assert.throws(() => createWebhookDeliveryConnector('toString' as DecisionChannel, { url: 'https://example.test/x' }));
    assert.throws(() => createWebhookDeliveryConnector('chat', { url: 'https://example.test/x', timeoutMs: 0 }));
    assert.throws(() => createWebhookDeliveryConnector('chat', { url: 'http://example.test/x' }), /loopback|https/i);
  } finally {
    cleanupWorkspace(ws);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- inbound parsing

test('parseDecisionCommand parses commands and rejects malformed or unsafe input', () => {
  assert.deepEqual(parseDecisionCommand('/qa decide dec-bug-1 approve'), { itemId: 'dec-bug-1', status: 'approved' });
  assert.deepEqual(parseDecisionCommand('/qa decide dec-bug-1 approved'), { itemId: 'dec-bug-1', status: 'approved' });
  assert.deepEqual(parseDecisionCommand('/qa decide dec-bug-1 reject'), { itemId: 'dec-bug-1', status: 'rejected' });
  assert.deepEqual(parseDecisionCommand('  /qa decide dec-bug-1 REJECTED  not a bug  '), {
    itemId: 'dec-bug-1',
    status: 'rejected',
    rationale: 'not a bug',
  });
  assert.deepEqual(parseDecisionCommand('/QA DECIDE dec-bug-1 APPROVE looks fine'), {
    itemId: 'dec-bug-1',
    status: 'approved',
    rationale: 'looks fine',
  });
  assert.equal(parseDecisionCommand('just a normal comment'), null);
  assert.equal(parseDecisionCommand(''), null);
  assert.equal(parseDecisionCommand('   '), null);
  assert.equal(parseDecisionCommand('please relay: /qa decide later approve'), null, 'text not starting with /qa decide is ignored');

  for (const malformed of [
    '/qa decide',
    '/qa decide dec-bug-1',
    '/qa decide dec-bug-1 maybe',
    '/qa decide dec-bug-1 approve\n/qa decide dec-bug-2 reject',
    '/qa decide dec-bug-1 approve\n',
    '/qa decide dec-bug-1 approve\u0000',
    '/qa decide\u202edec-bug-1 approve',
    '/qa decide dec\u200bbug-1 approve',
    '/qa\u00a0decide dec-bug-1 approve',
  ]) {
    assert.throws(() => parseDecisionCommand(malformed), /\/qa decide|decision command/i, JSON.stringify(malformed));
  }
  assert.throws(() => parseDecisionCommand(42 as unknown as string), /string/i);
});

test('parseInboundDecisionEvent validates a plain structured event and rejects unsafe fields', () => {
  for (const source of DECISION_SOURCES) {
    const event = parseInboundDecisionEvent({
      source,
      itemId: ' dec-bug-1 ',
      status: 'approved',
      actor: ' alice ',
      rationale: ' looks good ',
      externalRef: ' ref-1 ',
      eventId: ' evt-1 ',
    });
    assert.deepEqual(event, {
      source,
      itemId: 'dec-bug-1',
      status: 'approved',
      actor: 'alice',
      rationale: 'looks good',
      externalRef: 'ref-1',
      eventId: 'evt-1',
    });
  }
  assert.deepEqual(parseInboundDecisionEvent({
    source: 'tracker', itemId: 'dec-1', status: 'rejected', actor: 'human:owner',
  }), {
    source: 'tracker', itemId: 'dec-1', status: 'rejected', actor: 'human:owner',
  });
  const edited = parseInboundDecisionEvent({
    source: 'chat', itemId: 'dec-1', status: 'edited', actor: 'bob', editedPayload: { groups: [] },
  });
  assert.deepEqual(edited.editedPayload, { groups: [] });
  // Approved with an editedPayload is structurally valid so repair proposals can reject the edit themselves.
  assert.deepEqual(
    parseInboundDecisionEvent({ source: 'pr', itemId: 'dec-repair-1', status: 'approved', actor: 'bob', editedPayload: { a: 1 } }).editedPayload,
    { a: 1 },
  );

  class NotPlain { source = 'pr'; itemId = 'x'; status = 'approved'; actor = 'bob'; }
  const nonPlain: unknown[] = [null, undefined, [], new Date(), new NotPlain(), 'string', 42];
  for (const raw of nonPlain) assert.throws(() => parseInboundDecisionEvent(raw), /plain object/i);
  for (const raw of [
    { source: 'toString', itemId: 'dec-1', status: 'approved', actor: 'bob' },
    { source: '__proto__', itemId: 'dec-1', status: 'approved', actor: 'bob' },
    { source: 'slack', itemId: 'dec-1', status: 'approved', actor: 'bob' },
    { source: 'pr', itemId: 'dec-1', status: 'pending', actor: 'bob' },
    { source: 'pr', itemId: 'dec-1', status: 'toString', actor: 'bob' },
    { source: 'pr', itemId: '', status: 'approved', actor: 'bob' },
    { source: 'pr', itemId: 'dec-1', status: 'approved', actor: '   ' },
    { source: 'pr', itemId: 'dec-1', status: 'approved', actor: 42 },
    { source: 'pr', itemId: 'dec-1', status: 'edited', actor: 'bob' },
    { source: 'pr', itemId: 'dec-1', status: 'approved', actor: 'bob', extra: true },
  ]) {
    assert.throws(() => parseInboundDecisionEvent(raw), JSON.stringify(raw));
  }
  for (const field of ['itemId', 'actor'] as const) {
    for (const unsafe of ['bad\nvalue', 'bad\x00value', 'bad\u202evalue', 'bad\u200bvalue', 'bad\u00a0value']) {
      assert.throws(
        () => parseInboundDecisionEvent({ source: 'pr', itemId: 'dec-1', status: 'approved', actor: 'bob', [field]: unsafe }),
        /control|invisible|non-ASCII/i,
        `${field}: ${JSON.stringify(unsafe)}`,
      );
    }
  }
  for (const field of ['externalRef', 'eventId'] as const) {
    for (const unsafe of ['', 'bad\nvalue', 'bad\u202evalue', 'bad\u200bvalue', 'bad\u00a0value']) {
      assert.throws(
        () => parseInboundDecisionEvent({ source: 'pr', itemId: 'dec-1', status: 'approved', actor: 'bob', [field]: unsafe }),
        JSON.stringify(unsafe),
      );
    }
  }
});

// ---------------------------------------------------------------- applyDecisionAndResume (no pipeline)

test('applyDecisionAndResume applies decisions idempotently, preserves provenance and gates resume', async () => {
  const { root, ws } = makeWorkspace('v2-decision-apply-');
  try {
    writeSmokeMetadata(ws);
    writeMeta(ws);
    writeState(ws, { hardGate: false });

    // Duplicate eventId is a no-op without mutating the inbox or calling the pipeline.
    writeDecisions(ws, [
      decisionItem('dec-smoke', 'bug', draftPayload('bug-smoke', ['cart-001'])),
      decisionItem('dec-auth', 'bug', draftPayload('bug-auth', ['auth-001'])),
    ]);
    let pipelineCalls = 0;
    const spyPipeline = async (): Promise<EngineOutcome> => {
      pipelineCalls += 1;
      return completedOutcome();
    };
    const first = await applyDecisionAndResume(ws, {
      source: 'pr', itemId: 'dec-smoke', status: 'approved', actor: 'alice', rationale: 'fixed', eventId: 'evt-1',
    });
    assert.equal(first.applied, true);
    assert.equal(first.duplicateEvent, false);
    assert.equal(first.resumed, false);
    assert.equal(first.item?.status, 'approved');
    assert.equal(first.item?.decided_by, 'pr:alice');
    assert.equal(first.item?.rationale, 'fixed');
    assert.equal(pipelineCalls, 0);

    const ledger = JSON.parse(fs.readFileSync(decisionDeliveriesPath(ws), 'utf8')) as {
      inboundEvents: Array<{ eventId?: string; source?: string; itemId?: string; status?: string }>;
    };
    assert.equal(ledger.inboundEvents.length, 1);
    assert.equal(ledger.inboundEvents[0].eventId, 'evt-1');
    assert.equal(ledger.inboundEvents[0].itemId, 'dec-smoke');
    assert.equal(ledger.inboundEvents[0].status, 'approved');

    const duplicate = await applyDecisionAndResume(
      ws,
      { source: 'pr', itemId: 'dec-smoke', status: 'approved', actor: 'alice', eventId: 'evt-1' },
      { resume: true, runPipeline: spyPipeline },
    );
    assert.equal(duplicate.applied, false);
    assert.equal(duplicate.duplicateEvent, true);
    assert.equal(duplicate.item, null);
    assert.equal(pipelineCalls, 0);
    assert.equal(readInbox(ws).items.filter((item) => item.id === 'dec-smoke')[0].status, 'approved');

    // Already-decided items are never silently overwritten.
    await assert.rejects(
      () => applyDecisionAndResume(ws, { source: 'chat', itemId: 'dec-smoke', status: 'rejected', actor: 'bob' }),
      /already decided/i,
    );
    assert.equal(readInbox(ws).items.filter((item) => item.id === 'dec-smoke')[0].status, 'approved');

    // Provenance formatting: existing prefixes are kept; non-cli sources get source:actor; cli stays as given.
    const provenance: Array<[InboundDecisionEvent['source'], string, string]> = [
      ['chat', 'human:owner', 'human:owner'],
      ['tracker', 'jane', 'tracker:jane'],
      ['pr', 'pr:ci', 'pr:ci'],
      ['cli', 'owner', 'owner'],
      ['cli', 'human:owner', 'human:owner'],
    ];
    for (const [source, actor, expected] of provenance) {
      const { ws: pws } = makeWorkspace();
      try {
        writeDecisions(pws, [decisionItem('dec-1', 'bug', draftPayload('bug-1', ['cart-001']))]);
        const result = await applyDecisionAndResume(pws, { source, itemId: 'dec-1', status: 'approved', actor });
        assert.equal(result.item?.decided_by, expected, `${source}:${actor}`);
      } finally {
        cleanupWorkspace(pws);
      }
    }

    // Edited non-repair decision updates the payload.
    const edited = await applyDecisionAndResume(ws, {
      source: 'chat', itemId: 'dec-auth', status: 'edited', actor: 'bob', editedPayload: { id: 'bug-auth', edited: true },
    });
    assert.equal(edited.item?.status, 'edited');
    assert.equal(edited.item?.decided_by, 'chat:bob');
    assert.deepEqual(edited.item?.payload, { id: 'bug-auth', edited: true });

    // Repair proposals cannot be edited (status edited or an editedPayload on approve/reject).
    const repairPayload = { patch_id: 'fix-1', case_id: 'cart-001', decision: 'waiting-for-owner' };
    writeDecisions(ws, [decisionItem('dec-repair-1', 'repair-proposal', repairPayload)]);
    await assert.rejects(
      () => applyDecisionAndResume(ws, { source: 'pr', itemId: 'dec-repair-1', status: 'edited', actor: 'bob', editedPayload: { patch_id: 'fix-1' } }),
      /cannot be edited/i,
    );
    await assert.rejects(
      () => applyDecisionAndResume(ws, { source: 'pr', itemId: 'dec-repair-1', status: 'approved', actor: 'bob', editedPayload: { patch_id: 'fix-1' } }),
      /cannot be edited/i,
    );
    assert.equal(readInbox(ws).items.find((item) => item.id === 'dec-repair-1')?.status, 'pending');

    // Repair rejection records the orchestrator decision and rejects the run record.
    writeJson(path.join(ws, 'work', 'cases', 'cart.json'), makeAreaCases('cart', 'PRD §1.1', [
      makeCase({ id: 'cart-001', area: 'cart', source: 'PRD §1.1', suite: 'smoke' }),
    ]));
    writeJson(path.join(ws, 'work', 'repair-proposals', 'cart.json'), {
      schema_version: 1,
      run_id: 'run-1',
      area: 'cart',
      patches: [{ ...repairPayload, kind: 'locator', edits: [], item_ids_before: ['cart-001.1.a'], item_ids_after: ['cart-001.1.a'], decision: 'waiting-for-owner' }],
    });
    const rejected = await applyDecisionAndResume(ws, { source: 'pr', itemId: 'dec-repair-1', status: 'rejected', actor: 'alice', rationale: 'no' });
    assert.equal(rejected.item?.status, 'rejected');
    assert.equal((rejected.item?.payload as { decision: string }).decision, 'rejected-by-owner');
    const proposals = JSON.parse(fs.readFileSync(path.join(ws, 'work', 'repair-proposals', 'cart.json'), 'utf8')) as RepairProposalsOutput;
    assert.equal(proposals.patches[0].decision, 'rejected-by-owner');

    // Corrupt or symlinked ledger fails closed before mutating the inbox.
    const { ws: lws } = makeWorkspace();
    try {
      writeDecisions(lws, [decisionItem('dec-1', 'bug', draftPayload('bug-1', ['cart-001']))]);
      fs.writeFileSync(decisionDeliveriesPath(lws), '{ broken');
      await assert.rejects(
        () => applyDecisionAndResume(lws, { source: 'pr', itemId: 'dec-1', status: 'approved', actor: 'alice', eventId: 'evt-x' }),
        /ledger/i,
      );
      assert.equal(readInbox(lws).items[0].status, 'pending');
      fs.rmSync(decisionDeliveriesPath(lws));
      const outside = path.join(path.dirname(lws), 'outside-ledger.json');
      writeJson(outside, { version: 1, deliveries: [], inboundEvents: [] });
      fs.symlinkSync(outside, decisionDeliveriesPath(lws));
      await assert.rejects(
        () => applyDecisionAndResume(lws, { source: 'pr', itemId: 'dec-1', status: 'approved', actor: 'alice', eventId: 'evt-x' }),
        /ledger/i,
      );
      assert.equal(readInbox(lws).items[0].status, 'pending');
    } finally {
      cleanupWorkspace(lws);
    }
  } finally {
    cleanupWorkspace(ws);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('applyDecisionAndResume gates resume on blocking policy, remaining blockers and rejected strategy', async () => {
  const { root, ws } = makeWorkspace('v2-decision-gating-');
  try {
    writeSmokeMetadata(ws);
    writeMeta(ws);
    writeState(ws, { hardGate: false });
    writeDecisions(ws, [
      decisionItem('dec-smoke', 'bug', draftPayload('bug-smoke', ['cart-001'])),
      decisionItem('dec-auth', 'bug', draftPayload('bug-auth', ['auth-001'])),
    ]);
    let calls = 0;
    const callsList: EngineOptions[] = [];
    const pipeline = async (opts: EngineOptions): Promise<EngineOutcome> => {
      calls += 1;
      callsList.push(opts);
      return completedOutcome();
    };

    // policy all: deciding one of two blockers does not resume.
    const first = await applyDecisionAndResume(
      ws,
      { source: 'pr', itemId: 'dec-smoke', status: 'approved', actor: 'alice' },
      { resume: true, policy: 'all', runPipeline: pipeline },
    );
    assert.equal(first.resumed, false);
    assert.equal(first.reason, 'blocking_decisions_remain');
    assert.equal(first.exitCode, EXIT_CODES.AWAITING_DECISION);
    assert.deepEqual(first.remainingBlockingDecisions, ['dec-auth']);
    assert.equal(calls, 0);

    // Deciding the last blocker resumes and resolves the exit code (green here).
    const second = await applyDecisionAndResume(
      ws,
      { source: 'pr', itemId: 'dec-auth', status: 'approved', actor: 'alice' },
      { resume: true, policy: 'all', runPipeline: pipeline, runOptions: { concurrency: 1 } as Omit<EngineOptions, 'workspaceDir'> },
    );
    assert.equal(second.resumed, true);
    assert.equal(second.duplicateEvent, false);
    assert.equal(second.applied, true);
    assert.deepEqual(second.remainingBlockingDecisions, []);
    assert.equal(second.outcome?.status, 'completed');
    assert.equal(second.exitResolution?.code, EXIT_CODES.GREEN);
    assert.equal(second.exitResolution?.reason, 'completed');
    assert.equal(calls, 1);
    assert.equal(callsList[0].workspaceDir, ws);
    assert.equal(callsList[0].concurrency, 1);
  } finally {
    cleanupWorkspace(ws);
    fs.rmSync(root, { recursive: true, force: true });
  }

  // smoke-only: deciding the smoke blocker resumes while a non-smoke finding remains pending.
  {
    const { root, ws } = makeWorkspace('v2-decision-smoke-');
    try {
      writeSmokeMetadata(ws);
      writeMeta(ws);
      writeState(ws, { hardGate: false });
      writeDecisions(ws, [
        decisionItem('dec-smoke', 'bug', draftPayload('bug-smoke', ['cart-001'])),
        decisionItem('dec-auth', 'bug', draftPayload('bug-auth', ['auth-001'])),
      ]);
      let calls = 0;
      const result = await applyDecisionAndResume(
        ws,
        { source: 'chat', itemId: 'dec-smoke', status: 'approved', actor: 'bob' },
        { resume: true, policy: 'smoke-only', runPipeline: async () => { calls += 1; return completedOutcome(); } },
      );
      assert.equal(result.resumed, true);
      assert.equal(calls, 1);
      assert.equal(result.exitResolution?.code, EXIT_CODES.GREEN);
      assert.equal(result.exitResolution?.reason, 'completed');
      const auth = readInbox(ws).items.find((item) => item.id === 'dec-auth');
      assert.equal(auth?.status, 'pending');
      assert.equal(auth?.decided_by, null);
    } finally {
      cleanupWorkspace(ws);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // release hard gate recorded in the execution summary (or passed as hardGate) enforces policy all.
  for (const mode of ['state-hard-gate', 'option-hard-gate'] as const) {
    const { root, ws } = makeWorkspace('v2-decision-hardgate-');
    try {
      writeSmokeMetadata(ws);
      writeMeta(ws);
      writeState(ws, { hardGate: mode === 'state-hard-gate' });
      writeDecisions(ws, [
        decisionItem('dec-smoke', 'bug', draftPayload('bug-smoke', ['cart-001'])),
        decisionItem('dec-auth', 'bug', draftPayload('bug-auth', ['auth-001'])),
      ]);
      let calls = 0;
      const result = await applyDecisionAndResume(
        ws,
        { source: 'chat', itemId: 'dec-smoke', status: 'approved', actor: 'bob' },
        {
          resume: true,
          policy: 'smoke-only',
          hardGate: mode === 'option-hard-gate',
          runPipeline: async () => { calls += 1; return completedOutcome(); },
        },
      );
      assert.equal(result.resumed, false, mode);
      assert.equal(result.reason, 'blocking_decisions_remain', mode);
      assert.equal(result.exitCode, EXIT_CODES.AWAITING_DECISION, mode);
      assert.deepEqual(result.remainingBlockingDecisions, ['dec-auth'], mode);
      assert.equal(calls, 0, mode);
    } finally {
      cleanupWorkspace(ws);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // Rejected strategy never resumes.
  {
    const { root, ws } = makeWorkspace('v2-decision-strategy-reject-');
    try {
      writeMeta(ws);
      writeJson(path.join(ws, 'work', 'strategy.json'), {
        groups: [{ id: 'sign-in', area: 'auth', title: 'Auth', inputs: ['PRD §1.1'], test_types: ['smoke'], why: 'core' }],
        excluded: [],
      });
      writeDecisions(ws, [decisionItem('dec-strategy', 'strategy', { groups: [] }, { stage: 'strategy' })]);
      let calls = 0;
      const result = await applyDecisionAndResume(
        ws,
        { source: 'pr', itemId: 'dec-strategy', status: 'rejected', actor: 'alice', rationale: 'revise' },
        { resume: true, runPipeline: async () => { calls += 1; return completedOutcome(); } },
      );
      assert.equal(result.applied, true);
      assert.equal(result.resumed, false);
      assert.equal(result.reason, 'strategy_rejected');
      assert.equal(result.exitCode, EXIT_CODES.AWAITING_DECISION);
      assert.equal(calls, 0);
      const item = readInbox(ws).items[0];
      assert.equal(item.status, 'rejected');
      assert.equal(item.decided_by, 'pr:alice');
    } finally {
      cleanupWorkspace(ws);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // Approving a strategy ignores stale findings from an earlier execution (stage: 'strategy').
  {
    const { root, ws } = makeWorkspace('v2-decision-strategy-approve-');
    try {
      writeSmokeMetadata(ws);
      writeMeta(ws);
      writeDecisions(ws, [
        decisionItem('dec-strategy', 'strategy', { groups: [] }, { stage: 'strategy' }),
        decisionItem('dec-stale', 'bug', draftPayload('bug-stale', ['cart-001'])),
      ]);
      let calls = 0;
      const result = await applyDecisionAndResume(
        ws,
        { source: 'pr', itemId: 'dec-strategy', status: 'approved', actor: 'alice' },
        { resume: true, runPipeline: async () => { calls += 1; return completedOutcome(); } },
      );
      assert.equal(result.resumed, true);
      assert.equal(calls, 1);
      assert.equal(result.exitResolution?.code, EXIT_CODES.GREEN);
    } finally {
      cleanupWorkspace(ws);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

// ---------------------------------------------------------------- real pipeline integration harness

type HarnessCase = { id: string; suite: 'smoke' | 'regression' };

type PipelineHarness = {
  root: string;
  ws: string;
  calls: JobRequest[];
  readonly suiteRuns: number;
  failing: Set<string>;
  options: (extra?: Partial<EngineOptions>) => EngineOptions;
  runOptions: (extra?: Partial<EngineOptions>) => Omit<EngineOptions, 'workspaceDir'>;
  countJob: (jobId: string) => number;
  countRole: (role: string) => number;
};

function activeTicketKeys(ws: string): string[] {
  const tracker = JSON.parse(fs.readFileSync(path.join(ws, 'inputs', 'tracker', 'all-tickets.json'), 'utf8')) as {
    tickets: Array<{ key: string; status: string; type: string }>;
  };
  return tracker.tickets
    .filter((t) => t.status !== 'done' && t.type !== 'chore' && t.type !== 'task')
    .map((t) => t.key);
}

function integrationSpecFor(testCase: TestCase): string {
  const items = testCase.steps.flatMap((step) => step.items ?? []);
  return [
    `// case: ${testCase.id}`,
    '// tickets: [none]',
    `// name: ${testCase.id}-web`,
    '// tags: [regression]',
    "import { test, expect } from '@playwright/test';",
    `test('${testCase.id}', async () => {`,
    "  const page = { getByTestId: (_id: string) => ({ click: async () => {} }) };",
    "  await page.getByTestId('pay-button').click();",
    ...items.map((item) => `  await expect(page.getByTestId('email-input'), '${item.id}').toBeVisible();`),
    '});',
    '',
  ].join('\n');
}

function makePipelineHarness(setup: {
  cases?: HarnessCase[];
  autoAcceptStrategy?: boolean;
  failing?: string[];
  triage?: 'drafts' | 'repair';
} = {}): PipelineHarness {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-decision-e2e-'));
  const ws = path.join(root, 'ws');
  initWorkspace('baseline-clean', ws);
  const active = activeTicketKeys(ws);
  const ticket = active[0];
  const excluded = active.slice(1).map((key) => ({ input: key, why: 'deferred in decision test' }));
  const caseDefs: HarnessCase[] = setup.cases ?? [
    { id: 'signin-001', suite: 'smoke' },
    { id: 'cart-001', suite: 'regression' },
  ];
  const cases: TestCase[] = caseDefs.map((entry) => ({
    id: entry.id,
    title: `${entry.id} works`,
    type: 'regression',
    suite: entry.suite,
    group: 'sign-in',
    tickets: ticket ? [ticket] : [],
    status: 'ready',
    covers_rules: ['R1'],
    can_fail_rationale: 'The screen can break.',
    steps: [{
      kind: 'check',
      action: 'pay on the cart screen',
      expected: 'payment is accepted',
      sources: ['PRD §1.1'],
      items: [{ id: `${entry.id}.1.a`, kind: 'expectation', text: 'payment accepted', source: 'PRD §1.1' }],
      ui_testids: ['email-input'],
    }],
  }));
  const failing = new Set(setup.failing ?? []);
  const triageMode = setup.triage ?? 'drafts';
  const calls: JobRequest[] = [];
  let suiteRuns = 0;
  const failureError = "locator.click: Timeout 5000ms exceeded.\nwaiting for getByTestId('pay-button')";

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
      const watchFile = path.join(ws, req.contextFiles[0]);
      const wd = fs.existsSync(watchFile)
        ? JSON.parse(fs.readFileSync(watchFile, 'utf8')) as {
            tickets?: Array<{ key: string }>;
            changedTickets?: Array<{ key: string }>;
          }
        : {};
      const items = new Map<string, { key: string }>();
      for (const entry of [...(wd.tickets ?? []), ...(wd.changedTickets ?? [])]) items.set(entry.key, entry);
      return ok({
        date: req.contextFiles[0].match(/(\d{4}-\d{2}-\d{2})/)?.[1] ?? '2026-03-16',
        tickets: [...items.values()].map((entry) => ({ key: entry.key, group: 'no-test-impact', summary: 'Seen', next_step: 'None' })),
        chat: [],
        quoted_instructions: [],
      });
    }
    if (req.role.id === 'strategist') {
      return ok({
        groups: [{
          id: 'sign-in',
          area: 'auth',
          title: 'Sign in and cart',
          inputs: ['PRD §1.1', ...(ticket ? [ticket] : [])],
          test_types: ['smoke', 'regression'],
          why: 'Core entry path',
        }],
        excluded,
      });
    }
    if (req.role.id === 'analyst') {
      return ok({
        area: 'auth',
        rules: [{ rule_id: 'R1', source: 'PRD §1.1', condition: 'valid sign-in', expected: 'signed in' }],
        cases,
        clarifications: [],
      });
    }
    if (req.role.id === 'testability-judge') {
      return ok({ decisions: [] });
    }
    if (req.role.id === 'automation-web') {
      const specs = cases.map((testCase) => {
        const rel = `e2e/web/${testCase.id}-auto.spec.ts`;
        fs.mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true });
        fs.writeFileSync(path.join(ws, rel), integrationSpecFor(testCase));
        return {
          case_id: testCase.id,
          spec_path: rel,
          state: 'verified',
          run_id: `run-${testCase.id}`,
          evidence: 'passed live',
          checked_rules: ['R1'],
        };
      });
      return ok({ kind: 'web', area: req.area, specs });
    }
    if (req.role.id === 'automation-api') {
      return ok({ kind: 'api', area: req.area, specs: [] });
    }
    if (req.role.id === 'triage-drafter') {
      const failingIds = req.contextFiles
        .filter((file) => /^work\/evidence\/[^/]+\.json$/.test(file))
        .map((file) => path.basename(file, '.json'))
        .filter((caseId) => failing.has(caseId));
      const findings = failingIds.map((caseId) => triageMode === 'repair'
        ? {
            case_id: caseId,
            class: 'selector' as const,
            confidence: 'settled' as const,
            evidence_refs: [`work/evidence/${caseId}.json`, `work/evidence/${caseId}.aria-snapshot.md`],
            env_check: 'payment=none',
            reason: 'the locator is not on the page',
            repair: {
              surface: 'web' as const,
              reason_code: 'locator-not-found' as const,
              failing_locator: "getByTestId('pay-button')",
              item_ids: [`${caseId}.1.a`],
              evidence: {
                error_context_ref: `work/evidence/${caseId}.json`,
                aria_snapshot_ref: `work/evidence/${caseId}.aria-snapshot.md`,
              },
            },
          }
        : {
            case_id: caseId,
            class: 'app' as const,
            confidence: 'settled' as const,
            evidence_refs: [`work/evidence/${caseId}.json`],
            env_check: 'payment=none',
            reason: 'app failure',
          });
      const drafts = triageMode === 'drafts'
        ? failingIds.map((caseId) => ({
            id: `bug-${caseId}`,
            kind: 'bug' as const,
            title: `Bug ${caseId}`,
            failing_cases: [caseId],
            violated_sources: [],
            expected_behavior: 'payment accepted',
            observed_symptom: `failed ${caseId}`,
            observed_quote: "waiting for getByTestId('pay-button')",
            evidence_refs: [`work/evidence/${caseId}.json`],
            body: 'draft body',
          }))
        : [];
      return ok({ findings, drafts } satisfies TriageOutput);
    }
    if (req.role.id === 'repair-proposer') {
      if (triageMode !== 'repair') return ok({ schema_version: 1, run_id: 'run-1', area: req.area, patches: [] });
      const packetDir = path.join(ws, 'work', 'repair-packets', req.area!);
      const packets = fs.existsSync(packetDir)
        ? fs.readdirSync(packetDir).sort().map((name) => JSON.parse(fs.readFileSync(path.join(packetDir, name), 'utf8')) as Record<string, unknown>)
        : [];
      const patches = packets.map((packet) => {
        const caseId = String(packet.case_id);
        const lines = String(packet.numbered_spec).split('\n');
        const index = lines.findIndex((line) => line.includes("getByTestId('pay-button').click()"));
        assert.notEqual(index, -1, 'repair packet contains the failing locator line');
        const before = lines[index].replace(/^\d+: /, '');
        assert.notEqual(before, lines[index], 'packet numbered_spec lines are numbered');
        return {
          patch_id: `fix-${caseId}`,
          case_id: caseId,
          spec_file: String(packet.spec_file),
          triage_ref: caseId,
          kind: 'locator' as const,
          provenance: { type: 'test-defect' as const },
          edits: [{ line_start: index + 1, line_end: index + 1, before, after: before.replace("'pay-button'", "'email-input'") }],
          item_ids_before: [`${caseId}.1.a`],
          item_ids_after: [`${caseId}.1.a`],
          rationale: 'use the fixed locator',
        };
      });
      return ok({ schema_version: 1, run_id: 'run-1', area: req.area, patches } satisfies RepairProposalsOutput);
    }
    if (req.role.id === 'auditor') {
      return ok({
        auditor_model: req.model,
        verdict: 'agree',
        checks_performed: { cases_checked: 1, specs_checked: 1, findings_checked: 1 },
        disagreements: [],
        summary: 'clean',
      });
    }
    throw new Error(`unexpected role in decision integration test: ${req.role.id}`);
  });
  const adapters: AdapterRegistry = { opencode: fake, fake };
  const baseOptions = (extra: Partial<EngineOptions> = {}): EngineOptions => ({
    workspaceDir: ws,
    adapters,
    concurrency: 2,
    autoAcceptStrategy: setup.autoAcceptStrategy === true,
    flagsProvider: () => ({ 'WEB-flag': false }),
    suiteExecutor: async () => {
      suiteRuns += 1;
      return cases.map((testCase) => (failing.has(testCase.id)
        ? {
            caseId: testCase.id,
            ok: false,
            error: failureError,
            failureClass: 'selector' as const,
            ariaSnapshot: '- button "Pay"',
          }
        : { caseId: testCase.id, ok: true }));
    },
    repairTrialRunner: async () => ({ ok: true }),
    repairKillGuard: async () => true,
    ...extra,
  });
  return {
    root,
    ws,
    calls,
    get suiteRuns() { return suiteRuns; },
    failing,
    options: (extra = {}) => baseOptions(extra),
    runOptions: (extra = {}) => {
      const { workspaceDir: _workspaceDir, ...rest } = baseOptions(extra);
      return rest;
    },
    countJob: (jobId) => calls.filter((call) => call.jobId === jobId).length,
    countRole: (role) => calls.filter((call) => call.role.id === role).length,
  };
}

// ---------------------------------------------------------------- real pipeline integration tests

test('real pipeline: approving a pending strategy resumes and completes; rejecting it does not resume', async () => {
  const approveHarness = makePipelineHarness({ autoAcceptStrategy: false });
  try {
    const first = await runPipeline(approveHarness.options());
    assert.equal(first.status, 'awaiting_decision');
    assert.equal(first.stage, 'awaiting_strategy_decision');
    const inbox = readInbox(approveHarness.ws);
    assert.equal(inbox.items.find((item) => item.id === 'dec-strategy')?.status, 'pending');

    const result = await applyDecisionAndResume(
      approveHarness.ws,
      { source: 'pr', itemId: 'dec-strategy', status: 'approved', actor: 'alice', eventId: 'strategy-evt-1' },
      { resume: true, runOptions: approveHarness.runOptions() },
    );
    assert.equal(result.applied, true);
    assert.equal(result.resumed, true);
    assert.equal(result.outcome?.status, 'completed', result.outcome?.message);
    assert.equal(result.outcome?.stage, 'completed');
    assert.equal(result.exitResolution?.code, EXIT_CODES.GREEN);
    assert.deepEqual(result.remainingBlockingDecisions, []);
    assert.equal(approveHarness.suiteRuns, 1);
    const stored = readInbox(approveHarness.ws).items.find((item) => item.id === 'dec-strategy');
    assert.equal(stored?.status, 'approved');
    assert.equal(stored?.decided_by, 'pr:alice');
    const state = loadRunState(controlDirFor(approveHarness.ws));
    assert.equal(state.stage, 'completed');
    assert.equal(fs.existsSync(path.join(controlDirFor(approveHarness.ws), 'verify-stamp.json')), true);
  } finally {
    fs.rmSync(approveHarness.root, { recursive: true, force: true });
  }

  const rejectHarness = makePipelineHarness({ autoAcceptStrategy: false });
  try {
    const first = await runPipeline(rejectHarness.options());
    assert.equal(first.status, 'awaiting_decision');
    let calls = 0;
    const result = await applyDecisionAndResume(
      rejectHarness.ws,
      { source: 'chat', itemId: 'dec-strategy', status: 'rejected', actor: 'bob', rationale: 'not this plan' },
      {
        resume: true,
        runOptions: rejectHarness.runOptions(),
        runPipeline: async () => {
          calls += 1;
          return runPipeline(rejectHarness.options());
        },
      },
    );
    assert.equal(result.resumed, false);
    assert.equal(result.reason, 'strategy_rejected');
    assert.equal(result.exitCode, EXIT_CODES.AWAITING_DECISION);
    assert.equal(calls, 0);
    assert.equal(readInbox(rejectHarness.ws).items.find((item) => item.id === 'dec-strategy')?.status, 'rejected');
    assert.equal(loadRunState(controlDirFor(rejectHarness.ws)).stage, 'awaiting_strategy_decision');
  } finally {
    fs.rmSync(rejectHarness.root, { recursive: true, force: true });
  }
});

test('real pipeline: two blocking findings decisions resume only after the last blocker is decided', async () => {
  const harness = makePipelineHarness({
    autoAcceptStrategy: true,
    failing: ['signin-001', 'cart-001'],
    triage: 'drafts',
  });
  try {
    const first = await runPipeline(harness.options());
    assert.equal(first.status, 'awaiting_decision', first.message);
    assert.equal(first.stage, 'awaiting_findings_decision');
    const pending = readInbox(harness.ws).items.filter((item) => item.status === 'pending');
    assert.equal(pending.length, 2);
    const ids = pending.map((item) => item.id).sort();
    const [firstId, secondId] = ids;

    let resumeCalls = 0;
    const countingPipeline = async (opts: EngineOptions): Promise<EngineOutcome> => {
      resumeCalls += 1;
      return runPipeline(opts);
    };
    const firstDecision = await applyDecisionAndResume(
      harness.ws,
      { source: 'pr', itemId: firstId, status: 'approved', actor: 'alice', rationale: 'looks like a real bug', eventId: 'finding-evt-1' },
      { resume: true, policy: 'all', runOptions: harness.runOptions(), runPipeline: countingPipeline },
    );
    assert.equal(firstDecision.applied, true);
    assert.equal(firstDecision.resumed, false);
    assert.equal(firstDecision.reason, 'blocking_decisions_remain');
    assert.equal(firstDecision.exitCode, EXIT_CODES.AWAITING_DECISION);
    assert.deepEqual(firstDecision.remainingBlockingDecisions, [secondId]);
    assert.equal(resumeCalls, 0);
    const pendingAfterFirst = readInbox(harness.ws).items.filter((item) => item.status === 'pending');
    assert.deepEqual(pendingAfterFirst.map((item) => item.id), [secondId]);

    const secondDecision = await applyDecisionAndResume(
      harness.ws,
      { source: 'pr', itemId: secondId, status: 'approved', actor: 'alice', rationale: 'confirmed', eventId: 'finding-evt-2' },
      { resume: true, policy: 'all', runOptions: harness.runOptions(), runPipeline: countingPipeline },
    );
    assert.equal(secondDecision.applied, true);
    assert.equal(secondDecision.resumed, true);
    assert.equal(resumeCalls, 1);
    assert.deepEqual(secondDecision.remainingBlockingDecisions, []);
    assert.ok(secondDecision.outcome, 'pipeline ran');
    assert.equal(secondDecision.exitResolution?.code, EXIT_CODES.FAILURE, 'failing tests exit 1');
    assert.equal(secondDecision.exitResolution?.reason, 'failing_tests');

    // Duplicate eventId is idempotent: no inbox mutation and no pipeline rerun.
    const duplicate = await applyDecisionAndResume(
      harness.ws,
      { source: 'pr', itemId: secondId, status: 'approved', actor: 'alice', rationale: 'confirmed', eventId: 'finding-evt-2' },
      { resume: true, policy: 'all', runOptions: harness.runOptions(), runPipeline: countingPipeline },
    );
    assert.equal(duplicate.applied, false);
    assert.equal(duplicate.duplicateEvent, true);
    assert.equal(resumeCalls, 1);
    const ledger = JSON.parse(fs.readFileSync(decisionDeliveriesPath(harness.ws), 'utf8')) as {
      inboundEvents: Array<{ eventId?: string }>;
    };
    assert.deepEqual(ledger.inboundEvents.map((record) => record.eventId), ['finding-evt-1', 'finding-evt-2']);
  } finally {
    fs.rmSync(harness.root, { recursive: true, force: true });
  }
});

test('real pipeline: smoke-only resumes past a remaining non-smoke finding, but the release hard gate waits', async () => {
  const cases: HarnessCase[] = [
    { id: 'signin-001', suite: 'smoke' },
    { id: 'cart-001', suite: 'regression' },
  ];
  const make = (suite: 'regression' | 'release') =>
    makePipelineHarness({ cases, autoAcceptStrategy: true, failing: ['signin-001', 'cart-001'], triage: 'drafts' });

  const smokeHarness = make('regression');
  try {
    const first = await runPipeline(smokeHarness.options());
    assert.equal(first.status, 'awaiting_decision', first.message);
    const pending = readInbox(smokeHarness.ws).items.filter((item) => item.status === 'pending');
    assert.equal(pending.length, 2);
    const smokeItem = pending.find((item) => (item.payload as { failing_cases?: string[] }).failing_cases?.includes('signin-001'));
    const nonSmokeItem = pending.find((item) => (item.payload as { failing_cases?: string[] }).failing_cases?.includes('cart-001'));
    assert.ok(smokeItem && nonSmokeItem);

    let resumeCalls = 0;
    const result = await applyDecisionAndResume(
      smokeHarness.ws,
      { source: 'pr', itemId: smokeItem.id, status: 'approved', actor: 'alice' },
      {
        resume: true,
        policy: 'smoke-only',
        runOptions: smokeHarness.runOptions(),
        runPipeline: async (opts) => { resumeCalls += 1; return runPipeline(opts); },
      },
    );
    assert.equal(result.resumed, true);
    assert.equal(resumeCalls, 1);
    const remaining = readInbox(smokeHarness.ws).items.filter((item) => item.status === 'pending');
    assert.deepEqual(remaining.map((item) => item.id), [nonSmokeItem.id]);
    assert.equal(nonSmokeItem.status, 'pending');
  } finally {
    fs.rmSync(smokeHarness.root, { recursive: true, force: true });
  }

  const releaseHarness = make('release');
  try {
    const first = await runPipeline(releaseHarness.options({ suite: 'release' }));
    assert.equal(first.status, 'awaiting_decision', first.message);
    assert.equal(first.state.executionSummary?.hardGate, true);
    const pending = readInbox(releaseHarness.ws).items.filter((item) => item.status === 'pending');
    const smokeItem = pending.find((item) => (item.payload as { failing_cases?: string[] }).failing_cases?.includes('signin-001'));
    const nonSmokeItem = pending.find((item) => (item.payload as { failing_cases?: string[] }).failing_cases?.includes('cart-001'));
    assert.ok(smokeItem && nonSmokeItem);

    let resumeCalls = 0;
    const blocked = await applyDecisionAndResume(
      releaseHarness.ws,
      { source: 'pr', itemId: smokeItem.id, status: 'approved', actor: 'alice' },
      {
        resume: true,
        policy: 'smoke-only',
        runOptions: releaseHarness.runOptions({ suite: 'release' }),
        runPipeline: async (opts) => { resumeCalls += 1; return runPipeline(opts); },
      },
    );
    assert.equal(blocked.resumed, false);
    assert.equal(blocked.reason, 'blocking_decisions_remain');
    assert.equal(blocked.exitCode, EXIT_CODES.AWAITING_DECISION);
    assert.deepEqual(blocked.remainingBlockingDecisions, [nonSmokeItem.id]);
    assert.equal(resumeCalls, 0);

    // Deciding the remaining non-smoke blocker under the hard gate resumes.
    const resumed = await applyDecisionAndResume(
      releaseHarness.ws,
      { source: 'pr', itemId: nonSmokeItem.id, status: 'approved', actor: 'alice' },
      {
        resume: true,
        policy: 'smoke-only',
        runOptions: releaseHarness.runOptions({ suite: 'release' }),
        runPipeline: async (opts) => { resumeCalls += 1; return runPipeline(opts); },
      },
    );
    assert.equal(resumed.resumed, true);
    assert.equal(resumeCalls, 1);
    assert.ok(resumed.outcome);
  } finally {
    fs.rmSync(releaseHarness.root, { recursive: true, force: true });
  }
});

test('real pipeline: an approved repair proposal runs D3 verification, single-case rerun, reopen transition and resumes', async () => {
  const harness = makePipelineHarness({
    cases: [{ id: 'signin-001', suite: 'smoke' }],
    autoAcceptStrategy: true,
    failing: ['signin-001'],
    triage: 'repair',
  });
  try {
    const first = await runPipeline(harness.options());
    assert.equal(first.status, 'awaiting_decision', first.message);
    assert.equal(first.stage, 'awaiting_findings_decision');
    const specPath = path.join(harness.ws, 'e2e', 'web', 'signin-001-auto.spec.ts');
    const specBefore = fs.readFileSync(specPath, 'utf8');
    assert.ok(specBefore.includes("getByTestId('pay-button')"));
    const item = readInbox(harness.ws).items.find((entry) => entry.id === 'dec-repair-fix-signin-001');
    assert.equal(item?.kind, 'repair-proposal');
    assert.equal(item?.status, 'pending');
    const proposals = JSON.parse(fs.readFileSync(path.join(harness.ws, 'work', 'repair-proposals', 'auth.json'), 'utf8')) as RepairProposalsOutput;
    assert.equal(
      proposals.patches[0].decision,
      'waiting-for-owner',
      JSON.stringify(proposals.patches[0].rejection_reasons),
    );
    assert.match(proposals.patches[0].edits[0].before_sha256 ?? '', /^[a-f0-9]{64}$/);

    const suiteRunsBefore = harness.suiteRuns;
    const reranCases: string[] = [];
    const result = await applyDecisionAndResume(
      harness.ws,
      {
        source: 'tracker',
        itemId: 'dec-repair-fix-signin-001',
        status: 'approved',
        actor: 'alice',
        rationale: 'checked the locator',
        eventId: 'repair-evt-1',
      },
      {
        resume: true,
        policy: 'all',
        runOptions: harness.runOptions(),
        caseExecutor: async (_dir, caseId) => {
          reranCases.push(caseId);
          return { caseId, ok: true };
        },
      },
    );
    assert.equal(result.applied, true);
    assert.equal(result.resumed, true, `resume blocked: ${JSON.stringify(result)}`);
    assert.deepEqual(reranCases, ['signin-001']);
    assert.equal(harness.suiteRuns, suiteRunsBefore, 'no full suite rerun after an approved repair');
    const specAfter = fs.readFileSync(specPath, 'utf8');
    assert.ok(specAfter.includes("getByTestId('email-input').click()"));
    assert.equal((readInbox(harness.ws).items.find((entry) => entry.id === 'dec-repair-fix-signin-001')?.payload as { decision?: string }).decision, 'approved');
    assert.equal((JSON.parse(fs.readFileSync(path.join(harness.ws, 'work', 'repair-proposals', 'auth.json'), 'utf8')) as RepairProposalsOutput).patches[0].decision, 'approved');
    assert.equal(fs.existsSync(path.join(controlDirFor(harness.ws), 'verify-stamp.json')), true, 'verify ran again after re-triage');
    const state = loadRunState(controlDirFor(harness.ws));
    assert.equal(state.stage, 'completed');
    assert.equal(state.executionSummary?.caseOutcomes?.['signin-001'], 'passed');
    assert.ok(result.outcome);
    assert.equal(result.exitResolution?.code, EXIT_CODES.GREEN);
    assert.equal(result.item?.decided_by, 'tracker:alice');
  } finally {
    fs.rmSync(harness.root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- CLI wiring

test('CLI main: deliver-decisions, ingest-decision and decide --resume', async () => {
  const { root, ws } = makeWorkspace('v2-decision-cli-');
  try {
    writeMeta(ws);
    writeState(ws, { stage: 'awaiting_findings_decision' });
    writeSmokeMetadata(ws);
    writeDecisions(ws, [decisionItem('dec-smoke', 'bug', draftPayload('bug-smoke', ['cart-001'], { ticket_key: 'SHOP-12' }))]);

    // deliver-decisions defaults to pr-check under <controlDir>/deliveries.
    const delivered = await captureMain(['deliver-decisions', '--workspace', ws]);
    assert.equal(delivered.code, EXIT_CODES.GREEN, delivered.stderr);
    assert.match(delivered.stdout, /channel pr-check: delivered/);
    const defaultOut = path.join(controlDirFor(ws), 'deliveries');
    assert.equal(fs.existsSync(path.join(defaultOut, 'pr-check.json')), true);
    assert.equal(fs.existsSync(path.join(defaultOut, 'pr-check.md')), true);

    // Repeated --channel flags and --json output; second call is idempotent.
    const outDir = path.join(root, 'custom-out');
    const jsonDelivery = await captureMain([
      'deliver-decisions', '--workspace', ws, '--channel', 'chat', '--channel', 'tracker', '--out', outDir, '--force',
      '--suite', 'release', '--json',
    ]);
    assert.equal(jsonDelivery.code, EXIT_CODES.GREEN, jsonDelivery.stderr);
    const parsed = JSON.parse(jsonDelivery.stdout) as {
      notification: DecisionNotification;
      results: Array<{ channel: string; status: string }>;
    };
    assert.equal(parsed.notification.hardGate, true);
    assert.equal(parsed.notification.policy, 'all');
    assert.deepEqual(parsed.results.map((entry) => [entry.channel, entry.status]), [['chat', 'delivered'], ['tracker', 'delivered']]);
    assert.equal(fs.existsSync(path.join(outDir, 'chat.json')), true);
    assert.equal(fs.existsSync(path.join(outDir, 'tracker.md')), true);

    const unchanged = await captureMain(['deliver-decisions', '--workspace', ws, '--channel', 'chat', '--out', outDir, '--suite', 'release']);
    assert.equal(unchanged.code, EXIT_CODES.GREEN);
    assert.match(unchanged.stdout, /channel chat: skipped-unchanged/);

    // Invalid flags/channel and corrupt inbox exit 3.
    const badChannel = await captureMain(['deliver-decisions', '--workspace', ws, '--channel', 'toString']);
    assert.equal(badChannel.code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.match(badChannel.stderr, /v2 error:/);
    const badFlagDelivery = await captureMain(['deliver-decisions', '--workspace', ws, '--not-a-flag']);
    assert.equal(badFlagDelivery.code, EXIT_CODES.INFRA_OR_PAUSED);
    const missingWorkspaceDelivery = await captureMain(['deliver-decisions']);
    assert.equal(missingWorkspaceDelivery.code, EXIT_CODES.INFRA_OR_PAUSED);

    // ingest-decision without --resume: comment + by + source.
    const ingestOut = path.join(root, 'ingest-out');
    const ingest = await captureMain([
      'ingest-decision', '--workspace', ws, '--source', 'chat', '--by', 'alice', '--comment',
      '/qa decide dec-smoke approved looks right', '--event-id', 'cli-evt-1', '--ref', 'chat-msg-7',
    ]);
    assert.equal(ingest.code, EXIT_CODES.GREEN, ingest.stderr);
    assert.match(ingest.stdout, /decided dec-smoke: approved by chat:alice/);
    const afterIngest = readInbox(ws).items.find((item) => item.id === 'dec-smoke');
    assert.equal(afterIngest?.status, 'approved');
    assert.equal(afterIngest?.decided_by, 'chat:alice');
    assert.equal(afterIngest?.rationale, 'looks right');
    assert.equal(fs.existsSync(ingestOut), false);

    // Duplicate event id is a no-op with exit 0.
    const duplicate = await captureMain([
      'ingest-decision', '--workspace', ws, '--source', 'chat', '--by', 'alice', '--comment',
      '/qa decide dec-smoke approved looks right', '--event-id', 'cli-evt-1',
    ]);
    assert.equal(duplicate.code, EXIT_CODES.GREEN, duplicate.stderr);
    assert.match(duplicate.stdout, /duplicate inbound decision event ignored/);

    // Structured --event file.
    writeDecisions(ws, [decisionItem('dec-auth', 'bug', draftPayload('bug-auth', ['auth-001']))]);
    const eventFile = path.join(root, 'event.json');
    writeJson(eventFile, { source: 'pr', itemId: 'dec-auth', status: 'rejected', actor: 'bob', rationale: 'by design', eventId: 'event-file-1' });
    const fromEvent = await captureMain(['ingest-decision', '--workspace', ws, '--event', eventFile]);
    assert.equal(fromEvent.code, EXIT_CODES.GREEN, fromEvent.stderr);
    assert.match(fromEvent.stdout, /decided dec-auth: rejected by pr:bob/);

    // Passing both or neither, or invalid event/comment input, exits 3.
    const both = await captureMain(['ingest-decision', '--workspace', ws, '--event', eventFile, '--comment', '/qa decide dec-x approve', '--by', 'alice', '--source', 'chat']);
    assert.equal(both.code, EXIT_CODES.INFRA_OR_PAUSED);
    const neither = await captureMain(['ingest-decision', '--workspace', ws]);
    assert.equal(neither.code, EXIT_CODES.INFRA_OR_PAUSED);
    const notACommand = await captureMain(['ingest-decision', '--workspace', ws, '--source', 'chat', '--by', 'alice', '--comment', 'hello']);
    assert.equal(notACommand.code, EXIT_CODES.INFRA_OR_PAUSED);
    const malformed = await captureMain(['ingest-decision', '--workspace', ws, '--source', 'chat', '--by', 'alice', '--comment', '/qa decide dec-x maybe']);
    assert.equal(malformed.code, EXIT_CODES.INFRA_OR_PAUSED);
    const badFlagIngest = await captureMain(['ingest-decision', '--workspace', ws, '--not-a-flag']);
    assert.equal(badFlagIngest.code, EXIT_CODES.INFRA_OR_PAUSED);
    const badEvent = path.join(root, 'bad-event.json');
    fs.writeFileSync(badEvent, '{"source":"toString","itemId":"dec-x","status":"approved","actor":"a"}');
    const invalidEvent = await captureMain(['ingest-decision', '--workspace', ws, '--event', badEvent]);
    assert.equal(invalidEvent.code, EXIT_CODES.INFRA_OR_PAUSED);

    // decide --resume delegates through applyDecisionAndResume and returns the exit-code contract.
    writeDecisions(ws, [
      decisionItem('dec-a', 'bug', draftPayload('bug-a', ['cart-001'])),
      decisionItem('dec-b', 'bug', draftPayload('bug-b', ['auth-001'])),
    ]);
    const calls: EngineOptions[] = [];
    const deps = fakeDeps(completedOutcome(), calls);
    const decideBlocked = await captureMain(
      ['decide', '--workspace', ws, '--id', 'dec-a', '--status', 'approved', '--resume'],
      deps,
    );
    assert.equal(decideBlocked.code, EXIT_CODES.AWAITING_DECISION, decideBlocked.stderr);
    assert.match(decideBlocked.stdout, /blocking pending decisions.*dec-b/);
    assert.equal(calls.length, 0);
    const decideResumed = await captureMain(
      ['decide', '--workspace', ws, '--id', 'dec-b', '--status', 'approved', '--resume', '--block-on-decision', 'all'],
      deps,
    );
    assert.equal(decideResumed.code, EXIT_CODES.GREEN, decideResumed.stderr);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].workspaceDir, ws);

    // Stacked findings: deciding the first smoke blocker under smoke-only resumes through the CLI.
    writeDecisions(ws, [
      decisionItem('dec-smoke-2', 'bug', draftPayload('bug-smoke', ['cart-001'])),
      decisionItem('dec-auth-2', 'bug', draftPayload('bug-auth', ['auth-001'])),
    ]);
    const smokeOnly = await captureMain(
      ['decide', '--workspace', ws, '--id', 'dec-smoke-2', '--status', 'approved', '--resume', '--block-on-decision', 'smoke-only'],
      fakeDeps(awaitingFindingsOutcome()),
    );
    assert.equal(smokeOnly.code, EXIT_CODES.GREEN, smokeOnly.stderr);
    assert.match(smokeOnly.stdout, /non-blocking pending decisions \(policy=smoke-only\): dec-auth-2/);

    // decide --resume against a rejected strategy returns 2 without running the pipeline.
    writeDecisions(ws, [decisionItem('dec-strategy', 'strategy', { groups: [] }, { stage: 'strategy' })]);
    const strategyRejected = await captureMain(
      ['decide', '--workspace', ws, '--id', 'dec-strategy', '--status', 'rejected', '--resume'],
      fakeDeps(completedOutcome()),
    );
    assert.equal(strategyRejected.code, EXIT_CODES.AWAITING_DECISION, strategyRejected.stderr);
    assert.match(strategyRejected.stdout, /exit code: 2 \(strategy_rejected\)/);

    // Invalid flags/invocation: decide --resume uses the exit-code contract (3); without --resume keeps 2.
    const invalidResumeFlag = await captureMain(['decide', '--workspace', ws, '--id', 'dec-x', '--status', 'approved', '--resume', '--block-on-decision', 'bogus']);
    assert.equal(invalidResumeFlag.code, EXIT_CODES.INFRA_OR_PAUSED);
    const missingResumeFlag = await captureMain(['decide', '--resume', '--workspace', ws]);
    assert.equal(missingResumeFlag.code, EXIT_CODES.INFRA_OR_PAUSED);
    const missingNoResume = await captureMain(['decide', '--workspace', ws]);
    assert.equal(missingNoResume.code, 2);

    // --help returns 0 for each new/extended command.
    for (const command of [
      ['deliver-decisions', '--help'],
      ['ingest-decision', '--help'],
      ['decide', '--help'],
    ]) {
      const help = await captureMain(command);
      assert.equal(help.code, 0, command.join(' '));
      assert.match(help.stderr, /usage: node v2\/cli\.ts/);
    }

    // Corrupt inbox exits 3 for both delivery and ingestion.
    fs.writeFileSync(path.join(controlDirFor(ws), 'decisions.json'), '{ broken');
    const corruptDelivery = await captureMain(['deliver-decisions', '--workspace', ws]);
    assert.equal(corruptDelivery.code, EXIT_CODES.INFRA_OR_PAUSED);
    const corruptIngest = await captureMain(['ingest-decision', '--workspace', ws, '--source', 'chat', '--by', 'alice', '--comment', '/qa decide dec-x approve']);
    assert.equal(corruptIngest.code, EXIT_CODES.INFRA_OR_PAUSED);
  } finally {
    cleanupWorkspace(ws);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CLI subprocesses: deliver-decisions, ingest-decision and decide --resume exit codes and flags', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-decision-subproc-'));
  const ws = path.join(root, 'ws');
  try {
    fs.mkdirSync(ws, { recursive: true });
    writeDecisions(ws, [decisionItem('dec-smoke', 'bug', draftPayload('bug-smoke', ['cart-001']))]);
    const runCli = (args: string[]) => spawnSync(process.execPath, ['v2/cli.ts', ...args], { cwd: ROOT, encoding: 'utf8' });

    const help = runCli(['deliver-decisions', '--help']);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stderr, /deliver-decisions --workspace/);

    const deliver = runCli(['deliver-decisions', '--workspace', ws, '--channel', 'pr-check', '--out', path.join(root, 'out')]);
    assert.equal(deliver.status, 0, deliver.stderr);
    assert.match(deliver.stdout, /channel pr-check: delivered/);
    assert.equal(fs.existsSync(path.join(root, 'out', 'pr-check.json')), true);

    const invalidDeliver = runCli(['deliver-decisions', '--workspace', ws, '--bogus']);
    assert.equal(invalidDeliver.status, EXIT_CODES.INFRA_OR_PAUSED);
    assert.match(invalidDeliver.stderr, /v2 error:/);

    const ingest = runCli([
      'ingest-decision', '--workspace', ws, '--source', 'cli', '--by', 'owner', '--comment',
      '/qa decide dec-smoke approve', '--event-id', 'subproc-evt-1',
    ]);
    assert.equal(ingest.status, 0, ingest.stderr);
    assert.match(ingest.stdout, /decided dec-smoke: approved by owner/);
    assert.equal(readInbox(ws).items[0].status, 'approved');

    const invalidIngest = runCli(['ingest-decision', '--workspace', ws]);
    assert.equal(invalidIngest.status, EXIT_CODES.INFRA_OR_PAUSED);

    // decide --resume that must wait for a remaining blocker does not run the pipeline.
    writeDecisions(ws, [
      decisionItem('dec-strategy', 'strategy', { groups: [] }, { stage: 'strategy' }),
      decisionItem('dec-other', 'bug', draftPayload('bug-other', ['cart-001'])),
    ]);
    // Rejecting the strategy returns 2 before any pipeline call.
    const rejected = runCli(['decide', '--workspace', ws, '--id', 'dec-strategy', '--status', 'rejected', '--resume']);
    assert.equal(rejected.status, EXIT_CODES.AWAITING_DECISION, rejected.stderr || rejected.stdout);
    assert.match(rejected.stdout, /exit code: 2 \(strategy_rejected\)/);

    const helpDecide = runCli(['decide', '--help']);
    assert.equal(helpDecide.status, 0);
    assert.match(helpDecide.stderr, /decide\s+--workspace/);

    const invalidDecideResume = runCli(['decide', '--resume', '--workspace', ws]);
    assert.equal(invalidDecideResume.status, EXIT_CODES.INFRA_OR_PAUSED);
    const invalidDecideUnknown = runCli(['decide', '--resume', '--workspace', ws, '--bogus']);
    assert.equal(invalidDecideUnknown.status, EXIT_CODES.INFRA_OR_PAUSED);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- Stage 1 review regressions

const VALID_STRATEGY = {
  groups: [{ id: 'sign-in', area: 'auth', title: 'Auth', inputs: ['PRD §1.1'], test_types: ['smoke'], why: 'core' }],
  excluded: [],
};

function writeCompletedState(ws: string, failingCases: string[] = []): void {
  writeJson(path.join(controlDirFor(ws), 'state.json'), {
    version: 2,
    stage: 'completed',
    jobs: {},
    updatedAt: '2026-12-16T00:00:00.000Z',
    executionSummary: {
      total: 3,
      passed: 3 - failingCases.length,
      failed: failingCases.length,
      failingCases,
      executionId: 'exec-1',
      specHash: 'spec-hash',
      flagsHash: 'flags-hash',
      ranAt: '2026-12-16T00:00:00.000Z',
    },
  });
}

test('review: a duplicate eventId with resume never mutates or resumes and reports the current run status', async () => {
  const { root, ws } = makeWorkspace('v2-decision-dup-resume-');
  try {
    writeSmokeMetadata(ws);
    writeMeta(ws);
    writeState(ws, { stage: 'awaiting_findings_decision' });
    writeDecisions(ws, [
      decisionItem('dec-smoke', 'bug', draftPayload('bug-smoke', ['cart-001'])),
      decisionItem('dec-auth', 'bug', draftPayload('bug-auth', ['auth-001'])),
    ]);
    let calls = 0;
    const pipeline = async (): Promise<EngineOutcome> => { calls += 1; return completedOutcome(); };
    await applyDecisionAndResume(ws, { source: 'pr', itemId: 'dec-smoke', status: 'approved', actor: 'alice', eventId: 'evt-dup' });
    const inboxBefore = fs.readFileSync(path.join(controlDirFor(ws), 'decisions.json'), 'utf8');
    const ledgerBefore = fs.readFileSync(decisionDeliveriesPath(ws), 'utf8');

    // A blocker remains: exit 2 with the remaining blocker, not a blind 0.
    const blocked = await applyDecisionAndResume(
      ws,
      { source: 'pr', itemId: 'dec-smoke', status: 'approved', actor: 'alice', eventId: 'evt-dup' },
      { resume: true, policy: 'all', runPipeline: pipeline },
    );
    assert.equal(blocked.duplicateEvent, true);
    assert.equal(blocked.applied, false);
    assert.equal(blocked.resumed, false);
    assert.equal(blocked.reason, 'blocking_decisions_remain');
    assert.equal(blocked.exitCode, EXIT_CODES.AWAITING_DECISION);
    assert.deepEqual(blocked.remainingBlockingDecisions, ['dec-auth']);
    assert.equal(calls, 0);
    assert.equal(fs.readFileSync(path.join(controlDirFor(ws), 'decisions.json'), 'utf8'), inboxBefore, 'inbox untouched');
    assert.equal(fs.readFileSync(decisionDeliveriesPath(ws), 'utf8'), ledgerBefore, 'ledger untouched');

    // Through the CLI the duplicate exits 2 as well and does not run the pipeline.
    const cliCalls: EngineOptions[] = [];
    const cliDuplicate = await captureMain([
      'ingest-decision', '--workspace', ws, '--source', 'pr', '--by', 'alice', '--comment', '/qa decide dec-smoke approve',
      '--event-id', 'evt-dup', '--resume',
    ], fakeDeps(completedOutcome(), cliCalls));
    assert.equal(cliDuplicate.code, EXIT_CODES.AWAITING_DECISION, cliDuplicate.stderr);
    assert.match(cliDuplicate.stdout, /duplicate inbound decision event ignored/);
    assert.equal(cliCalls.length, 0);

    // No blocker remains and the run waits at awaiting_findings_decision with failing tests:
    // the duplicate resolves the state it finds (exit 1), never a blind green.
    await applyDecisionAndResume(ws, { source: 'pr', itemId: 'dec-auth', status: 'approved', actor: 'alice' });
    const failing = await applyDecisionAndResume(
      ws,
      { source: 'pr', itemId: 'dec-smoke', status: 'approved', actor: 'alice', eventId: 'evt-dup' },
      { resume: true, policy: 'all', runPipeline: pipeline },
    );
    assert.equal(failing.duplicateEvent, true);
    assert.equal(failing.resumed, false);
    assert.equal(failing.exitResolution?.code, EXIT_CODES.FAILURE);
    assert.equal(failing.exitResolution?.reason, 'failing_tests');
    assert.equal(calls, 0);

    // A finished green run resolves to 0.
    writeCompletedState(ws);
    const green = await applyDecisionAndResume(
      ws,
      { source: 'pr', itemId: 'dec-smoke', status: 'approved', actor: 'alice', eventId: 'evt-dup' },
      { resume: true, runPipeline: pipeline },
    );
    assert.equal(green.exitResolution?.code, EXIT_CODES.GREEN);
    assert.equal(calls, 0);

    // A run that only a resume can settle (reopened by a repair) is exit 3, never resumed twice.
    writeState(ws, { stage: 'triage' });
    const reopened = await applyDecisionAndResume(
      ws,
      { source: 'pr', itemId: 'dec-smoke', status: 'approved', actor: 'alice', eventId: 'evt-dup' },
      { resume: true, runPipeline: pipeline },
    );
    assert.equal(reopened.reason, 'duplicate_event');
    assert.equal(reopened.exitCode, EXIT_CODES.INFRA_OR_PAUSED);
    assert.equal(reopened.exitResolution, undefined);
    assert.equal(calls, 0);
  } finally {
    cleanupWorkspace(ws);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('review: resume fails closed on unreadable metadata and on a corrupt run state before any mutation', async () => {
  const { root, ws } = makeWorkspace('v2-decision-unreadable-');
  try {
    writeSmokeMetadata(ws);
    writeMeta(ws);
    writeState(ws, { stage: 'awaiting_findings_decision' });
    writeDecisions(ws, [decisionItem('dec-auth', 'bug', draftPayload('bug-auth', ['auth-001']))]);
    let calls = 0;
    const pipeline = async (): Promise<EngineOutcome> => { calls += 1; return completedOutcome(); };

    // Corrupt run state with resume: refused before the inbox changes.
    const statePath = path.join(controlDirFor(ws), 'state.json');
    const goodState = fs.readFileSync(statePath, 'utf8');
    fs.writeFileSync(statePath, '{ broken');
    await assert.rejects(
      () => applyDecisionAndResume(ws, { source: 'pr', itemId: 'dec-auth', status: 'approved', actor: 'alice' }, { resume: true, runPipeline: pipeline }),
      /run state/i,
    );
    assert.equal(readInbox(ws).items[0].status, 'pending');
    fs.writeFileSync(statePath, goodState);

    // Unreadable metadata under policy all (a corrupt triage output) never resumes: exit 3.
    fs.writeFileSync(path.join(ws, 'work', 'triage.json'), '{ broken');
    const result = await applyDecisionAndResume(
      ws,
      { source: 'pr', itemId: 'dec-auth', status: 'approved', actor: 'alice' },
      { resume: true, policy: 'all', runPipeline: pipeline },
    );
    assert.equal(result.applied, true);
    assert.equal(result.resumed, false);
    assert.equal(result.reason, 'decision_state_unreadable');
    assert.equal(result.exitCode, EXIT_CODES.INFRA_OR_PAUSED);
    assert.equal(calls, 0);
  } finally {
    cleanupWorkspace(ws);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('review: an edited payload is validated before it replaces the inbox payload', async () => {
  const { root, ws } = makeWorkspace('v2-decision-edit-');
  try {
    writeMeta(ws);
    writeDecisions(ws, [
      decisionItem('dec-strategy', 'strategy', VALID_STRATEGY, { stage: 'strategy' }),
      decisionItem('dec-bug', 'bug', draftPayload('bug-1', ['cart-001'])),
    ]);
    const before = fs.readFileSync(path.join(controlDirFor(ws), 'decisions.json'), 'utf8');
    for (const editedPayload of [{ groups: [] }, { groups: 'x', excluded: [] }, [], 'text', 42, null]) {
      await assert.rejects(
        () => applyDecisionAndResume(ws, { source: 'cli', itemId: 'dec-strategy', status: 'edited', actor: 'owner', editedPayload }),
        /edited strategy is invalid|plain JSON object/i,
        JSON.stringify(editedPayload),
      );
    }
    // An editedPayload on approve or reject would be dropped silently: refused.
    await assert.rejects(
      () => applyDecisionAndResume(ws, { source: 'chat', itemId: 'dec-bug', status: 'approved', actor: 'bob', editedPayload: { id: 'x' } }),
      /only accepted with status edited/i,
    );
    assert.equal(fs.readFileSync(path.join(controlDirFor(ws), 'decisions.json'), 'utf8'), before, 'inbox untouched');
    assert.equal(fs.existsSync(decisionDeliveriesPath(ws)), false, 'nothing recorded');

    const edit = { ...VALID_STRATEGY, groups: [{ ...VALID_STRATEGY.groups[0], why: 'edited' }] };
    const accepted = await applyDecisionAndResume(ws, { source: 'cli', itemId: 'dec-strategy', status: 'edited', actor: 'owner', editedPayload: edit });
    assert.equal(accepted.item?.status, 'edited');
    assert.deepEqual(accepted.item?.payload, edit);
  } finally {
    cleanupWorkspace(ws);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('review: parseDecisionCommand ignores other /qa subcommands but reports disguised decide commands', () => {
  assert.equal(parseDecisionCommand('/qa retest cart-001'), null);
  assert.equal(parseDecisionCommand('/qa help'), null);
  assert.equal(parseDecisionCommand('/qa'), null);
  assert.equal(parseDecisionCommand('/qa decide-all approve'), null);
  assert.equal(parseDecisionCommand('/qadecide dec-1 approve'), null);
  for (const disguised of ['/qa​decide dec-1 approve', '/qa\tdecide dec-1 approve', '/qa decide dec-1 approve', '/qa decide dec-1 approve']) {
    assert.throws(() => parseDecisionCommand(disguised), /\/qa decide/i, JSON.stringify(disguised));
  }
});

test('review: notifications fail closed on inconsistent state, carry a rejected strategy and hash stably', () => {
  const { root, ws } = makeWorkspace('v2-decision-notify-review-');
  try {
    writeMeta(ws);
    writeSmokeMetadata(ws);
    writeState(ws, { stage: 'awaiting_strategy_decision' });

    // Awaiting a strategy decision without a strategy item is never "no pending decisions".
    writeDecisions(ws, []);
    assert.throws(() => buildDecisionNotification(ws), /awaits a strategy decision/i);

    // A rejected strategy holds the run: action required everywhere, even with nothing pending.
    writeDecisions(ws, [decisionItem('dec-strategy', 'strategy', VALID_STRATEGY, { stage: 'strategy', status: 'rejected' })]);
    const rejected = buildDecisionNotification(ws);
    assert.equal(rejected.strategyRejected, true);
    assert.deepEqual(rejected.rejectedStrategyIds, ['dec-strategy']);
    assert.equal(rejected.items.length, 0);
    const pr = renderPrCheckPayload(rejected);
    assert.equal(pr.conclusion, 'action_required');
    assert.equal(pr.title, 'QA strategy rejected');
    assert.match(pr.summary, /strategy was rejected \(dec-strategy\)/);
    assert.equal(renderChatPayload(rejected).severity, 'blocking');
    assert.match(renderChatPayload(rejected).text, /strategy was rejected/);
    assert.equal(renderTrackerPayload(rejected).title, 'QA strategy rejected');

    // The hash ignores how the workspace path is spelled but follows every payload change.
    writeState(ws, { stage: 'awaiting_findings_decision' });
    writeDecisions(ws, [decisionItem('dec-bug', 'bug', draftPayload('bug-1', ['cart-001']))]);
    const absolute = buildDecisionNotification(ws);
    const relative = buildDecisionNotification(path.relative(process.cwd(), ws));
    assert.equal(relative.contentHash, absolute.contentHash);
    assert.equal(relative.workspaceDir, path.resolve(ws));
    assert.match(absolute.items[0].payloadHash, /^[a-f0-9]{64}$/);
    writeDecisions(ws, [decisionItem('dec-bug', 'bug', draftPayload('bug-1', ['cart-001'], { evidence_refs: ['work/evidence/other.json'] }))]);
    const changed = buildDecisionNotification(ws);
    assert.equal(changed.items[0].summary, absolute.items[0].summary, 'the change is not in the rendered summary');
    assert.notEqual(changed.contentHash, absolute.contentHash, 'a changed payload is delivered again');

    // Untrusted titles cannot inject Markdown links/images or chat mass mentions.
    writeDecisions(ws, [decisionItem('dec-bug', 'bug', draftPayload('bug-1', ['cart-001']), {
      title: '[click](https://example.test/x) ![p](https://example.test/p.png) <!channel> <https://example.test|login> & co',
    })]);
    const hostile = buildDecisionNotification(ws);
    const markdown = renderPrCheckPayload(hostile).markdown;
    assert.ok(markdown.includes('\\[click\\](https://example.test/x)'));
    assert.doesNotMatch(markdown, /(^|[^\\])\[click\]/);
    assert.doesNotMatch(markdown, /!\[p\]/);
    assert.doesNotMatch(renderTrackerPayload(hostile).commentMarkdown, /(^|[^\\])\[click\]/);
    const chat = renderChatPayload(hostile);
    for (const text of [chat.text, ...chat.blocks.map((block) => block.text)]) {
      assert.doesNotMatch(text, /<!channel>|<https:/);
    }
    assert.match(chat.text, /&lt;!channel&gt;/);
    assert.match(chat.text, /&amp; co/);
  } finally {
    cleanupWorkspace(ws);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('review: the delivery ledger skips only an unchanged delivery to the same target', async () => {
  const { root, ws } = makeWorkspace('v2-decision-ledger-target-');
  try {
    writeMeta(ws);
    writeDecisions(ws, [decisionItem('dec-bug', 'bug', draftPayload('bug-1', ['cart-001']))]);
    const dirA = path.join(root, 'out-a');
    const dirB = path.join(root, 'out-b');
    const first = await deliverPendingDecisions(ws, [createFileDeliveryConnector('pr-check', dirA)]);
    assert.equal(first.results[0].status, 'delivered');
    const otherTarget = await deliverPendingDecisions(ws, [createFileDeliveryConnector('pr-check', dirB)]);
    assert.equal(otherTarget.results[0].status, 'delivered', 'a new output directory is not skipped');
    assert.equal(fs.existsSync(path.join(dirB, 'pr-check.json')), true);
    const sameTarget = await deliverPendingDecisions(ws, [createFileDeliveryConnector('pr-check', dirA)]);
    assert.equal(sameTarget.results[0].status, 'skipped-unchanged');

    // The ledger records the delivered notification's hash, whatever the connector echoes.
    const echo: DecisionConnector = {
      channel: 'chat',
      async deliver(n) {
        return { channel: 'chat', status: 'delivered', target: 'custom', contentHash: 'not-the-hash', deliveredAt: new Date().toISOString(), itemIds: [] };
      },
    };
    const echoed = await deliverPendingDecisions(ws, [echo]);
    assert.equal(echoed.results[0].status, 'delivered');
    const ledger = JSON.parse(fs.readFileSync(decisionDeliveriesPath(ws), 'utf8')) as { deliveries: Array<{ channel: string; contentHash: string }> };
    assert.equal(ledger.deliveries.at(-1)?.contentHash, echoed.notification.contentHash);
    assert.equal((await deliverPendingDecisions(ws, [echo])).results[0].status, 'skipped-unchanged');

    // A workspace without a control directory is refused before any connector runs.
    const { root: bareRoot, ws: bare } = makeWorkspace('v2-decision-bare-');
    try {
      await assert.rejects(() => deliverPendingDecisions(bare, [createFileDeliveryConnector('pr-check', path.join(bareRoot, 'out'))]), /no control directory/i);
      assert.equal(fs.existsSync(path.join(bareRoot, 'out')), false);
    } finally {
      fs.rmSync(bareRoot, { recursive: true, force: true });
    }
  } finally {
    cleanupWorkspace(ws);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('review: the webhook connector refuses redirects and never leaks a secret webhook URL', async () => {
  const { root, ws } = makeWorkspace('v2-decision-webhook-review-');
  try {
    writeMeta(ws);
    writeDecisions(ws, [decisionItem('dec-bug', 'bug', draftPayload('bug-1', ['cart-001']))]);
    const notification = buildDecisionNotification(ws);
    const secretUrl = 'https://example.test/services/T0SECRET/B0SECRET/tokenvalue123456?sig=querysecret987';
    const inits: RequestInit[] = [];
    let respond: () => Promise<Response> = async () => new Response(null, { status: 204 });
    const transport = (async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      inits.push(init ?? {});
      return respond();
    }) as unknown as typeof fetch;
    const connector = createWebhookDeliveryConnector('tracker', { url: secretUrl, transport, timeoutMs: 1000 });
    const receipt = await connector.deliver(notification);
    assert.equal(inits[0].redirect, 'error', 'redirects are refused, not followed');
    assert.match(receipt.target, /^https:\/\/example\.test\/\[redacted:[a-f0-9]{12}\]$/);
    assert.doesNotMatch(JSON.stringify(receipt), /SECRET|tokenvalue|querysecret/);
    const other = createWebhookDeliveryConnector('tracker', { url: 'https://example.test/services/other', transport });
    assert.notEqual(other.target, connector.target, 'two hooks on one host are told apart');

    // A transport that follows nothing but returns a redirect status is a failure.
    respond = async () => new Response(null, { status: 302, headers: { location: 'http://10.0.2.2/' } });
    await assert.rejects(() => connector.deliver(notification), /HTTP 302/);

    // A transport error echoing the URL never leaks its secret path or query.
    respond = async () => { throw new Error(`connect failed: ${secretUrl} (path /services/T0SECRET/B0SECRET/tokenvalue123456)`); };
    await assert.rejects(
      () => connector.deliver(notification),
      (error: Error) => /webhook delivery failed for tracker/.test(error.message) && !/SECRET|tokenvalue|querysecret/.test(error.message),
    );

    // Through the ledger the webhook receipt is stored redacted.
    respond = async () => new Response(null, { status: 200 });
    await deliverPendingDecisions(ws, [connector]);
    assert.doesNotMatch(fs.readFileSync(decisionDeliveriesPath(ws), 'utf8'), /SECRET|tokenvalue|querysecret/);
  } finally {
    cleanupWorkspace(ws);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('review: --event and --file inputs are bounded regular files and conflicting flags are refused', async () => {
  const { root, ws } = makeWorkspace('v2-decision-input-files-');
  try {
    writeMeta(ws);
    writeState(ws, { stage: 'awaiting_findings_decision' });
    writeDecisions(ws, [decisionItem('dec-bug', 'bug', draftPayload('bug-1', ['cart-001']))]);
    const event = { source: 'pr', itemId: 'dec-bug', status: 'approved', actor: 'bob', eventId: 'file-evt' };
    const realEvent = path.join(root, 'event.json');
    writeJson(realEvent, event);
    const before = fs.readFileSync(path.join(controlDirFor(ws), 'decisions.json'), 'utf8');
    const unchanged = (): void => assert.equal(fs.readFileSync(path.join(controlDirFor(ws), 'decisions.json'), 'utf8'), before);

    const linked = path.join(root, 'event-link.json');
    fs.symlinkSync(realEvent, linked);
    const viaLink = await captureMain(['ingest-decision', '--workspace', ws, '--event', linked]);
    assert.equal(viaLink.code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.match(viaLink.stderr, /symlink/);
    unchanged();

    const asDir = await captureMain(['ingest-decision', '--workspace', ws, '--event', root]);
    assert.equal(asDir.code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.match(asDir.stderr, /not a regular file/);

    const fifo = path.join(root, 'event.fifo');
    if (spawnSync('mkfifo', [fifo]).status === 0) {
      const viaFifo = await captureMain(['ingest-decision', '--workspace', ws, '--event', fifo]);
      assert.equal(viaFifo.code, EXIT_CODES.INFRA_OR_PAUSED, 'a FIFO is refused without blocking');
      assert.match(viaFifo.stderr, /not a regular file/);
    }

    const huge = path.join(root, 'huge.json');
    fs.writeFileSync(huge, JSON.stringify({ ...event, rationale: 'x'.repeat(1024 * 1024) }));
    const tooBig = await captureMain(['ingest-decision', '--workspace', ws, '--event', huge]);
    assert.equal(tooBig.code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.match(tooBig.stderr, /exceeds/);

    const corrupt = path.join(root, 'corrupt.json');
    fs.writeFileSync(corrupt, '{ "token": "secret-in-file-123" ');
    const notJson = await captureMain(['ingest-decision', '--workspace', ws, '--event', corrupt]);
    assert.equal(notJson.code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.match(notJson.stderr, /not valid JSON/);
    assert.doesNotMatch(notJson.stderr, /secret-in-file-123/);

    // Flags that --event would silently ignore are refused.
    const conflicting = await captureMain(['ingest-decision', '--workspace', ws, '--event', realEvent, '--by', 'mallory']);
    assert.equal(conflicting.code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.match(conflicting.stderr, /--event carries its own fields/);
    unchanged();

    // decide --resume --file follows the same rules.
    const editLink = path.join(root, 'edit-link.json');
    fs.symlinkSync(realEvent, editLink);
    const decideLink = await captureMain(
      ['decide', '--workspace', ws, '--id', 'dec-bug', '--status', 'edited', '--file', editLink, '--resume'],
      fakeDeps(completedOutcome()),
    );
    assert.equal(decideLink.code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.match(decideLink.stderr, /symlink/);
    unchanged();

    // The regular file still works.
    const ok = await captureMain(['ingest-decision', '--workspace', ws, '--event', realEvent]);
    assert.equal(ok.code, EXIT_CODES.GREEN, ok.stderr);
    assert.equal(readInbox(ws).items[0].status, 'approved');
  } finally {
    cleanupWorkspace(ws);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Stage 2 regression (MUST-FIX-1): edited strategy and edited finding survive --resume without clobbering or looping', async () => {
  const h = makePipelineHarness({
    autoAcceptStrategy: false,
    failing: ['signin-001'],
    triage: 'drafts',
  });
  try {
    // Run stops at strategy approval.
    const first = await runPipeline(h.options());
    assert.equal(first.status, 'awaiting_decision');
    assert.equal(first.stage, 'awaiting_strategy_decision');

    const inboxBefore = readInbox(h.ws);
    const stratItem = inboxBefore.items.find((it) => it.id === 'dec-strategy');
    assert.ok(stratItem);
    const origStrategy = stratItem.payload as { groups: Array<{ id: string; area: string; title: string; inputs: string[]; test_types: string[]; why: string }>; excluded: Array<{ input: string; why: string }> };
    const editedStrategy = {
      ...origStrategy,
      groups: origStrategy.groups.map((g) => ({ ...g, why: 'owner-edited rationale' })),
    };

    // Edit strategy and resume -> must keep owner-edited strategy payload and advance to findings.
    const stratResumed = await applyDecisionAndResume(
      h.ws,
      {
        source: 'pr',
        itemId: 'dec-strategy',
        status: 'edited',
        actor: 'alice',
        rationale: 'tightened rationale',
        editedPayload: editedStrategy,
        eventId: 'evt-edit-strat-1',
      },
      { resume: true, runOptions: h.runOptions() },
    );
    assert.equal(stratResumed.applied, true);
    assert.equal(stratResumed.resumed, true);
    assert.equal(stratResumed.outcome?.status, 'awaiting_decision');
    assert.equal(stratResumed.outcome?.stage, 'awaiting_findings_decision');

    const inboxAfterStrat = readInbox(h.ws);
    const keptStrat = inboxAfterStrat.items.find((it) => it.id === 'dec-strategy');
    assert.equal(keptStrat?.status, 'edited');
    assert.deepEqual(keptStrat?.payload, editedStrategy, 'edited strategy payload must not be overwritten by checkpoint reuse');

    // Now edit the pending findings bug draft and resume -> must stay edited (not reset to pending) and complete with exit 1 (failing test).
    const pendingFinding = inboxAfterStrat.items.find((it) => it.stage === 'findings' && it.status === 'pending');
    assert.ok(pendingFinding, 'expected a pending findings decision');
    const editedFindingPayload = {
      ...(pendingFinding.payload as Record<string, unknown>),
      title: 'Owner-edited bug title',
    };
    const findingResumed = await applyDecisionAndResume(
      h.ws,
      {
        source: 'pr',
        itemId: pendingFinding.id,
        status: 'edited',
        actor: 'alice',
        rationale: 'refined title',
        editedPayload: editedFindingPayload,
        eventId: 'evt-edit-finding-1',
      },
      { resume: true, runOptions: h.runOptions() },
    );
    assert.equal(findingResumed.applied, true);
    assert.equal(findingResumed.resumed, true);
    assert.equal(findingResumed.exitResolution?.code, EXIT_CODES.FAILURE, 'edited finding must not reset to pending (exit 2) on resume');
    assert.deepEqual(findingResumed.exitResolution?.blockingDecisions, []);

    const inboxFinal = readInbox(h.ws);
    const keptFinding = inboxFinal.items.find((it) => it.id === pendingFinding.id);
    assert.equal(keptFinding?.status, 'edited', 'edited finding must stay edited after Stage 9 upsertDecision');
    assert.deepEqual(keptFinding?.payload, editedFindingPayload, 'edited finding payload must survive Stage 9 upsertDecision');
  } finally {
    fs.rmSync(h.root, { recursive: true, force: true });
  }
});

test('Stage 2 regressions (MUST-FIX-2..4, SHOULD-FIX-1..5): idempotency conflicts, non-resume guards, __proto__ hash, symlink work, webhook headers, UTF-8/BOM, chat escaping', async () => {
  // 1. Conflicting duplicate eventId + duplicate --resume on pre-approved strategy and paused completed state.
  const { root, ws } = makeWorkspace('v2-decision-s2-');
  try {
    writeMeta(ws, 's2');
    writeJson(path.join(controlDirFor(ws), 'state.json'), {
      version: 2,
      stage: 'awaiting_strategy_decision',
      pausedReason: 'Strategy ready',
      jobs: {},
      updatedAt: '2026-12-16T00:00:00.000Z',
    });
    writeDecisions(ws, [decisionItem('dec-strategy', 'strategy', VALID_STRATEGY, { stage: 'strategy' })]);

    const first = await applyDecisionAndResume(
      ws,
      { source: 'pr', itemId: 'dec-strategy', status: 'approved', actor: 'alice', eventId: 'evt-dup-1' },
      { resume: false },
    );
    assert.equal(first.applied, true);

    // Conflicting itemId or status under the same eventId must fail closed.
    await assert.rejects(
      () => applyDecisionAndResume(ws, { source: 'pr', itemId: 'dec-other', status: 'approved', actor: 'alice', eventId: 'evt-dup-1' }),
      /conflicts with prior decision/,
    );
    await assert.rejects(
      () => applyDecisionAndResume(ws, { source: 'pr', itemId: 'dec-strategy', status: 'rejected', actor: 'alice', eventId: 'evt-dup-1' }),
      /conflicts with prior decision/,
    );

    // Replaying evt-dup-1 with --resume while stage is still awaiting_strategy_decision must exit 3 (duplicate_event), not false exit 2.
    const dupStrat = await applyDecisionAndResume(
      ws,
      { source: 'pr', itemId: 'dec-strategy', status: 'approved', actor: 'alice', eventId: 'evt-dup-1' },
      { resume: true },
    );
    assert.equal(dupStrat.duplicateEvent, true);
    assert.equal(dupStrat.exitResolution, undefined);
    assert.equal(dupStrat.reason, 'duplicate_event');
    assert.equal(dupStrat.exitCode, EXIT_CODES.INFRA_OR_PAUSED);

    // Paused completed state must also return exit 3 (not false exit 0) on duplicate --resume.
    writeJson(path.join(controlDirFor(ws), 'state.json'), {
      version: 2,
      stage: 'completed',
      pausedReason: 'run_usd_cap exceeded',
      jobs: {},
      updatedAt: '2026-12-16T00:00:00.000Z',
      executionSummary: {
        executionId: 'exec-1',
        total: 1,
        passed: 1,
        failed: 0,
        failingCases: [],
        specHash: 's',
        flagsHash: 'f',
        ranAt: '2026-12-16T00:00:00.000Z',
      },
    });
    const dupPaused = await applyDecisionAndResume(
      ws,
      { source: 'pr', itemId: 'dec-strategy', status: 'approved', actor: 'alice', eventId: 'evt-dup-1' },
      { resume: true },
    );
    assert.equal(dupPaused.duplicateEvent, true);
    assert.equal(dupPaused.exitResolution, undefined);
    assert.equal(dupPaused.reason, 'duplicate_event');
    assert.equal(dupPaused.exitCode, EXIT_CODES.INFRA_OR_PAUSED);

    // 2. Corrupt state.json fails BEFORE mutating inbox even without --resume (MUST-FIX-3).
    writeDecisions(ws, [decisionItem('dec-b', 'bug', draftPayload('bug-b', ['cart-001']))]);
    fs.writeFileSync(path.join(controlDirFor(ws), 'state.json'), '{not-json');
    await assert.rejects(
      () => applyDecisionAndResume(ws, { source: 'pr', itemId: 'dec-b', status: 'approved', actor: 'alice' }, { resume: false }),
      /corrupt or invalid/,
    );
    assert.equal(readInbox(ws).items.find((i) => i.id === 'dec-b')?.status, 'pending');
    writeState(ws, { stage: 'awaiting_findings_decision' });

    // 3. CLI decide / ingest-decision without --resume: reject resume-only flags, enforce edit validation & pending-only, never create inbox on missing ws (MUST-FIX-4).
    const bogusIngest = await captureMain([
      'ingest-decision', '--workspace', ws, '--source', 'pr', '--by', 'alice', '--comment', '/qa decide dec-b approve', '--suite', 'bogus',
    ]);
    assert.equal(bogusIngest.code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.match(bogusIngest.stderr, /resume-only flag/);

    await assert.rejects(
      () => captureMain(['decide', '--workspace', ws, '--id', 'dec-b', '--status', 'approved', '--block-on-decision', 'bogus']),
      /resume-only flag/,
    );
    await assert.rejects(
      () => captureMain(['decide', '--workspace', ws, '--id', 'dec-b', '--status', 'edited']),
      /--file is required/,
    );
    const badStratFile = path.join(root, 'bad-strat.json');
    fs.writeFileSync(badStratFile, JSON.stringify({ groups: [] }));
    writeDecisions(ws, [decisionItem('dec-strategy', 'strategy', VALID_STRATEGY, { stage: 'strategy' })]);
    await assert.rejects(
      () => captureMain(['decide', '--workspace', ws, '--id', 'dec-strategy', '--status', 'edited', '--file', badStratFile]),
      /edited strategy is invalid/,
    );
    await assert.rejects(
      () => captureMain(['decide', '--workspace', ws, '--id', 'dec-strategy', '--status', 'approved', '--file', badStratFile]),
      /--file is only accepted with --status edited/,
    );
    const missingWs = path.join(root, 'typo-ws');
    await assert.rejects(
      () => captureMain(['decide', '--workspace', missingWs, '--id', 'dec-strategy', '--status', 'approved']),
      /decision inbox is missing/,
    );
    assert.equal(fs.existsSync(path.join(controlDirFor(missingWs), 'decisions.json')), false, 'must not create decisions.json');

    // Approve once, then deciding again must fail closed instead of overwriting.
    const okDecide = await captureMain(['decide', '--workspace', ws, '--id', 'dec-strategy', '--status', 'approved']);
    assert.equal(okDecide.code, 0);
    await assert.rejects(
      () => captureMain(['decide', '--workspace', ws, '--id', 'dec-strategy', '--status', 'rejected']),
      /already decided/,
    );

    // 4. SHOULD-FIX-1: __proto__ keys are preserved in payloadHash/contentHash.
    const p1 = JSON.parse('{"__proto__":{"a":1}}');
    const p2 = JSON.parse('{"__proto__":{"a":2}}');
    writeDecisions(ws, [decisionItem('dec-proto', 'bug', p1)]);
    const n1 = buildDecisionNotification(ws);
    writeDecisions(ws, [decisionItem('dec-proto', 'bug', p2)]);
    const n2 = buildDecisionNotification(ws);
    assert.notEqual(n1.contentHash, n2.contentHash, 'distinct __proto__ payloads must produce distinct contentHash');

    // 5. SHOULD-FIX-2: symlinked work/ pointing to empty dir and symlinked workspaceDir report intact=false.
    const emptyTarget = path.join(root, 'empty-work');
    fs.mkdirSync(emptyTarget, { recursive: true });
    fs.rmSync(path.join(ws, 'work'), { recursive: true, force: true });
    fs.symlinkSync(emptyTarget, path.join(ws, 'work'));
    assert.equal(inspectPendingDecisions(ws, { policy: 'all' }).intact, false, 'symlinked work/ must mark intact=false');
    fs.unlinkSync(path.join(ws, 'work'));
    fs.mkdirSync(path.join(ws, 'work'), { recursive: true });
    const wsLink = path.join(root, 'ws-symlink');
    fs.symlinkSync(ws, wsLink);
    assert.equal(inspectPendingDecisions(wsLink, { policy: 'all' }).intact, false, 'symlinked workspaceDir must mark intact=false');

    // 6. SHOULD-FIX-3: webhook connector deduplicates case-variant Content-Type and rejects __proto__.
    let seenHeaders: Record<string, string> | undefined;
    const hook = createWebhookDeliveryConnector('chat', {
      url: 'https://hooks.example.test/services/secret-token',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      transport: async (_url, init) => {
        seenHeaders = init?.headers as Record<string, string>;
        return { ok: true, status: 200 } as Response;
      },
    });
    await hook.deliver(n2);
    assert.ok(seenHeaders);
    assert.equal(Object.keys(seenHeaders).filter((k) => k.toLowerCase() === 'content-type').length, 1);
    assert.equal(seenHeaders['Content-Type'], 'application/json; charset=utf-8');
    assert.throws(
      () => createWebhookDeliveryConnector('chat', { url: 'https://hooks.example.test/a', headers: JSON.parse('{"__proto__":"x"}') }),
      /header name is invalid/,
    );

    // 7. SHOULD-FIX-4: readDecisionInputFile rejects invalid UTF-8 and BOM-prefixed JSON.
    const badUtf8 = path.join(root, 'bad-utf8.json');
    fs.writeFileSync(badUtf8, Buffer.from([0x7b, 0xff, 0x7d]));
    assert.throws(() => readDecisionInputFile(badUtf8, '--event'), /not valid UTF-8/);
    const bomJson = path.join(root, 'bom.json');
    fs.writeFileSync(bomJson, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"a":1}')]));
    assert.throws(() => readDecisionInputFile(bomJson, '--event'), /not valid JSON/);

    // 8. SHOULD-FIX-5: renderChatPayload escapes & in runUrl and avoids Markdown backslashes for [WIP].
    const notif = buildDecisionNotification(ws, { prRef: '[WIP] feat/shop-1', runUrl: 'https://ci.example.test/run?a=1&b=2' });
    const chat = renderChatPayload(notif);
    assert.ok(chat.text.includes('https://ci.example.test/run?a=1&amp;b=2'), 'runUrl & must be escaped in chat text');
    assert.ok(chat.text.includes('[WIP] feat/shop-1'), 'chat text must not insert Markdown backslashes');
    assert.ok(!chat.text.includes('\\[WIP\\]'));
  } finally {
    cleanupWorkspace(ws);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
