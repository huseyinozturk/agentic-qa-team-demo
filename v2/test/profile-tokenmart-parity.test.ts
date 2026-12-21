import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_TOKENMART_PROFILE_PATH,
  MAX_PROMPT_FACT_CHARS,
  MAX_TARGET_PROFILE_BYTES,
  loadBuiltinTokenMartProfile,
  loadEffectiveProfile,
  loadTargetProfile,
  profileApiStatementPattern,
  profileKnownBareRoutePattern,
  profilePromptFacts,
  profileTicketKeyPattern,
  validateTargetProfile,
  writeEffectiveProfile,
  type TargetProfile,
} from '../profile.ts';
import { buildAnalystPrompt, buildAutomationPrompt, buildStrategistPrompt } from '../prompts.ts';
import { checkAreaCasesGate, checkStrategyGate, extractAppRoutes, extractCaseAppRoutes } from '../orchestrator/gates.ts';
import type { StrategyGroup, TestCase } from '../schemas.ts';
import type { StatementEntry } from '../orchestrator/workspace.ts';
import type { RoleSpec } from '../roles.ts';

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function syntheticRole(id: string): RoleSpec {
  return {
    id,
    purpose: `Synthetic ${id} role.`,
    provider: 'fake',
    model: 'fake/model',
    model_family: 'fake',
    billing: 'subscription',
    max_retries: 1,
    tools: ['Read'],
    bash_allow: [],
    mcp_tools: [],
    reads: ['inputs/docs/', 'work/cases/<area>.json'],
    writes: ['work/x.json'],
    output_schema: 'strategy',
    gate: 'checkStrategyGate',
    sharded: 'none',
    conditional: false,
    wake_when: 'never',
  };
}

const TOKENMART_FACTS = {
  tracker_statuses:
    'Every active-sprint or ready-for-test / QA-failed / ready-to-release story or bug ticket must appear in a group or in excluded with a reason.',
  analyst_service_note:
    'Use only the services each rule needs (use first-party items unless testing third-party feeds).',
  api_helper_line:
    'These are API cases: open NO browser page. Use apiSignIn and apiCall from e2e/web/support.ts.',
  web_locator_line:
    'These are Web UI cases: use page.getByTestId(...) ONLY with IDs from app-facts/testids.json. After every screen navigation, assert an element unique to the destination screen is visible before the next action.',
  spec_forbidden_line:
    'NEVER neutralize an active scenario mode with withPaymentMode("none") / withShippingMode("none") / withSellersMode("none") and never call /admin/ directly.',
};

const PARITY_GROUPS: StrategyGroup[] = [
  {
    id: 'cart-01',
    area: 'cart',
    title: 'Cart',
    inputs: ['PRD §1.1', 'API §1.2', 'TM-101'],
    test_types: ['smoke', 'regression', 'api'],
    why: 'core cart',
  },
];

const PARITY_CASE: TestCase = {
  id: 'cart-001',
  title: 'Cart shows item',
  type: 'regression',
  suite: 'regression',
  group: 'cart-01',
  tickets: ['TM-101'],
  status: 'ready',
  covers_rules: ['PRD §1.1-R1'],
  special_setup: null,
  can_fail_rationale: 'Badge disappears if broken.',
  steps: [
    {
      kind: 'check',
      action: 'open /cart',
      expected: 'badge visible',
      sources: ['PRD §1.1'],
      items: [{ id: 'cart-001.1.a', kind: 'expectation', text: 'badge visible', source: 'PRD §1.1' }],
      ui_testids: ['cart-badge'],
    },
  ],
};

const TOKENMART_PARITY_HASHES = {
  strategist: 'bf893f1a84880f73e916bfd47b9e826f724f0fe777f426a37b0f497c21b01f84',
  analyst: 'dfce19bc9368f14d758a8d73c13e1cc4e5782b5501d5e0db8cbb5d6f830ff7ab',
  automationApi: '7d32975642a98267f50149fdba1f41cdbc30ea3308264be06abc1a4a820f29e8',
  automationWeb: '0f407c9d4765b38d24786691c1a940e5a7d594039fc28df683d749068e00a4c9',
};

function clearLedgerRaw(): Record<string, any> {
  return {
    version: 1,
    project: 'clearledger',
    sources: {
      docs: [
        { path: 'inputs/docs/prd.md', prefix: 'PRD', kind: 'prd' },
        { path: 'inputs/docs/api-spec.md', prefix: 'REST', kind: 'api' },
        { path: 'inputs/designs', prefix: 'DESIGN', kind: 'design' },
      ],
      tickets: { path: 'inputs/tracker/all-tickets.json', key_pattern: '^CL-\\d+$' },
      intake_mode: 'auto',
      hierarchy: ['PRD', 'REST', 'DESIGN', 'tickets'],
    },
    surfaces: {
      api: { base_url: 'https://api.example.test', enabled: true },
      web: { base_url: 'https://app.example.test', enabled: true },
    },
    target: {
      allow_hosts: ['api.example.test', 'app.example.test'],
      environment: 'test',
      routes: ['/dashboard', '/expenses'],
    },
    actors: {
      accountant: {
        user_env: 'QA_TEST_CRED_ACCOUNTANT',
        secret_env: 'QA_TEST_CRED_ACCOUNTANT_PASSWORD',
        role: 'accountant',
      },
    },
    locators: { strategy: 'semantic-first', testids: 'none', forbid: ['nth'] },
    harness: {
      support_module: 'e2e/web/support.ts',
      prompt_facts: {
        tracker_statuses: 'Every in-scope ticket must appear in a group or in excluded.',
        analyst_service_note: 'Use only the services each rule needs.',
        api_helper_line: 'These are API cases: open NO browser page. Use the typed request helper from the harness.',
        web_locator_line: 'These are Web UI cases: use semantic roles and labels; assert the destination screen before the next action.',
        spec_forbidden_line: 'NEVER weaken an active scenario mode and never call the admin routes directly.',
      },
    },
    test_design: { method: 'pinned-test-case-design-skill', enforce: true },
  };
}

function clearLedgerProfile(): TargetProfile {
  const result = validateTargetProfile(clearLedgerRaw());
  if ('errors' in result) throw new Error(result.errors.join('\n'));
  return result.profile;
}

// ---------------------------------------------------------------- parity

test('TokenMart prompt builders are byte-for-byte identical with omitted and explicit profile', () => {
  const profile = loadBuiltinTokenMartProfile();
  const strategist = buildStrategistPrompt(syntheticRole('strategist'), 'work/strategy.json');
  const strategistExplicit = buildStrategistPrompt(syntheticRole('strategist'), 'work/strategy.json', [], profile);
  const analyst = buildAnalystPrompt(syntheticRole('analyst'), 'cart', PARITY_GROUPS, 'work/cases/cart.json');
  const analystExplicit = buildAnalystPrompt(
    syntheticRole('analyst'),
    'cart',
    PARITY_GROUPS,
    'work/cases/cart.json',
    [],
    profile,
  );
  const automationApi = buildAutomationPrompt(
    syntheticRole('automation-api'),
    'api',
    'cart',
    [PARITY_CASE],
    'work/automation/api-cart.json',
  );
  const automationApiExplicit = buildAutomationPrompt(
    syntheticRole('automation-api'),
    'api',
    'cart',
    [PARITY_CASE],
    'work/automation/api-cart.json',
    [],
    {},
    profile,
  );
  const automationWeb = buildAutomationPrompt(
    syntheticRole('automation-web'),
    'web',
    'cart',
    [PARITY_CASE],
    'work/automation/web-cart.json',
  );
  const automationWebExplicit = buildAutomationPrompt(
    syntheticRole('automation-web'),
    'web',
    'cart',
    [PARITY_CASE],
    'work/automation/web-cart.json',
    [],
    {},
    profile,
  );

  assert.equal(strategist, strategistExplicit);
  assert.equal(analyst, analystExplicit);
  assert.equal(automationApi, automationApiExplicit);
  assert.equal(automationWeb, automationWebExplicit);

  assert.equal(sha256(strategist), TOKENMART_PARITY_HASHES.strategist);
  assert.equal(sha256(analyst), TOKENMART_PARITY_HASHES.analyst);
  assert.equal(sha256(automationApi), TOKENMART_PARITY_HASHES.automationApi);
  assert.equal(sha256(automationWeb), TOKENMART_PARITY_HASHES.automationWeb);

  assert.deepEqual(profilePromptFacts(), TOKENMART_FACTS);
  assert.deepEqual(profilePromptFacts(profile), TOKENMART_FACTS);

  // Exact pre-refactor lines with their original prefixes and indentation.
  assert.ok(strategist.includes(`  3. ${TOKENMART_FACTS.tracker_statuses}`));
  assert.ok(analyst.includes(`   - ${TOKENMART_FACTS.analyst_service_note}`));
  assert.ok(automationApi.includes(`- ${TOKENMART_FACTS.spec_forbidden_line}`));
  assert.ok(automationApi.includes(TOKENMART_FACTS.api_helper_line));
  assert.ok(automationWeb.includes(TOKENMART_FACTS.web_locator_line));
  assert.ok(automationWeb.includes(`- ${TOKENMART_FACTS.spec_forbidden_line}`));
});

test('a custom profile renders no TokenMart facts in any prompt', () => {
  const profile = clearLedgerProfile();
  const role = syntheticRole;
  const groups: StrategyGroup[] = [
    {
      id: 'dashboard-01',
      area: 'dashboard',
      title: 'Dashboard',
      inputs: ['REST §1.1', 'CL-101'],
      test_types: ['smoke', 'regression', 'api'],
      why: 'dashboard totals',
    },
  ];
  const caseDef: TestCase = {
    id: 'dashboard-001',
    title: 'Dashboard shows totals',
    type: 'regression',
    suite: 'regression',
    group: 'dashboard-01',
    tickets: ['CL-101'],
    status: 'ready',
    covers_rules: ['REST §1.1-R1'],
    special_setup: null,
    can_fail_rationale: 'Totals disappear if the dashboard is broken.',
    steps: [
      {
        kind: 'check',
        action: 'open /dashboard',
        expected: 'totals visible',
        sources: ['REST §1.1'],
        items: [{ id: 'dashboard-001.1.a', kind: 'expectation', text: 'totals visible', source: 'REST §1.1' }],
        ui_testids: ['dashboard-total'],
      },
    ],
  };
  const prompts = [
    buildStrategistPrompt(role('strategist'), 'work/strategy.json', [], profile),
    buildAnalystPrompt(role('analyst'), 'dashboard', groups, 'work/cases/dashboard.json', [], profile),
    buildAutomationPrompt(role('automation-api'), 'api', 'dashboard', [caseDef], 'work/automation/api-dashboard.json', [], {}, profile),
    buildAutomationPrompt(role('automation-web'), 'web', 'dashboard', [caseDef], 'work/automation/web-dashboard.json', [], {}, profile),
  ];
  const leaked = [
    'withPaymentMode',
    'withShippingMode',
    'withSellersMode',
    '/admin/',
    'first-party',
    'apiSignIn',
    'TM-',
    'app-facts/testids.json',
  ];
  for (const prompt of prompts) {
    for (const needle of leaked) {
      assert.ok(!prompt.includes(needle), `custom profile prompt leaked TokenMart fact: ${needle}`);
    }
  }
  assert.ok(prompts[0].includes(profile.harness.prompt_facts.tracker_statuses));
  assert.ok(prompts[1].includes(profile.harness.prompt_facts.analyst_service_note));
  assert.ok(prompts[2].includes(profile.harness.prompt_facts.api_helper_line));
  assert.ok(prompts[3].includes(profile.harness.prompt_facts.web_locator_line));
  assert.ok(prompts[2].includes(`- ${profile.harness.prompt_facts.spec_forbidden_line}`));
});

test('profile accessors match the TokenMart contract and derive custom patterns', () => {
  assert.ok(DEFAULT_TOKENMART_PROFILE_PATH.endsWith(path.join('v2', 'profiles', 'tokenmart.yaml')));
  const builtin = loadBuiltinTokenMartProfile();
  assert.deepEqual(loadTargetProfile(DEFAULT_TOKENMART_PROFILE_PATH), builtin);
  assert.equal(builtin.version, 1);
  assert.equal(builtin.project, 'tokenmart');
  assert.equal(builtin.sources.intake_mode, 'tagged-only');
  assert.equal(builtin.locators.strategy, 'testid-only');
  assert.equal(builtin.test_design.enforce, false);
  assert.deepEqual(profilePromptFacts(), TOKENMART_FACTS);
  assert.deepEqual(profilePromptFacts(builtin), TOKENMART_FACTS);

  assert.equal(profileApiStatementPattern().source, '^API (?:§\\d+\\.\\d+|P\\d+)$');
  assert.equal(profileApiStatementPattern(builtin).source, '^API (?:§\\d+\\.\\d+|P\\d+)$');
  assert.equal(profileTicketKeyPattern().source, '^TM-\\d+$');
  assert.equal(profileTicketKeyPattern(builtin).source, '^TM-\\d+$');
  const knownBare =
    /^\/(?:signin|cart|checkout|product\/[A-Za-z0-9_-]+|order\/[A-Za-z0-9_-]+)(?:\?[A-Za-z0-9_=&.-]+)?$/;
  assert.equal(profileKnownBareRoutePattern().source, knownBare.source);
  assert.equal(profileKnownBareRoutePattern(builtin).source, knownBare.source);

  const custom = clearLedgerProfile();
  assert.equal(profileApiStatementPattern(custom).test('REST §1.1'), true);
  assert.equal(profileApiStatementPattern(custom).test('REST P2'), true);
  assert.equal(profileApiStatementPattern(custom).test('API §1.1'), false);
  assert.equal(profileTicketKeyPattern(custom).test('CL-101'), true);
  assert.equal(profileTicketKeyPattern(custom).test('TM-101'), false);
  assert.equal(profileKnownBareRoutePattern(custom).test('/dashboard'), true);
  assert.equal(profileKnownBareRoutePattern(custom).test('/expenses?page=2'), true);
  assert.equal(profileKnownBareRoutePattern(custom).test('/signin'), false);
});

// ---------------------------------------------------------------- validation

function expectInvalid(mutate: (raw: Record<string, any>) => void, expected: RegExp): string[] {
  const raw = structuredClone(loadBuiltinTokenMartProfile()) as Record<string, any>;
  mutate(raw);
  const result = validateTargetProfile(raw);
  assert.equal(result.ok, false);
  if (result.ok) throw new Error('mutation unexpectedly accepted');
  assert.match(result.errors.join('\n'), expected);
  return result.errors;
}

test('validateTargetProfile refuses unknown keys, prototype keys and invalid values fail-closed', () => {
  expectInvalid((raw) => {
    raw.extra = true;
  }, /unknown field "extra"/);
  expectInvalid((raw) => {
    raw.harness.prompt_facts.bogus = 'x';
  }, /unknown field "bogus"/);
  expectInvalid((raw) => {
    raw.sources.docs[0].extra = true;
  }, /unknown field "extra"/);
  expectInvalid((raw) => {
    raw.surfaces.api.extra = true;
  }, /unknown field "extra"/);

  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const raw = structuredClone(loadBuiltinTokenMartProfile()) as Record<string, any>;
    Object.defineProperty(raw.actors.shopper, key, { value: 'x', enumerable: true, configurable: true });
    const result = validateTargetProfile(raw);
    assert.equal(result.ok, false, key);
    if (!result.ok) assert.match(result.errors.join('\n'), /prototype key/i, key);
  }

  expectInvalid((raw) => {
    raw.actors.shopper.user_env = 'SHOPPER_EMAIL';
  }, /QA_TEST_CRED_/);
  expectInvalid((raw) => {
    raw.actors.shopper.secret_env = 'QA_TEST_CRED_';
  }, /QA_TEST_CRED_/);
  expectInvalid((raw) => {
    raw.actors.shopper.secret_env = 'plain-password';
  }, /QA_TEST_CRED_/);

  for (const forbidden of [
    'reads',
    'writes',
    'tools',
    'mcp_tools',
    'gate',
    'bash_allow',
    'output_schema',
    'sharded',
    'purpose',
    'conditional',
    'wake_when',
  ]) {
    expectInvalid((raw) => {
      raw.models = { roles: { strategist: { [forbidden]: ['x'] } } };
    }, new RegExp(`forbidden role override key "${forbidden}"`));
  }

  const acceptedOverride = structuredClone(loadBuiltinTokenMartProfile()) as Record<string, any>;
  acceptedOverride.models = {
    providers: { anthropic: { driver: 'anthropic', api_key_env: 'QA_KEY_ANTHROPIC' } },
    roles: { strategist: { provider: 'anthropic', model: 'claude-opus-5-5', model_family: 'anthropic', timeout_seconds: 60 } },
    prices: { 'claude-opus-5-5': { input_per_mtok: 5, output_per_mtok: 25 } },
    policy: { auditor_family: 'different-from-producers' },
  };
  assert.equal(validateTargetProfile(acceptedOverride).ok, true);

  expectInvalid((raw) => {
    raw.surfaces.api.enabled = false;
    raw.surfaces.web.enabled = false;
  }, /at least one surface/);

  const httpScheme = 'http' + '://';
  const httpsScheme = 'https' + '://';
  expectInvalid((raw) => {
    raw.surfaces.api.base_url = `${httpScheme}user:pass@127.0.0.1:4010`;
  }, /username or password/);
  expectInvalid((raw) => {
    raw.surfaces.web.base_url = `${httpsScheme}user@example.test`;
  }, /username or password/);
  expectInvalid((raw) => {
    raw.surfaces.web.base_url = 'ftp' + '://127.0.0.1:5173';
  }, /http or https/);

  expectInvalid((raw) => {
    raw.sources.tickets.key_pattern = '([';
  }, /key_pattern.*valid regular expression/);
  expectInvalid((raw) => {
    raw.target.route_pattern = '[';
  }, /route_pattern.*valid regular expression/);
  expectInvalid((raw) => {
    raw.sources.tickets.key_pattern = '(a+)+$';
  }, /nested quantifier|catastrophic/);
  expectInvalid((raw) => {
    raw.sources.tickets.key_pattern = 'a'.repeat(121);
  }, /key_pattern.*at most 120/);
  expectInvalid((raw) => {
    raw.target.route_pattern = 'a'.repeat(201);
  }, /route_pattern.*at most 200/);

  expectInvalid((raw) => {
    raw.sources.docs[0].path = '../secret.md';
  }, /safe relative path/);
  expectInvalid((raw) => {
    raw.sources.docs[0].path = '/etc/passwd';
  }, /safe relative path/);
  expectInvalid((raw) => {
    raw.harness.support_module = '../support.ts';
  }, /safe relative path/);
});

test('loadTargetProfile refuses symlinks, non-regular files, oversized files, NUL bytes and invalid UTF-8', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-profile-load-'));
  try {
    const yaml = fs.readFileSync(DEFAULT_TOKENMART_PROFILE_PATH, 'utf8');
    const real = path.join(dir, 'profile.yaml');
    fs.writeFileSync(real, yaml);
    assert.equal(loadTargetProfile(real).project, 'tokenmart');

    const linkFile = path.join(dir, 'link.yaml');
    fs.symlinkSync(real, linkFile);
    assert.throws(() => loadTargetProfile(linkFile), /symlink|invalid target profile/i);

    const linkDir = path.join(dir, 'link-dir');
    fs.symlinkSync(dir, linkDir);
    assert.throws(() => loadTargetProfile(path.join(linkDir, 'profile.yaml')), /symlink|invalid target profile/i);

    const big = path.join(dir, 'big.yaml');
    fs.writeFileSync(big, `${yaml}\n#${'x'.repeat(MAX_TARGET_PROFILE_BYTES)}`);
    assert.throws(() => loadTargetProfile(big), /exceeds|byte limit|invalid target profile/i);

    const nul = path.join(dir, 'nul.yaml');
    fs.writeFileSync(nul, `project: tokenmart\n\0#${yaml}`);
    assert.throws(() => loadTargetProfile(nul), /NUL|invalid target profile/i);

    const badUtf8 = path.join(dir, 'bad-utf8.yaml');
    fs.writeFileSync(badUtf8, Buffer.from([0xff, 0xfe, 0x00, 0x41]));
    assert.throws(() => loadTargetProfile(badUtf8), /UTF-8|invalid target profile/i);

    const dirPath = path.join(dir, 'a-directory');
    fs.mkdirSync(dirPath);
    assert.throws(() => loadTargetProfile(dirPath), /invalid target profile|regular file|unsafe path/i);

    assert.throws(() => loadTargetProfile(path.join(dir, 'missing.yaml')), /not found|invalid target profile/i);

    const unknownYaml = path.join(dir, 'unknown.yaml');
    fs.writeFileSync(unknownYaml, 'version: 1\nproject: tokenmart\nunknown_key: true\n');
    assert.throws(() => loadTargetProfile(unknownYaml), /unknown field|invalid target profile/i);

    const protoYaml = path.join(dir, 'proto.yaml');
    fs.writeFileSync(protoYaml, yaml.replace('project: tokenmart', 'project: tokenmart\n__proto__:\n  polluted: true'));
    assert.throws(() => loadTargetProfile(protoYaml), /prototype key|invalid target profile/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- effective profile

test('effective profile round-trips atomically and refuses symlinks and corrupt files', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-effective-profile-'));
  try {
    const control = path.join(root, 'control');
    fs.mkdirSync(control);
    assert.equal(loadEffectiveProfile(control), null);
    assert.equal(loadEffectiveProfile(path.join(root, 'missing-control')), null);

    const custom = clearLedgerProfile();
    const written = writeEffectiveProfile(control, custom);
    assert.equal(written, path.join(control, 'profile.json'));
    assert.deepEqual(loadEffectiveProfile(control), custom);
    assert.deepEqual(fs.readdirSync(control), ['profile.json']);

    const updatedRaw = structuredClone(custom) as Record<string, any>;
    updatedRaw.project = 'clearledger-v2';
    const updatedResult = validateTargetProfile(updatedRaw);
    if ('errors' in updatedResult) throw new Error(updatedResult.errors.join('\n'));
    writeEffectiveProfile(control, updatedResult.profile);
    assert.deepEqual(loadEffectiveProfile(control), updatedResult.profile);
    assert.deepEqual(fs.readdirSync(control), ['profile.json']);

    const invalid = structuredClone(custom) as Record<string, any>;
    invalid.project = 'Bad Project';
    assert.throws(() => writeEffectiveProfile(control, invalid as TargetProfile), /invalid target profile/);

    const outside = path.join(root, 'outside.json');
    fs.writeFileSync(outside, JSON.stringify(custom));
    fs.rmSync(path.join(control, 'profile.json'));
    fs.symlinkSync(outside, path.join(control, 'profile.json'));
    assert.throws(() => loadEffectiveProfile(control), /symlink|not a regular|invalid effective profile/i);
    assert.throws(() => writeEffectiveProfile(control, custom), /symlink|not a regular|unsafe/i);
    assert.deepEqual(JSON.parse(fs.readFileSync(outside, 'utf8')), custom);

    const realDir = path.join(root, 'real-control');
    fs.mkdirSync(realDir);
    writeEffectiveProfile(realDir, custom);
    const linkDir = path.join(root, 'link-control');
    fs.symlinkSync(realDir, linkDir);
    assert.throws(() => loadEffectiveProfile(linkDir), /symlink|invalid effective profile/i);
    assert.throws(() => writeEffectiveProfile(linkDir, custom), /symlink|unsafe/i);

    fs.rmSync(path.join(control, 'profile.json'));
    fs.writeFileSync(path.join(control, 'profile.json'), '{not json');
    assert.throws(() => loadEffectiveProfile(control), /not valid JSON|invalid effective profile/i);

    fs.writeFileSync(path.join(control, 'profile.json'), JSON.stringify({ ...custom, extra: true }));
    assert.throws(() => loadEffectiveProfile(control), /unknown field|invalid effective profile/i);

    fs.writeFileSync(path.join(control, 'profile.json'), 'x'.repeat(MAX_TARGET_PROFILE_BYTES + 1));
    assert.throws(() => loadEffectiveProfile(control), /exceeds|byte limit|invalid effective profile/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- profile-driven gates

test('profile-driven strategy gate uses the custom API statement prefix and keeps TokenMart default', () => {
  const profile = clearLedgerProfile();
  const inventory: StatementEntry[] = [
    { id: 'REST §1.1', file: 'docs/api-spec.md', text: 'GET /dashboard returns totals' },
    { id: 'REST P2', file: 'docs/api-spec.md', text: 'free-text API statement' },
  ];
  const rawApiOnly = {
    groups: [
      {
        id: 'dashboard',
        area: 'dashboard',
        title: 'Dashboard',
        inputs: ['REST §1.1'],
        test_types: ['regression'],
        why: 'dashboard view',
      },
    ],
    excluded: [],
  };
  const withCustom = checkStrategyGate(rawApiOnly, inventory, [], [], profile);
  assert.equal(withCustom.ok, false);
  assert.ok(withCustom.errors.some((e) => e.includes('includes API section(s) without test_type "api"')));

  const withOption = checkStrategyGate(rawApiOnly, inventory, [], [], { profile });
  assert.equal(withOption.ok, false);
  assert.ok(withOption.errors.some((e) => e.includes('includes API section(s) without test_type "api"')));

  const withDefault = checkStrategyGate(rawApiOnly, inventory, [], []);
  assert.equal(withDefault.ok, true);

  const fixed = structuredClone(rawApiOnly);
  fixed.groups[0].test_types = ['regression', 'api'];
  assert.equal(checkStrategyGate(fixed, inventory, [], [], profile).ok, true);

  const rawFreeText = structuredClone(rawApiOnly);
  rawFreeText.groups[0].inputs = ['REST P2'];
  assert.equal(checkStrategyGate(rawFreeText, inventory, [], [], profile).ok, false);
  assert.equal(checkStrategyGate(rawFreeText, inventory, [], []).ok, true);
});

test('profile-driven area-cases gate uses custom ticket keys and API prefixes without changing TokenMart defaults', () => {
  const profile = clearLedgerProfile();

  // Ticket key pattern: CL-101 expands to CL-101 AC1 only under the custom profile.
  const ticketInventory: StatementEntry[] = [
    { id: 'CL-101 AC1', file: 'tracker/all-tickets.json', text: 'Dashboard shows totals.' },
    { id: 'PRD §1.1', file: 'docs/prd.md', text: 'Dashboard page loads.' },
  ];
  const ticketGroups: StrategyGroup[] = [
    {
      id: 'dashboard',
      area: 'dashboard',
      title: 'Dashboard',
      inputs: ['CL-101'],
      test_types: ['regression'],
      why: 'dashboard totals',
    },
  ];
  const ticketOutput = {
    schema_version: 2,
    area: 'dashboard',
    statement_parts: [
      {
        statement_id: 'PRD §1.1',
        parts: [
          {
            part_id: 'p-prd',
            text: 'Dashboard page loads.',
            kind: 'testable',
            rule_ids: ['PRD §1.1-R1'],
          },
        ],
      },
    ],
    rules: [
      {
        rule_id: 'PRD §1.1-R1',
        source: 'PRD §1.1',
        condition: 'dashboard opened',
        expected: 'page loads',
      },
    ],
    cases: [
      {
        id: 'dashboard-001',
        title: 'Dashboard totals',
        type: 'regression',
        suite: 'regression',
        group: 'dashboard',
        tickets: ['CL-101'],
        status: 'ready',
        covers_rules: ['PRD §1.1-R1'],
        can_fail_rationale: 'Totals disappear if the dashboard is broken.',
        steps: [
          {
            kind: 'check',
            action: 'open dashboard',
            expected: 'page loads',
            sources: ['PRD §1.1'],
            items: [
              {
                id: 'dashboard-001.1.a',
                kind: 'expectation',
                text: 'totals visible',
                source: 'PRD §1.1',
                expected_kind: 'literal',
                expected_value: 'visible',
              },
            ],
          },
        ],
      },
    ],
    clarifications: [],
  };
  const ticketCustom = checkAreaCasesGate(ticketOutput, ticketGroups, ticketInventory, new Set(), { profile });
  assert.equal(ticketCustom.ok, false);
  assert.ok(
    ticketCustom.errors.some((e) => e.includes('group "dashboard" input "CL-101 AC1" has no statement_parts entry')),
    ticketCustom.errors.join('\n'),
  );
  const ticketDefault = checkAreaCasesGate(ticketOutput, ticketGroups, ticketInventory, new Set());
  assert.equal(ticketDefault.ok, true, ticketDefault.errors.join('\n'));

  // API prefix: REST arguments require API case citations only under the custom profile.
  const apiInventory: StatementEntry[] = [
    { id: 'REST §1.1', file: 'docs/api-spec.md', text: 'GET /dashboard returns totals' },
    { id: 'PRD §1.1', file: 'docs/prd.md', text: 'Dashboard shows totals' },
  ];
  const apiGroups: StrategyGroup[] = [
    {
      id: 'dashboard',
      area: 'dashboard',
      title: 'Dashboard',
      inputs: ['REST §1.1'],
      test_types: ['regression', 'api'],
      why: 'dashboard api',
    },
  ];
  const apiOutput = {
    area: 'dashboard',
    rules: [{ rule_id: 'R1', source: 'REST §1.1', condition: 'GET /dashboard', expected: '200 with totals' }],
    cases: [
      {
        id: 'dashboard-001',
        title: 'API dashboard totals',
        type: 'api',
        suite: 'regression',
        group: 'dashboard',
        tickets: [],
        status: 'ready',
        covers_rules: ['R1'],
        can_fail_rationale: 'Totals are missing if the endpoint is broken.',
        steps: [
          {
            kind: 'check',
            action: 'GET /dashboard',
            expected: '200',
            sources: ['PRD §1.1'],
            items: [{ id: 'dashboard-001.1.a', kind: 'expectation', text: '200', source: 'PRD §1.1' }],
          },
        ],
      },
    ],
    clarifications: [],
  };
  const apiCustom = checkAreaCasesGate(apiOutput, apiGroups, apiInventory, new Set(), { profile });
  assert.equal(apiCustom.ok, false);
  assert.ok(
    apiCustom.errors.some((e) => e.includes('API statement "REST §1.1" is not cited by any API case')),
    apiCustom.errors.join('\n'),
  );
  const apiDefault = checkAreaCasesGate(apiOutput, apiGroups, apiInventory, new Set());
  assert.equal(apiDefault.ok, true, apiDefault.errors.join('\n'));
});

test('profile-driven route extraction uses custom routes and keeps TokenMart bare routes', () => {
  const profile = clearLedgerProfile();

  assert.deepEqual(extractAppRoutes('Open /dashboard then /expenses and /signin', profile), ['/dashboard', '/expenses']);
  assert.deepEqual(extractAppRoutes('Open /dashboard then /expenses and /signin', { profile }), [
    '/dashboard',
    '/expenses',
  ]);
  assert.deepEqual(extractAppRoutes('Open /dashboard'), []);
  assert.deepEqual(
    extractAppRoutes('Open /signin, POST /checkout, /cart, /product/p-1003, /dashboard'),
    ['/cart', '/product/p-1003', '/signin'],
  );
  assert.ok(extractAppRoutes('visit #/dashboard').includes('/dashboard'));

  const caseDef: TestCase = {
    id: 'dashboard-001',
    title: 'Dashboard totals',
    type: 'regression',
    suite: 'regression',
    group: 'dashboard',
    tickets: [],
    status: 'ready',
    covers_rules: ['R1'],
    can_fail_rationale: 'Totals disappear if the dashboard is broken.',
    steps: [
      {
        kind: 'check',
        action: 'open /dashboard',
        expected: 'totals visible',
        sources: ['REST §1.1'],
        items: [{ id: 'dashboard-001.1.a', kind: 'expectation', text: 'totals visible', source: 'REST §1.1' }],
        ui_testids: ['dashboard-total'],
      },
    ],
  };
  assert.deepEqual(extractCaseAppRoutes(caseDef, profile), ['/dashboard']);
  assert.deepEqual(extractCaseAppRoutes(caseDef, { profile }), ['/dashboard']);
  assert.deepEqual(extractCaseAppRoutes(caseDef), []);
});

// ---------------------------------------------------------------- Stage 1 review hardening

test('regex checks treat escaped atoms as quantifiable, so nested-quantifier ReDoS shapes are refused', () => {
  for (const pattern of ['(\\d+)+$', '(\\w+)*x', '(?:\\s*)+$', '^(\\.+)+$', '^(?:\\d{1,3}\\.?)+$']) {
    expectInvalid((raw) => {
      raw.sources.tickets.key_pattern = pattern;
    }, /key_pattern: uses a nested quantifier/);
    expectInvalid((raw) => {
      raw.target.route_pattern = pattern;
    }, /route_pattern: uses a nested quantifier/);
  }
  // Bounded optional groups and single quantified escapes stay accepted.
  for (const pattern of ['^TM-\\d+$', '^[A-Z]{2,5}-\\d{1,6}$', '^\\/(?:a|b)(?:\\?[a-z=&]+)?$']) {
    const raw = structuredClone(loadBuiltinTokenMartProfile()) as Record<string, any>;
    raw.sources.tickets.key_pattern = pattern;
    raw.target.route_pattern = pattern;
    const result = validateTargetProfile(raw);
    assert.equal(result.ok, true, `${pattern}: ${'errors' in result ? result.errors.join('; ') : ''}`);
  }
  expectInvalid((raw) => {
    raw.sources.tickets.key_pattern = `^TM-${String.fromCodePoint(0x202e)}\\d+$`;
  }, /key_pattern: must be a single-line string without control, bidi or zero-width/);
});

test('the built-in profile is deep-frozen so no caller can poison the default prompts', () => {
  const builtin = loadBuiltinTokenMartProfile();
  assert.equal(Object.isFrozen(builtin), true);
  assert.equal(Object.isFrozen(builtin.harness.prompt_facts), true);
  assert.equal(Object.isFrozen(builtin.sources.docs), true);
  assert.equal(Object.isFrozen(builtin.sources.docs[0]), true);
  assert.equal(Object.isFrozen(builtin.target.allow_hosts), true);
  assert.equal(Object.isFrozen(builtin.actors.shopper), true);
  assert.throws(() => {
    (builtin.harness.prompt_facts as Record<string, string>).tracker_statuses = 'poisoned';
  }, TypeError);
  assert.throws(() => {
    (builtin.sources.docs as unknown as unknown[]).push({ path: 'x', prefix: 'X', kind: 'api' });
  }, TypeError);
  assert.throws(() => {
    (builtin.target as Record<string, unknown>).route_pattern = '.*';
  }, TypeError);
  assert.deepEqual(profilePromptFacts(), TOKENMART_FACTS);
  assert.equal(profileApiStatementPattern().source, '^API (?:§\\d+\\.\\d+|P\\d+)$');
  assert.equal(
    sha256(buildStrategistPrompt(syntheticRole('strategist'), 'work/strategy.json')),
    TOKENMART_PARITY_HASHES.strategist,
  );
  // A separately loaded profile is an independent, mutable copy.
  const copy = loadTargetProfile(DEFAULT_TOKENMART_PROFILE_PATH);
  assert.equal(Object.isFrozen(copy), false);
  assert.notEqual(copy.harness.prompt_facts, builtin.harness.prompt_facts);
});

test('the built-in profile loads from any working directory, anchored at the v2 code directory', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-profile-cwd-'));
  try {
    const moduleUrl = new URL('../profile.ts', import.meta.url).href;
    const code = `const m = await import(${JSON.stringify(moduleUrl)}); const p = m.loadBuiltinTokenMartProfile(); console.log(p.project, Object.isFrozen(p));`;
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: dir, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), 'tokenmart true');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('prompt facts and other free text refuse control, bidi, zero-width and tag characters', () => {
  const codePoints = [
    0x09, 0x0b, 0x1b, 0x7f, 0x85, 0xad, 0x061c, 0x180e, 0x200b, 0x200d, 0x200e, 0x2028, 0x2029, 0x202a, 0x202e,
    0x2060, 0x2066, 0x2069, 0xfeff, 0xfff9, 0xe0041,
  ];
  for (const codePoint of codePoints) {
    const hidden = `Use only${String.fromCodePoint(codePoint)} the services each rule needs.`;
    for (const key of Object.keys(TOKENMART_FACTS)) {
      expectInvalid((raw) => {
        raw.harness.prompt_facts[key] = hidden;
      }, new RegExp(`harness\\.prompt_facts\\.${key}: must be a non-empty single-line string without control`));
    }
    expectInvalid((raw) => {
      raw.actors.shopper.role = `customer${String.fromCodePoint(codePoint)}`;
    }, /actors\.shopper\.role/);
    expectInvalid((raw) => {
      raw.sources.hierarchy = ['PRD', `API${String.fromCodePoint(codePoint)}`];
    }, /sources\.hierarchy\[1\]/);
    expectInvalid((raw) => {
      raw.sources.docs[0].path = `inputs/docs/prd${String.fromCodePoint(codePoint)}.md`;
    }, /sources\.docs\[0\]\.path/);
  }
  expectInvalid((raw) => {
    raw.harness.prompt_facts.tracker_statuses = 'x'.repeat(MAX_PROMPT_FACT_CHARS + 1);
  }, new RegExp(`tracker_statuses: must be at most ${MAX_PROMPT_FACT_CHARS} characters`));
  const atCap = structuredClone(loadBuiltinTokenMartProfile()) as Record<string, any>;
  atCap.harness.prompt_facts.tracker_statuses = 'x'.repeat(MAX_PROMPT_FACT_CHARS);
  assert.equal(validateTargetProfile(atCap).ok, true);
  // Plain punctuation used by the TokenMart facts stays accepted.
  assert.equal(validateTargetProfile(structuredClone(loadBuiltinTokenMartProfile())).ok, true);
});

test('allow_hosts accepts only canonical host or host:port entries', () => {
  for (const host of [
    'localhost',
    '127.0.0.1',
    'api.example.test',
    'api.example.test:8443',
    'svc_backend.example.test',
    '[::1]',
    '[::1]:4010',
    'xn--bcher-kva.example',
  ]) {
    const raw = structuredClone(loadBuiltinTokenMartProfile()) as Record<string, any>;
    raw.target.allow_hosts = ['127.0.0.1', host];
    const result = validateTargetProfile(raw);
    assert.equal(result.ok, true, `${host}: ${'errors' in result ? result.errors.join('; ') : ''}`);
  }
  for (const host of [
    '*.example.test',
    'host:',
    'host:0',
    'host:65536',
    'host:080',
    'ex%61mple.test',
    '127.1',
    '0x7f.0.0.1',
    'API.example.test',
    'a..b',
    '.example.test',
    '-bad.example.test',
    'bücher.example',
    'https' + '://example.test',
    'example.test/path',
    'user@example.test',
    'example.test?q=1',
    'example.test#frag',
    'example.test\\path',
    '[::1',
    '[0:0::1]',
    ' example.test',
    '',
  ]) {
    expectInvalid((raw) => {
      raw.target.allow_hosts = ['127.0.0.1', host];
    }, /target\.allow_hosts\[1\]/);
  }
});

test('surface base URLs refuse queries, fragments, wildcard hosts and hosts outside allow_hosts', () => {
  const scheme = 'http' + '://';
  const secure = 'https' + '://';
  expectInvalid((raw) => {
    raw.surfaces.api.base_url = `${scheme}127.0.0.1:4010/?debug=1`;
  }, /surfaces\.api\.base_url: must not include a query or fragment/);
  expectInvalid((raw) => {
    raw.surfaces.web.base_url = `${scheme}127.0.0.1:5173/#/cart`;
  }, /surfaces\.web\.base_url: must not include a query or fragment/);
  expectInvalid((raw) => {
    raw.surfaces.web.base_url = `${scheme}*.example.test`;
  }, /surfaces\.web\.base_url: host must not include/);
  expectInvalid((raw) => {
    raw.surfaces.api.base_url = `${secure}api.elsewhere.test`;
  }, /surfaces\.api\.base_url: host "api\.elsewhere\.test" is not listed in target\.allow_hosts/);

  // A disabled surface is never contacted, so its host need not be allowlisted.
  const disabled = structuredClone(loadBuiltinTokenMartProfile()) as Record<string, any>;
  disabled.surfaces.web = { base_url: `${secure}app.elsewhere.test`, enabled: false };
  assert.equal(validateTargetProfile(disabled).ok, true);

  // A port in allow_hosts pins the port; the default port counts when the URL omits one.
  const pinned = structuredClone(loadBuiltinTokenMartProfile()) as Record<string, any>;
  pinned.target.allow_hosts = ['127.0.0.1', 'api.example.test:8443'];
  pinned.surfaces.api.base_url = `${secure}api.example.test`;
  expectInvalid((raw) => Object.assign(raw, structuredClone(pinned)), /host "api\.example\.test" is not listed/);
  pinned.surfaces.api.base_url = `${secure}api.example.test:8443/v1`;
  assert.equal(validateTargetProfile(pinned).ok, true);
  pinned.target.allow_hosts = ['127.0.0.1', 'api.example.test:443'];
  pinned.surfaces.api.base_url = `${secure}api.example.test`;
  assert.equal(validateTargetProfile(pinned).ok, true);
});

test('a custom profile never inherits TokenMart ticket keys, routes or API prefixes', () => {
  const raw = clearLedgerRaw();
  delete raw.sources.tickets;
  delete raw.target.routes;
  raw.sources.docs = raw.sources.docs.filter((doc: { kind: string }) => doc.kind !== 'api');
  raw.sources.hierarchy = ['PRD', 'DESIGN', 'tickets'];
  const result = validateTargetProfile(raw);
  if ('errors' in result) throw new Error(result.errors.join('\n'));
  const bare = result.profile;
  for (const key of ['TM-101', 'CL-101', '']) assert.equal(profileTicketKeyPattern(bare).test(key), false, key);
  for (const route of ['/signin', '/cart', '/checkout', '/product/p-1', '/order/o-1', '/dashboard']) {
    assert.equal(profileKnownBareRoutePattern(bare).test(route), false, route);
  }
  for (const id of ['API §1.1', 'API P1', 'REST §1.1']) assert.equal(profileApiStatementPattern(bare).test(id), false, id);
  // Hash routes still count; TokenMart bare routes do not leak in.
  assert.deepEqual(extractAppRoutes('Open /signin, /cart and #/dashboard', bare), ['/dashboard']);
  assert.deepEqual(extractAppRoutes('Open /signin, /cart and #/dashboard'), ['/cart', '/dashboard', '/signin']);

  // An explicit empty route list is the same as no routes.
  const empty = clearLedgerRaw();
  empty.target.routes = [];
  const emptyResult = validateTargetProfile(empty);
  if ('errors' in emptyResult) throw new Error(emptyResult.errors.join('\n'));
  assert.equal(profileKnownBareRoutePattern(emptyResult.profile).test('/signin'), false);

  // A tickets source without key_pattern recognizes ticket keys only from the tracker list.
  const noPattern = clearLedgerRaw();
  noPattern.sources.tickets = { path: 'inputs/tracker/all-tickets.json' };
  const noPatternResult = validateTargetProfile(noPattern);
  if ('errors' in noPatternResult) throw new Error(noPatternResult.errors.join('\n'));
  assert.equal(profileTicketKeyPattern(noPatternResult.profile).test('TM-101'), false);
});

test('API prefixes and route lists compile to escaped, exact patterns', () => {
  const raw = clearLedgerRaw();
  raw.sources.docs = [
    { path: 'inputs/docs/prd.md', prefix: 'PRD', kind: 'prd' },
    { path: 'inputs/docs/rest.md', prefix: 'REST', kind: 'api' },
    { path: 'inputs/docs/events.md', prefix: 'EVENTS-V2', kind: 'api' },
  ];
  raw.sources.hierarchy = ['PRD', 'REST', 'EVENTS-V2'];
  raw.target.routes = ['/reports.v2', '/a-b/c_d'];
  const result = validateTargetProfile(raw);
  if ('errors' in result) throw new Error(result.errors.join('\n'));
  const profile = result.profile;
  const api = profileApiStatementPattern(profile);
  for (const id of ['REST §1.2', 'REST P3', 'EVENTS-V2 §4.1', 'EVENTS-V2 P1']) assert.equal(api.test(id), true, id);
  for (const id of ['PRD §1.1', 'API §1.1', 'EVENTS-V2§4.1', 'REST §1', 'xREST §1.2', 'REST §1.2x']) assert.equal(api.test(id), false, id);
  const routes = profileKnownBareRoutePattern(profile);
  for (const route of ['/reports.v2', '/reports.v2?page=2', '/a-b/c_d']) assert.equal(routes.test(route), true, route);
  for (const route of ['/reportsXv2', '/reports.v2/extra', '/a-b', '/a-b/c_d/e']) assert.equal(routes.test(route), false, route);

  for (const route of ['/a(b)', '/a*', '/a b', '/a?x=1', 'relative', '/a\\b', `/a${String.fromCodePoint(7)}`]) {
    expectInvalid((r) => {
      delete r.target.route_pattern;
      r.target.routes = [route];
    }, /target\.routes\[0\]/);
  }
});

test('symlinks are refused in every path segment, including grandparents and paths outside the anchors', () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'v2-profile-segments-')));
  const savedTmp = process.env.TMPDIR;
  try {
    const yaml = fs.readFileSync(DEFAULT_TOKENMART_PROFILE_PATH, 'utf8');
    fs.mkdirSync(path.join(base, 'real', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(base, 'real', 'sub', 'profile.yaml'), yaml);
    fs.symlinkSync(path.join(base, 'real'), path.join(base, 'link'));
    const custom = clearLedgerProfile();

    // Grandparent symlink below the temp-directory anchor.
    assert.equal(loadTargetProfile(path.join(base, 'real', 'sub', 'profile.yaml')).project, 'tokenmart');
    assert.throws(() => loadTargetProfile(path.join(base, 'link', 'sub', 'profile.yaml')), /symlink/);
    assert.throws(() => writeEffectiveProfile(path.join(base, 'link', 'sub', 'control'), custom), /symlink/);
    assert.equal(fs.existsSync(path.join(base, 'real', 'sub', 'control')), false, 'nothing was created through the link');
    writeEffectiveProfile(path.join(base, 'real', 'sub', 'control'), custom);
    assert.throws(() => loadEffectiveProfile(path.join(base, 'link', 'sub', 'control')), /symlink/);
    assert.deepEqual(loadEffectiveProfile(path.join(base, 'real', 'sub', 'control')), custom);

    // A file in place of a control-directory segment is refused, not overwritten.
    fs.writeFileSync(path.join(base, 'real', 'file'), 'x');
    assert.throws(() => writeEffectiveProfile(path.join(base, 'real', 'file', 'control'), custom), /not a directory/);
    assert.throws(() => loadEffectiveProfile(path.join(base, 'real', 'file', 'control')), /not a directory/);
    // profile.json as a directory is refused for both write and load.
    const dirTarget = path.join(base, 'real', 'dir-target');
    fs.mkdirSync(path.join(dirTarget, 'profile.json'), { recursive: true });
    assert.throws(() => writeEffectiveProfile(dirTarget, custom), /not a regular file/);
    assert.throws(() => loadEffectiveProfile(dirTarget), /not a regular file/);
    assert.deepEqual(fs.readdirSync(dirTarget), ['profile.json'], 'no temp file is left behind');

    // Outside the working and temp anchors every segment from the filesystem root is checked.
    const anchor = path.join(base, 'anchor');
    fs.mkdirSync(anchor);
    process.env.TMPDIR = anchor;
    assert.equal(path.resolve(os.tmpdir()), anchor);
    assert.equal(loadTargetProfile(path.join(base, 'real', 'sub', 'profile.yaml')).project, 'tokenmart');
    assert.throws(() => loadTargetProfile(path.join(base, 'link', 'sub', 'profile.yaml')), /symlink/);
    assert.throws(() => writeEffectiveProfile(path.join(base, 'link', 'sub', 'control2'), custom), /symlink/);
    assert.throws(() => loadEffectiveProfile(path.join(base, 'link', 'sub', 'control')), /symlink/);
    assert.deepEqual(loadEffectiveProfile(path.join(base, 'real', 'sub', 'control')), custom);
    assert.equal(fs.existsSync(path.join(base, 'real', 'sub', 'control2')), false);
  } finally {
    if (savedTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTmp;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('profiles load and effective profiles round-trip when the working directory is the filesystem root', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-profile-rootcwd-'));
  try {
    fs.copyFileSync(DEFAULT_TOKENMART_PROFILE_PATH, path.join(dir, 'profile.yaml'));
    const moduleUrl = new URL('../profile.ts', import.meta.url).href;
    const code = [
      `const m = await import(${JSON.stringify(moduleUrl)});`,
      `const p = m.loadTargetProfile(${JSON.stringify(path.join(dir, 'profile.yaml'))});`,
      `m.writeEffectiveProfile(${JSON.stringify(path.join(dir, 'control'))}, p);`,
      `console.log(p.project, m.loadEffectiveProfile(${JSON.stringify(path.join(dir, 'control'))}).project);`,
    ].join(' ');
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      cwd: path.parse(dir).root,
      encoding: 'utf8',
    });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), 'tokenmart tokenmart');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the parity test reads the profile module from the repository it guards', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  assert.equal(path.resolve(here, '..', 'profiles', 'tokenmart.yaml'), DEFAULT_TOKENMART_PROFILE_PATH);
});
