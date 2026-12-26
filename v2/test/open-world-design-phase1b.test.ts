// Phase 1b of docs/adr/startup-onboarding-roadmap.md: open-world test design
// obligations and Schema v3 case suggestions. $0: no model, no network.
//
// What the source does not say is a question for the owner, never a test. The
// suite covers language cue packs, stated closure, grounded actors, states and
// events, vague wording and the v3 suggestion flow, each with its refusals.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  loadBuiltinTokenMartProfile,
  validateTargetProfile,
  writeEffectiveProfile,
  type TargetProfile,
} from '../profile.ts';
import {
  validateAreaCasesOutput,
  type AreaCasesOutput,
  type AtomicRule,
  type CaseStep,
  type Clarification,
  type StatementPart,
  type TestCase,
} from '../schemas.ts';
import { controlDirFor, type StatementEntry } from '../orchestrator/workspace.ts';
import { checkAreaCasesGate } from '../orchestrator/gates.ts';
import {
  checkAreaDesignObligations,
  detectAdvisoryTechniques,
  detectTriggeredTechniques,
  renderDesignCoverageMarkdown,
} from '../orchestrator/design-obligations.ts';
import { cuePack, LANGUAGE_PACK_IDS, profileLanguages } from '../orchestrator/cue-packs.ts';
import { resolveRuleClosure } from '../orchestrator/rule-closure.ts';
import { detectVagueCues, standardVaguenessQuestions, vaguenessAxes, vaguenessQuestions } from '../orchestrator/vagueness.ts';
import { buildAnalystPrompt } from '../prompts.ts';
import { loadRolesManifest } from '../roles.ts';
import { renderWorkspaceSkillGuide, WORKSPACE_SKILL_GUIDE_PATH } from '../skills/test-case-design/render.ts';
import { EMPTY_USAGE, FakeAdapter, type AdapterRegistry, type AdapterResult, type JobRequest } from '../adapters/index.ts';
import { runValidateOutput } from '../broker/validate-output.ts';
import {
  caseDigest,
  checkCaseSuggestionsGate,
  decideCaseSuggestion,
  loadCaseSuggestionsFailClosed,
  renderSuggestionsMarkdown,
  saveCaseSuggestionsAtomic,
  suggestCases,
  type CaseSuggestionItem,
} from '../case-suggestions.ts';
import { mergeSuggestionV3, sameRuleDefinition, sliceSuggestionContext } from '../case-suggestions-v3.ts';
import { DEFERRED_PART_REASON, isDeferredPart } from '../schemas-v3.ts';
import { buildPrdAnalysis } from '../prd-analysis.ts';
import { buildRunReport } from '../report.ts';

// ---------------------------------------------------------------- helpers

const S1 = 'BILL §1.1';
const S2 = 'BILL §1.2';
const R1 = `${S1}-R1`;
const R2 = `${S2}-R1`;

function rawProfile(testDesign: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    project: 'billing-desk',
    sources: {
      docs: [{ path: 'inputs/docs/prd.md', prefix: 'BILL', kind: 'prd' }],
      intake_mode: 'tagged-only',
      hierarchy: ['BILL'],
    },
    surfaces: {
      api: { base_url: 'http://127.0.0.1:4010', enabled: true },
      web: { base_url: 'http://127.0.0.1:5173', enabled: true },
    },
    target: { allow_hosts: ['127.0.0.1'], environment: 'bench' },
    actors: {
      admin: { secret_env: 'QA_TEST_CRED_ADMIN_TOKEN', role: 'admin' },
      viewer: { secret_env: 'QA_TEST_CRED_VIEWER_TOKEN', role: 'viewer' },
    },
    domain: { money_minor_units: 2, timezone: 'UTC', state_sets: { invoice: ['draft', 'sent', 'archived'] } },
    locators: { strategy: 'semantic-first', testids: ['invoice-total'] },
    harness: {
      prompt_facts: {
        tracker_statuses: 'Every in-scope ticket must be grouped or excluded.',
        analyst_service_note: 'Use only the services each rule needs.',
        api_helper_line: 'These are API cases: use the typed request helper.',
        web_locator_line: 'These are Web UI cases: use semantic locators.',
        spec_forbidden_line: 'NEVER weaken an active scenario mode.',
      },
    },
    test_design: { enforce: true, method: 'pinned-test-case-design-skill', ...testDesign },
    ...overrides,
  };
}

function profileWith(testDesign: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}): TargetProfile {
  const result = validateTargetProfile(rawProfile(testDesign, overrides));
  if ('errors' in result) throw new Error(result.errors.join('; '));
  return result.profile;
}

const EN = profileWith();
const TR = profileWith({ languages: ['tr'] });

const inventory = (...texts: string[]): StatementEntry[] =>
  texts.map((text, index) => ({ id: index === 0 ? S1 : S2, file: 'docs/prd.md', text }));

function step(id: string, source: string, opts: { refusal?: boolean; action?: string } = {}): CaseStep {
  return {
    kind: 'check',
    action: opts.action ?? (opts.refusal ? 'send the refused request' : 'send the allowed request'),
    expected: opts.refusal ? 'refused with 403' : 'accepted with 200',
    sources: [source],
    ...(opts.refusal ? { is_refusal: true, unchanged_checks: ['invoice unchanged'] } : {}),
    items: [
      {
        id,
        kind: 'expectation',
        text: opts.refusal ? 'invoice unchanged, status 403' : 'status 200',
        sources: [source],
        expected_kind: 'literal',
        expected_value: opts.refusal ? '403' : '200',
        ...(opts.refusal ? { role: 'unchanged' as const } : {}),
      },
    ],
  } as CaseStep;
}

function testCase(id: string, points: string[], opts: { refusal?: boolean; ruleId?: string; source?: string } = {}): TestCase {
  const ruleId = opts.ruleId ?? R1;
  return {
    id,
    title: `${points.join(', ')} ${opts.refusal ? 'refused' : 'accepted'}`,
    type: 'regression',
    suite: 'regression',
    group: 'invoices-01',
    tickets: [],
    status: 'ready',
    covers_rules: [ruleId],
    can_fail_rationale: 'A wrong permission would change an invoice without the right to.',
    design_targets: points.map((point) => ({ rule_id: ruleId, point })),
    steps: points.map((_, index) => step(`${id}.${index + 1}.a`, opts.source ?? S1, { refusal: opts.refusal })),
  };
}

const deleteRule = (design: Record<string, unknown> = {}): AtomicRule =>
  ({
    rule_id: R1,
    source: S1,
    condition: 'delete an invoice',
    expected: 'the invoice is deleted',
    rule_kind: 'rbac',
    design: { action: 'delete_invoice', allowed_actors: ['admin'], denied_status: 403, ...design },
  }) as AtomicRule;

const sendRule = (design: Record<string, unknown> = {}): AtomicRule =>
  ({
    rule_id: R1,
    source: S1,
    condition: 'send an invoice',
    expected: 'the invoice is sent',
    rule_kind: 'state_transition',
    design: {
      states: ['draft', 'sent'],
      events: ['send'],
      transitions: [{ from: 'draft', event: 'send', to: 'sent' }],
      ...design,
    },
  }) as AtomicRule;

const question = (id = 'C1', overrides: Partial<Clarification> = {}): Clarification => ({
  id,
  title: 'Who else may delete invoices?',
  kind: 'gap',
  gap: 'The source does not say whether other actors are refused.',
  sources: [S1],
  ...overrides,
});

function area(text: string, rule: AtomicRule, cases: TestCase[], clarifications: Clarification[] = []): AreaCasesOutput {
  return {
    schema_version: 3,
    area: 'invoices',
    statement_parts: [{ statement_id: S1, parts: [{ part_id: 'p1', text, kind: 'testable', rule_ids: [R1] }] }],
    rules: [rule],
    // A case of a state transition names its event.
    cases: rule.rule_kind === 'state_transition' ? cases.map((c) => ({ ...c, stimulus_contract: {
      kind: c.steps.every((s) => s.is_refusal === true) ? 'refusal-receipt' : 'state-change', stimulus_marker: 'send-invoice', stimulus_action: 'The admin sends the invoice through the desk',
      outcome_item_ids: [c.steps[0].items[0].id], discriminating_data: 'An invoice that is still a draft before the event',
    } })) : cases,
    clarifications,
  };
}

/** The whole Analyst gate, as the engine and the broker run it. */
function gate(out: AreaCasesOutput, profile: TargetProfile, statements: StatementEntry[]) {
  return checkAreaCasesGate(out, [], statements, new Set(['BD-1']), { profile, minSchemaVersion: 3 });
}

const gateText = (out: AreaCasesOutput, profile: TargetProfile, text: string): string[] =>
  gate(out, profile, inventory(text)).errors;

function assertRefused(errors: string[], pattern: RegExp): void {
  assert.ok(errors.some((error) => pattern.test(error)), `expected ${pattern} in:\n${errors.join('\n') || '(no errors)'}`);
}

// ---------------------------------------------------------------- 1. languages

test('test_design.languages is optional, defaults to English, and is refused when unknown, empty, duplicated or not a list', () => {
  assert.equal('languages' in EN.test_design, false, 'an omitted list is not written into the validated profile');
  assert.deepEqual([...profileLanguages(EN)], ['en']);
  assert.deepEqual([...profileLanguages(undefined)], ['en']);
  assert.equal('languages' in loadBuiltinTokenMartProfile().test_design, false);
  assert.deepEqual([...profileLanguages(TR)], ['tr']);
  assert.deepEqual([...profileLanguages(profileWith({ languages: ['en', 'tr'] }))], ['en', 'tr']);
  assert.deepEqual([...LANGUAGE_PACK_IDS], ['en', 'tr']);

  for (const languages of [['de'], ['en', 'de'], [], ['en', 'en'], 'tr', [1], [null], null, {}, ['EN'], [' tr']]) {
    const result = validateTargetProfile(rawProfile({ languages }));
    assert.ok('errors' in result, `${JSON.stringify(languages)} must be refused`);
    assert.match(result.errors.join('; '), /languages/, JSON.stringify(languages));
  }
});

test('Turkish boundary, permission and lifecycle wording triggers its technique only with the Turkish pack', () => {
  const cases: Array<[string, string]> = [
    ['en fazla 5000', 'boundary'],
    ['Tutar en fazla 5000 olabilir.', 'boundary'],
    ['Şifre en az 8 karakter olmalıdır.', 'boundary'],
    ['100 TL üstünde kargo ücretsizdir.', 'boundary'],
    ['MAKSİMUM 5 dosya yüklenir.', 'boundary'],
    ['Yöneticiler faturaları silebilir', 'rbac'],
    ['Faturaları sadece yöneticiler görür.', 'rbac'],
    ['Fatura durumu değişir.', 'state_transition'],
    ['Taslaktan onaya geçiş yapılır.', 'state_transition'],
  ];
  const both = profileWith({ languages: ['en', 'tr'] });
  for (const [text, technique] of cases) {
    assert.deepEqual(detectTriggeredTechniques(text, TR), [technique], text);
    assert.deepEqual(detectTriggeredTechniques(text, both), [technique], text);
  }
  assert.deepEqual(detectTriggeredTechniques('Yöneticiler faturaları silebilir', EN), []);
  // Look-alikes: "in this case", a summary, the word six.
  for (const text of ['Bu durumda sayfa yenilenir.', 'Sayfa bir özet gösterir.', 'Altı kategori vardır.']) {
    assert.deepEqual(detectTriggeredTechniques(text, TR), [], text);
  }
  assert.deepEqual(detectTriggeredTechniques('Admins can delete invoices', EN), ['rbac']);
  assert.deepEqual(detectTriggeredTechniques('A user uploads at most 5 files.', EN), ['boundary']);
  for (const id of LANGUAGE_PACK_IDS) {
    const pack = cuePack(id);
    assert.ok(pack.vague.verbs.length > 0 && pack.vague.qualifiers.length > 0 && pack.closure.phrases.length > 0, id);
  }
  // These two are hints: they never make a rule kind mandatory.
  assert.ok(Array.isArray(detectAdvisoryTechniques('Valid and invalid formats', EN)));
});

test('a Turkish limit is a boundary obligation of the gate: a plain rule is refused, a grounded one keeps its number', () => {
  const text = 'Fatura tutarı en fazla 5.000 olabilir.';
  const plain = { rule_id: R1, source: S1, condition: 'tutar', expected: 'kabul', rule_kind: 'plain' } as AtomicRule;
  const plainCase = { ...testCase('invoices-001', []), steps: [step('invoices-001.1.a', S1)] };
  assertRefused(gateText(area(text, plain, [plainCase]), TR, text), /boundary/);
  assert.deepEqual(gateText(area(text, plain, [plainCase]), EN, text), [], 'without the Turkish pack the limit is not seen');

  const boundary = (value: number): AtomicRule =>
    ({
      ...plain,
      rule_kind: 'boundary',
      design: { variable: 'tutar', value, unit: 'int', step: 1, allowed_side: 'lte' },
    }) as AtomicRule;
  const ungrounded = (value: number): string[] =>
    checkAreaDesignObligations(area(text, boundary(value), []), TR, inventory(text)).errors.filter((error) => error.includes('cited statement'));
  assert.deepEqual(ungrounded(5000), []);
  assert.equal(ungrounded(500).length, 1);
});

// ---------------------------------------------------------------- 2. stated closure

test('"Admins can delete invoices" asks the owner and forces no refusal case', () => {
  const text = 'Admins can delete invoices';
  const allowed = testCase('invoices-001', ['admin']);

  // Without the question the gate asks for it, and for nothing else.
  const silent = gateText(area(text, deleteRule(), [allowed]), EN, text);
  assert.equal(silent.length, 1, silent.join('\n'));
  assert.match(silent[0], /no cited source that says whether anonymous, viewer are refused/);
  assert.match(silent[0], /write no refusal case for them/);
  assert.match(silent[0], /design\.clarification_id/);

  const asked = area(text, deleteRule({ clarification_id: 'C1' }), [allowed], [question()]);
  const result = gate(asked, EN, inventory(text));
  assert.deepEqual(result.errors, []);
  const coverage = checkAreaDesignObligations(asked, EN, inventory(text));
  assert.deepEqual(coverage.rules[0].points.map((point) => point.point), ['admin']);
  assert.equal(coverage.rules[0].requires_negative_case, false);
  assert.equal(coverage.rules[0].closure?.status, 'open');
  assert.deepEqual(coverage.rules[0].closure?.unstated, ['anonymous', 'viewer']);

  // The question must exist, be a gap and name the statement it is about.
  assertRefused(gateText(area(text, deleteRule({ clarification_id: 'C9' }), [allowed], [question()]), EN, text), /clarification_id must reference a gap clarification: C9/);
  const unrelated = area(text, deleteRule({ clarification_id: 'C1' }), [allowed], [question('C1', { sources: [S2] })]);
  assertRefused(gate(unrelated, EN, inventory(text, 'Another statement.')).errors, /C1/);
});

test('a refusal case that no source backs is refused, whatever the rule calls itself', () => {
  const text = 'Admins can delete invoices';
  const cases = [testCase('invoices-001', ['admin']), testCase('invoices-002', ['viewer'], { refusal: true })];
  const errors = gateText(area(text, deleteRule({ clarification_id: 'C1' }), cases, [question()]), EN, text);
  assertRefused(errors, /invoices-002/);

  assertRefused(gateText(area(text, deleteRule({ closure: 'stated' }), cases), EN, text), /declares closure "stated" without a closure_quote/);
  assertRefused(gateText(area(text, deleteRule({ closure_quote: 'only admins' }), cases), EN, text), /closure_quote "only admins" is not in a cited statement/);
  assertRefused(
    gateText(area(text, deleteRule({ closure_quote: 'Admins can delete' }), cases), EN, text),
    /closure_quote "Admins can delete" holds no phrase that refuses/,
  );
  // The schema has no third value a model could use for a guess.
  const assumed = validateAreaCasesOutput(area(text, deleteRule({ closure: 'assumed' }), cases));
  assert.equal(assumed.ok, false);
  assertRefused(assumed.errors, /closure/);
});

test('"Only admins can delete invoices" requires a refusal case for every other actor', () => {
  const text = 'Only admins can delete invoices';
  const allowed = testCase('invoices-001', ['admin']);
  const missing = gateText(area(text, deleteRule(), [allowed]), EN, text);
  assertRefused(missing, /missing denied actor anonymous/);
  assertRefused(missing, /missing denied actor viewer/);

  const refusals = testCase('invoices-002', ['anonymous', 'viewer'], { refusal: true });
  assert.deepEqual(gateText(area(text, deleteRule(), [allowed, refusals]), EN, text), []);
  // The quote is optional, and it must be the source's own words.
  assert.deepEqual(gateText(area(text, deleteRule({ closure: 'stated', closure_quote: 'Only admins' }), [allowed, refusals]), EN, text), []);
  // A closed source cannot be declared open to skip the refusals.
  assertRefused(
    gateText(area(text, deleteRule({ closure: 'open', clarification_id: 'C1' }), [allowed], [question()]), EN, text),
    /declares closure "open", but cited statement BILL §1\.1 closes the rule \("Only"\)/,
  );
});

test('closure is read from the cited words: exclusive, partly stated, unclear or absent, in English and Turkish', () => {
  const closure = (text: string, profile: TargetProfile, design: Record<string, unknown> = {}) =>
    resolveRuleClosure(deleteRule(design), [{ id: S1, text }], profile)!;
  const all = ['anonymous', 'viewer'];
  const rows: Array<[TargetProfile, string, string, string[]]> = [
    [EN, 'Only admins can delete invoices.', 'stated', all],
    [EN, 'Admins can delete invoices; nobody else can.', 'stated', all],
    [EN, 'Admins can delete invoices. All other users are refused.', 'stated', all],
    [EN, 'No one except admins can delete invoices.', 'stated', all],
    [EN, 'Nobody other than an admin may delete invoices.', 'stated', all],
    [EN, 'Admins can delete invoices. No one but viewers can open the archive.', 'open', []],
    [EN, 'Admins can delete invoices; viewers cannot.', 'open', ['viewer']],
    [EN, 'Admins can only delete invoices.', 'open', []],
    [EN, 'Admins can delete invoices. Deleted invoices cannot be restored.', 'ambiguous', []],
    [TR, 'Yalnızca yöneticiler faturaları silebilir.', 'stated', all],
    [TR, 'FATURALARI SADECE YÖNETİCİLER SİLEBİLİR.', 'stated', all],
    [TR, 'Yöneticiler faturaları silebilir, başka hiç kimse silemez.', 'stated', all],
    [TR, 'Yöneticiler faturaları silebilir. Diğer kullanıcıların istekleri reddedilir.', 'stated', all],
    [TR, 'Yöneticiler dışında hiç kimse fatura silemez.', 'stated', all],
    [TR, 'Yöneticiler faturaları silebilir; görüntüleyiciler silemez.', 'open', ['viewer']],
    [TR, 'Yöneticiler faturaları silebilir', 'open', []],
    [TR, 'Yöneticiler faturaları silebilir. Silinen fatura geri alınamaz.', 'ambiguous', []],
  ];
  for (const [profile, text, status, refused] of rows) {
    const result = closure(text, profile);
    assert.equal(result.status, status, text);
    assert.deepEqual(result.refused, refused, text);
    assert.deepEqual(result.problems, [], text);
  }

  // An unclear denial is settled by the rule: quote it, or ask the owner.
  const unclear = 'Admins can delete invoices. Access is denied otherwise.';
  assert.deepEqual(closure('Unauthorized access is denied.', EN, { closure_quote: 'access is denied' }).refused, all);
  const settled = closure('Admins can delete invoices. Deleted invoices cannot be restored.', EN, { closure: 'open', clarification_id: 'C1' });
  assert.equal(settled.status, 'open');
  assert.deepEqual(settled.problems, []);
  assert.notEqual(closure(unclear, EN).status, 'open');
});

test('a partly closed rule needs the stated refusal and a question about the rest', () => {
  const text = 'Admins can delete invoices; viewers cannot.';
  const allowed = testCase('invoices-001', ['admin']);
  const viewer = testCase('invoices-002', ['viewer'], { refusal: true });
  const rule = deleteRule({ clarification_id: 'C1' });
  assert.deepEqual(gateText(area(text, rule, [allowed, viewer], [question()]), EN, text), []);
  assertRefused(gateText(area(text, rule, [allowed], [question()]), EN, text), /missing denied actor viewer/);
  const anonymous = testCase('invoices-003', ['anonymous'], { refusal: true });
  assertRefused(gateText(area(text, rule, [allowed, viewer, anonymous], [question()]), EN, text), /invoices-003/);
});

test('a lifecycle sentence closes its forbidden transitions only when the source says so', () => {
  const open = 'A draft invoice can be sent';
  const valid = testCase('invoices-001', ['draft->send->sent']);
  const silent = gateText(area(open, sendRule(), [valid]), EN, open);
  assert.equal(silent.length, 1, silent.join('\n'));
  assert.match(silent[0], /sent->send/);
  const lifecycleQuestion = question('C1', { title: 'What happens to a sent invoice?', gap: 'The source does not say what sending twice does.' });
  assert.deepEqual(gateText(area(open, sendRule({ clarification_id: 'C1' }), [valid], [lifecycleQuestion]), EN, open), []);
  const invented = testCase('invoices-002', ['sent->send'], { refusal: true });
  assertRefused(
    gateText(area(open, sendRule({ clarification_id: 'C1' }), [valid, invented], [lifecycleQuestion]), EN, open),
    /invoices-002/,
  );

  const closed = 'A draft invoice can be sent; nothing else changes its state.';
  assertRefused(gateText(area(closed, sendRule(), [valid]), EN, closed), /sent->send/);
  assert.deepEqual(gateText(area(closed, sendRule(), [valid, invented]), EN, closed), []);

  // A second cited statement may hold the closing sentence.
  const closing = 'No other event changes an invoice.';
  const twoSources = area(open, sendRule({ sources: [S2] }), [valid, invented]);
  assert.deepEqual(gate(twoSources, EN, inventory(open, closing)).errors, []);

  const turkish = 'Taslak fatura gönderilebilir, başka hiçbir işlem durumunu değiştirmez.';
  const turkishRule = sendRule({
    states: ['taslak', 'gönderildi'],
    events: ['gönder'],
    transitions: [{ from: 'taslak', event: 'gönder', to: 'gönderildi' }],
  });
  assert.equal(resolveRuleClosure(turkishRule, [{ id: S1, text: turkish }], TR)?.status, 'stated');
  assert.equal(resolveRuleClosure(turkishRule, [{ id: S1, text: 'Taslak fatura gönderilebilir.' }], TR)?.status, 'open');
});

test('the full Analyst gate accepts a gap question held by a rule and still refuses one nobody refers to', () => {
  const text = 'Admins can delete invoices';
  const out = area(text, deleteRule({ clarification_id: 'C1' }), [testCase('invoices-001', ['admin'])], [question(), question('C2', { title: 'Unrelated' })]);
  const errors = gateText(out, EN, text);
  assert.deepEqual(errors, ['gap clarification C2 is not referenced by any needs_clarification statement part']);
});

// ---------------------------------------------------------------- 3. grounding

test('an actor that neither the cited statement nor the profile knows is refused', () => {
  const text = 'Only admins can delete invoices';
  const errors = gateText(area(text, deleteRule({ allowed_actors: ['admin', 'auditor'] }), [testCase('invoices-001', ['admin', 'auditor'])]), EN, text);
  assertRefused(errors, /names actor "auditor" outside the target profile actor universe/);
  // The source may name an actor the profile has no account for yet.
  const named = 'Only admins and auditors can delete invoices';
  const grounded = gateText(area(named, deleteRule({ allowed_actors: ['admin', 'auditor'] }), [testCase('invoices-001', ['admin', 'auditor'])]), EN, named);
  assert.equal(grounded.some((error) => error.includes('"auditor"')), false, grounded.join('\n'));
});

test('a state or event that neither the cited statement nor the profile knows is refused', () => {
  const text = 'A draft invoice can be sent; nothing else changes its state.';
  const check = (design: Record<string, unknown>, profile = EN, source = text): string[] =>
    checkAreaDesignObligations(area(source, sendRule(design), []), profile, inventory(source)).errors.filter((error) => /"(paid|refund|archived|frozen|taslak|arşiv)"/.test(error));

  assert.deepEqual(check({}), []);
  assertRefused(check({ states: ['draft', 'sent', 'paid'] }), /"paid"/);
  assertRefused(check({ events: ['send', 'refund'] }), /"refund"/);
  assertRefused(
    check({ states: ['draft', 'sent', 'frozen'], transitions: [{ from: 'draft', event: 'send', to: 'sent' }, { from: 'sent', event: 'send', to: 'frozen' }] }),
    /"frozen"/,
  );
  // `archived` is a state of the profile's invoice set.
  assert.deepEqual(check({ states: ['draft', 'sent', 'archived'] }), []);
  assertRefused(check({ states: ['draft', 'sent', 'archived'] }, profileWith({}, { domain: { money_minor_units: 2, timezone: 'UTC', state_sets: { invoice: ['draft', 'sent'] } } })), /"archived"/);
  // Turkish endings and dotted capitals still ground the word.
  const turkish = 'TASLAĞI gönderir.';
  const noSets = profileWith({ languages: ['tr'] }, { domain: { money_minor_units: 2, timezone: 'UTC', state_sets: { invoice: ['gönderildi'] } } });
  const transitions = [{ from: 'taslak', event: 'gönder', to: 'gönderildi' }];
  assert.deepEqual(check({ states: ['taslak', 'gönderildi'], events: ['gönder'], transitions }, noSets, turkish), []);
  assertRefused(check({ states: ['taslak', 'gönderildi', 'arşiv'], events: ['gönder'], transitions }, noSets, turkish), /"arşiv"/);
});

// ---------------------------------------------------------------- 4. vagueness

test('vague English and Turkish sentences raise the same standard questions', () => {
  const pairs: Array<[string, string, string[]]> = [
    ['Users can manage invoices', 'Kullanıcılar faturaları yönetebilir', ['operations', 'actors', 'states', 'limits']],
    ['The system handles returns.', 'Sistem iadeleri ele alır.', ['operations', 'actors', 'states', 'limits']],
    ['Agents process refunds.', 'Temsilciler iadeleri işler.', ['operations', 'actors', 'states', 'limits']],
    ['The app supports exports.', 'Uygulama dışa aktarmayı destekler.', ['operations', 'actors', 'states', 'limits']],
    ['The list loads quickly', 'Liste hızlı yüklenir', ['threshold', 'conditions']],
    ['Files are stored securely.', 'Dosyalar güvenli saklanır.', ['threshold', 'conditions']],
    ['The form is user-friendly.', 'Form kullanıcı dostudur.', ['threshold', 'conditions']],
  ];
  for (const [english, turkish, axes] of pairs) {
    assert.deepEqual(vaguenessQuestions(english, EN).map((entry) => entry.axis), axes, english);
    assert.deepEqual(vaguenessQuestions(turkish, TR), vaguenessQuestions(english, EN), turkish);
  }
  assert.deepEqual(standardVaguenessQuestions().flatMap((entry) => entry.questions.map((item) => item.axis)), [
    'operations', 'actors', 'states', 'limits', 'threshold', 'conditions',
  ]);

  // Concrete wording, a measured quality, a label or a noun raises nothing.
  for (const text of ['Admins can delete invoices', 'The list loads quickly, within 2 seconds.', 'Click "Manage users".', 'The approval process has two steps.', 'See the business process rules.', 'Contact support for help.']) {
    assert.deepEqual(detectVagueCues(text, EN), [], text);
  }
  for (const text of ['Yöneticiler faturaları silebilir', 'Yönetim paneli açılır.', 'İşlem tamamlanır.', 'Destek ekibi yanıtlar.', 'Güvenlik ayarları açılır.']) {
    assert.deepEqual(detectVagueCues(text, TR), [], text);
  }
  assert.deepEqual(vaguenessAxes(detectVagueCues('Kullanıcılar faturaları yönetebilir', EN)), [], 'a pack that is off finds nothing');
});

test('a vague sentence becomes a question: testable is refused, a full question passes with no rules or cases', () => {
  for (const [profile, text] of [[EN, 'Users can manage invoices'], [TR, 'Kullanıcılar faturaları yönetebilir']] as const) {
    const out = (part: Partial<StatementPart>, clarifications: Clarification[]): AreaCasesOutput => ({
      schema_version: 3,
      area: 'invoices',
      statement_parts: [{ statement_id: S1, parts: [{ part_id: 'p1', text, kind: 'needs_clarification', ...part } as StatementPart] }],
      rules: [],
      cases: [],
      clarifications,
    });
    const asks = ['operations', 'actors', 'states', 'limits'] as const;
    const held = { clarification_id: 'C1' };
    assert.deepEqual(gateText(out(held, [question('C1', { asks: [...asks] })]), profile, text), []);
    assertRefused(gateText(out(held, [question('C1', { asks: ['operations', 'actors'] })]), profile, text), /must also ask about states, limits/);
    assertRefused(gateText(out(held, [question()]), profile, text), /must also ask about operations, actors, states, limits/);

    // An invented rule for it is refused with the questions to ask instead.
    const invented = area(text, { ...deleteRule(), condition: 'manage' }, [testCase('invoices-001', ['admin'])]);
    const errors = gateText(invented, profile, text);
    assertRefused(errors, /uses vague wording .* in a testable part; mark that part needs_clarification/);
    assert.equal(errors.some((error) => /boundary/.test(error)), false, 'no boundary is demanded from a vague sentence');

    const informational = gate(out({ kind: 'informational', reason: 'heading of the section' }, []), profile, inventory(text));
    assert.deepEqual(informational.errors, []);
    assert.match((informational.warnings ?? []).join('; '), /marked informational but uses vague wording/);
  }
});

test('vague wording stays testable only with a reason that the coverage report shows', () => {
  const text = 'Only admins can manage invoices';
  const withExempt = (reason?: string): AreaCasesOutput => {
    const out = area(text, deleteRule(), [testCase('invoices-001', ['admin']), testCase('invoices-002', ['anonymous', 'viewer'], { refusal: true })]);
    if (reason !== undefined) out.statement_parts![0].parts[0].vague_exempt = { reason };
    return out;
  };
  assertRefused(gateText(withExempt(), EN, text), /vague_exempt\.reason/);
  assertRefused(gateText(withExempt('n/a'), EN, text), /vague_exempt\.reason must explain/);
  const reason = 'BILL §1.2 lists manage as delete only';
  const statements = inventory(text, 'Managing an invoice means deleting it.');
  assert.deepEqual(gate(withExempt(reason), EN, statements).errors, []);
  assertRefused(gateText(withExempt(reason), EN, text), /repeats nothing the source says/);
  const coverage = checkAreaDesignObligations(withExempt(reason), EN, statements);
  assert.deepEqual(coverage.vague_statements[0].exempt_reasons, [reason]);
  assert.ok(renderDesignCoverageMarkdown(withExempt(reason), EN, statements).includes(reason));
});

test('the enforced Analyst prompt explains closure and the standard questions; the built-in prompt does not change', () => {
  const analyst = loadRolesManifest().roles.analyst;
  const enforced = buildAnalystPrompt(analyst, 'invoices', [], 'work/cases/invoices.json', [], EN);
  assert.match(enforced, /closure_quote/);
  assert.match(enforced, /or by a rule's design\.clarification_id/);
  assert.match(enforced, /\[operations\]/);
  assert.match(enforced, /\[threshold\]/);
  const builtin = buildAnalystPrompt(analyst, 'invoices', [], 'work/cases/invoices.json');
  assert.doesNotMatch(builtin, /closure_quote|vague_exempt|design\.clarification_id/);
});

// ---------------------------------------------------------------- 5. Schema v3 case suggestions

const DELETE_TEXT = 'Only admins can delete invoices';
const SEND_TEXT = 'Admins can send invoices';
const STATEMENTS = inventory(DELETE_TEXT, SEND_TEXT);

const existingArea = (): AreaCasesOutput =>
  area(DELETE_TEXT, deleteRule(), [testCase('invoices-001', ['admin']), testCase('invoices-002', ['anonymous', 'viewer'], { refusal: true })]);

const sendPermission = (design: Record<string, unknown> = {}): AtomicRule =>
  ({
    rule_id: R2,
    source: S2,
    condition: 'send an invoice',
    expected: 'the invoice is sent',
    rule_kind: 'rbac',
    design: { action: 'send_invoice', allowed_actors: ['admin'], denied_status: 403, clarification_id: 'C1', ...design },
  }) as AtomicRule;

const sendQuestion = (id = 'C1', overrides: Partial<Clarification> = {}): Clarification =>
  question(id, { title: 'Who else may send invoices?', gap: 'The source does not say whether other actors may send.', sources: [S2], ...overrides });

/** An open permission: one allowed actor, and a question about the others. */
function suggestion(caseId = 'invoices-010', overrides: Partial<AreaCasesOutput> = {}): AreaCasesOutput {
  const suggested = testCase(caseId, ['admin'], { ruleId: R2, source: S2 });
  suggested.steps[0].ui_targets = [{ role: 'button', name: 'Send invoice' }];
  return {
    schema_version: 3,
    area: 'invoices',
    statement_parts: [{ statement_id: S2, parts: [{ part_id: 'p1', text: SEND_TEXT, kind: 'testable', rule_ids: [R2] }] }],
    rules: [sendPermission()],
    cases: [suggested],
    clarifications: [sendQuestion('C1', { blocks_cases: [caseId] })],
    ...overrides,
  };
}

const tmpDirs: string[] = [];
process.on('exit', () => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const readJson = <T>(file: string): T => JSON.parse(fs.readFileSync(file, 'utf8')) as T;
function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

function workspace(opts: { profile?: TargetProfile | null; cases?: AreaCasesOutput | null } = {}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-open-world-'));
  tmpDirs.push(root);
  const ws = path.join(root, 'ws');
  fs.mkdirSync(path.join(ws, 'work', 'cases'), { recursive: true });
  writeJson(path.join(ws, 'inputs', 'statement-inventory.json'), { statements: STATEMENTS });
  writeJson(path.join(ws, 'inputs', 'tracker', 'all-tickets.json'), {
    clock: '2026-12-23T00:00:00.000Z',
    active_sprints: [],
    tickets: [{ key: 'BD-1', status: 'ready for test', type: 'story' }],
  });
  const profile = opts.profile === undefined ? EN : opts.profile;
  if (profile) writeEffectiveProfile(controlDirFor(ws), profile);
  const cases = opts.cases === undefined ? existingArea() : opts.cases;
  if (cases) writeJson(path.join(ws, 'work', 'cases', `${cases.area}.json`), cases);
  return ws;
}

const casesFile = (ws: string): string => path.join(ws, 'work', 'cases', 'invoices.json');

function adapters(...outputs: unknown[]): { fake: FakeAdapter; registry: AdapterRegistry } {
  const fake: FakeAdapter = new FakeAdapter((req: JobRequest): AdapterResult => ({
    status: 'ok',
    parsed: outputs[Math.min(fake.calls.length, outputs.length) - 1],
    usage: EMPTY_USAGE('fake'),
    toolTrace: [],
    denials: [],
    provider: req.provider,
    model: req.model,
  }));
  return { fake, registry: { opencode: fake, fake } };
}

const suggestionGate = (out: unknown, opts: Record<string, unknown> = {}) =>
  checkCaseSuggestionsGate(out, {
    area: 'invoices',
    inventory: STATEMENTS,
    ticketKeys: new Set(['BD-1']),
    profile: EN,
    existingArea: existingArea(),
    ...opts,
  });

test('v3 suggestion: generated, checked by the broker with the same gate, promoted into a v3 area', async () => {
  const ws = workspace();
  const { fake, registry } = adapters(suggestion());
  const result = await suggestCases(ws, { area: 'invoices', adapters: registry, maxRetries: 0 });
  assert.deepEqual(result.added.map((item) => item.case.id), ['invoices-010']);
  const item = result.added[0];
  assert.equal(item.v3_context?.schema_version, 3);
  assert.deepEqual(item.v3_context?.statement_parts, suggestion().statement_parts);
  assert.deepEqual(item.v3_context?.clarifications, suggestion().clarifications);
  assert.equal(item.case_digest, caseDigest(item.case, item.rules, item.v3_context));
  const table = renderSuggestionsMarkdown([item]);
  assert.match(table, /## Owner questions these suggestions add\n\n- .*: Who else may send invoices\?/);
  assert.doesNotMatch(renderSuggestionsMarkdown([{ ...item, v3_context: undefined }]), /Owner questions/);

  // Prompt: v3 shape, method, semantic UI targets, existing typed rules, and one case per promotion.
  const [call] = fake.calls;
  assert.match(call.prompt, /schema_version: 3/);
  assert.match(call.prompt, /"schema_version":3/);
  assert.match(call.prompt, /ui_targets/);
  assert.match(call.prompt, /closure_quote/);
  assert.match(call.prompt, /reviewed and promoted on its own/);
  assert.ok(call.prompt.includes(JSON.stringify(deleteRule())), 'the existing rule is shown with its design');
  assert.ok(call.prompt.includes(JSON.stringify(existingArea().statement_parts)));
  assert.ok(call.contextFiles.includes(WORKSPACE_SKILL_GUIDE_PATH));
  assert.equal(fs.readFileSync(path.join(ws, WORKSPACE_SKILL_GUIDE_PATH), 'utf8'), renderWorkspaceSkillGuide());

  // Broker: the pinned context runs the same gate, and a damaged pin fails closed.
  const outputPath = 'work/case-suggestions/invoices.json';
  const validate = (output: unknown, gateContext: Record<string, unknown> = call.gateContext!) => {
    writeJson(path.join(ws, outputPath), output);
    return runValidateOutput({
      jobId: call.jobId,
      role: 'analyst',
      area: 'invoices',
      allowedTools: ['validate_output'],
      workspaceDir: ws,
      controlDir: controlDirFor(ws),
      outputPath,
      gateContext: JSON.parse(JSON.stringify(gateContext)),
    });
  };
  assert.deepEqual((await validate(suggestion())).errors, []);
  const inventedRefusal = suggestion();
  inventedRefusal.cases.push(testCase('invoices-011', ['viewer'], { refusal: true, ruleId: R2, source: S2 }));
  assert.equal((await validate(inventedRefusal)).ok, false);
  assert.equal((await validate({ ...suggestion(), schema_version: 2 })).ok, false);
  const pin = call.gateContext as Record<string, any>;
  const { existing_area: _area, ...withoutArea } = pin.case_suggestions;
  for (const damaged of [
    { ...pin, profile: undefined },
    { ...pin, min_schema_version: undefined },
    { ...pin, case_suggestions: withoutArea },
    { ...pin, case_suggestions: { ...pin.case_suggestions, existing_area: { schema_version: 3 } } },
  ]) {
    const refused = await validate(suggestion(), damaged);
    assert.equal(refused.ok, false);
    assert.match(refused.errors.join('; '), /pinned no analyst schema v3 case-suggestion gate context/);
  }
  fs.rmSync(path.join(ws, 'work', 'case-suggestions'), { recursive: true });

  // Promotion keeps every v3 field, and the merged file passes the whole gate.
  const decided = decideCaseSuggestion(ws, { id: item.id, status: 'accepted' });
  assert.equal(decided.promoted, true);
  const merged = readJson<AreaCasesOutput>(casesFile(ws));
  assert.equal(merged.schema_version, 3);
  assert.deepEqual(merged.rules, [deleteRule(), sendPermission()]);
  assert.deepEqual(merged.cases.at(-1), suggestion().cases[0]);
  assert.deepEqual(merged.clarifications, suggestion().clarifications);
  assert.deepEqual(merged.statement_parts?.map((entry) => entry.statement_id), [S1, S2]);
  assert.equal(merged.statement_parts?.[1].parts[0].part_id, 'p1-2', 'a taken part id gets a free one');
  assert.deepEqual(gate(merged, EN, STATEMENTS).errors, []);
  assert.equal(loadCaseSuggestionsFailClosed(ws).items[0].promoted, true);
});

test('v3 suggestion: an ungrounded refusal, a missing question or an undeclared test id goes back to the model', async () => {
  const refusal = suggestion();
  refusal.cases = [testCase('invoices-010', ['admin'], { ruleId: R2, source: S2 })];
  refusal.cases[0].design_targets!.push({ rule_id: R2, point: 'viewer' });
  refusal.cases[0].steps.push(step('invoices-010.2.a', S2, { refusal: true }));
  assertRefused(suggestionGate(refusal).errors, /case invoices-010 cannot be promoted: .*viewer/);

  const unasked = suggestion('invoices-010', { rules: [sendPermission({ clarification_id: undefined })], clarifications: [] });
  assertRefused(suggestionGate(JSON.parse(JSON.stringify(unasked))).errors, /cannot be promoted: .*no cited source that says whether anonymous, viewer are refused/);

  const testId = suggestion();
  testId.cases[0].steps[0].ui_testids = ['send-button'];
  assertRefused(suggestionGate(testId).errors, /names test id "send-button", which the target profile does not declare; name the element in ui_targets/);
  testId.cases[0].steps[0].ui_testids = ['invoice-total'];
  assert.deepEqual(suggestionGate(testId).errors, []);

  const fabricated = suggestion('invoices-010', { rules: [sendPermission({ allowed_actors: ['admin', 'auditor'] })] });
  assertRefused(suggestionGate(fabricated).errors, /"auditor"/);

  // Retry: the first answer's errors reach the second prompt.
  const ws = workspace();
  const { fake, registry } = adapters(testIdOnly(), suggestion());
  const result = await suggestCases(ws, { area: 'invoices', adapters: registry, maxRetries: 1 });
  assert.equal(fake.calls.length, 2);
  assert.match(fake.calls[1].prompt, /does not declare; name the element in ui_targets/);
  assert.equal(result.added.length, 1);

  function testIdOnly(): AreaCasesOutput {
    const out = suggestion();
    out.cases[0].steps[0].ui_testids = ['send-button'];
    return out;
  }
});

test('v3 suggestion: the gate needs the area file, a v3 output and a rule that keeps its definition', () => {
  assertRefused(suggestionGate(suggestion(), { existingArea: undefined }).errors, /existingArea is required/);
  const v2 = { ...suggestion(), schema_version: 2 };
  assert.equal(suggestionGate(v2).ok, false);
  const { schema_version: _version, ...v1 } = suggestion();
  assert.equal(suggestionGate(v1).ok, false);

  // Another case for an existing rule copies that rule and its statement parts.
  const reuse = existingArea();
  reuse.cases = [testCase('invoices-010', ['admin'])];
  assert.deepEqual(suggestionGate(reuse, { existingRules: [deleteRule()] }).errors, []);
  const redefined = existingArea();
  redefined.cases = reuse.cases;
  redefined.rules = [deleteRule({ denied_status: 404 })];
  assertRefused(suggestionGate(redefined, { existingRules: [deleteRule()] }).errors, /redefines a rule already defined for area invoices/);

  // Only the question id may differ: an area renumbers it on promotion.
  assert.equal(sameRuleDefinition(sendPermission(), sendPermission({ clarification_id: 'C7' })), true);
  assert.equal(sameRuleDefinition(sendPermission(), JSON.parse(JSON.stringify(sendPermission({ clarification_id: undefined })))), false);
});

test('v3 suggestion: a new rule on a statement the area already splits joins its parts', () => {
  const base = existingArea();
  const extra: AtomicRule = { ...deleteRule(), rule_id: `${S1}-R2`, condition: 'delete an invoice through the API' };
  const out = existingArea();
  out.rules = [extra];
  out.statement_parts![0].parts[0].rule_ids = [R1, extra.rule_id];
  const single = testCase('invoices-010', ['admin'], { ruleId: extra.rule_id });
  single.design_targets!.push({ rule_id: extra.rule_id, point: 'viewer' }, { rule_id: extra.rule_id, point: 'anonymous' });
  single.steps.push(step('invoices-010.2.a', S1, { refusal: true }), step('invoices-010.3.a', S1, { refusal: true }));
  out.cases = [single];
  const check = suggestionGate(out);
  assert.deepEqual(check.errors, []);

  const { merged, errors } = mergeSuggestionV3(base, {
    area: 'invoices',
    testCase: single,
    rules: [extra],
    context: { schema_version: 3, statement_parts: out.statement_parts!, clarifications: [] },
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(merged.statement_parts![0].parts[0].rule_ids, [R1, extra.rule_id]);
  assert.deepEqual(base, existingArea(), 'the current area is never changed in place');

  const resplit = JSON.parse(JSON.stringify(out)) as AreaCasesOutput;
  resplit.statement_parts![0].parts = [
    { part_id: 'p1', text: 'Only admins', kind: 'informational', reason: 'names the actor only' },
    { part_id: 'p2', text: 'can delete invoices', kind: 'testable', rule_ids: [extra.rule_id] },
  ];
  assertRefused(suggestionGate(resplit).errors, /split differently in work\/cases\/invoices\.json/);
});

test('v3 suggestion: a taken question id is renumbered, the same question is reused, and siblings stay apart', async () => {
  // The area already asks something else as C1.
  const base = existingArea();
  base.statement_parts!.push({
    statement_id: S2,
    parts: [{ part_id: 'p2', text: SEND_TEXT, kind: 'testable', rule_ids: [R2] }],
  });
  base.rules.push(sendPermission());
  base.cases.push(testCase('invoices-003', ['admin'], { ruleId: R2, source: S2 }));
  base.clarifications = [sendQuestion()];
  const context = (clarifications: Clarification[]) => ({ schema_version: 3 as const, statement_parts: [], clarifications });
  const same = mergeSuggestionV3(base, {
    area: 'invoices',
    testCase: testCase('invoices-010', ['admin'], { ruleId: R2, source: S2 }),
    rules: [sendPermission({ clarification_id: 'C4' })],
    context: context([sendQuestion('C4')]),
  });
  assert.deepEqual(same.errors, []);
  assert.deepEqual(same.merged.clarifications.map((entry) => entry.id), ['C1']);

  // Two suggestions of one run share a new rule and a question; the area has its own C1.
  const ws = workspace({ cases: { ...existingArea(), ...vagueStatement() } });
  const both = suggestion('invoices-010');
  both.cases.push(testCase('invoices-011', ['admin'], { ruleId: R2, source: S2 }));
  both.clarifications[0].blocks_cases = ['invoices-010', 'invoices-011'];
  const { registry } = adapters(both);
  const STATEMENTS3 = [...STATEMENTS, { id: 'BILL §1.3', file: 'docs/prd.md', text: 'Users can manage invoices' }];
  writeJson(path.join(ws, 'inputs', 'statement-inventory.json'), { statements: STATEMENTS3 });
  const result = await suggestCases(ws, { area: 'invoices', adapters: registry, maxRetries: 0 });
  assert.deepEqual(result.added.map((item) => item.v3_context?.clarifications[0].blocks_cases), [['invoices-010'], ['invoices-011']]);
  for (const item of result.added) decideCaseSuggestion(ws, { id: item.id, status: 'accepted' });
  const merged = readJson<AreaCasesOutput>(casesFile(ws));
  assert.deepEqual(merged.clarifications.map((entry) => [entry.id, entry.title]), [
    ['C1', 'What does manage mean?'],
    ['C2', 'Who else may send invoices?'],
  ]);
  assert.equal((merged.rules.at(-1)!.design as { clarification_id?: string }).clarification_id, 'C2');
  assert.equal(merged.rules.length, 2, 'the shared rule is stored once');
  assert.deepEqual(gate(merged, EN, STATEMENTS3).errors, []);

  function vagueStatement(): Pick<AreaCasesOutput, 'statement_parts' | 'clarifications'> {
    return {
      statement_parts: [
        ...existingArea().statement_parts!,
        { statement_id: 'BILL §1.3', parts: [{ part_id: 'v1', text: 'Users can manage invoices', kind: 'needs_clarification', clarification_id: 'C1' }] },
      ],
      clarifications: [question('C1', { title: 'What does manage mean?', sources: ['BILL §1.3'], asks: ['operations', 'actors', 'states', 'limits'] })],
    };
  }
});

test('v3 suggestion: an edit is checked like the model output and promoted with its context', async () => {
  const ws = workspace();
  const { registry } = adapters(suggestion());
  const { added } = await suggestCases(ws, { area: 'invoices', adapters: registry, maxRetries: 0 });
  const before = fs.readFileSync(casesFile(ws), 'utf8');

  const refused = testCase('invoices-010', ['admin', 'viewer'], { ruleId: R2, source: S2 });
  refused.steps[1] = step('invoices-010.2.a', S2, { refusal: true });
  assert.throws(() => decideCaseSuggestion(ws, { id: added[0].id, status: 'edited', editedCase: refused }), /edited case is invalid: .*viewer/);
  assert.equal(fs.readFileSync(casesFile(ws), 'utf8'), before);
  assert.equal(loadCaseSuggestionsFailClosed(ws).items[0].status, 'pending');

  // The stored context has no statement part or question for a rule the edit makes up.
  const newRule = { ...sendPermission(), rule_id: `${S2}-R2` };
  const withNewRule = testCase('invoices-010', ['admin'], { ruleId: newRule.rule_id, source: S2 });
  assert.throws(
    () => decideCaseSuggestion(ws, { id: added[0].id, status: 'edited', editedCase: withNewRule, editedRules: [newRule] }),
    /edited case is invalid/,
  );
  assert.equal(fs.readFileSync(casesFile(ws), 'utf8'), before);

  const edited = { ...suggestion('invoices-020').cases[0], title: 'Admin sends an invoice' };
  const decided = decideCaseSuggestion(ws, { id: added[0].id, status: 'edited', editedCase: edited });
  const merged = readJson<AreaCasesOutput>(casesFile(ws));
  assert.equal(merged.schema_version, 3);
  assert.equal(merged.cases.at(-1)?.title, 'Admin sends an invoice');
  assert.deepEqual(merged.clarifications[0].blocks_cases, ['invoices-020'], 'the question follows the new case id');
  assert.equal(decided.item.case_digest, caseDigest(decided.item.case, decided.item.rules, decided.item.v3_context));
});

test('v3 suggestion: an enforced project without an area file gets a complete v3 file', async () => {
  const ws = workspace({ cases: null });
  const { fake, registry } = adapters(suggestion());
  const { added } = await suggestCases(ws, { area: 'invoices', adapters: registry, maxRetries: 0 });
  assert.equal((fake.calls[0].gateContext as Record<string, any>).case_suggestions.existing_area, null);
  decideCaseSuggestion(ws, { id: added[0].id, status: 'accepted' });
  const file = readJson<AreaCasesOutput>(casesFile(ws));
  assert.deepEqual(file, suggestion());
  assert.deepEqual(gate(file, EN, STATEMENTS).errors, []);
});

test('v3 suggestion: a v3 area file is enough, even when the profile does not enforce test design', async () => {
  const ws = workspace({ profile: profileWith({ enforce: false }) });
  const v2Shaped = { ...suggestion(), schema_version: 2 };
  const { fake, registry } = adapters(v2Shaped, suggestion());
  const { added } = await suggestCases(ws, { area: 'invoices', adapters: registry, maxRetries: 1 });
  assert.equal(fake.calls.length, 2);
  decideCaseSuggestion(ws, { id: added[0].id, status: 'accepted' });
  assert.equal(readJson<AreaCasesOutput>(casesFile(ws)).schema_version, 3);
});

test('regression: a suggestion written for an older schema never enters a v3 area', () => {
  const ws = workspace();
  const rule = { rule_id: R2, source: S2, condition: 'send an invoice', expected: 'sent' } as AtomicRule;
  const old = JSON.parse(JSON.stringify(testCase('invoices-010', ['admin'], { ruleId: R2, source: S2 }))) as Record<string, any>;
  delete old.design_targets;
  for (const entry of old.steps) for (const checkItem of entry.items) {
    checkItem.source = checkItem.sources[0];
    delete checkItem.sources;
  }
  const item: CaseSuggestionItem = {
    id: 'sug-invoices-invoices-010',
    area: 'invoices',
    status: 'pending',
    focus: null,
    suggested_at: '2026-12-23T00:00:00.000Z',
    decided_by: null,
    decided_at: null,
    rationale: null,
    promoted: false,
    promoted_at: null,
    case_digest: caseDigest(old as TestCase, [rule]),
    case: old as TestCase,
    rules: [rule],
  };
  saveCaseSuggestionsAtomic(controlDirFor(ws), { version: 1, items: [item] });
  const before = fs.readFileSync(casesFile(ws), 'utf8');
  assert.throws(() => decideCaseSuggestion(ws, { id: item.id, status: 'accepted' }), /older schema, but area invoices needs schema_version 3; reject it and run suggest-cases again/);
  assert.equal(fs.readFileSync(casesFile(ws), 'utf8'), before);
  // Rejecting it stays possible, and that is all the owner has to do.
  assert.equal(decideCaseSuggestion(ws, { id: item.id, status: 'rejected', rationale: 'older schema' }).item.status, 'rejected');
});

test('regression: an area that must be redone first is refused before any model call', async () => {
  const v2Area = { schema_version: 2, area: 'invoices', statement_parts: [], rules: [], cases: [], clarifications: [] };
  const oldRule = { rule_id: R1, source: S1, condition: 'delete an invoice', expected: 'deleted' };
  const oldCase = JSON.parse(JSON.stringify(testCase('invoices-001', []))) as Record<string, any>;
  delete oldCase.design_targets;
  oldCase.steps = [{ kind: 'check', action: 'delete', expected: 'deleted', sources: [S1], items: [{ id: 'invoices-001.1.a', kind: 'expectation', text: 'deleted', source: S1, expected_kind: 'literal', expected_value: 'deleted' }] }];
  const ws = workspace({
    cases: {
      ...v2Area,
      statement_parts: [{ statement_id: S1, parts: [{ part_id: 'p1', text: DELETE_TEXT, kind: 'testable', rule_ids: [R1] }] }],
      rules: [oldRule],
      cases: [oldCase],
    } as unknown as AreaCasesOutput,
  });
  const { fake, registry } = adapters(suggestion());
  await assert.rejects(() => suggestCases(ws, { area: 'invoices', adapters: registry }), /has schema_version 2, but these suggestions need schema_version 3; run the analyst for area invoices again/);

  const broken = existingArea();
  broken.cases.pop();
  const brokenWs = workspace({ cases: broken });
  await assert.rejects(() => suggestCases(brokenWs, { area: 'invoices', adapters: registry }), /does not pass the current Schema v3 gate; .*missing denied actor/);
  assert.equal(fake.calls.length, 0);
});

test('a damaged v3 ledger entry fails closed', async () => {
  const ws = workspace();
  const { registry } = adapters(suggestion());
  await suggestCases(ws, { area: 'invoices', adapters: registry, maxRetries: 0 });
  const ledgerFile = path.join(controlDirFor(ws), 'case-suggestions.json');
  const original = readJson<Record<string, any>>(ledgerFile);
  const damage = (change: (item: Record<string, any>) => void): void => {
    const copy = JSON.parse(JSON.stringify(original));
    change(copy.items[0]);
    writeJson(ledgerFile, copy);
  };
  for (const [change, pattern] of [
    [(item: any) => { item.v3_context.clarifications[0].gap = 'changed after review'; }, /digest/],
    [(item: any) => { item.v3_context.extra = 1; }, /unknown field extra/],
    [(item: any) => { item.v3_context.schema_version = 2; }, /schema_version must be 3/],
    [(item: any) => { item.v3_context = null; }, /v3_context must be an object/],
    [(item: any) => { delete item.v3_context; }, /./],
  ] as const) {
    damage(change);
    assert.throws(() => decideCaseSuggestion(ws, { id: 'sug-invoices-invoices-010', status: 'accepted' }), pattern);
  }
});

test('a Schema v2 workspace keeps its suggestion flow: same pin, no guide, no v3 fields', async () => {
  const ws = workspace({ profile: null, cases: null });
  const rule = { rule_id: R2, source: S2, condition: 'send an invoice', expected: 'sent' };
  const v2Case = JSON.parse(JSON.stringify(testCase('invoices-010', [], { ruleId: R2, source: S2 }))) as Record<string, any>;
  delete v2Case.design_targets;
  v2Case.steps = [{ kind: 'check', action: 'send', expected: 'sent', sources: [S2], items: [{ id: 'invoices-010.1.a', kind: 'expectation', text: 'sent', source: S2, expected_kind: 'literal', expected_value: 'sent' }] }];
  const output = {
    schema_version: 2,
    area: 'invoices',
    statement_parts: [{ statement_id: S2, parts: [{ part_id: 'p1', text: SEND_TEXT, kind: 'testable', rule_ids: [R2] }] }],
    rules: [rule],
    cases: [v2Case],
    clarifications: [],
  };
  const { fake, registry } = adapters(output);
  const { added } = await suggestCases(ws, { area: 'invoices', adapters: registry, requireSchemaV2: true, maxRetries: 0 });
  assert.deepEqual(fake.calls[0].gateContext, {
    groups: [],
    statements: STATEMENTS,
    ticket_keys: ['BD-1'],
    require_v2: true,
    case_suggestions: { area: 'invoices', max_cases: 5, existing_rules: [] },
  });
  assert.doesNotMatch(fake.calls[0].prompt, /schema_version: 3|closure_quote/);
  assert.equal(fs.existsSync(path.join(ws, WORKSPACE_SKILL_GUIDE_PATH)), false);
  assert.equal('v3_context' in added[0], false);
  decideCaseSuggestion(ws, { id: added[0].id, status: 'accepted' });
  assert.equal(readJson<AreaCasesOutput>(casesFile(ws)).cases.length, 1);
});

// ---------------------------------------------------------------- 6. nothing the source says is lost or turned around

const closureOf = (text: string, profile: TargetProfile, design: Record<string, unknown> = {}) =>
  resolveRuleClosure(deleteRule(design), [{ id: S1, text }], profile)!;

/** The profile with one more signed-in actor, so a table or phrase can leave somebody undecided. */
const withEditor = (languages: string[] = ['en']): TargetProfile =>
  profileWith({ languages }, {
    actors: {
      admin: { secret_env: 'QA_TEST_CRED_ADMIN_TOKEN', role: 'admin' },
      viewer: { secret_env: 'QA_TEST_CRED_VIEWER_TOKEN', role: 'viewer' },
      editor: { secret_env: 'QA_TEST_CRED_EDITOR_TOKEN', role: 'editor' },
    },
  });

test('closure "open" keeps every refusal the source states and settles only unclear phrases', () => {
  const open = { closure: 'open', clarification_id: 'C1' };
  for (const [profile, text] of [
    [EN, 'Admins can delete invoices; viewers cannot.'],
    [TR, 'Yöneticiler faturaları silebilir; görüntüleyiciler silemez.'],
  ] as const) {
    const result = closureOf(text, profile, open);
    assert.deepEqual([result.status, result.refused, result.unstated, result.problems], ['open', ['viewer'], ['anonymous'], []], text);

    // The gate therefore still asks for the viewer's refusal case.
    const allowed = testCase('invoices-001', ['admin']);
    const viewer = testCase('invoices-002', ['viewer'], { refusal: true });
    assertRefused(gateText(area(text, deleteRule(open), [allowed], [question()]), profile, text), /missing denied actor viewer/);
    assert.deepEqual(gateText(area(text, deleteRule(open), [allowed, viewer], [question()]), profile, text), []);
  }

  // Everybody refused by name is a closed rule too, and it cannot be called open.
  const named = closureOf('Admins can delete invoices; viewers and visitors cannot.', profileWith({ languages: ['en', 'tr'] }), open);
  assert.deepEqual(named.unstated, []);
  assertRefused(named.problems, /declares closure "open", but cited statement BILL §1\.1 closes the rule \("cannot"\)/);
  // A phrase that refuses something else is still the rule's to settle.
  assert.deepEqual(closureOf('Admins can delete invoices. Deleted invoices cannot be restored.', EN, open).refused, []);
  // "But" separates who may from who may not.
  assert.deepEqual(closureOf('Viewers can read invoices but editors cannot.', withEditor(), open).refused, ['editor']);

  // The same for a lifecycle: the named pair stays refused.
  const lifecycle = resolveRuleClosure(sendRule({ ...open, events: ['send', 'edit'] }), [{ id: S1, text: 'A draft invoice can be sent. A sent invoice cannot be edited.' }], EN)!;
  assert.deepEqual(lifecycle.refused, ['sent->edit']);
  assert.deepEqual(lifecycle.problems, []);
});

test('Turkish "X dışında hiç kimse" lets X through: a rule for somebody else is a contradiction, never a refusal of X', () => {
  const viewerRule = { allowed_actors: ['viewer'] };
  for (const text of [
    'Yöneticiler dışında hiç kimse fatura silemez.',
    'Yöneticiler dışındaki kullanıcılar fatura silemez.',
    'Yöneticiler haricinde kimse fatura silemez.',
    'Yönetici rolü haricindeki tüm kullanıcılar fatura silemez.',
    'Yöneticilerden başka hiç kimse fatura silemez.',
    'YÖNETİCİLER DIŞINDA HİÇ KİMSE FATURA SİLEMEZ.',
  ]) {
    const matching = closureOf(text, TR);
    assert.deepEqual([matching.status, matching.refused, matching.problems], ['stated', ['anonymous', 'viewer'], []], text);

    const mismatched = closureOf(text, TR, viewerRule);
    assert.equal(mismatched.refused.includes('admin'), false, text);
    assertRefused(mismatched.problems, /contradicts design\.allowed_actors: .* lets only admin through, but the rule allows viewer/);
    // Neither a quote nor "open" makes the mismatch go away.
    assert.notDeepEqual(closureOf(text, TR, { ...viewerRule, closure: 'open', clarification_id: 'C1' }).problems, [], text);
  }
  const text = 'Yöneticiler dışında hiç kimse fatura silemez.';
  const wrong = area(text, deleteRule(viewerRule), [testCase('invoices-001', ['viewer']), testCase('invoices-002', ['admin', 'anonymous'], { refusal: true })]);
  assertRefused(gateText(wrong, TR, text), /contradicts design\.allowed_actors/);

  // No actor before the phrase: it does not say who is let through.
  assert.equal(closureOf('Mesai saatleri dışında hiç kimse fatura silemez.', TR).status, 'ambiguous');
  // "Apart from them" points back to the actors named before.
  const pronoun = 'Yöneticiler faturaları silebilir, bunların dışında hiç kimse silemez.';
  assert.deepEqual(closureOf(pronoun, TR).refused, ['anonymous', 'viewer']);
  assert.deepEqual(closureOf(pronoun, TR, viewerRule).refused, []);
});

test('Turkish "sadece" and "yalnızca" close the actors only when they limit the actor', () => {
  const all = ['anonymous', 'viewer'];
  const rows: Array<[string, string, string[]]> = [
    // They limit what admins do: nothing is said about the others.
    ['Yöneticiler sadece faturaları silebilir.', 'open', []],
    ['Yöneticiler yalnızca faturaları silebilir.', 'open', []],
    ['Yöneticiler, sadece faturaları silebilir.', 'open', []],
    ['Yönetici sadece faturaları silebilir.', 'open', []],
    ['Yöneticiler faturaları sadece silebilir.', 'open', []],
    ['Yöneticiler sadece taslak faturaları silebilir.', 'open', []],
    ['Yöneticiler sadece görüntüleyicilerin faturalarını silebilir.', 'open', []],
    ['Yöneticiler sadece görüntüleyicileri silebilir.', 'open', []],
    // They limit who acts, wherever the actor stands after them.
    ['Sadece yöneticiler faturaları silebilir.', 'stated', all],
    ['Yalnızca yöneticiler taslak faturaları silebilir.', 'stated', all],
    ['Faturaları sadece yöneticiler silebilir.', 'stated', all],
    ['Faturalar yalnızca yöneticiler tarafından silinebilir.', 'stated', all],
    ['Sadece yönetici yetkisine sahip kullanıcılar fatura silebilir.', 'stated', all],
    ['Tüm kullanıcılar faturaları görebilir ama sadece yöneticiler silebilir.', 'stated', all],
    ['Fatura silmek için sadece yöneticilere izin verilir.', 'stated', all],
    // About the invoices, not about who deletes them.
    ['Sadece müşteri faturaları silinebilir.', 'ambiguous', []],
  ];
  for (const [text, status, refused] of rows) {
    const result = closureOf(text, TR);
    assert.deepEqual([result.status, result.refused, result.problems], [status, refused, []], text);
  }
  const text = 'Yöneticiler sadece faturaları silebilir.';
  const asked = area(text, deleteRule({ clarification_id: 'C1' }), [testCase('invoices-001', ['admin'])], [question()]);
  assert.deepEqual(gateText(asked, TR, text), []);
});

test('an "only" phrase that disagrees with allowed_actors is reported, and an actor it lets through is never refused', () => {
  const rows: Array<[TargetProfile, string, Record<string, unknown>, RegExp, string]> = [
    [EN, 'Only viewers can delete invoices.', {}, /lets only viewer through, but the rule allows admin/, 'viewer'],
    [TR, 'Sadece görüntüleyiciler faturaları silebilir.', {}, /lets only viewer through, but the rule allows admin/, 'viewer'],
    [EN, 'Nobody except viewers can delete invoices.', {}, /lets only viewer through/, 'viewer'],
    [EN, 'Requests from non-viewers are refused.', {}, /lets only viewer through/, 'viewer'],
    [EN, 'Only admins and viewers can delete invoices.', {}, /also lets viewer through, whom the rule leaves out/, 'viewer'],
    [EN, 'Only admins can delete invoices.', { allowed_actors: ['admin', 'viewer'] }, /does not let viewer through, whom the rule allows/, 'admin'],
  ];
  for (const [profile, text, design, problem, letThrough] of rows) {
    const result = closureOf(text, profile, design);
    assertRefused(result.problems, problem);
    assert.equal(result.refused.includes(letThrough), false, text);
    // "Open" is no way around it.
    assertRefused(closureOf(text, profile, { ...design, closure: 'open', clarification_id: 'C1' }).problems, problem);
  }
  const text = 'Only viewers can delete invoices';
  const wrong = area(text, deleteRule(), [testCase('invoices-001', ['admin']), testCase('invoices-002', ['anonymous', 'viewer'], { refusal: true })]);
  assertRefused(gateText(wrong, EN, text), /rule BILL §1\.1-R1 cited statement BILL §1\.1 contradicts design\.allowed_actors/);

  // A phrase about another action, or about people in general, is no contradiction.
  const quiet: Array<[string, Record<string, unknown>, string, string[]]> = [
    ['Admins can delete invoices. Only viewers can open the archive.', {}, 'open', []],
    ['Only admins can delete invoices. Only admins and viewers can open the archive.', {}, 'stated', ['anonymous', 'viewer']],
    ['Not only admins can delete invoices.', {}, 'open', []],
    ['Admins can only manage viewers.', {}, 'open', []],
    ['Only users with the admin role can delete invoices.', {}, 'stated', ['anonymous', 'viewer']],
    ['Only signed-in users can delete invoices.', { allowed_actors: ['admin', 'viewer'] }, 'stated', ['anonymous']],
    ['Only signed-in users can delete invoices.', {}, 'ambiguous', []],
    ['Viewers can delete invoices; nobody else can.', {}, 'ambiguous', []],
  ];
  for (const [sentence, design, status, refused] of quiet) {
    const result = closureOf(sentence, EN, design);
    assert.deepEqual([result.status, result.refused, result.problems], [status, refused, []], sentence);
  }
});

test('a permission table refuses only the actors it says no to', () => {
  const profile = withEditor();
  const row = (cells: string, design: Record<string, unknown> = {}, target = profile) => closureOf(`Delete invoice; ${cells}`, target, design);
  assert.deepEqual(row('Admin: Yes; Viewer: No; Editor: No').refused, ['anonymous', 'editor', 'viewer'], 'a full table refuses whom it leaves out');

  const omitted = row('Admin: Yes; Viewer: Yes; Editor: No');
  assert.deepEqual(omitted.refused, ['anonymous', 'editor']);
  assertRefused(omitted.problems, /permission table in BILL §1\.1 contradicts design\.allowed_actors: it allows viewer \("Viewer: Yes"\), which the rule leaves out/);
  assert.deepEqual(row('Admin: Yes; Viewer: Yes; Editor: No', { allowed_actors: ['admin', 'viewer'] }).problems, []);
  assertRefused(row('Admin: No; Viewer: No; Editor: Yes').problems, /it refuses admin/);

  for (const condition of ['Own invoices', 'Yes, own invoices']) {
    const limited = row(`Admin: Yes; Viewer: ${condition}; Editor: No`);
    assert.deepEqual([limited.refused, limited.unstated, limited.problems], [['anonymous', 'editor'], ['viewer'], []], condition);
  }
  // A partial table decides only the rows it has, in Turkish too.
  assert.deepEqual(row('Admin: Yes; Viewer: No').refused, ['viewer']);
  const turkish = row('Yönetici: Evet; Görüntüleyici: Evet; Editör: Hayır', {}, withEditor(['tr']));
  assert.deepEqual(turkish.refused, ['anonymous', 'editor']);
  assertRefused(turkish.problems, /it allows viewer/);
});

test('closure_quote is compared in whole words and without regard to Turkish capitals', () => {
  const loud = 'YALNIZCA YÖNETİCİLER SİLEBİLİR.';
  const quoted = closureOf(loud, TR, { closure: 'stated', closure_quote: 'Yalnızca yöneticiler' });
  assert.deepEqual([quoted.status, quoted.refused, quoted.problems], ['stated', ['anonymous', 'viewer'], []]);
  assert.deepEqual(closureOf('Yalnızca yöneticiler silebilir.', TR, { closure_quote: 'YALNIZCA YÖNETİCİLER' }).problems, []);

  for (const slice of ['Only admi', 'nly admins']) {
    assertRefused(closureOf('Only admins can delete invoices.', EN, { closure_quote: slice }).problems, /is not in a cited statement/);
  }
  assertRefused(
    closureOf('Invoices are commonly deleted by admins only.', EN, { closure_quote: 'commonly deleted' }).problems,
    /holds no phrase that refuses the other actors/,
  );
  // A rule that allows everybody has nobody left to refuse, so there is nothing to quote.
  const everybody = { allowed_actors: ['admin', 'anonymous', 'viewer'], closure: 'stated' };
  assert.deepEqual(closureOf('Everybody can delete invoices.', EN, everybody).problems, []);
});

/** One statement split into parts, with an rbac rule on the testable ones. */
function splitArea(parts: Array<Partial<StatementPart>>, clarifications: Clarification[] = []): AreaCasesOutput {
  return {
    schema_version: 3,
    area: 'invoices',
    statement_parts: [
      {
        statement_id: S1,
        parts: parts.map((part, index) => ({ part_id: `p${index + 1}`, kind: 'testable', ...(part.kind === undefined ? { rule_ids: [R1] } : {}), ...part }) as StatementPart),
      },
    ],
    rules: [{ rule_id: R1, source: S1, condition: 'open the page', expected: 'the page opens', rule_kind: 'plain' } as AtomicRule],
    cases: [{ ...testCase('invoices-001', []), steps: [step('invoices-001.1.a', S1)] }],
    clarifications,
  };
}

test('a vague wording that the split cuts in two still belongs to both parts', () => {
  for (const [profile, first, second, cue] of [
    [EN, 'The page loads as soon', 'as possible.', 'as soon as possible'],
    [TR, 'Kullanıcı', 'dostu bir form.', 'Kullanıcı dostu'],
    [TR, 'Liste en kısa', 'sürede yüklenir.', 'en kısa sürede'],
  ] as const) {
    const text = `${first} ${second}`;
    const both = gateText(splitArea([{ text: first }, { text: second }]), profile, text);
    assertRefused(both, new RegExp(`uses vague wording \\("${cue}"\\) in a testable part`));

    // Asking about one half does not make the other half concrete.
    const asks: Clarification['asks'] = ['threshold', 'conditions'];
    const waiting = { kind: 'needs_clarification' as const, clarification_id: 'C1' };
    assertRefused(gateText(splitArea([{ text: first }, { text: second, ...waiting }], [question('C1', { asks })]), profile, text), /in a testable part/);
    const asked = splitArea([{ text: first, ...waiting }, { text: second, ...waiting }], [question('C1', { asks })]);
    asked.rules = [];
    asked.cases = [];
    assert.deepEqual(gateText(asked, profile, text), []);
  }
  // Parts that hold none of the wording are left alone.
  const text = 'The page shows the total. The page loads quickly.';
  const clean = splitArea(
    [{ text: 'The page shows the total.' }, { text: 'The page loads quickly.', kind: 'needs_clarification', clarification_id: 'C1' }],
    [question('C1', { asks: ['threshold', 'conditions'] })],
  );
  assert.deepEqual(gateText(clean, EN, text), []);
});

test('the question about a vague statement cites it', () => {
  const text = 'Users can manage invoices';
  const out = (sources: string[]): AreaCasesOutput => ({
    ...splitArea([{ text, kind: 'needs_clarification', clarification_id: 'C1' }], [question('C1', { sources, asks: ['operations', 'actors', 'states', 'limits'] })]),
    rules: [],
    cases: [],
  });
  const statements = inventory(text, 'Another statement.');
  assertRefused(gate(out([S2]), EN, statements).errors, /gap clarification C1 asks about the vague wording of statement BILL §1\.1, so its sources must include BILL §1\.1/);
  assert.deepEqual(gate(out([S2, S1]), EN, statements).errors, []);
});

test('a vague_exempt reason repeats the source; rubber stamps, hidden characters and long text are refused', () => {
  const text = 'Only admins can manage invoices';
  const withReason = (reason: string): AreaCasesOutput => {
    const out = area(text, deleteRule(), [testCase('invoices-001', ['admin']), testCase('invoices-002', ['anonymous', 'viewer'], { refusal: true })]);
    out.statement_parts![0].parts[0].vague_exempt = { reason };
    return out;
  };
  const statements = inventory(text, 'Managing an invoice means deleting it.');
  for (const stamp of ['already concrete', 'source is clear', 'The source is clear.', 'owner approved', 'The owner has approved this wording', 'zaten somut', 'Kaynak yeterince açık', 'Ürün sahibi onayladı']) {
    assertRefused(gate(withReason(stamp), EN, statements).errors, /vague_exempt\.reason must explain what the source makes concrete/);
  }
  // Many words, none of them the source's.
  assertRefused(gate(withReason('everyone here agrees about this behaviour'), EN, statements).errors, /repeats nothing the source says/);
  assertRefused(gate(withReason('manage has one obvious outcome'), EN, statements).errors, /repeats nothing the source says/);
  assert.deepEqual(gate(withReason('BILL §1.2 lists manage as delete only'), EN, statements).errors, []);

  const hidden = ['line one lists delete\nand hides line two', 'BILL §1.2 lists ‮delete', 'BILL §1.2 lists de​lete', 'BILL §1.2 lists \u001B[31mdelete'];
  for (const reason of hidden) {
    assertRefused(gate(withReason(reason), EN, statements).errors, /vague_exempt\.reason must be a single line without control, bidi or zero-width characters/);
    const quoted = area(text, deleteRule({ closure_quote: reason }), []);
    assertRefused(validateAreaCasesOutput(quoted).errors, /closure_quote must be a single line without control, bidi or zero-width characters/);
  }
  const long = `BILL §1.2 lists delete ${'x'.repeat(400)}`;
  assertRefused(gate(withReason(long), EN, statements).errors, /vague_exempt\.reason must be at most 400 characters/);
  assertRefused(validateAreaCasesOutput(area(text, deleteRule({ closure_quote: long }), [])).errors, /closure_quote must be at most 400 characters/);

  // The report never repeats a hidden character, whatever field it comes from.
  const report = renderDesignCoverageMarkdown(withReason('BILL §1.2 lists ‮del​ete | <b>only</b>'), EN, statements);
  assert.doesNotMatch(report, /[​-‏‪-‮]/u);
  assert.match(report, /del ete \\\| &lt;b>only/);
});

test('a vague part is informational only with a reason why it is no requirement, and the report says so', () => {
  const text = 'Users can manage invoices';
  const withReason = (reason: string): AreaCasesOutput => ({ ...splitArea([{ text, kind: 'informational', reason }]), rules: [], cases: [] });
  for (const hollow of ['not needed right now', 'covered already by the team', 'this is quite clear', 'no test is useful here']) {
    assertRefused(gateText(withReason(hollow), EN, text), /in an informational part whose reason does not say why it is no requirement/);
    assert.match(renderDesignCoverageMarkdown(withReason(hollow), EN, inventory(text)), /\| incomplete \|/);
  }
  const statements = inventory(text, 'Admins can delete invoices');
  for (const reason of ['heading of the section', `${S2} says what is possible`, 'faturalar bölümünün başlığı']) {
    const result = gate(withReason(reason), EN, statements);
    assert.deepEqual(result.errors, [], reason);
    assert.match((result.warnings ?? []).join('; '), /marked informational but uses vague wording/);
    const report = renderDesignCoverageMarkdown(withReason(reason), EN, statements);
    assert.ok(report.includes(`read as no requirement: ${reason} | informational (warning) |`), report);
  }
});

test('a Turkish number measures a quality only with a whole unit', () => {
  for (const text of ['5 sistem hızlı çalışır', '3 dkk içinde hızlı açılır', '2 sayfa hızlı yüklenir', '5 bitki hızlı büyür', '4 mbit hızlı akar']) {
    assert.deepEqual(detectVagueCues(text, TR).map((cue) => cue.cue), ['hızlı'], text);
  }
  for (const text of ['5 saniyede hızlı yüklenir', '3 saniyelik hızlı geçiş', '200 ms içinde hızlı açılır', '2 sn hızlı', '2 dakikadan hızlı', '5 mb dosya hızlı iner', '3 adımda hızlı kayıt']) {
    assert.deepEqual(detectVagueCues(text, TR), [], text);
  }
});

test('a state set grounds a state, never an event', () => {
  const text = 'A draft invoice can be sent; nothing else changes its state.';
  const errors = (design: Record<string, unknown>, profile = EN, source = text): string[] =>
    checkAreaDesignObligations(area(source, sendRule(design), []), profile, inventory(source)).errors.filter((error) => /names (?:state|event) /.test(error));
  // `archived` is a state of the profile: that says nothing about an "archived" event.
  assert.deepEqual(errors({ states: ['draft', 'sent', 'archived'] }), []);
  assertRefused(errors({ events: ['send', 'archived'] }), /names event "archived", which is in no cited source; an event comes from the cited text, never from domain\.state_sets/);
  assert.deepEqual(errors({ events: ['send', 'archive'] }, EN, 'A draft invoice can be sent or archived; nothing else changes its state.'), []);

  // A state set in Turkish capitals is the same word.
  const loud = profileWith({ languages: ['tr'] }, { domain: { money_minor_units: 2, timezone: 'UTC', state_sets: { invoice: ['ONAYLI', 'gönderildi'] } } });
  const approved = { states: ['onaylı', 'gönderildi'], events: ['gönder'], transitions: [{ from: 'onaylı', event: 'gönder', to: 'gönderildi' }] };
  assert.deepEqual(errors(approved, loud, 'Fatura gönderilebilir.'), []);
});

test('Turkish words are the same through inflection, not through derivation', () => {
  const pack = cuePack('tr');
  const same = (textWord: string, designWord: string): boolean => {
    const plain = (word: string): string => pack.fold(word).toLowerCase();
    return pack.sameWord(plain(textWord), plain(designWord));
  };
  for (const [textWord, designWord] of [
    ['AÇIK', 'açık'], ['açığı', 'açık'], ['açıktır', 'açık'], ['TASLAĞI', 'taslak'], ['taslaktan', 'taslak'], ['iptali', 'iptal'],
    ['gönderilebilir', 'gönder'], ['gönderilen', 'gönderildi'], ['gönderme', 'gönder'], ['silinemez', 'sil'], ['onaylıyor', 'onayla'],
    ['onaylanan', 'onaylandı'], ['reddedilen', 'reddedildi'], ['ödenmiş', 'ödendi'],
  ]) {
    assert.equal(same(textWord, designWord), true, `${textWord} is a form of ${designWord}`);
  }
  for (const [textWord, designWord] of [
    ['açıklama', 'açık'], ['açıkladı', 'açık'], ['açıklık', 'açık'], ['satıcı', 'sat'], ['satıcı', 'satıldı'], ['gönderici', 'gönder'],
    ['taslaklık', 'taslak'], ['onaycı', 'onay'],
  ]) {
    assert.equal(same(textWord, designWord), false, `${textWord} is not a form of ${designWord}`);
  }
  const noSets = profileWith({ languages: ['tr'] }, { domain: { money_minor_units: 2, timezone: 'UTC', state_sets: { invoice: ['gönderildi'] } } });
  const design = { states: ['açık', 'gönderildi'], events: ['gönder'], transitions: [{ from: 'açık', event: 'gönder', to: 'gönderildi' }] };
  const grounding = (text: string): string[] =>
    checkAreaDesignObligations(area(text, sendRule(design), []), noSets, inventory(text)).errors.filter((error) => error.includes('"açık"'));
  assert.equal(grounding('Açıklama alanı olan fatura gönderilir.').length, 1);
  assert.deepEqual(grounding('Açık fatura gönderilir.'), []);
});

test('a part that waits for the owner hides no limit from a plain rule', () => {
  const waiting = { kind: 'needs_clarification' as const, clarification_id: 'C1' };
  const flagged = (parts: Array<Partial<StatementPart>>, text: string): string[] => gateText(splitArea(parts, [question()]), EN, text);

  // The limit is cut out of its own clause.
  for (const [first, second] of [
    ['Uploads', 'are limited to 500 dollars.'],
    ['Uploads and', 'images up to 5 megabytes are accepted.'],
  ]) {
    assertRefused(flagged([{ text: first }, { text: second, ...waiting }], `${first} ${second}`), /triggers boundary but declares rule_kind "plain"/);
  }
  // A sentence or a joined clause of its own is the owner's question, not the rule's.
  for (const [first, second] of [
    ['The page opens.', 'Uploads are limited to 500 dollars.'],
    ['The page shows every upload', 'but uploads are limited to 500 dollars.'],
  ]) {
    assert.deepEqual(flagged([{ text: first }, { text: second, ...waiting }], `${first} ${second}`), []);
  }
  // No testable part at all: the rule cites a statement that was read as holding no requirement.
  const text = 'Uploads are limited to 500 dollars.';
  const none = splitArea([{ text, ...waiting }], [question()]);
  const errors = checkAreaDesignObligations(none, EN, inventory(text)).errors;
  assertRefused(errors, /cites statement BILL §1\.1, which has no testable part/);
  assertRefused(errors, /triggers boundary/);
});

// ---------------------------------------------------------------- 7. suggestions that share a statement

const R3 = `${S2}-R2`;
const TWO_ACTIONS = 'Admins can send invoices. Admins can print invoices.';
const TWO_STATEMENTS = inventory(DELETE_TEXT, TWO_ACTIONS);

const printPermission = (design: Record<string, unknown> = {}): AtomicRule =>
  ({
    ...sendPermission(),
    rule_id: R3,
    condition: 'print an invoice',
    expected: 'the invoice is printed',
    design: { action: 'print_invoice', allowed_actors: ['admin'], denied_status: 403, clarification_id: 'C2', ...design },
  }) as AtomicRule;

/** Two new rules on two parts of one statement, each covered by its own case. */
function splitSuggestion(): AreaCasesOutput {
  return {
    schema_version: 3,
    area: 'invoices',
    statement_parts: [
      {
        statement_id: S2,
        parts: [
          { part_id: 's1', text: 'Admins can send invoices.', kind: 'testable', rule_ids: [R2] },
          { part_id: 's2', text: 'Admins can print invoices.', kind: 'testable', rule_ids: [R3] },
        ],
      },
    ],
    rules: [sendPermission(), printPermission()],
    cases: [testCase('invoices-010', ['admin'], { ruleId: R2, source: S2 }), testCase('invoices-011', ['admin'], { ruleId: R3, source: S2 })],
    clarifications: [sendQuestion(), sendQuestion('C2', { title: 'Who else may print invoices?', gap: 'The source does not say whether other actors may print.' })],
  };
}

function splitWorkspace(cases: AreaCasesOutput | null = existingArea()): string {
  const ws = workspace({ cases });
  writeJson(path.join(ws, 'inputs', 'statement-inventory.json'), { statements: TWO_STATEMENTS });
  return ws;
}

test('v3 suggestion: two cases that split the rules of one statement are promoted one after the other', async () => {
  for (const order of [[0, 1], [1, 0]]) {
    for (const start of [existingArea(), null]) {
      const ws = splitWorkspace(start);
      const { registry } = adapters(splitSuggestion());
      const { added } = await suggestCases(ws, { area: 'invoices', adapters: registry, maxRetries: 0 });
      assert.deepEqual(added.map((item) => item.case.id), ['invoices-010', 'invoices-011']);
      for (const [index, item] of added.entries()) {
        // Each context reads the whole statement and is schema-valid on its own.
        const parts = item.v3_context!.statement_parts[0].parts;
        assert.equal(parts.map((part) => part.text).join(' '), TWO_ACTIONS);
        assert.deepEqual(parts.map(isDeferredPart), index === 0 ? [false, true] : [true, false]);
        assert.deepEqual(item.rules.map((rule) => rule.rule_id), [index === 0 ? R2 : R3]);
        assert.deepEqual(validateAreaCasesOutput({ schema_version: 3, area: 'invoices', rules: item.rules, cases: [item.case], ...item.v3_context }).errors, []);
      }

      const [first, second] = order.map((index) => added[index]);
      decideCaseSuggestion(ws, { id: first.id, status: 'accepted' });
      const halfway = readJson<AreaCasesOutput>(casesFile(ws));
      const waiting = halfway.statement_parts!.find((entry) => entry.statement_id === S2)!.parts.filter(isDeferredPart);
      assert.equal(waiting.length, 1);
      // The open half is a requirement without a rule, not a remark.
      const analysis = buildPrdAnalysis(ws).statements.find((entry) => entry.id === S2)!;
      assert.equal(analysis.covered, false);
      assert.deepEqual(analysis.uncovered_parts, waiting.map((part) => part.text));
      const counts = buildRunReport(ws).security.partsWithoutRule;
      assert.deepEqual([counts.informational, counts.uncovered], [0, 1]);

      decideCaseSuggestion(ws, { id: second.id, status: 'accepted' });
      const merged = readJson<AreaCasesOutput>(casesFile(ws));
      const parts = merged.statement_parts!.find((entry) => entry.statement_id === S2)!.parts;
      assert.deepEqual(parts.map((part) => [part.kind, part.rule_ids, part.reason]), [['testable', [R2], undefined], ['testable', [R3], undefined]]);
      assert.deepEqual(merged.rules.map((rule) => rule.rule_id).sort(), [...(start ? [R1] : []), R2, R3].sort());
      assert.deepEqual(gate(merged, EN, TWO_STATEMENTS).errors, [], 'nothing is deferred any more, so the plain Analyst gate accepts the file');
    }
  }
});

test('v3 suggestion: a person can edit a split suggestion, and a later run takes up the open half', async () => {
  const ws = splitWorkspace();
  const { registry } = adapters(splitSuggestion());
  const { added } = await suggestCases(ws, { area: 'invoices', adapters: registry, maxRetries: 0 });
  decideCaseSuggestion(ws, { id: added[0].id, status: 'edited', editedCase: { ...added[0].case, title: 'Admin sends an invoice' } });
  decideCaseSuggestion(ws, { id: added[1].id, status: 'rejected', rationale: 'write it again' });

  const later = splitSuggestion();
  later.rules = [printPermission()];
  later.cases = [testCase('invoices-012', ['admin'], { ruleId: R3, source: S2 })];
  later.clarifications = [later.clarifications[1]];
  const next = adapters(later);
  const again = await suggestCases(ws, { area: 'invoices', adapters: next.registry, maxRetries: 0 });
  assert.match(next.fake.calls[0].prompt, /becomes testable when your rule answers it/);
  decideCaseSuggestion(ws, { id: again.added[0].id, status: 'accepted' });
  assert.deepEqual(gate(readJson<AreaCasesOutput>(casesFile(ws)), EN, TWO_STATEMENTS).errors, []);
});

test('a model may not defer a part itself, in a suggestion or in the Analyst output', () => {
  const dodge = splitSuggestion();
  dodge.rules.pop();
  dodge.cases.pop();
  dodge.clarifications.pop();
  dodge.statement_parts![0].parts[1] = { part_id: 's2', text: 'Admins can print invoices.', kind: 'informational', reason: DEFERRED_PART_REASON };
  assertRefused(gate(dodge, EN, TWO_STATEMENTS).errors, /part "s2" is marked deferred, which only a promoted case suggestion may do/);
  assertRefused(suggestionGate(dodge, { inventory: TWO_STATEMENTS }).errors, /part "s2" is marked deferred/);
});

test('v3 suggestion: the context carries the statements of design.sources', () => {
  const S3 = 'BILL §1.3';
  const out = suggestion('invoices-010', {
    rules: [sendPermission({ sources: [S3], clarification_id: undefined })],
    clarifications: [],
  });
  out.statement_parts!.push({ statement_id: S3, parts: [{ part_id: 'p3', text: 'Nobody else can.', kind: 'informational', reason: `closes ${S2} and names no action` }] });
  const context = sliceSuggestionContext(out, 'invoices-010', out.rules, null);
  assert.deepEqual(context.statement_parts.map((entry) => entry.statement_id), [S2, S3]);
  const { merged } = mergeSuggestionV3(existingArea(), { area: 'invoices', testCase: out.cases[0], rules: out.rules, context });
  assert.deepEqual(merged.statement_parts!.map((entry) => entry.statement_id), [S1, S2, S3]);
});

test('covers_rules names a rule of the same output, also when rules[] is empty', () => {
  const { schema_version: _version, ...plain } = existingArea();
  for (const schemaVersion of [undefined, 2, 3]) {
    const out = { ...plain, ...(schemaVersion === undefined ? {} : { schema_version: schemaVersion }), rules: [], cases: [testCase('invoices-010', ['admin'])] };
    assertRefused(validateAreaCasesOutput(JSON.parse(JSON.stringify(out))).errors, /covers_rules references unknown rule_id: BILL §1\.1-R1/);
  }
  assert.equal(suggestionGate({ ...suggestion(), rules: [] }).ok, false);
});

test('v3 suggestion: the gate and the broker pin fail closed without a profile or the known questions', async () => {
  assertRefused(suggestionGate(suggestion(), { profile: undefined }).errors, /gate options\.profile is required for schema_version 3 \(fail-closed\)/);

  const ws = workspace();
  const { fake, registry } = adapters(suggestion());
  await suggestCases(ws, { area: 'invoices', adapters: registry, maxRetries: 0 });
  const pin = fake.calls[0].gateContext as Record<string, any>;
  assert.deepEqual(pin.case_suggestions.existing_questions, []);
  const outputPath = 'work/case-suggestions/invoices.json';
  writeJson(path.join(ws, outputPath), suggestion());
  for (const existingQuestions of [undefined, 'none', [{ rule_id: R2 }]]) {
    const refused = await runValidateOutput({
      jobId: fake.calls[0].jobId,
      role: 'analyst',
      area: 'invoices',
      allowedTools: ['validate_output'],
      workspaceDir: ws,
      controlDir: controlDirFor(ws),
      outputPath,
      gateContext: JSON.parse(JSON.stringify({ ...pin, case_suggestions: { ...pin.case_suggestions, existing_questions: existingQuestions } })),
    });
    assertRefused(refused.errors, /case_suggestions\.existing_questions/);
  }
});

test('v3 suggestion: a rule that asks a different question is a different rule', async () => {
  const other = sendQuestion('C1', { title: 'May viewers send invoices at night?', gap: 'The source has no hours.' });
  assert.equal(sameRuleDefinition(sendPermission(), sendPermission(), sendQuestion(), sendQuestion('C1', { blocks_cases: ['invoices-010'] })), true);
  assert.equal(sameRuleDefinition(sendPermission(), sendPermission({ clarification_id: 'C4' }), sendQuestion(), sendQuestion('C4')), true);
  assert.equal(sameRuleDefinition(sendPermission(), sendPermission(), sendQuestion(), other), false);

  // In the gate: an open suggestion already asks another question for this rule.
  const known = { existingRules: [sendPermission()], existingQuestions: [{ rule_id: R2, question: other }] };
  assertRefused(suggestionGate(suggestion(), known).errors, /redefines a rule already defined for area invoices/);
  assert.deepEqual(suggestionGate(suggestion(), { ...known, existingQuestions: [{ rule_id: R2, question: sendQuestion('C5') }] }).errors, []);

  // The next run gets the question of the open suggestion pinned beside its rule.
  const ws = workspace();
  const { registry } = adapters(suggestion());
  await suggestCases(ws, { area: 'invoices', adapters: registry, maxRetries: 0 });
  const changed = suggestion('invoices-011', { clarifications: [other] });
  const next = adapters(changed);
  await assert.rejects(() => suggestCases(ws, { area: 'invoices', adapters: next.registry, maxRetries: 0 }), /redefines a rule already defined/);
  const pin = next.fake.calls[0].gateContext as Record<string, any>;
  assert.deepEqual(pin.case_suggestions.existing_questions.map((entry: any) => [entry.rule_id, entry.question.title]), [[R2, 'Who else may send invoices?']]);

  // On promotion the area's own question decides, and the shared one collects the cases it blocks.
  const base = mergeSuggestionV3(existingArea(), partsOf(suggestion('invoices-010'))).merged;
  assertRefused(mergeSuggestionV3(base, partsOf(changed)).errors, /already exists in work\/cases\/invoices\.json with a different definition/);
  const shared = mergeSuggestionV3(base, partsOf(suggestion('invoices-011')));
  assert.deepEqual(shared.errors, []);
  assert.deepEqual(shared.merged.clarifications.map((entry) => entry.blocks_cases), [['invoices-010', 'invoices-011']]);

  function partsOf(out: AreaCasesOutput) {
    return { area: 'invoices', testCase: out.cases[0], rules: out.rules, context: sliceSuggestionContext(out, out.cases[0].id, out.rules, null) };
  }
});

const canDenyWrites = typeof process.getuid !== 'function' || process.getuid() !== 0;

test('v3 suggestion: the raw output is stored only after the ledger is saved', { skip: !canDenyWrites }, async () => {
  const ws = workspace();
  const ctrl = controlDirFor(ws);
  const stored = path.join(ctrl, 'case-suggestions', 'invoices.json');
  fs.mkdirSync(path.dirname(stored));
  const { registry } = adapters(suggestion());
  // The control directory refuses new files, its suggestions directory does not.
  const locked: AdapterRegistry = {
    ...registry,
    opencode: { ...registry.opencode!, id: 'fake', run: async (request: JobRequest) => {
      const result = await registry.opencode!.run(request);
      fs.chmodSync(ctrl, 0o555);
      return result;
    } } as AdapterRegistry[string],
  };
  try {
    await assert.rejects(() => suggestCases(ws, { area: 'invoices', adapters: locked, maxRetries: 0 }), /EACCES|permission denied/i);
  } finally {
    fs.chmodSync(ctrl, 0o755);
  }
  assert.equal(fs.existsSync(stored), false, 'no output without its ledger entry');
  assert.equal(loadCaseSuggestionsFailClosed(ws).items.length, 0);
  const done = await suggestCases(ws, { area: 'invoices', adapters: registry, maxRetries: 0 });
  assert.deepEqual(readJson(done.outputPath), suggestion());
});

test('v3 suggestion: a failed promotion restores the area file and leaves the suggestion pending', { skip: !canDenyWrites }, async () => {
  const ws = splitWorkspace();
  const ctrl = controlDirFor(ws);
  const { registry } = adapters(splitSuggestion());
  const { added } = await suggestCases(ws, { area: 'invoices', adapters: registry, maxRetries: 0 });
  const casesBefore = fs.readFileSync(casesFile(ws));
  const ledgerBefore = fs.readFileSync(path.join(ctrl, 'case-suggestions.json'));
  fs.chmodSync(ctrl, 0o555);
  try {
    assert.throws(() => decideCaseSuggestion(ws, { id: added[0].id, status: 'accepted' }), /EACCES|permission denied/i);
  } finally {
    fs.chmodSync(ctrl, 0o755);
  }
  assert.deepEqual(fs.readFileSync(casesFile(ws)), casesBefore);
  assert.deepEqual(fs.readFileSync(path.join(ctrl, 'case-suggestions.json')), ledgerBefore);
  assert.deepEqual(fs.readdirSync(path.dirname(casesFile(ws))), ['invoices.json'], 'no temporary file is left behind');
  assert.equal(loadCaseSuggestionsFailClosed(ws).items[0].status, 'pending');
  assert.equal(decideCaseSuggestion(ws, { id: added[0].id, status: 'accepted' }).promoted, true);
});

test('v3 suggestion: the prompt digests existing cases with their context, and the list shows open questions only', async () => {
  const ws = workspace();
  const { fake, registry } = adapters(suggestion());
  const { added } = await suggestCases(ws, { area: 'invoices', adapters: registry, maxRetries: 0 });
  const current = existingArea();
  const digest = caseDigest(current.cases[0], current.rules, sliceSuggestionContext(current, 'invoices-001', current.rules, current));
  assert.ok(fake.calls[0].prompt.includes(digest));
  assert.equal(fake.calls[0].prompt.includes(caseDigest(current.cases[0], current.rules)), false);

  const pending = added[0];
  assert.match(renderSuggestionsMarkdown([pending]), /Owner questions these suggestions add/);
  for (const status of ['accepted', 'edited', 'rejected'] as const) {
    assert.doesNotMatch(renderSuggestionsMarkdown([{ ...pending, status }]), /Owner questions these suggestions add/, status);
  }
});
