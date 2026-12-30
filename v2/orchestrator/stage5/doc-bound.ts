// When a value that a draft sends may change: only where a document of the customer
// refuses the old value and allows the new one, and never when the case states the
// old one (docs/adr/stage5-packet-decomposition.md, "Doc-bound payload guard").
//
// A rule this module cannot decide, such as a format, never allows a change.
//
// A call that only prepares the test (setup-call.ts) has a second way, because its
// values are seldom constants: the application refused the call, and the documents say
// what the field is. What the case states, or names, stays the same on both ways.
import { nestedRegexProblem } from '../../profile.ts';
import type { TestCase } from '../../schemas.ts';
import { collectCaseItems } from '../mapping.ts';
import { documentedBodyFields, documentedBodyRules, textsOf, type ContractConstraint, type ContractSlice } from './contract-slice.ts';
import type { DiagnosticCall, ValueShape } from './diagnostic-recorder.ts';
import { isPlainObject } from './shared.ts';
import type { Constant } from './spec-calls.ts';

const MAX_PATTERN_TEXT = 2_000;

/** Whether a value keeps a rule; null when this cannot be said without a guess. */
export function keepsRule(rule: Pick<ContractConstraint, 'kind' | 'value'>, value: Constant): boolean | null {
  const { kind, value: bound } = rule;
  const length = typeof value === 'string' ? [...value].length : null;
  const number = typeof value === 'number' && Number.isFinite(value) ? value : null;
  const limit = typeof bound === 'number' ? bound : null;
  const compare = (of: number | null, test: (a: number, b: number) => boolean): boolean | null => (of === null || limit === null ? null : test(of, limit));
  switch (kind) {
    // The field is there. An empty text is a question of its own that no document answers with "required".
    case 'required': return value === '' ? null : true;
    case 'min-length': return compare(length, (a, b) => a >= b);
    case 'max-length': return compare(length, (a, b) => a <= b);
    case 'minimum': return compare(number, (a, b) => a >= b);
    case 'maximum': return compare(number, (a, b) => a <= b);
    case 'exclusive-minimum': return compare(number, (a, b) => a > b);
    case 'exclusive-maximum': return compare(number, (a, b) => a < b);
    case 'multiple-of': return compare(number, (a, b) => b > 0 && Math.abs(a / b - Math.round(a / b)) < 1e-9);
    // A document in prose writes every value of a list as text.
    case 'enum': return Array.isArray(bound) ? bound.some((entry) => entry === value || (typeof value !== 'string' && String(value) === entry)) : null;
    case 'pattern': {
      if (typeof bound !== 'string' || typeof value !== 'string' || value.length > MAX_PATTERN_TEXT || nestedRegexProblem(bound) !== null) return null;
      try {
        return new RegExp(bound, 'u').test(value);
      } catch {
        return null;
      }
    }
    default: return null;
  }
}

/** The rules for one field of the body of an endpoint. */
export const rulesOfField = (contract: ContractSlice | null, call: { method: string; path: string }, field: string): ContractConstraint[] =>
  documentedBodyRules(contract, call.method, call.path).filter((rule) => rule.field === field);

/** Whether the documents allow this value: they state at least one bound for the field, and the value keeps every one. */
export function isDocumentedValid(rules: readonly ContractConstraint[], value: Constant): boolean {
  const bounds = rules.filter((rule) => rule.kind !== 'required');
  return bounds.length > 0 && bounds.every((rule) => keepsRule(rule, value) === true);
}

/** One spelling of a field name: `/items/0/title`, `body.items[0].title` and `items[].title` are one field. */
export const plainField = (field: string): string =>
  field.replace(/^(?:\$|#)?\/?/, '').replaceAll('/', '.').replace(/^\.?(?:body|data|payload|request)\.(?=.)/i, '').replace(/\[\d*\]|(?<=\.|^)\d+(?=\.|$)/g, '[]').replaceAll('.[]', '[]');

const flat = (text: string): string => text.replace(/\s+/g, ' ').trim().toLowerCase();
const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Every text in which a case can state a value: also why it can fail, where it happens and which elements it uses. */
function statedTexts(testCase: TestCase): string[] {
  const targets = [testCase, ...testCase.steps].flatMap((part) => [...(part.ui_targets ?? []).flatMap((target) => [target.name, target.label, target.route]), ...('ui_testids' in part ? part.ui_testids ?? [] : [])]);
  const more = [testCase.can_fail_rationale, testCase.blocked_reason, ...testCase.steps.map((step) => step.route), ...(testCase.design_targets ?? []).map((target) => target.point), ...targets];
  return [...textsOf(testCase), ...more.filter((text): text is string => typeof text === 'string' && text !== '')];
}

/** Whether the case states a value: as an input, as an expected value, or as a word of its text. */
export function isStated(testCase: TestCase, value: Constant): boolean {
  const wanted = flat(String(value));
  const listed = collectCaseItems(testCase).flatMap((item) => [...(item.input_values ?? []), ...(item.expected_value === undefined ? [] : [item.expected_value])]);
  if (listed.some((entry) => flat(String(entry)) === wanted)) return true;
  // An empty text stands in no sentence. A case about one says so in a way that code cannot read, so it counts as stated.
  if (wanted === '') return true;
  const word = new RegExp(`(?<![\\p{L}\\p{N}_])${escaped(wanted)}(?![\\p{L}\\p{N}_])`, 'u');
  return statedTexts(testCase).some((text) => word.test(flat(text)));
}

/** The words of a field name: `cost` and `center` of `costCenter`, `cost_center` and `items[].costCenter`. */
const wordsOfField = (field: string): string[] =>
  (field.replace(/\[\]|\d+/g, '').split('.').filter(Boolean).at(-1) ?? field).replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[\s_-]+/).filter(Boolean);

/** Standard domain-neutral technical abbreviation groups, indexed symmetrically in a Map (prototype-safe). */
const FIELD_WORD_GROUPS: ReadonlyArray<readonly string[]> = [
  ['acct', 'account'], ['addr', 'address'], ['amt', 'amount'], ['auth', 'authentication', 'authorization'],
  ['cat', 'category'], ['cfg', 'config', 'configuration'], ['cust', 'customer'],
  ['dept', 'department'], ['desc', 'description'], ['doc', 'document'], ['dt', 'date'],
  ['id', 'identifier'], ['max', 'maximum'], ['min', 'minimum'], ['msg', 'message'],
  ['num', 'number'], ['org', 'organization'], ['pct', 'percent', 'percentage'],
  ['qty', 'quantity'], ['ref', 'reference'], ['ts', 'timestamp'],
];
const FIELD_WORD_EXPANSIONS: ReadonlyMap<string, readonly string[]> = new Map(
  FIELD_WORD_GROUPS.flatMap((group) => group.map((word) => [word, group] as const)),
);

/** Generic/state/auth single-token stems that must never be misattributed to a field via error_code prefix matching. */
const GENERIC_ERROR_STEMS: ReadonlySet<string> = new Set([
  'access', 'account', 'acct', 'auth', 'authentication', 'authorization', 'body', 'client', 'data',
  'entity', 'error', 'field', 'input', 'item', 'limit', 'network', 'payload', 'permission', 'rate',
  'record', 'request', 'resource', 'response', 'role', 'server', 'session', 'state', 'status',
  'system', 'timeout', 'token', 'user', 'validation', 'value',
]);

/** Leading validation qualifiers stripped from the start of structured machine error codes. */
const CODE_LEAD_QUALIFIERS: ReadonlySet<string> = new Set(['missing', 'invalid', 'empty', 'blank', 'malformed', 'bad', 'required']);
/** Trailing validation qualifiers stripped from the end of structured machine error codes (multi-word tails first). */
const CODE_TAIL_PHRASES: ReadonlyArray<readonly string[]> = [
  ['out', 'of', 'range'], ['is', 'required'], ['is', 'missing'], ['is', 'invalid'], ['is', 'empty'],
  ['too', 'short'], ['too', 'long'], ['not', 'valid'],
  ['required'], ['missing'], ['invalid'], ['empty'], ['blank'], ['malformed'], ['format'], ['mismatch'], ['exceeded'],
];

/** Canonical lowercase forms of a single field/error word (bidirectional abbreviation <-> expansion, prototype-safe). */
const wordForms = (word: string): readonly string[] => {
  const low = word.toLowerCase();
  return FIELD_WORD_EXPANSIONS.get(low) ?? [low];
};

/** Symmetric word equality across standard technical abbreviations (e.g., `acct` <-> `account`, `ref` <-> `reference`). */
const wordMatches = (a: string, b: string): boolean => {
  const [fa, fb] = [wordForms(a), wordForms(b)];
  return fa.some((w) => fb.includes(w));
};

/** Whether `needle` appears as a contiguous word slice inside `haystack` under symmetric `wordMatches`. */
const containsWords = (haystack: readonly string[], needle: readonly string[]): boolean => {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  for (let i = 0; i <= haystack.length - needle.length; i += 1) {
    if (needle.every((w, j) => wordMatches(haystack[i + j], w))) return true;
  }
  return false;
};

/** Regex fragment matching a field word or its standard technical expansion (bidirectional). */
const wordPattern = (word: string): string => {
  const forms = wordForms(word);
  return forms.length > 1 ? `(?:${forms.map(escaped).join('|')})` : escaped(word);
};

/** Whether a text names a word sequence (including standard abbreviations). Null when empty. */
function textNamesWords(text: string, words: readonly string[]): boolean | null {
  return words.length === 0 ? null : new RegExp(`(?<![\\p{L}\\p{N}])${words.map(wordPattern).join('[\\s_-]*')}(?![\\p{L}\\p{N}])`, 'iu').test(text);
}

/** Whether a text names a field, as one word or as its words (including standard abbreviations). Null for a name without any. */
const textNames = (text: string, field: string): boolean | null => textNamesWords(text, wordsOfField(field));

/** Whether the case names a stem word sequence anywhere in its text (keeps stem-only error-code matching symmetric with `namesField`). */
export const namesStem = (testCase: TestCase, stem: readonly string[]): boolean => textsOf(testCase).some((text) => textNamesWords(text, stem) ?? true);

/** Whether the case names a stem word sequence in its setup texts (protects setup intent without false-blocking on stimulus prose like a reject reason). */
export const namesStemInSetup = (testCase: TestCase, stem: readonly string[]): boolean => setupTexts(testCase).some((text) => textNamesWords(text, stem) ?? true);

/**
 * When a structured machine error code (`RECEIPT_REQUIRED`, `MISSING_POSTAL`) strips
 * leading/trailing field-validation qualifiers to a contiguous non-generic stem that uniquely
 * prefixes one documented field (and that field is multi-word), return `{ field, stem }`;
 * null when ambiguous, single-word, generic/state/auth, or unstripped.
 */
function uniqueErrorCodeField(errorCode: string | null, documented: ReadonlySet<string>): { field: string; stem: string[] } | null {
  if (!errorCode) return null;
  let tokens = errorCode.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[\s_-]+/).filter(Boolean);
  let stripped = 0;
  while (tokens.length > 0 && CODE_LEAD_QUALIFIERS.has(tokens[0])) {
    tokens = tokens.slice(1);
    stripped += 1;
  }
  let matchedTail = true;
  while (matchedTail && tokens.length > 0) {
    matchedTail = false;
    for (const phrase of CODE_TAIL_PHRASES) {
      if (tokens.length >= phrase.length && phrase.every((w, i) => tokens[tokens.length - phrase.length + i] === w)) {
        tokens = tokens.slice(0, tokens.length - phrase.length);
        stripped += 1;
        matchedTail = true;
        break;
      }
    }
  }
  if (stripped === 0 || tokens.length === 0 || !tokens.some((t) => t.length >= 3)) return null;
  if (tokens.length === 1 && GENERIC_ERROR_STEMS.has(tokens[0])) return null;
  // Check uniqueness across ALL documented fields (including single-word fields) BEFORE requiring multi-word target.
  const matches = [...documented].filter((field) => {
    const words = wordsOfField(field);
    return tokens.length <= words.length && tokens.every((token, i) => wordMatches(words[i], token));
  });
  return matches.length === 1 && wordsOfField(matches[0]).length > 1 ? { field: matches[0], stem: tokens } : null;
}

/** Whether the case is about a field: it names it, as one word or as the words of `costCenter` and `cost_center`. */
export const namesField = (testCase: TestCase, field: string): boolean => textsOf(testCase).some((text) => textNames(text, field) ?? true);

/**
 * The texts in which a case says what its setup is: its title, the steps and items of
 * the setup, and the data that make its outcome tell a right application from a wrong
 * one. A case without a step for its setup describes it in its actions.
 */
function setupTexts(testCase: TestCase): string[] {
  const setups = testCase.steps.filter((step) => step.kind === 'setup');
  const items = testCase.steps.flatMap((step) => (step.items ?? []).filter((item) => step.kind === 'setup' || item.kind === 'setup'));
  return [
    testCase.title, testCase.special_setup, testCase.stimulus_contract?.discriminating_data,
    ...(setups.length > 0 ? setups.flatMap((step) => [step.action, step.expected, ...(step.unchanged_checks ?? [])]) : testCase.steps.map((step) => step.action)),
    ...items.flatMap((item) => [item.text, item.expected_value]),
  ].filter((text): text is string => typeof text === 'string' && text !== '');
}

/** Whether the case names a field where it describes its setup. */
const namesInSetup = (testCase: TestCase, field: string): boolean => setupTexts(testCase).some((text) => textNames(text, field) ?? true);

/** Which refusals a case is about: the 4xx it states, and whether it speaks of a refusal at all. */
export function refusalsOf(testCase: TestCase): { statuses: ReadonlySet<number>; is_about_one: boolean } {
  const statuses = new Set([
    ...textsOf(testCase).flatMap((text) => [...text.matchAll(/(?<![\d.,])4\d\d(?![\d.,]*\d)/g)].map(([code]) => Number(code))),
    ...collectCaseItems(testCase).map((item) => Number(item.expected_value)).filter((value) => Number.isInteger(value) && value >= 400 && value < 500),
  ]);
  return { statuses, is_about_one: statuses.size > 0 || testCase.stimulus_contract?.kind === 'refusal-receipt' || testCase.steps.some((step) => step.is_refusal === true) };
}

/** Whether a value that a document refuses may be the very point of the case. A refusal for another reason, such as a role, leaves the other fields alone. */
function mayWantRefusal(testCase: TestCase, fields: readonly string[]): boolean {
  const { statuses, is_about_one: isAboutOne } = refusalsOf(testCase);
  return isAboutOne && (statuses.size === 0 || statuses.has(400) || statuses.has(422) || fields.some((name) => namesField(testCase, name)));
}

/** The words of a refusal. A case that no design check has seen may state one without a status and without `is_refusal`. */
const REFUSAL_CUE_RE = /\b(?:rejected|refused|denied|validation errors?|invalid|must fail)\b/i;
const speaksOfRefusal = (testCase: TestCase): boolean =>
  testCase.steps.some((step) => [step.expected, ...(step.items ?? []).map((item) => item.text)].some((text) => typeof text === 'string' && REFUSAL_CUE_RE.test(text)));

/**
 * Why a value of a payload may not become another one; null when a document binds the
 * change. `before` is undefined for a field that the draft does not send at all.
 */
export function payloadChangeProblem(contract: ContractSlice | null, call: { method: string; path: string }, fields: readonly string[], before: Constant | undefined, after: Constant, testCase: TestCase): string | null {
  const [field] = fields;
  if (before !== undefined && isStated(testCase, before)) return `the case states ${JSON.stringify(before)}, so ${field} keeps it`;
  // A case that speaks of a field may be about a request without it.
  if (before === undefined && fields.some((name) => namesField(testCase, name))) return `the case speaks of ${field}, so a request without it may be what it is about`;
  if (mayWantRefusal(testCase, fields)) return `the case is about a refusal, and what it sends for ${field} may be the reason for it`;
  const documented = fields.map((name) => rulesOfField(contract, call, name)).find((rules) => rules.length > 0) ?? [];
  // A bad value of a field that the case names, in a case that speaks of a refusal: the bad value is the point, not a slip.
  if (before !== undefined && documented.some((rule) => keepsRule(rule, before) === false) && speaksOfRefusal(testCase) && fields.some((name) => namesField(testCase, name))) {
    return `the case is about a refusal and names ${field}, so the value its document refuses may be the reason for it`;
  }
  if (documented.length === 0) return `no document of ${call.method} ${call.path} states a rule for ${field}`;
  if (documented.some((rule) => keepsRule(rule, after) !== true)) return `${JSON.stringify(after)} does not keep every documented rule of ${field}`;
  if (before === undefined) return documented.some((rule) => rule.kind === 'required') ? null : `no document says that ${field} is required`;
  if (typeof before !== typeof after && !documented.some((rule) => rule.kind === 'enum')) return `${field} became a value of another kind`;
  return documented.some((rule) => keepsRule(rule, before) === false) ? null : `the documents allow ${JSON.stringify(before)} for ${field}`;
}

// ---------------------------------------------------------------- a call that only prepares the test

/** What a spec sends for a field, as far as its text tells. */
export type SentValue = {
  /** The value, when no run could change it. */
  constant: Constant | undefined;
  /** The certain texts and numbers it is made of; null when only a run would tell which ones. */
  pieces: readonly string[] | null;
  /** Whether nothing in it does more than make a value: no function, no request, nothing unknown. */
  is_plain: boolean;
};

/**
 * One change of what a setup call sends. `before` is null for a new field; `renamed_from`
 * is the old name of a field that got another one. `is_new_body`: the draft sent no body
 * at all, so nobody could say which of its fields it forgot.
 */
export type SetupChange = { field: string; renamed_from: string | null; before: SentValue | null; after: SentValue; is_new_body?: boolean };

/** What the refusal of a setup call says about its fields. */
export type SetupRefusal = {
  /** Whether it names a field. */
  names: (field: string) => boolean;
  /** Whether one error names it together with another field, so that a value can be wrong although its own rule allows it. */
  shares: (field: string) => boolean;
};

/** Where an error answer keeps what it is about, and what describes the error itself. */
const DETAIL_KEYS = /^(?:details?|errors|context|violations|fields)$/i;
const ERROR_KEYS = /^(?:message|msg|code|type|reason|description)$/i;
/** With fewer fields than this, an answer that names all of them can still mean them. */
const MIN_ECHO_FIELDS = 3;

/**
 * The documented fields that an error answer names without saying "this is the field":
 * by the keys of its `details`, such as `{ plan, seatLimit, seats }`, or by
 * the words of its code and its message, such as `CANCEL_REASON_TOO_SHORT`. An
 * answer that does say which fields it means is taken at its word instead.
 *
 * `together` are those that this one error means with each other. A common word of a
 * message, such as `name` or `date`, is no proof of that; a key and a name of several
 * words are. One name is still one, however many fields have it: `INVALID_POSTAL_CODE`
 * does not say that `shipping.postalCode` and `billing.postalCode` do not go together.
 *
 * `exact` are those that nobody could take for a common word: the fields that the answer
 * states, or else the keys and the names of several words.
 */
export function refusedFields(
  answer: Pick<DiagnosticCall, 'response_shape' | 'error_code' | 'validation_fields'>,
  documented: ReadonlySet<string>,
  sent: ReadonlySet<string>,
  isStemAllowed?: (plain: string, stem: readonly string[], isStemOnly: boolean) => boolean,
): { named: Set<string>; together: Set<string>; exact: Set<string>; stemOnly: Map<string, readonly string[]>; codeStem: Map<string, readonly string[]> } {
  const stated = answer.validation_fields.flatMap(({ field }) => (field === null ? [] : [plainField(field)]));
  if (stated.length > 0) return { named: new Set(stated), together: new Set(), exact: new Set(stated), stemOnly: new Map(), codeStem: new Map() };
  const keys = new Set<string>();
  const visit = (shape: ValueShape | null, at: string | null, depth: number): void => {
    if (!isPlainObject(shape) || depth > 4) return;
    for (const [key, value] of Object.entries(shape) as Array<[string, ValueShape]>) {
      const place = at === null ? null : plainField(at === '' ? key : `${at}.${key}`);
      if (place !== null && !ERROR_KEYS.test(key) && documented.has(place)) keys.add(place);
      visit(value, DETAIL_KEYS.test(key) && (at === null || at === '') ? '' : place, depth + 1);
    }
  };
  visit(answer.response_shape, null, 0);
  // It gives back what it was sent, which says nothing about what is wrong with it.
  if (sent.size >= MIN_ECHO_FIELDS && [...sent].every((field) => keys.has(field))) keys.clear();
  const texts = [answer.error_code, ...answer.validation_fields.map(({ message }) => message)].filter((text): text is string => typeof text === 'string').map((text) => text.replace(/([a-z0-9])([A-Z])/g, '$1 $2'));
  const directSaid = [...documented].filter((field) => texts.some((text) => textNames(text, field) === true));
  const codeHit = uniqueErrorCodeField(answer.error_code, documented);
  const stemOnly = new Map<string, readonly string[]>();
  const codeStem = new Map<string, readonly string[]>();
  const blockedPlains = new Set<string>();
  if (codeHit !== null && !keys.has(codeHit.field)) {
    const plain = plainField(codeHit.field);
    const isOnly = !directSaid.includes(codeHit.field);
    if (isStemAllowed && !isStemAllowed(plain, codeHit.stem, isOnly)) {
      blockedPlains.add(plain);
    } else if (isOnly) {
      stemOnly.set(plain, codeHit.stem);
    } else {
      codeStem.set(plain, codeHit.stem);
    }
  }
  const unfilteredSaid = codeHit === null || directSaid.includes(codeHit.field) ? directSaid : [...directSaid, codeHit.field];
  const said = blockedPlains.size === 0 ? unfilteredSaid : unfilteredSaid.filter((field) => !blockedPlains.has(plainField(field)));
  const sure = new Set([...keys, ...said.filter((field) => wordsOfField(field).length > 1)]);
  // `address` and `address.city` are one place.
  const places = [...sure].filter((field) => ![...sure].some((other) => other.startsWith(`${field}.`) || other.startsWith(`${field}[`)));
  const byKey = places.filter((field) => keys.has(field));
  const byKeyWords = byKey.map(wordsOfField);
  // Deduplicate non-key phrases symmetrically across abbreviations (`amtCents` inside `totalAmountCents`, `custRef` == `customerReference`).
  const nonKeyWords: Array<readonly string[]> = [];
  for (const field of places.filter((entry) => !keys.has(entry))) {
    const words = wordsOfField(field);
    if (!nonKeyWords.some((existing) => existing.length === words.length && containsWords(existing, words))) nonKeyWords.push(words);
  }
  const more = nonKeyWords.filter((words) => ![...byKeyWords, ...nonKeyWords.filter((other) => other !== words)].some((other) => containsWords(other, words)));
  return { named: new Set([...keys, ...said]), together: new Set(byKey.length + more.length > 1 ? sure : []), exact: sure, stemOnly, codeStem };
}

/** What a setup change may not touch: a value the case states, in any piece of it. */
const statedPiece = (testCase: TestCase, value: SentValue): string | undefined => value.pieces?.find((piece) => /[\p{L}\p{N}]/u.test(piece) && isStated(testCase, piece.trim()));

/** Why a setup call may not send a value for a field, by the rules of the field alone. */
function unfitValue(rules: readonly ContractConstraint[], field: string, value: SentValue): string | null {
  if (!value.is_plain) return `${field} gets a value that only a run would tell`;
  if (value.constant === '') return `an empty ${field} is no value`;
  const broken = value.constant === undefined ? rules.find((rule) => rule.kind === 'enum') : rules.find((rule) => keepsRule(rule, value.constant!) === false);
  if (broken === undefined) return null;
  return value.constant === undefined ? `the documents list the values of ${field}, so it has to be one of them` : `${JSON.stringify(value.constant)} does not keep every documented rule of ${field}`;
}

/**
 * Why a setup call that the application refused may not send something else; null when
 * the documents allow it. Four changes are repairs: a required field that the draft
 * forgot, a body that it forgot as a whole, a name that no document knows and that
 * became a required one, and another value for a field that the refusal names or whose
 * rule the old value breaks.
 *
 * A value that its own rule allows stays, unless one error names its field together
 * with another one: a cap for each category refuses an amount that is fine alone. Then
 * it may become another value that the documents allow.
 */
export function setupChangeProblem(contract: ContractSlice | null, call: { method: string; path: string }, change: SetupChange, refusal: SetupRefusal, testCase: TestCase): string | null {
  const { field, renamed_from: oldName, before, after, is_new_body: isNewBody = false } = change;
  const endpoint = `${call.method} ${call.path}`;
  const rules = rulesOfField(contract, call, field);
  const fields = documentedBodyFields(contract, call.method, call.path);
  const isRequired = rules.some((rule) => rule.kind === 'required' && rule.value === true);
  const named = [field, ...(oldName === null ? [] : [oldName])].find((name) => namesInSetup(testCase, name));
  if (named !== undefined) return `the case speaks of ${named}, so what the setup sends for it stays`;
  if (before !== null) {
    if (before.pieces === null) return `only a run would tell what ${oldName ?? field} was sent with, and the case may state it`;
    const stated = statedPiece(testCase, before);
    if (stated !== undefined) return `the case states ${JSON.stringify(stated.trim())}, so ${oldName ?? field} keeps it`;
  }
  if (!fields.has(field)) return `no document of ${endpoint} knows a field ${field}`;
  if (oldName !== null && fields.has(oldName)) return `a document of ${endpoint} knows ${oldName}, so it keeps its name`;
  if ((before === null || oldName !== null) && !isRequired && !(isNewBody && refusal.names(field))) return `no document says that ${field} is required`;
  const unfit = unfitValue(rules, field, after);
  if (unfit !== null) return unfit;
  if (before === null || oldName !== null) return null;
  const was = before.constant;
  if (was !== undefined && isDocumentedValid(rules, was)) {
    if (!refusal.shares(field)) return `the documents allow ${JSON.stringify(was)} for ${field}`;
    return after.constant !== undefined && isDocumentedValid(rules, after.constant) ? null : `${field} may only become another value that the documents allow`;
  }
  if (was !== undefined && rules.some((rule) => keepsRule(rule, was) === false)) return null;
  return refusal.names(field) ? null : `the refusal of ${endpoint} does not name ${field}, and its old value breaks no documented rule`;
}

// ---------------------------------------------------------------- three slips of a setup that the documents alone correct
//
// docs/adr/stage5-round2-spa-chained-setup-and-overlays.md, EXP-R2-02. Each answers only
// what the case and the documents say. That the application refused the setup, and that
// the change stands in a request of the setup, is for the caller to prove.

/** Whether what a setup sends for a field may be the point of the case: it is about a refusal, and it names the field. */
const mayBeThePoint = (testCase: TestCase, field: string): boolean => refusalsOf(testCase).is_about_one && namesField(testCase, field);

/** The documented fields of an endpoint, each in the one spelling that names are compared in. */
export const plainBodyFields = (contract: ContractSlice | null, call: { method: string; path: string }): Set<string> =>
  new Set([...documentedBodyFields(contract, call.method, call.path)].map(plainField));

/**
 * Whether a value became the one of the documented list that differs from it in the case
 * of its letters alone: `Urgent` became `urgent`. The case may well write the word with a
 * capital letter; it is the same word, and only the documents say how a request spells it.
 */
export function isDocumentedSpelling(contract: ContractSlice | null, call: { method: string; path: string }, field: string, before: Constant | undefined, after: Constant | undefined, testCase: TestCase): boolean {
  if (typeof before !== 'string' || typeof after !== 'string' || before === after || mayBeThePoint(testCase, field)) return false;
  const [isSameSmall, isSameLarge] = [(text: string) => text.toLowerCase() === before.toLowerCase(), (text: string) => text.toUpperCase() === before.toUpperCase()];
  // `ß` and `SS` are one word in capital letters and two texts.
  if (!isSameSmall(after) || !isSameLarge(after) || [...before].length !== [...after].length) return false;
  const rules = rulesOfField(contract, call, field);
  const lists = rules.filter((rule) => rule.kind === 'enum');
  return lists.length > 0 && rules.every((rule) => keepsRule(rule, after) === true) && lists.every((rule) => keepsRule(rule, before) === false
    // With `urgent` and `URGENT` in the list nobody could say which one was meant.
    && new Set((Array.isArray(rule.value) ? rule.value : []).map(String).filter((entry) => isSameSmall(entry) || isSameLarge(entry))).size === 1);
}

/** The rules for one field of the body of an endpoint, matching either raw or normalized spelling. */
const rulesOfPlainField = (contract: ContractSlice | null, call: { method: string; path: string }, field: string): ContractConstraint[] => {
  const plain = plainField(field);
  return documentedBodyRules(contract, call.method, call.path).filter((rule) => rule.field === field || plainField(rule.field) === plain);
};

/**
 * Whether a key that no document knows became one that they do, for the value that was
 * sent already. The case may speak of either name, because it says what is sent and only
 * the documents say under which key. `isNamed`: the refusal says the new key.
 *
 * A constant that the case states keeps its key all the same: with that very text the
 * case may mean another field. The pieces of a value that is made at run time are no such
 * text: `slice(0, 10)` of a date holds a 10 that says nothing.
 */
export function isDocumentedKey(contract: ContractSlice | null, call: { method: string; path: string }, oldName: string, newName: string, value: SentValue, isNamed: boolean, testCase: TestCase): boolean {
  const raw = documentedBodyFields(contract, call.method, call.path);
  const known = plainBodyFields(contract, call);
  const [from, to] = [oldName, newName].map(plainField);
  if (newName !== to && !raw.has(newName)) return false;
  if (known.has(from) || !known.has(to) || [...known].some((field) => field.startsWith(`${from}.`) || field.startsWith(`${from}[`))) return false;
  if ([oldName, from, newName, to].some((name) => mayBeThePoint(testCase, name))) return false;
  if (value.constant !== undefined && statedPiece(testCase, value) !== undefined) return false;
  const rules = rulesOfPlainField(contract, call, newName);
  return (isNamed || rules.some((rule) => rule.kind === 'required' && rule.value === true)) && unfitValue(rules, newName, value) === null;
}

/**
 * Whether a setup call may get a documented field that it did not send, because a later
 * call of the setup was refused without it. No document says that the field is required
 * here, so every rule of it has to be kept for certain, and the case may not speak of it.
 */
export function isDocumentedAddition(contract: ContractSlice | null, call: { method: string; path: string }, field: string, value: SentValue, testCase: TestCase): boolean {
  const raw = documentedBodyFields(contract, call.method, call.path);
  const plain = plainField(field);
  if (field !== plain && !raw.has(field)) return false;
  const rules = rulesOfPlainField(contract, call, field);
  if (!plainBodyFields(contract, call).has(plain) || namesField(testCase, field) || namesField(testCase, plain) || unfitValue(rules, field, value) !== null) return false;
  return rules.every((rule) => (value.constant === undefined ? rule.kind === 'required' : keepsRule(rule, value.constant) === true));
}
