import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initWorkspace, controlDirFor } from '../orchestrator/workspace.ts';
import { runPipeline } from '../orchestrator/engine.ts';
import { decideItem, loadInbox, renderInboxMarkdown } from '../inbox.ts';
import { FakeAdapter, EMPTY_USAGE, type AdapterRegistry, type JobRequest } from '../adapters/index.ts';

function tmpWorkspace(prefix: string): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), prefix)), 'ws');
}

function makeFakeRegistry(handler: (req: JobRequest) => ReturnType<FakeAdapter['run']> | Awaited<ReturnType<FakeAdapter['run']>>): {
  fake: FakeAdapter;
  registry: AdapterRegistry;
} {
  const fake = new FakeAdapter(handler);
  return {
    fake,
    registry: { opencode: fake, fake },
  };
}

// Builds a minimal valid strategy covering all active tickets from workspace tracker
function buildValidStrategyForWorkspace(ws: string) {
  const tracker = JSON.parse(fs.readFileSync(path.join(ws, 'inputs', 'tracker', 'all-tickets.json'), 'utf8')) as {
    tickets: Array<{ key: string; status: string; type: string; sprint?: string }>;
  };
  const activeKeys = tracker.tickets
    .filter((t) => t.status !== 'done' && t.type !== 'chore' && t.type !== 'task')
    .map((t) => t.key);

  const authTicket = activeKeys[0];
  const restExcluded = activeKeys.slice(1).map((k) => ({ input: k, why: 'deferred in synthetic test' }));
  return {
    groups: [
      {
        id: 'sign-in',
        area: 'auth',
        title: 'Sign in',
        inputs: ['PRD §1.1', 'API §1.1', ...(authTicket ? [authTicket] : [])],
        test_types: ['smoke', 'regression', 'api'],
        why: 'Core authentication entry path',
      },
      {
        id: 'cart-total',
        area: 'cart',
        title: 'Cart total',
        inputs: ['PRD §4.1', 'API §3.1'],
        test_types: ['regression', 'api'],
        why: 'Cart calculations',
      },
    ],
    excluded: restExcluded,
  };
}

function standardFakeHandler(ws: string, opts: { failStratOnce?: boolean; rateLimitCartOnce?: boolean; flagAudit?: boolean } = {}) {
  let stratCalls = 0;
  let cartCalls = 0;
  return (req: JobRequest) => {
    const base = { usage: { ...EMPTY_USAGE('fake'), costUsd: 0.01, turns: 1 }, toolTrace: [], denials: [], provider: req.provider, model: req.model };

    if (req.role.id === 'watcher') {
      const wd = JSON.parse(fs.readFileSync(path.join(ws, req.contextFiles[0]), 'utf8')) as {
        changedTickets?: Array<{ key: string }>;
      };
      return {
        status: 'ok' as const,
        parsed: {
          date: req.contextFiles[0].match(/(\d{4}-\d{2}-\d{2})/)?.[1] ?? '2026-03-09',
          tickets: (wd.changedTickets ?? []).map((t) => ({
            key: t.key,
            group: 'no-test-impact',
            summary: 'Seen',
            next_step: 'None',
          })),
          chat: [],
          quoted_instructions: [],
        },
        ...base,
      };
    }

    if (req.role.id === 'strategist') {
      stratCalls += 1;
      const valid = buildValidStrategyForWorkspace(ws);
      if (opts.failStratOnce && stratCalls === 1) {
        // Deliberately violate owner rule: smoke without regression
        valid.groups[0].test_types = ['smoke', 'api'];
      }
      return { status: 'ok' as const, parsed: valid, ...base };
    }

    if (req.role.id === 'analyst') {
      if (req.area === 'cart') {
        cartCalls += 1;
        if (opts.rateLimitCartOnce && cartCalls === 1) {
          return { status: 'rate_limited' as const, error: '5-hour usage limit reached', ...base };
        }
        return {
          status: 'ok' as const,
          parsed: {
            area: 'cart',
            rules: [
              { rule_id: 'R-CART-1', source: 'PRD §4.1', condition: 'add product to cart', expected: 'item appears in cart' },
              { rule_id: 'R-CART-2', source: 'API §3.1', condition: 'GET /cart', expected: '200 with lines' },
            ],
            cases: [
              {
                id: 'cart-001',
                title: 'Add item UI',
                type: 'regression',
                suite: 'regression',
                group: 'cart-total',
                tickets: [],
                status: 'ready',
                covers_rules: ['R-CART-1'],
                can_fail_rationale: 'Fails if item is not added',
                steps: [
                  {
                    kind: 'check',
                    action: 'add item',
                    expected: 'shown',
                    sources: ['PRD §4.1'],
                    items: [{ id: 'cart-001.1.a', kind: 'expectation', text: 'item shown in cart', source: 'PRD §4.1' }],
                    ui_testids: ['add-to-cart-button'],
                  },
                ],
              },
              {
                id: 'cart-002',
                title: 'GET /cart API',
                type: 'api',
                suite: 'regression',
                group: 'cart-total',
                tickets: [],
                status: 'ready',
                covers_rules: ['R-CART-2'],
                can_fail_rationale: 'Fails if cart API does not return 200',
                steps: [
                  {
                    kind: 'check',
                    action: 'GET /cart',
                    expected: '200',
                    sources: ['API §3.1'],
                    items: [{ id: 'cart-002.1.a', kind: 'expectation', text: 'returns HTTP 200', source: 'API §3.1' }],
                  },
                ],
              },
            ],
            clarifications: [],
          },
          ...base,
        };
      }
      // auth area
      return {
        status: 'ok' as const,
        parsed: {
          area: 'auth',
          rules: [
            { rule_id: 'R-AUTH-1', source: 'PRD §1.1', condition: 'sign in with code', expected: 'signed in' },
            { rule_id: 'R-AUTH-2', source: 'API §1.1', condition: 'POST /otp/request', expected: '200' },
          ],
          cases: [
            {
              id: 'signin-001',
              title: 'Sign in UI',
              type: 'smoke',
              suite: 'smoke',
              group: 'sign-in',
              tickets: [],
              status: 'ready',
              covers_rules: ['R-AUTH-1'],
              can_fail_rationale: 'Fails if sign-in fails',
              steps: [
                {
                  kind: 'check',
                  action: 'sign in',
                  expected: 'email shown',
                  sources: ['PRD §1.1'],
                  items: [{ id: 'signin-001.1.a', kind: 'expectation', text: 'signed-in email shown', source: 'PRD §1.1' }],
                  ui_testids: ['signed-in-email-text'],
                },
              ],
            },
            {
              id: 'signin-002',
              title: 'OTP request API',
              type: 'api',
              suite: 'regression',
              group: 'sign-in',
              tickets: [],
              status: 'ready',
              covers_rules: ['R-AUTH-2'],
              can_fail_rationale: 'Fails if OTP endpoint rejects valid email',
              steps: [
                {
                  kind: 'check',
                  action: 'POST /otp/request',
                  expected: '200',
                  sources: ['API §1.1'],
                  items: [{ id: 'signin-002.1.a', kind: 'expectation', text: 'returns HTTP 200', source: 'API §1.1' }],
                },
              ],
            },
          ],
          clarifications: [],
        },
        ...base,
      };
    }

    if (req.role.id === 'automation-api' || req.role.id === 'automation-web') {
      const kind = req.role.id === 'automation-api' ? 'api' : 'web';
      const areaCases = JSON.parse(fs.readFileSync(path.join(ws, 'work', 'cases', `${req.area}.json`), 'utf8')) as {
        cases: Array<{ id: string; type: string; covers_rules: string[]; steps: Array<{ items: Array<{ id: string }> }> }>;
      };
      const mine = areaCases.cases.filter((c) => (kind === 'api' ? c.type === 'api' : c.type !== 'api'));
      const specs = mine.map((c) => {
        const specRel = `e2e/web/${c.id}-auto.spec.ts`;
        const asserts = c.steps
          .flatMap((s) => s.items)
          .map((it) => `  expect(res.status, '${it.id}').toBe(200);`)
          .join('\n');
        fs.writeFileSync(
          path.join(ws, specRel),
          `// case: ${c.id}\n// tickets: [none]\n// name: auto\n// tags: [regression]\ntest('${c.id}', async () => {\n${asserts}\n});\n`,
        );
        return {
          case_id: c.id,
          spec_path: specRel,
          state: 'verified' as const,
          run_id: `run-${c.id}`,
          evidence: 'passed live',
          checked_rules: c.covers_rules,
        };
      });
      return { status: 'ok' as const, parsed: { kind, area: req.area!, specs }, ...base };
    }

    if (req.role.id === 'auditor') {
      const targetRef = req.area === 'cart' ? 'case:cart-001' : 'case:signin-001';
      const evidenceQuote = req.area === 'cart' ? 'Add item UI' : 'Sign in UI';
      return {
        status: 'ok' as const,
        parsed: opts.flagAudit
          ? {
              auditor_model: 'gemini-4-neon',
              verdict: 'flag',
              checks_performed: { cases_checked: 4, specs_checked: 4, findings_checked: 0 },
              disagreements: [
                {
                  id: 'A1',
                  severity: 'medium',
                  category: 'spec-fidelity',
                  target_ref: targetRef,
                  evidence_quote: evidenceQuote,
                  reason: 'Spec does not assert line quantity',
                  suggested_fix: 'Assert cart line quantity equals 1',
                },
              ],
              summary: 'One spec fidelity gap.',
            }
          : {
              auditor_model: 'gemini-4-neon',
              verdict: 'agree',
              checks_performed: { cases_checked: 4, specs_checked: 4, findings_checked: 0 },
              disagreements: [],
              summary: 'All checks verified.',
            },
        ...base,
      };
    }

    throw new Error(`unexpected role in test: ${req.role.id}`);
  };
}

test('clean pipeline pauses for strategy approval, skips testability & triage ($0), retries strategy gate failure, and completes', async () => {
  const ws = tmpWorkspace('v2-p3-clean-');
  const parent = path.dirname(ws);
  try {
    initWorkspace('baseline-clean', ws);
    const { fake, registry } = makeFakeRegistry(standardFakeHandler(ws, { failStratOnce: true }));

    // Pass 1: strategist fails gate on attempt 1, fixes on attempt 2, pauses at strategy inbox
    const first = await runPipeline({
      workspaceDir: ws,
      adapters: registry,
      concurrency: 2,
      autoAcceptStrategy: false,
      suiteExecutor: async () => [
        { caseId: 'signin-001', ok: true },
        { caseId: 'signin-002', ok: true },
        { caseId: 'cart-001', ok: true },
        { caseId: 'cart-002', ok: true },
      ],
    });
    assert.equal(first.status, 'awaiting_decision');
    assert.equal(first.stage, 'awaiting_strategy_decision');
    assert.equal(first.state.jobs['strategist'].attempts, 2, 'should retry once after mechanical gate rejection');

    // Human approves strategy in Decision Inbox
    const ctrl = controlDirFor(ws);
    decideItem(ctrl, 'dec-strategy', 'approved', 'human:owner', 'Looks good');
    assert.ok(renderInboxMarkdown(loadInbox(ctrl)).includes('approved'));

    // Pass 2: resumes after approval, runs sharded analyst + automation + execution + auditor
    const second = await runPipeline({
      workspaceDir: ws,
      adapters: registry,
      concurrency: 2,
      suiteExecutor: async () => [
        { caseId: 'signin-001', ok: true },
        { caseId: 'signin-002', ok: true },
        { caseId: 'cart-001', ok: true },
        { caseId: 'cart-002', ok: true },
      ],
    });
    assert.equal(second.status, 'completed');
    assert.equal(second.state.jobs['testability-judge'].status, 'skipped');
    assert.equal(second.state.jobs['triage-drafter'].status, 'skipped');
    assert.equal(second.state.jobs['auditor:auth'].status, 'done');
    assert.equal(second.state.jobs['auditor:cart'].status, 'done');
    assert.equal(fs.existsSync(path.join(ws, 'work', 'audit.json')), true);
    assert.ok(second.state.verifyStampPath && fs.existsSync(second.state.verifyStampPath));
    // Strategist was NOT called again on resume
    assert.equal(fake.calls.filter((c) => c.role.id === 'strategist').length, 2);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('rate limit checkpoints completed areas and resumes only the paused area', async () => {
  const ws = tmpWorkspace('v2-p3-resume-');
  const parent = path.dirname(ws);
  try {
    initWorkspace('baseline-clean', ws);
    const { fake, registry } = makeFakeRegistry(standardFakeHandler(ws, { rateLimitCartOnce: true }));

    const first = await runPipeline({
      workspaceDir: ws,
      adapters: registry,
      concurrency: 1,
      autoAcceptStrategy: true,
      suiteExecutor: async () => [
        { caseId: 'signin-001', ok: true },
        { caseId: 'signin-002', ok: true },
        { caseId: 'cart-001', ok: true },
        { caseId: 'cart-002', ok: true },
      ],
    });
    assert.equal(first.status, 'paused_rate_limit');
    assert.equal(first.state.jobs['analyst:auth'].status, 'done');
    assert.equal(first.state.jobs['analyst:cart'].status, 'paused_rate_limit');

    const authCallsBefore = fake.calls.filter((c) => c.jobId === 'analyst:auth').length;
    assert.equal(authCallsBefore, 1);

    // Resume: auth is NOT re-run; cart finishes and pipeline completes
    const second = await runPipeline({
      workspaceDir: ws,
      adapters: registry,
      concurrency: 2,
      autoAcceptStrategy: true,
      suiteExecutor: async () => [
        { caseId: 'signin-001', ok: true },
        { caseId: 'signin-002', ok: true },
        { caseId: 'cart-001', ok: true },
        { caseId: 'cart-002', ok: true },
      ],
    });
    assert.equal(second.status, 'completed');
    assert.equal(fake.calls.filter((c) => c.jobId === 'analyst:auth').length, 1, 'completed area must not be re-run');
    assert.equal(second.state.jobs['analyst:cart'].status, 'done');
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('auditor runs natively via OpenCode adapter and populates Decision Inbox with audit-flag', async () => {
  const ws = tmpWorkspace('v2-p3-audit-flag-');
  const parent = path.dirname(ws);
  try {
    initWorkspace('baseline-clean', ws);
    const { fake, registry } = makeFakeRegistry(standardFakeHandler(ws, { flagAudit: true }));

    const suite = async () => [
      { caseId: 'signin-001', ok: true },
      { caseId: 'signin-002', ok: true },
      { caseId: 'cart-001', ok: true },
      { caseId: 'cart-002', ok: true },
    ];

    const out = await runPipeline({ workspaceDir: ws, adapters: registry, autoAcceptStrategy: true, suiteExecutor: suite });
    assert.equal(out.status, 'awaiting_decision');
    assert.equal(out.stage, 'awaiting_findings_decision');
    const auditorCalls = fake.calls.filter((c) => c.role.id === 'auditor');
    assert.equal(auditorCalls.length, 2, 'auditor must run once per area shard');
    assert.deepEqual(
      auditorCalls.map((c) => c.area).sort(),
      ['auth', 'cart'],
    );
    assert.equal(auditorCalls[0].provider, 'opencode');
    assert.equal(auditorCalls[0].timeoutMs, 900_000);
    // Merged audit.json deduplicates colliding disagreement IDs ("A1" -> "A1" and "cart-A1")
    const mergedAudit = JSON.parse(fs.readFileSync(path.join(ws, 'work', 'audit.json'), 'utf8'));
    assert.equal(mergedAudit.verdict, 'flag');
    assert.equal(mergedAudit.disagreements.length, 2);
    assert.equal(new Set(mergedAudit.disagreements.map((d: { id: string }) => d.id)).size, 2);
    const ctrl = controlDirFor(ws);
    const inbox = loadInbox(ctrl);
    assert.ok(inbox.items.some((i) => i.kind === 'audit-flag' && i.status === 'pending'));
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
