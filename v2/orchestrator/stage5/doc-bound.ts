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

/** Whether the case is about a field: it names it, as one word or as the words of `costCenter` and `cost_center`. */
export function namesField(testCase: TestCase, field: string): boolean {
  const name = field.replace(/\[\]|\d+/g, '').split('.').filter(Boolean).at(-1) ?? field;
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[\s_-]+/).filter(Boolean).map(escaped);
  if (words.length === 0) return true;
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${words.join('[\\s_-]*')}(?![\\p{L}\\p{N}])`, 'iu');
  return textsOf(testCase).some((text) => pattern.test(text));
}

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

/** One change of what a setup call sends. `before` is null for a new field; `renamed_from` is the old name of a field that got another one. */
export type SetupChange = { field: string; renamed_from: string | null; before: SentValue | null; after: SentValue };

/** Whether the refusal of the application names a field. */
export type NamesRefused = (field: string) => boolean;

/** What a setup change may not touch: a value the case states, in any piece of it. */
const statedPiece = (testCase: TestCase, value: SentValue): string | undefined => value.pieces?.find((piece) => /[\p{L}\p{N}]/u.test(piece) && isStated(testCase, piece.trim()));

/**
 * Why a setup call that the application refused may not send something else; null when
 * the documents allow it. Three changes are repairs: a required field that the draft
 * forgot, a name that no document knows and that became a required one, and another
 * value for a field that the refusal names or whose rule the old value breaks.
 */
export function setupChangeProblem(contract: ContractSlice | null, call: { method: string; path: string }, change: SetupChange, isRefused: NamesRefused, testCase: TestCase): string | null {
  const { field, renamed_from: oldName, before, after } = change;
  const endpoint = `${call.method} ${call.path}`;
  const rules = rulesOfField(contract, call, field);
  const fields = documentedBodyFields(contract, call.method, call.path);
  const isRequired = rules.some((rule) => rule.kind === 'required' && rule.value === true);
  const named = [field, ...(oldName === null ? [] : [oldName])].find((name) => namesField(testCase, name));
  if (named !== undefined) return `the case speaks of ${named}, so what the setup sends for it stays`;
  if (before !== null) {
    if (before.pieces === null) return `only a run would tell what ${oldName ?? field} was sent with, and the case may state it`;
    const stated = statedPiece(testCase, before);
    if (stated !== undefined) return `the case states ${JSON.stringify(stated.trim())}, so ${oldName ?? field} keeps it`;
  }
  if (!fields.has(field)) return `no document of ${endpoint} knows a field ${field}`;
  if (oldName !== null && fields.has(oldName)) return `a document of ${endpoint} knows ${oldName}, so it keeps its name`;
  if ((before === null || oldName !== null) && !isRequired) return `no document says that ${field} is required`;
  if (!after.is_plain) return `${field} gets a value that only a run would tell`;
  if (after.constant === '') return `an empty ${field} is no value`;
  const broken = after.constant === undefined ? rules.find((rule) => rule.kind === 'enum') : rules.find((rule) => keepsRule(rule, after.constant!) === false);
  if (broken !== undefined) return after.constant === undefined ? `the documents list the values of ${field}, so it has to be one of them` : `${JSON.stringify(after.constant)} does not keep every documented rule of ${field}`;
  if (before === null || oldName !== null) return null;
  const was = before.constant;
  if (was !== undefined && isDocumentedValid(rules, was)) return `the documents allow ${JSON.stringify(was)} for ${field}`;
  if (was !== undefined && rules.some((rule) => keepsRule(rule, was) === false)) return null;
  return isRefused(field) ? null : `the refusal of ${endpoint} does not name ${field}, and its old value breaks no documented rule`;
}
