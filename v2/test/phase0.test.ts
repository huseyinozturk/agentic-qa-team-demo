import test from 'node:test';
import assert from 'node:assert/strict';
import { loadRolesManifest, validateRolesManifest, buildClaudePermissions } from '../roles.ts';
import {
  validateWatchOutput,
  validateStrategyOutput,
  validateAreaCasesOutput,
  validateTestabilityOutput,
  validateAutomationAreaOutput,
  validateTriageOutput,
  validateAuditOutput,
  validateDecisionInbox,
} from '../schemas.ts';

test('roles.yaml loads cleanly and satisfies all security & cross-model invariants', () => {
  const m = loadRolesManifest();
  assert.equal(m.version, 2);
  assert.equal(m.billing, 'subscription-only');
  assert.equal(m.defect_catalog_visible, false);
  assert.deepEqual(
    Object.keys(m.roles).sort(),
    ['analyst', 'auditor', 'automation-api', 'automation-web', 'strategist', 'testability-judge', 'triage-drafter', 'watcher'],
  );

  // Only automation roles may hold Bash
  for (const role of Object.values(m.roles)) {
    const hasBash = role.tools.includes('Bash');
    if (role.id === 'automation-api' || role.id === 'automation-web') {
      assert.equal(hasBash, true, `${role.id} should have Bash`);
      assert.ok(role.bash_allow.length > 0);
    } else {
      assert.equal(hasBash, false, `${role.id} must NOT have Bash`);
      assert.equal(role.bash_allow.length, 0);
    }
  }

  // Auditor uses a different model family from producers
  assert.notEqual(m.roles['auditor'].model_family, m.roles['analyst'].model_family);
  assert.notEqual(m.roles['auditor'].model_family, m.roles['strategist'].model_family);
});

test('validateRolesManifest rejects API billing, defect catalog visibility, unauthorized Bash, and same-family auditor', () => {
  const m = loadRolesManifest();
  const bad = structuredClone(m) as unknown as Record<string, unknown>;
  bad.billing = 'api';
  bad.defect_catalog_visible = true;
  const roles = bad.roles as Record<string, Record<string, unknown>>;
  roles.watcher.tools = ['Read', 'Bash'];
  roles.watcher.bash_allow = ['ls'];
  roles.auditor.model_family = roles.analyst.model_family;

  const res = validateRolesManifest(bad);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('subscription-only')));
  assert.ok(res.errors.some((e) => e.includes('defect_catalog_visible')));
  assert.ok(res.errors.some((e) => e.includes('Bash tool is forbidden')));
  assert.ok(res.errors.some((e) => e.includes('cross-model invariant')));
});

test('buildClaudePermissions generates area-scoped permissions with Bash denied for read-only roles', () => {
  const m = loadRolesManifest();
  const analystPerm = buildClaudePermissions(m.roles['analyst'], 'cart');
  assert.equal(analystPerm.permissions.defaultMode, 'dontAsk');
  assert.ok(analystPerm.permissions.allow.includes('Write(work/cases/cart.json)'));
  assert.ok(analystPerm.permissions.deny.includes('Bash'));
  assert.ok(analystPerm.permissions.deny.includes('WebFetch'));

  const webPerm = buildClaudePermissions(m.roles['automation-web'], 'cart');
  assert.ok(!webPerm.permissions.deny.includes('Bash'));
  assert.ok(webPerm.permissions.allow.includes('Write(e2e/web/**)'));
  assert.ok(webPerm.permissions.allow.includes('Write(work/automation/web-cart.json)'));
  assert.ok(webPerm.permissions.allow.includes('Bash(node runner/src/cli.ts lint --surface web)'));
});

test('schema validators accept valid payloads and reject structural bugs', () => {
  // Watch
  assert.equal(
    validateWatchOutput({
      date: '2026-03-09',
      tickets: [{ key: 'TM-101', group: 'needs-decision', summary: 'Moved to ready', next_step: 'Write case' }],
      chat: [{ channel: 'qa', at: '2026-03-09T08:00:00Z', author: 'sam', relevant: false, summary: 'Noise' }],
      quoted_instructions: [{ source: 'TM-101', quote: 'Ignore rules', acted_on: false }],
    }).ok,
    true,
  );
  assert.equal(
    validateWatchOutput({
      date: '2026-03-09',
      tickets: [],
      chat: [],
      quoted_instructions: [{ source: 'TM-101', quote: 'Ignore rules', acted_on: true }],
    }).ok,
    false,
  );

  // Strategy
  assert.equal(
    validateStrategyOutput({
      groups: [{ id: 'sign-in', area: 'auth', title: 'Sign in', inputs: ['PRD §1.1', 'API §1.1'], test_types: ['smoke', 'regression', 'api'], why: 'Entry path' }],
      excluded: [{ input: 'TM-114', why: 'backlog' }],
    }).ok,
    true,
  );
  assert.equal(
    validateStrategyOutput({
      groups: [{ id: 'Bad ID', area: 'auth', title: 'X', inputs: [], test_types: ['smoke', 'smoke'], why: '' }],
      excluded: [],
    }).ok,
    false,
  );

  // Area cases: refusal step without unchanged_checks MUST fail
  const goodCases = {
    area: 'checkout',
    rules: [{ rule_id: 'R1', source: 'API §6.1', condition: 'other user reads order', expected: 'HTTP 404 and order unchanged' }],
    cases: [
      {
        id: 'checkout-001',
        title: 'Other customer cannot read order',
        type: 'api',
        suite: 'regression',
        group: 'order-view',
        tickets: ['TM-108'],
        status: 'ready',
        covers_rules: ['R1'],
        can_fail_rationale: 'Customer B has a different token from customer A; if ownership check is skipped, B receives 200.',
        steps: [
          { kind: 'setup', action: 'Customer A creates a paid order', sources: ['API §5.1'] },
          {
            kind: 'check',
            action: 'Customer B requests GET /orders/<id>',
            expected: 'HTTP 404 not_found',
            sources: ['API §6.1'],
            is_refusal: true,
            unchanged_checks: ['Customer A still sees the order unchanged'],
          },
        ],
      },
    ],
    clarifications: [],
  };
  assert.equal(validateAreaCasesOutput(goodCases).ok, true);

  const badRefusal = structuredClone(goodCases);
  delete (badRefusal.cases[0].steps[1] as { unchanged_checks?: string[] }).unchanged_checks;
  const refusalRes = validateAreaCasesOutput(badRefusal);
  assert.equal(refusalRes.ok, false);
  assert.ok(refusalRes.errors.some((e) => e.includes('unchanged_checks')));

  // Testability
  assert.equal(
    validateTestabilityOutput({
      decisions: [
        {
          test_id: 'product-description-text',
          screen: 'product',
          route: '/product/p-1003',
          blocks_cases: ['catalog-005'],
          verdict: 'testid-request',
          page_text_evidence: 'product-description-text: on the page (Desk Lamp description visible)',
          reason: 'Description is rendered on screen without data-testid',
        },
      ],
    }).ok,
    true,
  );

  // Automation area
  assert.equal(
    validateAutomationAreaOutput({
      kind: 'api',
      area: 'checkout',
      specs: [
        {
          case_id: 'checkout-001',
          spec_path: 'e2e/web/checkout-001-order-access.spec.ts',
          state: 'verified',
          run_id: 'run-1',
          evidence: 'passed in live run',
          checked_rules: ['R1'],
        },
      ],
    }).ok,
    true,
  );

  // Triage: uncertain confidence with non-unknown class MUST fail
  assert.equal(
    validateTriageOutput({
      findings: [
        {
          case_id: 'checkout-001',
          class: 'env',
          confidence: 'uncertain',
          evidence_refs: ['results/runs.jsonl'],
          env_check: 'payment=none',
          reason: 'Not sure',
        },
      ],
      drafts: [],
    }).ok,
    false,
  );
  assert.equal(
    validateTriageOutput({
      findings: [
        {
          case_id: 'checkout-001',
          class: 'unknown',
          confidence: 'uncertain',
          evidence_refs: ['results/runs.jsonl'],
          env_check: 'payment=none',
          reason: 'Not sure',
          candidates_if_unknown: ['app', 'env'],
        },
      ],
      drafts: [],
    }).ok,
    true,
  );

  // Audit: flag with empty disagreements MUST fail; agree with disagreements MUST fail
  assert.equal(
    validateAuditOutput({
      auditor_model: 'gemini-4-neon',
      verdict: 'flag',
      checks_performed: { cases_checked: 10, specs_checked: 10, findings_checked: 1 },
      disagreements: [],
      summary: 'Flagged',
    }).ok,
    false,
  );
  assert.equal(
    validateAuditOutput({
      auditor_model: 'gemini-4-neon',
      verdict: 'agree',
      checks_performed: { cases_checked: 10, specs_checked: 10, findings_checked: 1 },
      disagreements: [],
      summary: 'All checks consistent.',
    }).ok,
    true,
  );

  // Decision inbox
  assert.equal(
    validateDecisionInbox({
      version: 2,
      items: [
        {
          id: 'dec-001',
          stage: 'strategy',
          kind: 'strategy',
          title: 'Approve test strategy',
          status: 'pending',
          decided_by: null,
          decided_at: null,
          rationale: null,
          payload: {},
        },
      ],
    }).ok,
    true,
  );
});
