import test from 'node:test';
import assert from 'node:assert/strict';
import {
  loadRolesManifest,
  validateRolesManifest,
  buildOpenCodePermissions,
  DEFAULT_OPENCODE_TIMEOUT_SECONDS,
  resolveRoleReads,
} from '../roles.ts';
import {
  buildAnalystPrompt,
  buildAuditorPrompt,
  buildAutomationPrompt,
  buildStrategistPrompt,
  buildTestabilityPrompt,
  buildTriagePrompt,
  buildWatcherPrompt,
} from '../prompts.ts';
import * as gates from '../orchestrator/gates.ts';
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
  assert.equal(m.defect_catalog_visible, false);
  assert.equal(m.opencode_timeout_seconds, DEFAULT_OPENCODE_TIMEOUT_SECONDS);
  assert.deepEqual(m.budget, { run_usd_cap: 10, role_token_cap: 5000000, job_turn_cap: 250 });
  assert.equal(m.opencode_timeout_seconds, 900);
  assert.deepEqual(
    Object.keys(m.roles).sort(),
    ['analyst', 'auditor', 'automation-api', 'automation-web', 'repair-proposer', 'strategist', 'testability-judge', 'triage-drafter', 'watcher'],
  );

  // Every role runs through OpenCode without shell execution.
  for (const role of Object.values(m.roles)) {
    assert.equal(role.provider, 'opencode', `${role.id} must use opencode provider`);
    assert.ok(resolveRoleReads(role).length > 0, `${role.id} must declare reads`);
    assert.ok(role.gate.trim(), `${role.id} must declare a deterministic gate`);
    assert.equal(role.tools.includes('Bash'), false, `${role.id} must not have Bash`);
    assert.deepEqual(role.bash_allow, []);
  }

  // Auditor uses a different model from spec writers and upstream producers
  assert.notEqual(m.roles['auditor'].model, m.roles['automation-api'].model);
  assert.notEqual(m.roles['auditor'].model, m.roles['automation-web'].model);
  assert.notEqual(m.roles['auditor'].model, m.roles['analyst'].model);
  assert.notEqual(m.roles['auditor'].model, m.roles['strategist'].model);
});

test('every role gate names an exported function', () => {
  const m = loadRolesManifest();
  for (const role of Object.values(m.roles)) {
    assert.equal(typeof gates[role.gate as keyof typeof gates], 'function', `${role.id} gate ${role.gate}`);
  }
});

test('validateRolesManifest rejects invalid billing, defect catalog visibility, unauthorized Bash, non-OpenCode provider, and same-model auditor', () => {
  const m = loadRolesManifest();
  const bad = structuredClone(m) as unknown as Record<string, unknown>;
  bad.defect_catalog_visible = true;
  const roles = bad.roles as Record<string, Record<string, unknown>>;
  roles.watcher.billing = 'api';
  roles.watcher.tools = ['Read', 'Bash'];
  roles.watcher.bash_allow = ['ls'];
  roles.triage_bad_provider = structuredClone(roles['triage-drafter']);
  roles.triage_bad_provider.provider = 'claude';
  roles.auditor.model = roles['automation-api'].model;

  const res = validateRolesManifest(bad);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('invalid billing')));
  assert.ok(res.errors.some((e) => e.includes('defect_catalog_visible')));
  assert.ok(res.errors.some((e) => e.includes('Bash is forbidden for all roles')));
  assert.ok(res.errors.some((e) => e.includes('invalid provider claude')));
  assert.ok(res.errors.some((e) => e.includes('cross-model invariant')));
});

test('buildOpenCodePermissions generates area-scoped permissions with Bash denied for read-only roles', () => {
  const m = loadRolesManifest();
  const analystPerm = buildOpenCodePermissions(m.roles['analyst'], 'cart');
  assert.equal(analystPerm.permission.external_directory, 'deny');
  assert.deepEqual(analystPerm.permission.write, { '*': 'deny', 'work/cases/cart.json': 'allow' });
  assert.equal(analystPerm.permission.bash, 'deny');
  assert.equal(analystPerm.permission.webfetch, 'deny');

  const webPerm = buildOpenCodePermissions(m.roles['automation-web'], 'cart');
  assert.deepEqual(webPerm.permission.write, {
    '*': 'deny',
    'e2e/web/**': 'allow',
    'work/automation/web-cart.json': 'allow',
    'e2e/web/support.ts': 'deny',
    'e2e/web/playwright.config.ts': 'deny',
    'e2e/web/playwright.config.mjs': 'deny',
    'e2e/web/README.md': 'deny',
  });
  assert.equal(webPerm.permission.bash, 'deny');
  assert.equal(webPerm.permission['qa-bench_spec_lint'], 'allow');

  const auditorPerm = buildOpenCodePermissions(m.roles['auditor'], 'cart', undefined, {
    mappedSpecs: ['e2e/web/cart-001.spec.ts'],
  });
  assert.equal(auditorPerm.permission.bash, 'deny');
  assert.deepEqual(auditorPerm.permission.write, { '*': 'deny', 'work/audit/cart.json': 'allow' });
  const auditorRead = auditorPerm.permission.read as Record<string, string>;
  assert.equal(auditorRead['*'], 'deny');
  assert.equal(auditorRead['e2e/web/*.spec.ts'], undefined);
  assert.equal(auditorRead['e2e/web/cart-001.spec.ts'], 'allow');
});

test('buildAuditorPrompt explicitly specifies per-area mapping-table review, triage scope, and all required disagreement fields and allowed enum values', () => {
  const m = loadRolesManifest();
  const areaPrompt = buildAuditorPrompt(m.roles['auditor'], 'work/audit/cart.json', [], 'cart');
  assert.ok(areaPrompt.includes('work/mapping/cart.md'));
  for (const token of [
    '"high"',
    '"medium"',
    '"low"',
    '"source-fidelity"',
    '"spec-fidelity"',
    '"triage-consistency"',
    '"coverage-gap"',
    'target_ref',
    'suggested_fix',
    'reason',
    '"agree"',
    '"flag"',
  ]) {
    assert.ok(areaPrompt.includes(token), `auditor area prompt must document ${token}`);
  }
  const triagePrompt = buildAuditorPrompt(m.roles['auditor'], 'work/audit/triage.json', [], 'triage');
  assert.ok(triagePrompt.includes('work/triage.json'));
  assert.ok(triagePrompt.includes('findings_checked'));
});

test('prompt Read lines are generated from each role reads declaration', () => {
  const m = loadRolesManifest();
  const role = (id: string) => m.roles[id];
  const prompts = [
    buildWatcherPrompt(role('watcher'), '2026-03-09', 'work/watch.json'),
    buildStrategistPrompt(role('strategist'), 'work/strategy.json'),
    buildAnalystPrompt(role('analyst'), 'cart', [], 'work/cases/cart.json'),
    buildTestabilityPrompt(role('testability-judge'), 'work/missing-testids-evidence.json', 'work/testability.json'),
    buildAutomationPrompt(role('automation-api'), 'api', 'cart', [], 'work/automation/api-cart.json'),
    buildAutomationPrompt(role('automation-web'), 'web', 'cart', [], 'work/automation/web-cart.json'),
    buildTriagePrompt(role('triage-drafter'), [], 'work/triage.json'),
    buildAuditorPrompt(role('auditor'), 'work/audit/cart.json', [], 'cart'),
    buildAuditorPrompt(role('auditor'), 'work/audit/triage.json', [], 'triage'),
  ];
  const contexts = [
    { date: '2026-03-09' },
    {},
    { area: 'cart' },
    {},
    { area: 'cart' },
    { area: 'cart' },
    {},
    { area: 'cart', scope: 'area' as const },
    { area: 'triage', scope: 'triage' as const },
  ];
  const roles = [
    role('watcher'),
    role('strategist'),
    role('analyst'),
    role('testability-judge'),
    role('automation-api'),
    role('automation-web'),
    role('triage-drafter'),
    role('auditor'),
    role('auditor'),
  ];
  for (let i = 0; i < prompts.length; i += 1) {
    const expected = resolveRoleReads(roles[i], contexts[i])
      .map((read) =>
        read === 'e2e/web/<specs-from-area-mapping>' && contexts[i].area === 'cart'
          ? 'the specs named in work/mapping/cart.md'
          : read
            .replace('work/mapping/<area>.md', 'work/mapping/spec-mapping.md')
            .replace('work/cases/<area>.json', 'work/cases/'),
      );
    for (const read of expected) assert.ok(prompts[i].includes(read), `${roles[i].id} prompt is missing ${read}`);
  }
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
          {
            kind: 'setup',
            action: 'Customer A creates a paid order',
            sources: ['API §5.1'],
            items: [{ id: 'checkout-001.1.a', kind: 'setup', text: 'Customer A has a paid order', source: 'API §5.1' }],
          },
          {
            kind: 'check',
            action: 'Customer B requests GET /orders/<id>',
            expected: 'HTTP 404 not_found',
            sources: ['API §6.1'],
            items: [
              { id: 'checkout-001.2.a', kind: 'expectation', text: 'HTTP 404 not_found returned', source: 'API §6.1' },
              { id: 'checkout-001.2.b', kind: 'expectation', text: 'Customer A still sees the order unchanged', source: 'API §6.1' },
            ],
            is_refusal: true,
            unchanged_checks: ['Customer A still sees the order unchanged'],
          },
        ],
      },
    ],
    clarifications: [],
  };
  assert.equal(validateAreaCasesOutput(goodCases).ok, true);

  // Missing or malformed item IDs MUST fail
  const badItemId = structuredClone(goodCases);
  badItemId.cases[0].steps[1].items[0].id = 'checkout-001.9.a';
  const badItemRes = validateAreaCasesOutput(badItemId);
  assert.equal(badItemRes.ok, false);
  assert.ok(badItemRes.errors.some((e) => e.includes('checkout-001.2.')));

  const missingItems = structuredClone(goodCases);
  missingItems.cases[0].steps[0].items = [];
  assert.equal(validateAreaCasesOutput(missingItems).ok, false);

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
      verdict: 'flag',
      checks_performed: { cases_checked: 1, specs_checked: 1, findings_checked: 0 },
      disagreements: [
        {
          id: 'A1',
          severity: 'low',
          category: 'spec-fidelity',
          target_ref: 'case:cart-001',
          evidence_quote: 'item shown in cart',
          reason: 'Illustrative schema fixture.',
          suggested_fix: 'None.',
        },
      ],
      summary: 'Flagged',
    }).ok,
    true,
  );
  assert.equal(
    validateAuditOutput({
      auditor_model: 'gemini-4-neon',
      verdict: 'flag',
      checks_performed: { cases_checked: 1, specs_checked: 1, findings_checked: 0 },
      disagreements: [
        {
          id: 'A1',
          severity: 'low',
          category: 'spec-fidelity',
          target_ref: 'case:cart-001',
          evidence_quote: '   ',
          reason: 'Illustrative schema fixture.',
          suggested_fix: 'None.',
        },
      ],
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
