import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initWorkspace, controlDirFor, type StatementEntry } from '../orchestrator/workspace.ts';
import {
  checkWatchGate,
  checkStrategyGate,
  checkAreaCasesGate,
  collectMissingTestIds,
  checkAutomationAreaGate,
  checkTriageGate,
  runVerifyGate,
} from '../orchestrator/gates.ts';
import { buildEvidencePackets } from '../orchestrator/runner.ts';
import type { StrategyGroup, TestCase } from '../schemas.ts';

function tmpWorkspace(prefix: string): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), prefix)), 'ws');
}

test('initWorkspace creates clean isolated workspace with zero scenario hints or defect-catalog', () => {
  const ws = tmpWorkspace('v2-p2-init-');
  const parent = path.dirname(ws);
  try {
    const meta = initWorkspace('payment-outage', ws);
    assert.equal(meta.scenario, 'payment-outage');

    // Control metadata lives OUTSIDE the agent workspace
    assert.equal(fs.existsSync(path.join(controlDirFor(ws), 'meta.json')), true);
    assert.equal(fs.existsSync(path.join(ws, '.arena')), false);
    assert.equal(fs.existsSync(path.join(ws, '.workspace.json')), false);
    assert.equal(fs.existsSync(path.join(ws, 'inputs', 'defect-catalog.md')), false);

    // sources.json holds only path + sha256 (no scenario name, no origin)
    const manifest = JSON.parse(fs.readFileSync(path.join(ws, 'inputs', 'sources.json'), 'utf8')) as {
      files: Array<Record<string, unknown>>;
    };
    assert.deepEqual(Object.keys(manifest), ['files']);
    for (const f of manifest.files) assert.deepEqual(Object.keys(f).sort(), ['path', 'sha256']);

    // Mandatory env-capabilities.json and statement-inventory.json exist
    const envCap = JSON.parse(fs.readFileSync(path.join(ws, 'inputs', 'env-capabilities.json'), 'utf8'));
    assert.equal(envCap.version, 2);
    const inv = JSON.parse(fs.readFileSync(path.join(ws, 'inputs', 'statement-inventory.json'), 'utf8')) as {
      statements: StatementEntry[];
    };
    assert.ok(inv.statements.length > 50, 'should extract statement inventory');

    // Verify-gate passes on untouched tracker, fails when tampered
    assert.equal(runVerifyGate(meta).ok, true);
    const trackerFile = path.join(ws, 'inputs', 'tracker', 'all-tickets.json');
    fs.appendFileSync(trackerFile, '\n// tampered\n');
    const tampered = runVerifyGate(meta);
    assert.equal(tampered.ok, false);
    assert.ok(tampered.errors.some((e) => e.includes('modified by an agent')));
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('initWorkspace refuses a path inside the repository', () => {
  assert.throws(() => initWorkspace('baseline-clean', path.join(process.cwd(), 'tmp-bad-ws')), /outside the repository/);
});

test('deterministic gates enforce strategy rules, area coverage, missing testids, loosened thresholds, and evidence refs', () => {
  const inventory: StatementEntry[] = [
    { id: 'PRD §1.1', file: 'docs/prd.md', text: 'Sign in with code' },
    { id: 'API §1.1', file: 'docs/api-spec.md', text: 'POST /otp/request returns 200' },
    { id: 'API §6.1', file: 'docs/api-spec.md', text: 'GET /orders/:id returns 404 for other customer' },
    { id: 'TM-101 AC1', file: 'tracker/all-tickets.json', text: 'Customer can sign in' },
  ];
  const tickets = [{ key: 'TM-101', type: 'story', status: 'ready for test', sprint: 'S12' }];

  // Watch gate catches missing ticket
  assert.equal(
    checkWatchGate(
      { date: '2026-03-09', tickets: [], chat: [], quoted_instructions: [] },
      { changedTickets: [{ key: 'TM-101' }], suspects: [] },
    ).ok,
    false,
  );

  // Strategy gate enforces smoke => regression AND API § => api
  const badStrat = checkStrategyGate(
    {
      groups: [
        { id: 'sign-in', area: 'auth', title: 'Sign in', inputs: ['PRD §1.1', 'API §1.1', 'TM-101'], test_types: ['smoke'], why: 'entry' },
      ],
      excluded: [],
    },
    inventory,
    tickets,
    ['S12'],
  );
  assert.equal(badStrat.ok, false);
  assert.ok(badStrat.errors.some((e) => e.includes('smoke => regression')));
  assert.ok(badStrat.errors.some((e) => e.includes('API § => api')));

  const goodStrat = checkStrategyGate(
    {
      groups: [
        {
          id: 'sign-in',
          area: 'auth',
          title: 'Sign in',
          inputs: ['PRD §1.1', 'API §1.1', 'TM-101'],
          test_types: ['smoke', 'regression', 'api'],
          why: 'entry',
        },
      ],
      excluded: [],
    },
    inventory,
    tickets,
    ['S12'],
  );
  assert.equal(goodStrat.ok, true);

  // Area cases gate catches missing API case for an api group
  const areaGroups: StrategyGroup[] = [
    { id: 'order-view', area: 'order', title: 'Order view', inputs: ['API §6.1'], test_types: ['regression', 'api'], why: 'ownership' },
  ];
  const missingApiCase = checkAreaCasesGate(
    {
      area: 'order',
      rules: [{ rule_id: 'R1', source: 'API §6.1', condition: 'other user reads order', expected: '404' }],
      cases: [
        {
          id: 'order-001',
          title: 'UI order view',
          type: 'regression',
          suite: 'regression',
          group: 'order-view',
          tickets: [],
          status: 'ready',
          covers_rules: ['R1'],
          can_fail_rationale: 'Reads order on UI',
          steps: [
          {
            kind: 'check',
            action: 'open order',
            expected: '404',
            sources: ['API §6.1'],
            items: [{ id: 'order-001.1.a', kind: 'expectation', text: 'returns 404', source: 'API §6.1' }],
            ui_testids: ['missing-btn', 'cart-line-p-1003'],
          },
        ],
        },
      ],
      clarifications: [],
    },
    areaGroups,
    inventory,
    new Set(['TM-101']),
  );
  assert.equal(missingApiCase.ok, false);
  assert.ok(missingApiCase.errors.some((e) => e.includes('no type:api case')));

  // Deterministic missing testID diff recognizes dynamic prefixes and flags truly missing IDs
  const sampleCases: TestCase[] = [
    {
      id: 'order-001',
      title: 'Check buttons',
      type: 'regression',
      suite: 'regression',
      group: 'order-view',
      tickets: [],
      status: 'ready',
      covers_rules: ['R1'],
      can_fail_rationale: 'checks button',
      steps: [
        {
          kind: 'check',
          action: 'check UI',
          expected: 'visible',
          sources: ['PRD §1.1'],
          items: [{ id: 'order-001.1.a', kind: 'expectation', text: 'visible', source: 'PRD §1.1' }],
          ui_testids: ['pay-button', 'cart-line-p-1003', 'nonexistent-badge'],
        },
      ],
    },
  ];
  const missing = collectMissingTestIds(sampleCases, { static: ['pay-button'], dynamic: ['cart-line-'] });
  assert.deepEqual(missing, [{ test_id: 'nonexistent-badge', cases: ['order-001'] }]);

  // Automation gate catches loosened timeout threshold (< 4s vs 4500ms) & non-technical excuses
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-p2-auto-'));
  try {
    fs.mkdirSync(path.join(tmp, 'e2e', 'web'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'e2e', 'web', 'checkout-009-timeout.spec.ts'),
      `// case: checkout-009\n// tickets: [none]\n// name: checkout timeout\n// tags: [regression]\ntest('checkout timeout', async () => { expect(elapsed, 'checkout-009.1.a').toBeLessThan(4500); });\n`,
    );
    const timeoutCase: TestCase = {
      id: 'checkout-009',
      title: 'Timeout under 4 seconds',
      type: 'api',
      suite: 'regression',
      group: 'checkout',
      tickets: [],
      status: 'ready',
      covers_rules: ['R1'],
      can_fail_rationale: 'Measures latency against 4s limit',
      steps: [
        {
          kind: 'check',
          action: 'POST /checkout',
          expected: 'answers under 4 seconds',
          sources: ['API §1.1'],
          items: [{ id: 'checkout-009.1.a', kind: 'expectation', text: 'answers under 4 seconds', source: 'API §1.1' }],
        },
      ],
    };
    const autoBad = checkAutomationAreaGate(
      {
        kind: 'api',
        area: 'checkout',
        specs: [
          {
            case_id: 'checkout-009',
            spec_path: 'e2e/web/checkout-009-timeout.spec.ts',
            state: 'verified',
            evidence: 'passed',
            checked_rules: ['R1'],
          },
        ],
      },
      [timeoutCase],
      tmp,
    );
    assert.equal(autoBad.ok, false);
    assert.ok(autoBad.errors.some((e) => e.includes('weakened threshold')));

    // Evidence packet builder & triage gate
    fs.mkdirSync(path.join(tmp, 'inputs'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'inputs', 'environment.json'), JSON.stringify({ services: [] }));
    const execRes = buildEvidencePackets(
      tmp,
      [
        { caseId: 'checkout-009', ok: false, error: 'Expected 404 got 200' },
        { caseId: 'order-001', ok: true },
      ],
      [timeoutCase],
      inventory,
    );
    assert.equal(execRes.failed, 1);
    assert.equal(execRes.passed, 1);
    assert.ok(fs.existsSync(path.join(tmp, execRes.evidencePackets['checkout-009'])));

    const triageOk = checkTriageGate(
      {
        findings: [
          {
            case_id: 'checkout-009',
            class: 'app',
            confidence: 'settled',
            evidence_refs: [execRes.evidencePackets['checkout-009']],
            env_check: 'all services up and mode none',
            reason: 'Backend returned 200 instead of 404',
          },
        ],
        drafts: [],
      },
      ['checkout-009'],
      tmp,
    );
    assert.equal(triageOk.ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
