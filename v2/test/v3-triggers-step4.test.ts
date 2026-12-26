// Step 4 of docs/adr/95pct-detection-loop-and-stimulus-gates.md: which wording
// calls for which test design, what a refusal must show, and which forbidden
// transitions a sample must hold. $0: no model, no network. Every statement is
// a neutral example of a library desk; none comes from an application under test.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadBuiltinTokenMartProfile, loadTargetProfile, validateTargetProfile, type TargetProfile } from '../profile.ts';
import { STIMULUS_KINDS, validateAreaCasesOutput, type AreaCasesOutput, type AtomicRule, type CaseStep, type Clarification, type RuleKind, type StimulusKind, type TestCase } from '../schemas.ts';
import {
  cuePack, LANGUAGE_PACK_IDS, maskPlaceholders, REFUSAL_CONTRACT_KINDS, REFUSAL_CONTRACT_TEXT, refusalCues, statesBoundary, type LanguagePackId,
} from '../orchestrator/cue-packs.ts';
import { checkAreaDesignObligations, computeRuleObligations, detectTriggeredTechniques, renderDesignCoverageMarkdown } from '../orchestrator/design-obligations.ts';
import { stimulusContractObligations, stimulusCues } from '../orchestrator/stimulus-gate.ts';
import { checkAreaCasesGate } from '../orchestrator/gates.ts';
import { classifyForbiddenTransitions } from '../orchestrator/transition-sampling.ts';
import { renderAnalystSkillPromptBlock, renderSkillMarkdown, renderWorkspaceSkillGuide } from '../skills/test-case-design/render.ts';
import { analystGapLines } from '../prompts.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function profileWith(opts: { languages?: LanguagePackId[]; stateSets?: Record<string, string[]>; web?: boolean } = {}): TargetProfile {
  const result = validateTargetProfile({
    version: 1,
    project: 'library-desk',
    sources: { docs: [{ path: 'inputs/docs/prd.md', prefix: 'DESK', kind: 'prd' }], intake_mode: 'tagged-only', hierarchy: ['DESK'] },
    surfaces: {
      api: { base_url: 'http://127.0.0.1:4010', enabled: true },
      web: { base_url: 'http://127.0.0.1:5173', enabled: opts.web ?? true },
    },
    target: { allow_hosts: ['127.0.0.1'], environment: 'bench' },
    actors: {
      librarian: { secret_env: 'QA_TEST_CRED_LIBRARIAN_TOKEN', role: 'librarian' },
      member: { secret_env: 'QA_TEST_CRED_MEMBER_TOKEN', role: 'member' },
    },
    domain: { money_minor_units: 2, timezone: 'UTC', ...(opts.stateSets ? { state_sets: opts.stateSets } : {}) },
    locators: { strategy: 'semantic-first', testids: ['loan-total'] },
    harness: {
      prompt_facts: {
        tracker_statuses: 'Every in-scope ticket must be grouped or excluded.',
        analyst_service_note: 'Use only the services each rule needs.',
        api_helper_line: 'Use the typed request helper.',
        web_locator_line: 'Use semantic locators.',
        spec_forbidden_line: 'NEVER weaken an active scenario mode.',
      },
    },
    test_design: { enforce: true, method: 'pinned-test-case-design-skill', ...(opts.languages ? { languages: opts.languages } : {}) },
  });
  if ('errors' in result) throw new Error(result.errors.join('; '));
  return result.profile;
}

// No state sets: a trigger below never comes from a declared state word.
const EN = profileWith();
const TR = profileWith({ languages: ['tr'] });
const SRC = 'DESK §1.1';
const RULE = `${SRC}-R1`;

const triggers = (text: string, technique: string, profile = EN): boolean =>
  (detectTriggeredTechniques(text, profile) as string[]).includes(technique);

type CaseOptions = {
  point?: string; refusal?: boolean; contract?: StimulusKind; status?: TestCase['status']; type?: TestCase['type']; rules?: string[];
  text?: string; value?: string | number; inputs?: string[]; action?: string;
  /** The setup a derived expectation is computed from; the expectation then has no expected_value. */
  derived?: { setup: string; inputs?: Array<string | number> };
};

function makeCase(id: string, opts: CaseOptions = {}): TestCase {
  const base = { sources: [SRC], expected_kind: 'literal' as const };
  const n = opts.derived ? 2 : 1;
  const check = {
    kind: 'check',
    action: opts.action ?? (opts.refusal ? 'send the refused request' : 'send the request'),
    expected: opts.refusal ? 'the refusal is shown' : 'the answer is shown',
    sources: [SRC],
    ...(opts.refusal ? { is_refusal: true, unchanged_checks: ['the loan is unchanged'] } : {}),
    items: [
      {
        id: `${id}.${n}.a`, kind: 'expectation', text: opts.text ?? 'the answer', sources: [SRC],
        ...(opts.derived
          ? { expected_kind: 'derived', derived_from_items: [`${id}.1.a`], derived_from: 'sum of the setup' }
          : { expected_kind: 'literal', expected_value: opts.value ?? 'shown' }),
        ...(opts.inputs ? { input_values: opts.inputs } : {}),
      },
      ...(opts.refusal ? [{ ...base, id: `${id}.${n}.b`, kind: 'expectation', text: 'the loan', expected_value: 'as before', role: 'unchanged' }] : []),
    ],
  } as unknown as CaseStep;
  const setup = opts.derived && ({
    kind: 'setup', action: 'prepare the desk', sources: [SRC],
    items: [{ id: `${id}.1.a`, kind: 'setup', text: opts.derived.setup, sources: [SRC], ...(opts.derived.inputs ? { input_values: opts.derived.inputs } : {}) }],
  } as unknown as CaseStep);
  const rules = opts.rules ?? [RULE];
  return {
    id, title: id, type: opts.type ?? 'api', suite: 'regression', group: 'desk-01', tickets: [], status: opts.status ?? 'ready',
    ...(opts.status === 'blocked' ? { blocked_reason: 'waits for the owner' } : {}),
    covers_rules: rules,
    ...(opts.point ? { design_targets: [{ rule_id: rules[0], point: opts.point }] } : {}),
    ...(opts.contract ? {
      stimulus_contract: {
        kind: opts.contract, stimulus_marker: 'send-request', stimulus_action: 'The librarian sends the request at the desk',
        outcome_item_ids: [`${id}.${n}.a`], discriminating_data: 'A value that differs from the one already stored',
      },
    } : {}),
    can_fail_rationale: 'A desk that ignores the rule answers differently.',
    steps: [...(setup ? [setup] : []), check],
  } as TestCase;
}

type Part = { text: string; kind: 'testable' | 'informational' | 'needs_clarification'; rule_ids?: string[]; reason?: string; clarification_id?: string };

function areaOf(text: string, rules: AtomicRule[], cases: TestCase[], opts: { parts?: Part[]; clarifications?: Clarification[] } = {}): AreaCasesOutput {
  const parts = opts.parts ?? [{ text, kind: 'testable', rule_ids: rules.map((rule) => rule.rule_id) }];
  return {
    schema_version: 3, area: 'desk',
    statement_parts: [{ statement_id: SRC, parts: parts.map((part, index) => ({ part_id: `p${index + 1}`, ...part })) }],
    rules, cases, clarifications: opts.clarifications ?? [],
  } as AreaCasesOutput;
}

/** Every fixture passes the schema: a check that only fires on output the schema refuses is dead. */
function valid(area: AreaCasesOutput): AreaCasesOutput {
  assert.deepEqual(validateAreaCasesOutput(area).errors, []);
  return area;
}

const makeRule = (kind: RuleKind, over: Partial<AtomicRule> = {}): AtomicRule =>
  ({ rule_id: RULE, source: SRC, condition: 'at the desk', expected: 'as stated', rule_kind: kind, ...over }) as AtomicRule;

type RuleOptions = { design?: unknown; profile?: TargetProfile; exempt?: string; parts?: Part[] };

function errorsFor(text: string, kind: RuleKind, cases: TestCase[], opts: RuleOptions = {}): string[] {
  const rule = makeRule(kind, {
    ...(opts.design ? { design: opts.design as AtomicRule['design'] } : {}),
    ...(opts.exempt ? { design_exempt: { reason: opts.exempt } } : {}),
  });
  return checkAreaDesignObligations(valid(areaOf(text, [rule], cases, opts)), opts.profile ?? EN, [{ id: SRC, text }]).errors;
}

/** The whole Analyst gate, as the engine runs it. */
const gateErrors = (area: AreaCasesOutput, text: string, profile = EN): string[] =>
  checkAreaCasesGate(valid(area), [], [{ id: SRC, file: 'docs/prd.md', text }], new Set(), { profile, minSchemaVersion: 3 }).errors;

// ---------------------------------------------------------------- lifecycle wording

test('lifecycle wording triggers state_transition without any declared state word (EN)', () => {
  for (const text of [
    'Every transition is written to the log.', 'The state machine has four nodes.', 'The loan life cycle is described below.',
    'When the status changes, a message is sent.', 'The counter is monotonic.', 'The hand-over is one-way.', 'A loan cannot regress.',
    'A loan cannot move back.', 'Loans never revert.', 'A loan moves from reserved to lent.', 'The loan goes from `reserved` to `lent`.',
    'Once lent, a book cannot be reserved.', 'After moving to the archive, the loan is read-only.', 'A loan may not skip a step.',
    'A loan reaches the shelf without passing through the desk.', 'A closed loan can no longer be edited.', 'The tracking only moves forward.',
    'This cannot be undone.', 'A returned loan stays in its final state.',
  ]) assert.ok(triggers(text, 'state_transition'), text);
});

test('lifecycle wording triggers state_transition without any declared state word (TR)', () => {
  for (const text of [
    'Her geçiş günlüğe yazılır.', 'Durum makinesi dört adımdır.', 'Ödünç kaydının yaşam döngüsü aşağıdadır.', 'Durum değişince ileti gönderilir.',
    'Kayıt gerileyemez.', 'Kayıt önceki adıma geri dönemez.', 'Akış tek yönlüdür.', 'Bu işlem geri alınamaz.',
    'Kayıt ayrıldı durumundan verildi durumuna geçer.', 'Bir aşama atlanamaz.', 'Onaylandıktan sonra kayıt düzenlenemez.', 'KAYIT GERİ ALINAMAZ.',
  ]) assert.ok(triggers(text, 'state_transition', TR), text);
});

test('wording that only looks like a lifecycle triggers nothing', () => {
  for (const text of [
    'The status is shown.', 'The page shows a summary.', 'In this case the member is told.', 'Page transitions take no time.', 'Passwords use a one-way hash.',
    'Pick a number from 1 to 5.', 'The list shows every record.', 'Irreversible actions need a second look.',
  ]) assert.equal(triggers(text, 'state_transition'), false, text);
  for (const text of ['Sayfa özeti gösterir.', 'Bu durumda üye uyarılır.', 'Önceki sayfaya geri dönülür.']) assert.equal(triggers(text, 'state_transition', TR), false, text);
});

// ---------------------------------------------------------------- limits

test('an ordinal "second" and an angle-bracket placeholder are no limit', () => {
  for (const text of [
    'A second attempt opens the page.', 'The second page lists the rest.', 'A second click closes it.', 'The second member waits.', 'On the second try it works.',
    'GET /loans/<id> returns the loan.', 'The page is /books/<slug>.', 'The file is named <case id>.', 'Send <token> in the header.', 'The key is <area>/<path>.',
    'The label is <b>bold</b>.', 'It uses a native <dialog> element.', 'The code is X-<loan id>.', 'Open the menu -> settings.', 'a => b', '<!-- note -->',
    'The hero shows "<Title> · <Author>".',
  ]) assert.equal(triggers(text, 'boundary'), false, text);
  assert.equal(triggers('İkinci deneme sayfayı açar.', 'boundary', TR), false);
  assert.equal(triggers('GET /loans/<id> kaydı döner.', 'boundary', TR), false);
});

test('real limits still trigger a boundary', () => {
  for (const text of [
    'It closes within 30 seconds.', 'It closes after 5 seconds.', 'It waits 1 second.', 'One second later it closes.', 'At most 3 requests per second.',
    'A 260 ms delay applies.', 'Titles have < 10 words.', 'The count is <= 5.', 'copies >= 2', 'The count is ≥ 3.', 'fine > $5', 'copies < limit',
    'copies <= <limit>', 'a <b and c> 5', 'It takes several seconds.', 'Both ends are inclusive.',
  ]) assert.ok(triggers(text, 'boundary'), text);
  for (const text of ['En az 3 kopya kalır.', '30 saniye içinde kapanır.', 'Kopya sayısı <= 5.']) assert.ok(triggers(text, 'boundary', TR), text);
});

test('masking a placeholder keeps the length of the text', () => {
  for (const text of ['GET /loans/<id>?q=<case id>', '<input type="number" max="5">', 'a <b and c> 5', '</b>']) assert.equal(maskPlaceholders(text).length, text.length);
  assert.equal(maskPlaceholders('a <b and c> 5'), 'a <b and c> 5');
});

test('an HTML comment is masked whole, whatever signs stand in it', () => {
  const masked = (length: number): string => '\uE000'.repeat(length);
  for (const comment of ['<!-- note -->', '<!-- note: x -> y and a < 5 -->', '<!-- a > 3 -->', '<!---->', '<!--\nmax <= 7\n-->']) {
    assert.equal(maskPlaceholders(comment), masked(comment.length), comment);
    assert.equal(maskPlaceholders(`one ${comment} two`), `one ${masked(comment.length)} two`, comment);
    assert.equal(triggers(`The list opens. ${comment}`, 'boundary'), false, comment);
  }
  assert.equal(maskPlaceholders('<!-- a --> b <!-- c -->'), `${masked(10)} b ${masked(10)}`);
  // A limit beside a comment still counts, and an unclosed comment hides nothing.
  assert.ok(triggers('<!-- a -> b --> The count is <= 5.', 'boundary'));
  assert.ok(triggers('<!-- the count is <= 5.', 'boundary'));
});

// ---------------------------------------------------------------- ignored, repeated and rejected input

const kindsOf = (text: string, id: LanguagePackId = 'en'): string[] => refusalCues(text, [cuePack(id)]).map((cue) => cue.kind);

test('ignored, repeated and rejected input is a refusal cue in both languages', () => {
  for (const text of [
    'An unknown field is ignored.', 'It is silently ignored.', 'Extra fields are discarded.', 'The late message is dropped.', 'A repeated return is a no-op.',
    'The desk does not re-apply the fee.', 'Discounts do not stack.', 'A discount cannot be applied twice.', 'A second scan has no effect.', 'In this case the field is ignored.',
  ]) assert.ok(kindsOf(text).includes('ignored'), text);
  for (const text of ['A duplicate submission returns the first loan.', 'The voucher is already applied.', 'A voucher works only once.', 'Duplicates are refused.']) assert.ok(kindsOf(text).includes('repeated'), text);
  for (const text of ['Unknown values are rejected.', 'A date in the past is refused.']) assert.deepEqual(kindsOf(text), ['rejected'], text);

  for (const text of ['Bilinmeyen alan yok sayılır.', 'Fazla alan göz ardı edilir.', 'Geç gelen ileti dikkate alınmaz.', 'İndirimler üst üste binmez.', 'Ücret tekrar uygulanmaz.']) assert.ok(kindsOf(text, 'tr').includes('ignored'), text);
  for (const text of ['Çift gönderim tek kayıt açar.', 'Mükerrer istek ilk kaydı döner.', 'Kupon zaten uygulanmış.']) assert.ok(kindsOf(text, 'tr').includes('repeated'), text);
  assert.deepEqual(kindsOf('Geçersiz istek reddedilir.', 'tr'), ['rejected']);
});

test('text comparison, layout, lifecycle steps and allowed duplicates are no refusal cue', () => {
  for (const text of [
    'Case is ignored when titles are compared.', 'Leading spaces are ignored.', 'Columns do not stack on small screens.', 'The card is dropped into the list.',
    'When a request is rejected, a message is shown.', 'Requests that are rejected are listed.', 'The request is rejected by a librarian.', 'Duplicate names are allowed.', 'The member can duplicate entries.',
  ]) assert.deepEqual(kindsOf(text), [], text);
  assert.deepEqual(kindsOf('Büyük/küçük harf farkı dikkate alınmaz.', 'tr'), []);
});

test('a denied or negated wording is no refusal cue, and its affirmative twin is one', () => {
  const table: Array<[LanguagePackId, string, string[]]> = [
    // English: "ignored" counts only when nothing takes it back.
    ['en', 'An unknown field was ignored.', ['ignored']], ['en', 'Unknown fields were silently ignored.', ['ignored']],
    ['en', 'A value that is not listed is ignored.', ['ignored']], ['en', 'The desk ignores unknown fields.', ['ignored']],
    ['en', 'An unknown field is not ignored.', []], ['en', 'An unknown field is never ignored.', []], ['en', 'An unknown field is no longer ignored.', []],
    ['en', 'An unknown field must not be ignored.', []], ['en', 'An unknown field must never be silently ignored.', []], ['en', 'An unknown field is not silently dropped.', []],
    ['en', 'An unknown field can no longer be ignored.', []], ['en', 'The desk never ignores a field.', []],
    // English: refused by the system, not by a person in a workflow.
    ['en', 'An invalid request is rejected.', ['rejected']], ['en', 'An invalid request is rejected by a reviewer.', []], ['en', 'A stale loan is denied by the librarian.', []],
    // English: an ordinal repeats nothing.
    ['en', 'A repeated scan is rejected.', ['repeated']], ['en', 'An identical voucher is refused.', ['repeated']],
    ['en', 'The second page is rejected.', []], ['en', 'The second book on the list is refused.', []],
    // Turkish: the affirmative and the negated verb differ by one ending.
    ['tr', 'Bilinmeyen alan yok sayılır.', ['ignored']], ['tr', 'Bilinmeyen alan yok sayılmalıdır.', ['ignored']], ['tr', 'Masa bilinmeyen alanı yok sayar.', ['ignored']],
    ['tr', 'Bilinmeyen alan yok sayılmaz.', []], ['tr', 'Bilinmeyen alan yok sayılmamalıdır.', []], ['tr', 'Bilinmeyen alan yok sayılmayacak.', []], ['tr', 'Bilinmeyen alan yok sayılamaz.', []],
    ['tr', 'Fazla alan göz ardı edilir.', ['ignored']], ['tr', 'Masa fazla alanı göz ardı eder.', ['ignored']],
    ['tr', 'Fazla alan göz ardı edilmez.', []], ['tr', 'Fazla alan göz ardı edilmemeli.', []], ['tr', 'Masa fazla alanı göz ardı etmez.', []],
    ['tr', 'Fazla alan görmezden gelinir.', ['ignored']], ['tr', 'Fazla alan görmezden gelinmez.', []], ['tr', 'Fazla alan görmezden gelinemez.', []],
    ['tr', 'Fazla alan dikkate alınmaz.', ['ignored']], ['tr', 'Fazla alan dikkate alınmalıdır.', []],
    ['tr', 'Geç istek işleme alınmaz.', ['ignored']], ['tr', 'Geç istek işleme alınmalıdır.', []],
    ['tr', 'İkinci taramanın etkisi yoktur.', ['ignored']], ['tr', 'İkinci taramanın etkisi olmaz.', ['ignored']], ['tr', 'İkinci taramanın etkisi olmalıdır.', []],
  ];
  for (const [id, text, kinds] of table) assert.deepEqual(kindsOf(text, id), kinds, text);
});

test('a look-alike word silences only the cue it belongs to', () => {
  const table: Array<[LanguagePackId, string, boolean]> = [
    // Layout words speak of stacking and dropping, not of being ignored.
    ['en', 'Columns do not stack on small screens.', false], ['en', 'Toasts do not stack.', false],
    ['en', 'Unknown columns are ignored.', true], ['en', 'An unknown layout is ignored.', true], ['en', 'Discounts do not stack.', true],
    ['tr', 'Sütunlar üst üste binmez.', false], ['tr', 'Bilinmeyen sütun yok sayılır.', true], ['tr', 'İndirimler üst üste binmez.', true],
    // A text comparison is what stands right at the cue.
    ['en', 'Case is ignored when titles are compared.', false], ['en', 'Differences in case are ignored.', false], ['en', 'Leading and trailing whitespace in the title is ignored.', false],
    ['en', 'The search ignores case.', false], ['en', 'The search ignores leading spaces.', false],
    ['en', 'An unknown field is ignored even if it contains spaces.', true], ['en', 'Spaces are trimmed, and unknown fields are ignored.', true],
    ['en', 'A field with spaces is ignored.', true], ['en', 'Case is ignored and unknown fields are ignored.', true], ['en', 'The import ignores unknown rows, whatever their case.', true],
    ['tr', 'Büyük/küçük harf farkı dikkate alınmaz.', false], ['tr', 'Baştaki boşluklar yok sayılır.', false], ['tr', 'Baştaki boşluğu yok sayar.', false],
    ['tr', 'Boşluk içeren alan yok sayılır.', true], ['tr', 'Boşluklar silinir, bilinmeyen alan yok sayılır.', true],
  ];
  for (const [id, text, isCue] of table) assert.equal(kindsOf(text, id).includes('ignored'), isCue, text);
});

test('the stimulus gate asks for a receipt or a concurrency contract', () => {
  const allowed = (text: string): string[] => [...new Set(stimulusCues(text).flatMap((cue) => cue.kinds))];
  for (const text of ['Discounts do not stack.', 'It is silently ignored.', 'İndirimler üst üste binmez.']) assert.ok(allowed(text).includes('refusal-receipt'), text);
  for (const text of ['A duplicate submission returns the first loan.', 'A duplicate submission is ignored.', 'Çift gönderim tek kayıt açar.']) assert.ok(allowed(text).includes('concurrency'), text);
  assert.ok(allowed('A duplicate submission returns the first loan.').includes('refusal-receipt'));
  const rule: AtomicRule = { rule_id: RULE, source: SRC, condition: 'a duplicate submission', expected: 'the first loan is returned' };
  assert.match(stimulusContractObligations([makeCase('desk-001')], [rule]).join(), /declares repeated input \(kind refusal-receipt or concurrency/);
  assert.deepEqual(stimulusContractObligations([makeCase('desk-001', { contract: 'concurrency' })], [rule]), []);
});

test('the design gate wants one refusal case that shows the input arrived', () => {
  for (const [text, profile] of [
    ['An unknown field is ignored.', EN], ['A duplicate submission returns the first loan.', EN], ['Unknown values are rejected.', EN],
    ['Discounts do not stack.', EN], ['Bilinmeyen alan yok sayılır.', TR], ['Çift gönderim tek kayıt açar.', TR],
  ] as const) {
    assert.match(errorsFor(text, 'plain', [makeCase('desk-001')], { profile }).join('\n'), /no ready case has a refusal step/, text);
    assert.match(errorsFor(text, 'plain', [makeCase('desk-001', { refusal: true })], { profile }).join('\n'), /no refusal case \(desk-001\) has a stimulus_contract/, text);
    assert.deepEqual(errorsFor(text, 'plain', [makeCase('desk-001', { refusal: true, contract: 'refusal-receipt' }), makeCase('desk-002')], { profile }), [], text);
  }
  const text = 'An unknown field is ignored.';
  assert.match(errorsFor(text, 'plain', [makeCase('desk-001', { refusal: true, contract: 'filter-combination' })]).join(), /has a stimulus_contract/);
  assert.match(errorsFor(text, 'plain', [makeCase('desk-001')], { exempt: 'the field is display text only' }).join(), /no ready case has a refusal step/, 'the waiver is not about the refusal');
  assert.deepEqual(errorsFor(text, 'plain', [makeCase('desk-001', { status: 'blocked' })]), [], 'no ready case, nothing to judge');
  // Without enforcement no prompt asks for a contract, so the refusal step is enough.
  const loose = { ...EN, test_design: { ...EN.test_design, enforce: false } };
  assert.deepEqual(errorsFor(text, 'plain', [makeCase('desk-001', { refusal: true })], { profile: loose }), []);
  assert.match(errorsFor(text, 'plain', [makeCase('desk-001')], { profile: loose }).join(), /no ready case has a refusal step/);
});

test('a refusal cue belongs to the part it stands in', () => {
  const text = 'The desk lists the loans. An unknown field is ignored.';
  const parts: Part[] = [
    { text: 'The desk lists the loans.', kind: 'testable', rule_ids: [RULE] },
    { text: 'An unknown field is ignored.', kind: 'informational', reason: 'repeat of the introduction' },
  ];
  assert.doesNotMatch(errorsFor(text, 'plain', [makeCase('desk-001')], { parts }).join('\n'), /refusal step/);
});

// ---------------------------------------------------------------- forbidden transitions

const LIFECYCLE = {
  states: ['requested', 'approved', 'shelved', 'lent', 'returned', 'closed'],
  events: ['approve', 'shelve', 'lend', 'return', 'close', 'reopen', 'annotate'],
  transitions: [
    { from: 'requested', event: 'approve', to: 'approved' }, { from: 'approved', event: 'shelve', to: 'shelved' }, { from: 'shelved', event: 'lend', to: 'lent' },
    { from: 'lent', event: 'return', to: 'returned' }, { from: 'returned', event: 'close', to: 'closed' }, { from: 'closed', event: 'reopen', to: 'requested' },
  ],
};
const LIFECYCLE_TEXT =
  'A loan is requested, then approved on approve, shelved on shelve, lent on lend, returned on return and closed on close; reopen makes a closed loan requested; nothing else, such as annotate, changes it.';
const allowedCases = (design: typeof LIFECYCLE): TestCase[] =>
  design.transitions.map((t, i) => makeCase(`desk-1${String(i).padStart(2, '0')}`, { point: `${t.from}->${t.event}->${t.to}`, contract: 'state-change' }));
const refused = (points: string[]): TestCase[] =>
  points.map((point, i) => makeCase(`desk-2${String(i).padStart(2, '0')}`, { point, refusal: true, contract: 'refusal-receipt' }));

test('one refusal per state is not enough: a backward and a skipping transition are required too', () => {
  const check = (points: string[]): string[] => errorsFor(LIFECYCLE_TEXT, 'state_transition', [...allowedCases(LIFECYCLE), ...refused(points)], { design: LIFECYCLE });
  const perState = LIFECYCLE.states.map((state) => `${state}->annotate`);

  const weak = check(perState);
  assert.equal(weak.length, 2, weak.join('\n'));
  assert.match(weak[0], /missing a refused backward transition \(candidates: .*lent->approve/);
  assert.match(weak[1], /missing a refused transition that skips a step \(candidates: .*requested->lend/);
  assert.match(check([...perState, 'lent->approve']).join('\n'), /^rule \S+ \S+ missing a refused transition that skips a step/);
  assert.match(check([...perState, 'requested->lend']).join('\n'), /^rule \S+ \S+ missing a refused backward transition/);
  assert.deepEqual(check([...perState, 'lent->approve', 'requested->lend']), []);

  // Chosen well, the refusals per state hold both: no case is added.
  const chosen = perState.map((point) => (point.startsWith('lent') ? 'lent->approve' : point.startsWith('requested') ? 'requested->lend' : point));
  assert.deepEqual(check(chosen), []);
  assert.match(check(chosen.slice(1)).join('\n'), /missing a refused forbidden event for state requested/);
});

test('a terminal state needs a refused event that would leave it', () => {
  const design = { ...LIFECYCLE, events: LIFECYCLE.events.filter((event) => event !== 'reopen'), transitions: LIFECYCLE.transitions.slice(0, 5) };
  const text = LIFECYCLE_TEXT.replace(' reopen makes a closed loan requested;', '');
  const check = (points: string[]): string => errorsFor(text, 'state_transition', [...allowedCases(design), ...refused(points)], { design }).join('\n');
  const others = ['requested->lend', 'approved->annotate', 'shelved->annotate', 'lent->approve', 'returned->annotate'];
  // Closing a closed loan again does not try to leave the state.
  for (const point of ['closed->close', 'closed->annotate']) assert.match(check([...others, point]), /missing a refused event that would leave terminal state closed/);
  assert.equal(check([...others, 'closed->lend']), '');
});

test('samples are labeled, deterministic and follow a declared order that fits', () => {
  const rule = { rule_id: RULE, source: SRC, condition: 'c', expected: 'e', rule_kind: 'state_transition', design: LIFECYCLE } as AtomicRule;
  const first = computeRuleObligations(rule, EN);
  assert.deepEqual(first, computeRuleObligations(rule, EN));
  assert.equal(first.state_transition_forbidden_mode, 'per_from');
  const labels = new Map(first.points.map((point) => [point.point, point.label]));
  assert.equal(labels.get('lent->approve'), 'forbidden pair (lent, approve): backward');
  assert.equal(labels.get('requested->lend'), 'forbidden pair (requested, lend): skipped step');
  assert.equal(labels.get('lent->annotate'), 'forbidden pair (lent, annotate)');
  assert.equal(labels.get('approved->approve'), 'forbidden pair (approved, approve)');

  const packs = [cuePack('en')];
  // Two ends of one lifecycle: only a declared order says which comes first.
  const fork = { states: ['open', 'late', 'lost'], events: ['delay', 'lose'], transitions: [{ from: 'open', event: 'delay', to: 'late' }, { from: 'open', event: 'lose', to: 'lost' }] };
  const back = [{ point: 'lost->delay', from: 'lost', event: 'delay' }];
  assert.deepEqual(classifyForbiddenTransitions(fork, back, {}, packs).get('lost->delay'), ['terminal_exit']);
  assert.deepEqual(classifyForbiddenTransitions(fork, back, { loan: ['open', 'late', 'lost'] }, packs).get('lost->delay'), ['regression', 'terminal_exit']);
  // An order that contradicts the transitions is not used.
  assert.deepEqual(classifyForbiddenTransitions(fork, back, { loan: ['late', 'lost', 'open'] }, packs).get('lost->delay'), ['terminal_exit']);
  // An event without a transition may name the state it leads to.
  const set = { states: ['open', 'lost'], events: ['lose', 'set back to open'], transitions: [{ from: 'open', event: 'lose', to: 'lost' }] };
  const pair = { point: 'lost->set back to open', from: 'lost', event: 'set back to open' };
  assert.deepEqual(classifyForbiddenTransitions(set, [pair], {}, packs).get(pair.point), ['regression', 'terminal_exit']);

  const area = {
    schema_version: 3, area: 'desk', statement_parts: [{ statement_id: SRC, parts: [{ text: LIFECYCLE_TEXT, kind: 'testable', rule_ids: [RULE] }] }],
    rules: [rule], cases: [], clarifications: [],
  } as unknown as AreaCasesOutput;
  assert.match(renderDesignCoverageMarkdown(area, EN, [{ id: SRC, text: LIFECYCLE_TEXT }]), /lent->approve\[forbidden: backward\]/);
});

type Lifecycle = { states: string[]; events: string[]; transitions: Array<{ from: string; event: string; to: string }> };
/** Each arrow is "from event to". */
const lifecycle = (arrows: string[], more: { states?: string[]; events?: string[] } = {}): Lifecycle => {
  const transitions = arrows.map((arrow) => arrow.split(' ')).map(([from, event, to]) => ({ from, event, to }));
  return {
    states: more.states ?? [...new Set(transitions.flatMap(({ from, to }) => [from, to]))],
    events: [...new Set([...transitions.map(({ event }) => event), ...(more.events ?? [])])],
    transitions,
  };
};
const sampleOf = (design: Lifecycle, from: string, event: string, stateSets: Record<string, string[]> = {}): string[] =>
  classifyForbiddenTransitions(design, [{ point: 'p', from, event }], stateSets, [cuePack('en')]).get('p') ?? [];

test('an event that leaves an object where it is shows no backward step and no way out', () => {
  const design = lifecycle(['draft edit draft', 'draft submit submitted', 'submitted approve approved']);
  assert.deepEqual(sampleOf(design, 'approved', 'edit'), []);
  assert.deepEqual(sampleOf(design, 'submitted', 'edit'), []);
  assert.deepEqual(sampleOf(design, 'approved', 'submit'), ['regression', 'terminal_exit']);
  // Its name is not read either: the design says what the event does.
  assert.deepEqual(sampleOf(lifecycle(['draft draft draft', 'draft submit submitted']), 'submitted', 'draft'), []);
});

test('a shortcut does not put a late state before the steps it jumps over', () => {
  const steps = ['draft start step1', 'step1 next step2', 'step2 finish step3', 'step3 approve approved', 'approved archive archived', 'draft fast_approve approved'];
  for (const design of [lifecycle(steps), lifecycle([...steps].reverse()), lifecycle([...steps, 'archived reopen draft'], { states: ['draft', 'step1', 'step2', 'step3', 'approved', 'archived'] })]) {
    assert.ok(sampleOf(design, 'approved', 'finish').includes('regression'), 'step3 comes before approved');
    assert.ok(sampleOf(design, 'approved', 'next').includes('regression'));
    assert.deepEqual(sampleOf(design, 'step3', 'fast_approve'), [], 'approved is the next step of step3');
    assert.deepEqual(sampleOf(design, 'step1', 'approve'), ['skip']);
    assert.deepEqual(sampleOf(design, 'draft', 'approve'), [], 'the shortcut allows it');
  }
  // The declared order says the same and is accepted.
  const declared = { loan: ['draft', 'step1', 'step2', 'step3', 'approved', 'archived'] };
  assert.deepEqual(sampleOf(lifecycle(steps), 'approved', 'finish', declared), ['regression']);
});

test('two lifecycles in one design have no common order', () => {
  const design = lifecycle(['draft submit submitted', 'submitted approve approved', 'packed ship shipped', 'shipped deliver delivered']);
  assert.deepEqual(sampleOf(design, 'approved', 'ship'), ['terminal_exit']);
  assert.deepEqual(sampleOf(design, 'shipped', 'submit'), []);
  assert.deepEqual(sampleOf(design, 'packed', 'approve'), []);
  const declared = { all: ['draft', 'packed', 'submitted', 'shipped', 'approved', 'delivered'] };
  assert.deepEqual(sampleOf(design, 'shipped', 'submit', declared), [], 'a declared list joins no lifecycles');
  assert.deepEqual(sampleOf(design, 'approved', 'submit', declared), ['regression', 'terminal_exit']);
});

test('a declared order holds for a loop, wherever the design starts its list', () => {
  const loop = ['requested approve approved', 'approved lend lent', 'lent return returned', 'returned reopen requested'];
  const declared = { loan: ['requested', 'approved', 'lent', 'returned'] };
  for (const states of [declared.loan, ['lent', 'returned', 'requested', 'approved'], ['returned', 'lent', 'approved', 'requested']]) {
    const design = lifecycle(loop, { states });
    assert.deepEqual(sampleOf(design, 'returned', 'approve', declared), ['regression'], states.join());
    assert.deepEqual(sampleOf(design, 'lent', 'approve', declared), ['regression'], states.join());
    assert.deepEqual(sampleOf(design, 'approved', 'return', declared), ['skip'], states.join());
    assert.deepEqual(sampleOf(design, 'requested', 'lend', declared), ['skip'], states.join());
    assert.deepEqual(sampleOf(design, 'lent', 'reopen', declared), ['regression'], states.join());
  }
  // A transition that closes no loop must lead forward, or the list is about something else.
  const line = lifecycle(['open delay late', 'open lose lost']);
  assert.deepEqual(sampleOf(line, 'lost', 'delay', { loan: ['late', 'lost', 'open'] }), ['terminal_exit']);
});

test('an event names a state by its whole name', () => {
  const design = lifecycle(['draft submit submitted', 'submitted approve approved', 'submitted decline not_approved'], { events: ['mark not approved', 'mark approved', 'move back to draft'] });
  // "Mark not approved" leads to not_approved, where the loan already is.
  assert.deepEqual(sampleOf(design, 'not_approved', 'mark not approved'), []);
  assert.deepEqual(sampleOf(design, 'not_approved', 'mark approved'), ['terminal_exit']);
  assert.deepEqual(sampleOf(design, 'draft', 'mark not approved'), ['skip']);
  assert.deepEqual(sampleOf(design, 'approved', 'move back to draft'), ['regression', 'terminal_exit']);
});

test('six or fewer forbidden pairs are still all required', () => {
  const design = { states: ['open', 'closed'], events: ['close', 'annotate'], transitions: [{ from: 'open', event: 'close', to: 'closed' }] };
  const text = 'An open loan is closed on close; nothing else, such as annotate, changes it.';
  const cases = [makeCase('desk-001', { point: 'open->close->closed', contract: 'state-change' }), ...refused(['open->annotate', 'closed->close'])];
  assert.deepEqual(errorsFor(text, 'state_transition', cases, { design }).map((error) => error.replace(/^.*missing/, 'missing')), ['missing forbidden transition closed->annotate as a refusal case']);
});

// ---------------------------------------------------------------- the five classes nothing forced

const stimulusKinds = (text: string): string[] => [...new Set(stimulusCues(text).flatMap((cue) => cue.kinds))];

test('class 1, figure after a change: an independent oracle and a state change', () => {
  for (const text of ['The balance is recalculated after a loan is removed.', 'The total of all fees is updated when a fee is waived.']) {
    assert.ok(triggers(text, 'independent_oracle'), text);
    assert.ok(stimulusKinds(text).includes('state-change'), text);
  }
  assert.ok(triggers('Toplam, ücret silindikten sonra yeniden hesaplanır.', 'independent_oracle', TR));
  assert.ok(stimulusKinds('Toplam, ücret silindikten sonra yeniden hesaplanır.').includes('state-change'));
  assert.equal(triggers('The page shows the total.', 'independent_oracle'), false);
  assert.match(errorsFor('The balance is the sum of the open fees.', 'plain', [makeCase('desk-001')]).join(), /triggers independent_oracle/);
});

test('class 2, filter wiring: at least two partitions, and a combination', () => {
  for (const text of ['The list can be filtered by author.', 'Filters narrow the list.', 'The desk supports author filters.']) assert.ok(triggers(text, 'equivalence'), text);
  assert.ok(triggers('Liste yazara göre filtrelenir.', 'equivalence', TR));
  assert.equal(triggers('The page shows the filters.', 'equivalence'), false);
  for (const text of ['Author, genre and year filters.', 'The list can be filtered by author and genre.', '`author`, `genre`, and `year` exact-match filters.']) assert.ok(stimulusKinds(text).includes('filter-combination'), text);
  for (const text of ['The list is filtered by author and sorted by date.', 'Search text and the filters are kept.', 'The list is filtered by author.']) assert.equal(stimulusKinds(text).includes('filter-combination'), false, text);

  const text = 'The list can be filtered by author.';
  const partition = (id: string): { id: string; valid: boolean; representative: string } => ({ id, valid: true, representative: id });
  const covering = (id: string, n: number): TestCase => makeCase(`desk-00${n}`, { point: id, inputs: [id] });
  assert.match(errorsFor(text, 'equivalence', [covering('verne', 1)], { design: { partitions: [partition('verne')] } }).join(), /describes a filter with one partition/);
  assert.deepEqual(errorsFor(text, 'equivalence', [covering('verne', 1), covering('woolf', 2)], { design: { partitions: [partition('verne'), partition('woolf')] } }), []);
});

test('class 3, data that computes to nothing: one figure is not zero', () => {
  const text = 'The balance is the sum of the open fees.';
  const design = { oracle: 'independent' };
  type Figure = [expected: string, setup: string, inputs?: Array<string | number>];
  const casesOf = (figures: Figure[]): TestCase[] =>
    figures.map(([expected, setup, inputs], i) => makeCase(`desk-00${i + 1}`, { text: expected, derived: { setup, ...(inputs ? { inputs } : {}) } }));
  const check = (...figures: Figure[]): string => errorsFor(text, 'independent_oracle', casesOf(figures), { design }).join();

  // A derived item has no expected_value: its figures stand in the text and in the setup.
  for (const zero of ['0', '$0.00', '0.00 USD', '0 TL', '0,00 €', '0 items', '0%', '-0.00', 'USD 0']) {
    assert.match(check([`the balance is ${zero}`, 'a member without a fee']), /only zero or empty figures/, zero);
  }
  assert.match(check(['the balance is 0.00 USD', 'two loans with a fee of 0.00 USD each', [0, '0.00']]), /only zero or empty figures/);
  assert.match(check(['the balance equals the sum of the fees', 'two loans without a fee', [0, 0]]), /only zero or empty figures/, 'the setup alone states the figures');
  assert.match(check(['the balance is $0.00', 'a member without a fee'], ['the balance is 0', 'a loan of 2026-12-21 without a fee']), /only zero or empty figures/, 'a date is no figure');

  for (const real of ['7', '$0.50', '10', '0.05 USD', '1.250,50 TL', '0,75 €', '1,000']) assert.equal(check([`the balance is ${real}`, 'two loans with a fee']), '', real);
  assert.equal(check(['the balance is $0.00', 'no fee'], ['the balance is $12.50', 'one fee']), '', 'a zero case is fine next to a real one');
  // The number may stand in the setup only.
  assert.equal(check(['the balance after minus before equals the fee added', 'one more loan', [3]]), '');
  assert.equal(check(['the balance is back at 0.00 USD', 'a fee of 3.00 USD that is then paid']), '');
  assert.equal(check(['the balance grows by the fee of the new loan', 'the balance read before the test']), '', 'wording without a figure proves nothing either way');

  // The whole gate accepts and refuses the same output, so the check is reachable.
  const area = (figure: Figure): AreaCasesOutput => areaOf(text, [makeRule('independent_oracle', { design: design as AtomicRule['design'] })], casesOf([figure]));
  assert.deepEqual(gateErrors(area(['the balance is $5.00', 'two loans with fees of $2.00 and $3.00']), text), []);
  const refusedByGate = gateErrors(area(['the balance is $0.00', 'a member without a fee']), text);
  assert.equal(refusedByGate.length, 1, refusedByGate.join('\n'));
  assert.match(refusedByGate[0], /only zero or empty figures/);
});

test('class 4, a failure that a later attempt clears or keeps: a state change', () => {
  for (const text of [
    'The error is cleared on the next attempt.', 'The error banner stays until a new request succeeds.', 'A successful retry removes the error message.', 'The warning disappears after the loan is saved.',
    'Hata, sonraki başarılı denemede temizlenir.', 'Yeni denemede hata mesajı kaybolur.',
  ]) assert.ok(stimulusKinds(text).includes('state-change'), text);
  for (const text of ['An error is shown.', 'The error message names the field.', 'Hata mesajı alanı belirtir.']) assert.deepEqual(stimulusKinds(text), [], text);
});

test('class 5, a control hidden from a role: a denied actor who does not see it', () => {
  for (const text of ['The button is hidden from other users.', 'The menu is visible only to staff.', 'The tab is not shown without the desk role.']) assert.ok(triggers(text, 'rbac'), text);
  assert.ok(triggers('Buton diğer kullanıcılara gösterilmez.', 'rbac', TR));

  const text = 'The waive button is visible only to librarians; it is hidden from everyone else.';
  const design = { action: 'waive', allowed_actors: ['librarian'] };
  const cases = (denied: CaseOptions): TestCase[] => [
    makeCase('desk-001', { point: 'librarian' }),
    makeCase('desk-002', { point: 'member', refusal: true, ...denied }),
    makeCase('desk-003', { point: 'anonymous', refusal: true, text: 'status 401', value: 401 }),
  ];
  const statusOnly = { text: 'status 403', value: 403 };
  const absent: CaseOptions = { text: 'the waive button is not visible', value: 'absent', type: 'regression' };
  assert.match(errorsFor(text, 'rbac', cases(statusOnly), { design }).join('\n'), /hides something from an actor, but no refusal case/);
  assert.deepEqual(errorsFor(text, 'rbac', cases(absent), { design }), []);
  // An API answer shows no screen, and a visitor who is signed out proves nothing about a role.
  assert.match(errorsFor(text, 'rbac', cases({ ...absent, type: 'api' }), { design }).join('\n'), /no refusal case on the screen \(type other than "api"\) acts as member/);
  const visitorOnly = [...cases(statusOnly).slice(0, 2), makeCase('desk-003', { ...absent, point: 'anonymous', refusal: true })];
  assert.match(errorsFor(text, 'rbac', visitorOnly, { design }).join('\n'), /acts as member/);
  const everyRole = { action: 'waive', allowed_actors: ['librarian', 'member'] };
  const signedOutText = 'The waive button is visible only to librarians and members.';
  const roles = [makeCase('desk-001', { point: 'librarian' }), makeCase('desk-002', { point: 'member' })];
  assert.deepEqual(errorsFor(signedOutText, 'rbac', [...roles, makeCase('desk-003', { ...absent, point: 'anonymous', refusal: true })], { design: everyRole }), [], 'nobody else is denied');
  // Without a screen the status code is the only answer.
  const apiOnly = profileWith({ web: false });
  assert.deepEqual(errorsFor(text, 'rbac', cases(statusOnly), { design, profile: apiOnly }), []);
  assert.match(errorsFor(text, 'rbac', cases(absent), { design, profile: apiOnly }).join('\n'), /missing denied actor member refusal case with literal status code/);
});

test('only wording about visibility says that a control is absent', () => {
  const matches = (id: LanguagePackId, key: 'from' | 'absent', text: string): boolean => cuePack(id).hidden[key].test(cuePack(id).fold(text));
  const absent: Array<[LanguagePackId, string, boolean]> = [
    ['en', 'the button is not visible', true], ['en', 'no waive button', true], ['en', 'the tab is hidden', true], ['en', 'the member does not see the link', true],
    ['en', 'the reason is missing', false], ['en', 'no action is taken', false], ['en', 'no waive action', false], ['en', 'the button is visible', false],
    ['tr', 'buton gösterilmez', true], ['tr', 'buton görünmez', true], ['tr', 'buton gizlidir', true], ['tr', 'buton gizlenir', true], ['tr', 'buton gösterilmemelidir', true],
    ['tr', 'üye butonu göremez', true], ['tr', 'üye butonu görmemeli', true], ['tr', 'buton görünmüyor', true], ['tr', 'buton görüntülenemez', true], ['tr', 'sekme listelenmez', true],
    ['tr', 'buton yok', true], ['tr', 'silme butonu bulunmaz', true],
    ['tr', 'buton gösterilmelidir', false], ['tr', 'buton görünmelidir', false], ['tr', 'buton görüntülenmeli', false], ['tr', 'üye butonu görmelidir', false],
    ['tr', 'sekme listelenmelidir', false], ['tr', 'buton gizlenmez', false], ['tr', 'buton gizli değildir', false], ['tr', 'uyarı görmezden gelinir', false],
    ['tr', 'değişiklik yok', false], ['tr', 'kayıt bulunmaz', false], ['tr', 'bulunmalıdır', false], ['tr', 'buton gösterilmektedir', false],
  ];
  for (const [id, text, expected] of absent) assert.equal(matches(id, 'absent', text), expected, text);
  const from: Array<[string, boolean]> = [
    ['Buton üyelere gösterilmez.', true], ['Üyeler butonu göremez.', true], ['Buton yalnızca görevlilere gösterilmelidir.', true], ['Butonu sadece görevliler görür.', true],
    ['Buton üyelere gösterilmelidir.', false], ['Buton üyelere görünmelidir.', false], ['Uyarı üyelerce görmezden gelinir.', false],
  ];
  for (const [text, expected] of from) assert.equal(matches('tr', 'from', text), expected, text);
  assert.equal(triggers('Buton diğer kullanıcılara gösterilmelidir.', 'rbac', TR), false);
});

// ---------------------------------------------------------------- open rules, waivers and siblings

const OPEN_TEXT = 'Librarians can create loans; unknown fields are ignored.';
const OPEN_DESIGN = { action: 'create loans', allowed_actors: ['librarian'], closure: 'open', clarification_id: 'C1' };
const ASK_ACTORS: Clarification[] = [{ id: 'C1', title: 'Who else may create loans?', kind: 'gap', gap: 'The source names librarians only.', sources: [SRC] }];
const openRule = (): AtomicRule => makeRule('rbac', { condition: 'a librarian creates a loan', expected: 'the loan is created', design: OPEN_DESIGN as AtomicRule['design'] });
const ignoresField = (over: CaseOptions = {}): TestCase =>
  makeCase('desk-002', { refusal: true, contract: 'refusal-receipt', action: 'send a loan with an unknown field', text: 'the field is not in the answer', ...over });

test('a rule that leaves the other actors open still needs, and may have, the refusal its statement states', () => {
  const gate = (cases: TestCase[]): string[] => gateErrors(areaOf(OPEN_TEXT, [openRule()], cases, { clarifications: ASK_ACTORS }), OPEN_TEXT);
  const allowed = makeCase('desk-001', { point: 'librarian' });

  assert.deepEqual(gate([allowed, ignoresField()]), [], 'the refusal has a source and the actors have a question');
  assert.match(gate([allowed]).join('\n'), /ignores input \("are ignored"\), but no ready case has a refusal step/, 'an open question does not drop it');
  assert.match(gate([allowed, ignoresField({ contract: undefined })]).join('\n'), /no refusal case \(desk-002\) has a stimulus_contract/);
  // Refusing an actor the source leaves open is still an invention.
  assert.match(gate([allowed, ignoresField(), makeCase('desk-003', { point: 'member', refusal: true, text: 'status 403', value: 403 })]).join('\n'), /case desk-003 targets member .* no cited source says that it is refused/);
  // Without a refusal in the text, a refusal step has no source.
  const plainText = 'Librarians can create loans.';
  const invented = gateErrors(areaOf(plainText, [openRule()], [allowed, ignoresField()], { clarifications: ASK_ACTORS }), plainText);
  assert.match(invented.join('\n'), /desk-002 step 1 is a refusal, but rule .* cites no source that states it/);
});

test('a plain rule answers for its own parts, and a technique a sibling models is no dodge', () => {
  const R2 = `${SRC}-R2`;
  const field = makeRule('plain', { rule_id: R2, condition: 'a field the desk does not know', expected: 'the loan is created' });
  const cases = [makeCase('desk-001', { point: 'librarian' }), ignoresField({ rules: [R2] })];
  const gate = (rules: AtomicRule[], parts?: Part[], text = OPEN_TEXT): string[] => gateErrors(areaOf(text, rules, cases, { clarifications: ASK_ACTORS, ...(parts ? { parts } : {}) }), text);
  const split: Part[] = [
    { text: 'Librarians can create loans;', kind: 'testable', rule_ids: [RULE] },
    { text: 'unknown fields are ignored.', kind: 'testable', rule_ids: [R2] },
  ];
  assert.deepEqual(gate([openRule(), field], split), [], 'its own part names no actor');
  assert.deepEqual(gate([openRule(), field]), [], 'one part, but the sibling models the actors');

  // Its own part still triggers, and a sibling that is plain models nothing.
  const swapped = split.map((part, index): Part => ({ ...part, rule_ids: [index === 0 ? R2 : RULE] }));
  assert.match(gate([makeRule('plain'), field], swapped).join('\n'), new RegExp(`rule ${R2.replaceAll('.', '\\.')} cites statement .* triggers rbac`));
  // A limit cut out of the middle of its clause still belongs to it.
  const cut = 'Loans are limited to 5 books.';
  const cutParts: Part[] = [{ text: 'Loans', kind: 'testable', rule_ids: [RULE] }, { text: 'are limited to 5 books.', kind: 'informational', reason: 'background of the desk' }];
  assert.match(errorsFor(cut, 'plain', [makeCase('desk-001')], { parts: cutParts }).join('\n'), /triggers boundary/);
  // A second limit is not the one the sibling models.
  const limits = 'A member has at most 5 loans; a loan lasts at most 30 days.';
  const boundary = makeRule('boundary', { design: { value: 5, unit: 'int', step: 1, allowed_side: 'lte' } as AtomicRule['design'] });
  const errors = (second: string): string => checkAreaDesignObligations(valid(areaOf(limits, [boundary, field], [makeCase('desk-001'), makeCase('desk-002', { rules: [R2] })], {
    parts: [{ text: 'A member has at most 5 loans;', kind: 'testable', rule_ids: [second === 'own' ? RULE : R2] }, { text: 'a loan lasts at most 30 days.', kind: 'testable', rule_ids: [second === 'own' ? R2 : RULE] }],
  })), EN, [{ id: SRC, text: limits }]).errors.filter((error) => error.includes(R2) && error.includes('triggers')).join('\n');
  assert.match(errors('own'), /triggers boundary/);
  assert.doesNotMatch(errors('other'), /triggers boundary/);
});

test('design_exempt waives the typed design of a plain rule and nothing else', () => {
  const reasonOf = (kind: RuleKind, reason: string, design?: unknown): string =>
    validateAreaCasesOutput(areaOf(OPEN_TEXT, [makeRule(kind, { design_exempt: { reason }, ...(design ? { design: design as AtomicRule['design'] } : {}) })], [makeCase('desk-001')], { clarifications: ASK_ACTORS })).errors.join('\n');
  const reason = 'the wording names no lifecycle of a loan';
  assert.equal(reasonOf('plain', reason).includes('design_exempt'), false);
  assert.match(reasonOf('rbac', reason, OPEN_DESIGN), /rules\[0\]\.design_exempt is only allowed with rule_kind "plain"/);
  assert.match(reasonOf('independent_oracle', reason, { oracle: 'independent' }), /only allowed with rule_kind "plain"/);
  for (const bad of ['two lines\nof a reason', 'a hidden \u202e direction mark', `a long reason ${'x'.repeat(400)}`]) assert.match(reasonOf('plain', bad), /design_exempt\.reason must be (?:a single line|at most 400)/, bad.slice(0, 30));
  // Output that never went through the schema is not waived either.
  const typed = areaOf(OPEN_TEXT, [{ ...openRule(), design_exempt: { reason } }], [ignoresField()], { clarifications: ASK_ACTORS });
  const unchecked = checkAreaDesignObligations(typed, EN, [{ id: SRC, text: OPEN_TEXT }]);
  assert.match(unchecked.errors.join('\n'), /missing allowed actor librarian positive case/);
  assert.equal(unchecked.summary.design_exempt, 0);

  // A false lifecycle trigger: the waiver stops that error, and the refusal and its contract stay.
  const text = 'Page transitions follow the theme, and an unknown theme is ignored after the transition.';
  const rule = (exempt: boolean): AtomicRule => makeRule('plain', { condition: 'an unknown theme', expected: 'it is ignored', ...(exempt ? { design_exempt: { reason: 'the transition is an animation, not a lifecycle' } } : {}) });
  const gate = (exempt: boolean, cases: TestCase[]): string => gateErrors(areaOf(text, [rule(exempt)], cases), text).join('\n');
  assert.match(gate(false, [ignoresField()]), /triggers state_transition/);
  assert.equal(gate(true, [ignoresField()]), '');
  assert.match(gate(true, [makeCase('desk-001', { contract: 'state-change' })]), /no ready case has a refusal step/);
  const bare = gate(true, [ignoresField({ contract: undefined })]);
  assert.match(bare, /has a stimulus_contract of kind refusal-receipt or concurrency/);
  assert.match(bare, /desk-002: needs a stimulus_contract, because its text declares ignored input/);
});

test('the design gate and the stimulus gate accept the same contract for a refusal', () => {
  const statements: Array<[keyof typeof REFUSAL_CONTRACT_KINDS, string]> = [
    ['ignored', 'An unknown field is ignored.'], ['repeated', 'A duplicate submission returns the first loan.'], ['rejected', 'Unknown values are rejected.'],
    ['ignored', 'Later changes to the book are ignored.'],
  ];
  for (const [kind, text] of statements) {
    assert.ok(refusalCues(text, [cuePack('en')]).some((cue) => cue.kind === kind), text);
    // The rule may repeat the statement or say it in words no cue knows.
    for (const expected of [text, 'the loan is as before', 'the balance is updated after the loan is removed']) {
      const rule = makeRule('plain', { condition: 'input at the desk', expected });
      for (const contract of STIMULUS_KINDS) {
        const refusing = makeCase('desk-001', { refusal: true, contract });
        const byDesign = errorsFor(text, 'plain', [refusing]).length === 0;
        const byStimulus = stimulusContractObligations([refusing], [rule]).length === 0;
        assert.equal(byDesign, REFUSAL_CONTRACT_KINDS[kind].includes(contract), `${text} ${contract}`);
        if (byDesign) assert.ok(byStimulus, `${text} | ${expected} | ${contract}: the design gate asks for it, so the stimulus gate takes it`);
        else if (expected !== 'the loan is as before') assert.equal(byStimulus, false, `${text} | ${expected} | ${contract}`);
      }
    }
  }
  // A case that also shows a change may name the change; one that only refuses may not, in a lifecycle rule either.
  const mixed = makeCase('desk-001', { refusal: true, contract: 'state-change' });
  const transition = makeRule('state_transition', { expected: 'the loan is closed' });
  assert.match(stimulusContractObligations([mixed], [transition]).join(), /"state-change" does not fit, because every check of the case is a refusal.*use refusal-receipt or concurrency/);
  mixed.steps.unshift(makeCase('desk-009').steps[0]);
  assert.deepEqual(stimulusContractObligations([mixed], [transition]), []);

  // "Rejected" speaks of the case that sends such input, not of the accepted one beside it.
  const limit = makeRule('plain', { condition: 'the amount', expected: 'an invalid amount is rejected' });
  assert.deepEqual(stimulusContractObligations([makeCase('desk-001')], [limit]), []);
  assert.match(stimulusContractObligations([makeCase('desk-001', { refusal: true })], [limit]).join(), /declares rejected input \(kind refusal-receipt or concurrency\)/);
  assert.match(stimulusContractObligations([makeCase('desk-001', { action: 'see that the unknown value is rejected' })], [makeRule('plain')]).join(), /rejected input/);

  // The texts that teach the writer name the same kinds.
  assert.equal(REFUSAL_CONTRACT_TEXT, 'refusal-receipt or concurrency');
  const prompt = analystGapLines(EN).join('\n');
  assert.ok(prompt.includes(`at least one ready refusal case with ${REFUSAL_CONTRACT_TEXT}`));
  assert.ok(renderAnalystSkillPromptBlock().includes(`stimulus_contract of kind ${REFUSAL_CONTRACT_TEXT}`));
  assert.ok(renderSkillMarkdown().includes(`stimulus_contract of kind ${REFUSAL_CONTRACT_TEXT}`));
  assert.ok(renderWorkspaceSkillGuide().includes('(`refusal-receipt` or `concurrency`)'));
});

// ---------------------------------------------------------------- safety, prompt and profile

test('no cue pattern slows down on hostile text', () => {
  const units = ['a ', 'a', '1,', '1 ', '< ', '<a ', '<a', 'from a ', 'once a ', 'the ', 'changes the ', 'duplicate ', 'filters ', 'filtered by a, ', 'total ', 'after total ', 'error ', 'x minus ', 'request that ', 'diğer a ', 'toplam ', 'hata ', 'geri ', 'atla ', '`', '"', '-', '\t',
    'diğer tüm işlemler ', 'diğer kullanıcılar ', 'diğerleri ', 'dışındakiler ', 'any other action ', 'everyone else ', 'non-admin ', 'forbidden ', 'if ', 'both ', 'hem ', 'eğer ',
    '<!--', '<!-- a ', '<!-- -->', 'is not ', 'be silently ', 'case ignored ', 'boşluk yok sayılır ', 'gösteril', 'gizlen', 'yok sayil'];
  const packs = LANGUAGE_PACK_IDS.map(cuePack);
  for (const unit of units) {
    const text = unit.repeat(Math.ceil(12_000 / unit.length));
    const start = performance.now();
    for (const pack of packs) {
      statesBoundary(text, pack);
      const folded = pack.fold(text);
      const scanned = [...pack.stateTransition, ...pack.rbac, pack.filter, pack.aggregate, pack.hidden.from, pack.hidden.absent, ...pack.advisory.equivalence, ...pack.advisory.decision_table];
      for (const pattern of scanned) pattern.test(folded);
      // The closure reader takes every match, not only the first one.
      for (const { pattern } of [...pack.closure.phrases, ...pack.closure.limits]) for (const _match of folded.matchAll(new RegExp(pattern.source, 'giu')));
    }
    maskPlaceholders(text);
    refusalCues(text, packs);
    stimulusCues(text);
    const spent = performance.now() - start;
    assert.ok(spent < 1_000, `${JSON.stringify(unit)} took ${Math.round(spent)} ms`);
  }
});

test('the prompt names the new obligations only when test design is enforced', () => {
  const lines = analystGapLines(EN).join('\n');
  for (const phrase of [/rejected, ignored or repeated input/, /one backward transition and one that skips a step/, /at least one figure is not zero/, /a filter rule has at least two partitions/]) assert.match(lines, phrase);
  assert.deepEqual(analystGapLines(loadBuiltinTokenMartProfile()), ['']);
});

test('the enforced bench profile declares documented state sets; the frozen one stays without them', () => {
  const v3 = loadTargetProfile(path.join(ROOT, 'v2', 'profiles', 'tokenmart-v3.yaml'));
  assert.equal(v3.test_design.enforce, true);
  assert.deepEqual(v3.domain?.state_sets, {
    payment_status: ['pending', 'payment_declined', 'payment_timeout', 'requires_action', 'paid'],
    shipment_status: ['created', 'in_transit', 'delivered', 'lost'],
  });
  assert.equal(loadBuiltinTokenMartProfile().domain?.state_sets, undefined);
  const demo = loadTargetProfile(path.join(ROOT, 'demo-app', 'qa-project.yaml'));
  assert.ok(Object.values(demo.domain?.state_sets ?? {}).every((states) => states.length > 1));
  assert.ok(Object.keys(demo.domain?.state_sets ?? {}).length > 0);
});
