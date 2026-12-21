// Deterministic Schema v3 test-design obligations.
//
// Pure computation and verification: no model, no network, no floating-point
// money math (integer minor units only) and UTC calendar-day math for dates.
// Every obligation is derived from the rule's typed `design` plus the target
// profile (actor universe and money minor-unit exponent).
import type { TargetProfile } from '../profile.ts';
import {
  type AreaCasesOutput,
  type AtomicRule,
  type BoundaryDesign,
  type CaseCheckItem,
  type DecisionTableDesign,
  type EquivalenceDesign,
  type RbacDesign,
  type RuleKind,
  type StateTransitionDesign,
  type TestCase,
} from '../schemas.ts';
import { isMeaningfulExemptReason } from '../schemas-v3.ts';
import { skillVersionHash } from '../skills/test-case-design/render.ts';

export type TriggeredTechnique = 'boundary' | 'state_transition' | 'rbac';

export type ObligationPointKind =
  | 'valid'
  | 'invalid'
  | 'partition'
  | 'transition'
  | 'forbidden'
  | 'row'
  | 'allowed'
  | 'denied';

export type ObligationPoint = {
  point: string;
  kind: ObligationPointKind;
  label: string;
  value?: string | number;
  valid?: boolean;
  position?: 'below' | 'at' | 'above';
  representative?: string;
  partition_id?: string;
  from?: string;
  event?: string;
  to?: string;
  status_codes?: number[];
  requires_positive?: boolean;
  requires_refusal?: boolean;
};

export type ConditionFlipCheck = {
  condition: string;
  values: Array<boolean | string>;
  ok: boolean;
};

export type RuleObligation = {
  rule_id: string;
  source: string;
  rule_kind: RuleKind;
  technique: RuleKind;
  points: ObligationPoint[];
  requires_negative_case: boolean;
  oracle_required: boolean;
  condition_flip_checks: ConditionFlipCheck[];
  state_transition_forbidden_mode: 'none' | 'all' | 'per_from';
  design_exempt?: { reason: string };
  exempt: boolean;
  design_problem?: string;
};

export type DesignCoveragePoint = ObligationPoint & {
  covered: boolean;
  covered_by: string[];
};

export type DesignCoverageRule = Omit<RuleObligation, 'points'> & {
  area: string;
  points: DesignCoveragePoint[];
  errors: string[];
  oracle_cases?: string[];
};

export type RefusalStepCoverage = {
  case_id: string;
  step: number;
  step_id: string;
  unchanged_items: string[];
  ok: boolean;
};

export type DesignWaiver = {
  area: string;
  rule_id: string;
  source: string;
  reason: string;
};

export type DesignCoverageSummary = {
  rules: number;
  techniques: Record<string, number>;
  points: number;
  covered_points: number;
  uncovered_points: number;
  design_exempt: number;
  refusal_steps: number;
  refusal_steps_ok: number;
};

export type DesignGateResult = {
  ok: boolean;
  errors: string[];
  rules: DesignCoverageRule[];
  refusal_steps: RefusalStepCoverage[];
  waivers: DesignWaiver[];
  summary: DesignCoverageSummary;
};

export type StatementTextInput =
  | Array<{ id: string; text: string }>
  | Record<string, string>
  | Map<string, string>;

// Monetary, numeric, duration and calendar-date limit cues: any currency
// symbol, percentages, comparison words and operators, numeric ranges, time
// and length units, and ISO calendar dates.
const BOUNDARY_CUE_RE = new RegExp(
  [
    '\\p{Sc}',
    '%',
    '\\b(?:cents?|percent)\\b',
    '\\bat\\s+(?:least|most)\\b',
    '\\b(?:over|under|above|below|between|within)\\b',
    '\\bexceed(?:s|ed|ing)?\\b',
    '\\b(?:more|less|fewer|greater)\\s+than\\b',
    '\\bup\\s+to\\b',
    '\\b(?:minimum|maximum|min|max)\\b',
    '\\blimit(?:s|ed)?\\b',
    '\\b(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?|characters?)\\b',
    '\\b\\d{4}-\\d{2}-\\d{2}\\b',
    '\\b\\d+\\s*(?:-|–|to)\\s*\\d+\\b',
    '<=|>=|≥|≤|>|<',
  ].join('|'),
  'iu',
);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Whole-token, case-insensitive match for state words and actor names. */
function containsWholeToken(text: string, token: string, opts: { plural?: boolean } = {}): boolean {
  if (typeof token !== 'string' || token.trim() === '') return false;
  // `_` and `-` inside a profile word also match a space or the other separator
  // ("store_manager" matches "store manager" and "store-manager").
  const escaped = token
    .trim()
    .split(/[_\s-]+/)
    .map((part) => escapeRegExp(part))
    .join('[\\s_-]+');
  const suffix = opts.plural ? '(?:s|es)?' : '';
  const re = new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}${suffix}(?![\\p{L}\\p{N}_])`, 'iu');
  return re.test(text);
}

/**
 * Anti-dodge trigger scan: which design techniques a testable statement's
 * text calls for. A rule that declares `rule_kind: "plain"` on a triggered
 * statement is rejected unless it has a non-empty `design_exempt.reason`.
 */
export function detectTriggeredTechniques(
  statementText: string,
  profile?: TargetProfile,
): TriggeredTechnique[] {
  if (typeof statementText !== 'string' || statementText.trim() === '') return [];
  const out: TriggeredTechnique[] = [];
  if (BOUNDARY_CUE_RE.test(statementText)) out.push('boundary');
  const stateWords = Object.values(profile?.domain?.state_sets ?? {}).flat();
  if (stateWords.some((word) => containsWholeToken(statementText, word))) out.push('state_transition');
  // An actor is named by its profile key or its declared role, singular or plural.
  const actorWords = Object.entries(profile?.actors ?? {}).flatMap(([key, actor]) =>
    typeof actor?.role === 'string' && actor.role.trim() !== '' ? [key, actor.role] : [key],
  );
  if (actorWords.some((word) => containsWholeToken(statementText, word, { plural: true }))) out.push('rbac');
  return out;
}

function moneyDigits(profile?: TargetProfile): number {
  const value = profile?.domain?.money_minor_units;
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 6 ? value : 2;
}

function minorUnitFactor(digits: number): number {
  return 10 ** digits;
}

/** Format integer minor units as an exact USD amount with thousands separators (no floats). */
export function formatUsdMinor(minorUnits: number, digits = 2): string {
  const negative = minorUnits < 0;
  const abs = Math.abs(Math.trunc(minorUnits));
  const factor = minorUnitFactor(digits);
  const major = Math.floor(abs / factor);
  const minor = abs % factor;
  const majorText = String(major).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const minorText = digits > 0 ? `.${String(minor).padStart(digits, '0')}` : '';
  return `${negative ? '-' : ''}$${majorText}${minorText}`;
}

function isValidCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const time = Date.UTC(year, month - 1, day);
  if (!Number.isFinite(time)) return false;
  const date = new Date(time);
  return date.getUTCFullYear() === year && date.getUTCMonth() + 1 === month && date.getUTCDate() === day;
}

function addUtcDays(dateValue: string, days: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateValue);
  if (!match) throw new Error(`invalid date: ${dateValue}`);
  const time = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) + days * 86_400_000;
  const date = new Date(time);
  const yyyy = String(date.getUTCFullYear()).padStart(4, '0');
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function boundarySideValid(allowedSide: BoundaryDesign['allowed_side'], position: 'below' | 'at' | 'above'): boolean {
  switch (allowedSide) {
    case 'lte':
      return position !== 'above';
    case 'gte':
      return position !== 'below';
    case 'lt':
      return position === 'below';
    case 'gt':
      return position === 'above';
    case 'eq':
      return position === 'at';
  }
}

type ComputedBoundaryPoint = {
  position: 'below' | 'at' | 'above';
  value: number | string;
  point: string;
  valid: boolean;
};

export function computeBoundaryPoints(design: BoundaryDesign): ComputedBoundaryPoint[] {
  if (design.unit === 'date') {
    const at = String(design.value);
    if (!isValidCalendarDate(at)) throw new Error(`boundary design date is invalid: ${at}`);
    const positions: Array<{ position: 'below' | 'at' | 'above'; value: string }> = [
      { position: 'below', value: addUtcDays(at, -design.step) },
      { position: 'at', value: at },
      { position: 'above', value: addUtcDays(at, design.step) },
    ];
    return positions.map((entry) => ({
      ...entry,
      point: entry.value,
      valid: boundarySideValid(design.allowed_side, entry.position),
    }));
  }
  const at = Number(design.value);
  if (!Number.isInteger(at)) throw new Error(`boundary design value must be an integer: ${String(design.value)}`);
  if (!Number.isInteger(design.step) || design.step <= 0) {
    throw new Error(`boundary design step must be a positive integer: ${String(design.step)}`);
  }
  const positions: Array<{ position: 'below' | 'at' | 'above'; value: number }> = [
    { position: 'below', value: at - design.step },
    { position: 'at', value: at },
    { position: 'above', value: at + design.step },
  ];
  return positions.map((entry) => ({
    ...entry,
    point: String(entry.value),
    valid: boundarySideValid(design.allowed_side, entry.position),
  }));
}

function boundaryDisplayValue(design: BoundaryDesign, digits: number): string {
  if (design.unit === 'date') return String(design.value);
  if (design.unit === 'money') return formatUsdMinor(Number(design.value), digits);
  return String(design.value);
}

type TextValueSpec =
  | { unit: 'money'; value: number; digits: number }
  | { unit: 'int' | 'duration'; value: number }
  | { unit: 'date'; value: string }
  | { unit: 'text'; value: string };

type NumberToken = {
  /** Offset of the token (including any leading minus sign) in the original text. */
  start: number;
  /** Offset just past the token in the original text. */
  end: number;
  /** Signed integer part (thousands separators removed). */
  integer: number;
  negative: boolean;
  /** Digits after the decimal point ('' when none). */
  fraction: string;
  /** A currency symbol or ISO currency code sits right before or after the number. */
  currency: boolean;
  /** The number is followed by "cent(s)" or "minor unit(s)". */
  minorSuffix: boolean;
};

const ISO_DATE_RE = /(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/g;
/** An identifier such as "TM-50" or "COVID-19": the digits are part of a name, not a quantity. */
const HYPHEN_ID_RE = /\p{L}[\p{L}\p{N}_]*-\p{N}[\p{L}\p{N}_]*/gu;
const NUMBER_RE = /(?<![\p{L}\p{N}_.,])(-?)(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?!\p{N}|[.,]\p{N})/gu;
const CURRENCY_BEFORE_RE = /(?:\p{Sc}|\b(?:USD|EUR|GBP|TRY|JPY|CHF|CAD|AUD|INR|CNY))\s?$/u;
const CURRENCY_AFTER_RE = /^\s?(?:\p{Sc}|(?:USD|EUR|GBP|TRY|JPY|CHF|CAD|AUD|INR|CNY)\b)/u;
const MINOR_SUFFIX_RE = /^\s*(?:cents?|minor\s+units?)\b/i;

/**
 * Every standalone number in a text. ISO calendar dates and hyphenated
 * identifiers are masked first, so "2026-12-21" never yields 12 and "TM-50"
 * never yields 50; a number embedded in a longer one ("50" in "1500" or in
 * "1,500.00") is never a token of its own.
 */
function scanNumberTokens(text: string): NumberToken[] {
  const blank = (match: string): string => ' '.repeat(match.length);
  const masked = text.replace(ISO_DATE_RE, blank).replace(HYPHEN_ID_RE, blank);
  const tokens: NumberToken[] = [];
  for (const match of masked.matchAll(NUMBER_RE)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    const integer = Number(match[2].replaceAll(',', ''));
    if (!Number.isSafeInteger(integer)) continue;
    const before = masked.slice(Math.max(0, start - 4), start);
    const after = masked.slice(end, end + 16);
    tokens.push({
      start,
      end,
      integer,
      negative: match[1] === '-',
      fraction: match[3] ?? '',
      currency: CURRENCY_BEFORE_RE.test(before) || CURRENCY_AFTER_RE.test(after),
      minorSuffix: MINOR_SUFFIX_RE.test(after),
    });
  }
  return tokens;
}

/**
 * A money amount in integer minor units appears in the text: "4999 cents",
 * "49.99" / "$49.99" (exactly `digits` decimals), or a whole currency amount
 * such as "$50", "€1,000" or "50 USD". A bare integer without a currency
 * marker only counts when the currency has no minor units.
 */
function moneyTokenMatches(text: string, targetMinor: number, digits: number): boolean {
  return scanNumberTokens(text).some((token) => moneyTokenIs(token, targetMinor, digits));
}

/** One scanned token reads as the money amount `targetMinor` (in minor units). */
function moneyTokenIs(token: NumberToken, targetMinor: number, digits: number): boolean {
  const sign = token.negative ? -1 : 1;
  if (token.minorSuffix && token.fraction === '') return sign * token.integer === targetMinor;
  let minor: number | null = null;
  if (digits > 0 && token.fraction.length === digits) {
    minor = token.integer * minorUnitFactor(digits) + Number(token.fraction);
  } else if (token.fraction === '' && (token.currency || digits === 0)) {
    minor = token.integer * minorUnitFactor(digits);
  }
  return minor !== null && sign * minor === targetMinor;
}

/** One scanned token is the standalone integer `target`. */
function integerTokenIs(token: NumberToken, target: number): boolean {
  return token.fraction === '' && !token.minorSuffix && (token.negative ? -token.integer : token.integer) === target;
}

/** A whole number appears in the text as a standalone integer ("1,000" counts as 1000). */
function integerTokenMatches(text: string, target: number): boolean {
  return scanNumberTokens(text).some((token) => integerTokenIs(token, target));
}

const MONTHS = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];

function monthIndex(name: string): number {
  const lower = name.toLowerCase().replace(/\.$/, '');
  return MONTHS.findIndex((month) => month === lower || (lower.length >= 3 && month.startsWith(lower) && lower.length <= month.length));
}

/** A calendar date appears in the text as YYYY-MM-DD, "December 31, 2026" or "31 December 2026". */
function dateTokenMatches(text: string, target: string): boolean {
  if (new RegExp(`(?<!\\d)${escapeRegExp(target)}(?!\\d)`).test(text)) return true;
  const [year, month, day] = target.split('-').map(Number);
  const matchesParts = (y: string, m: string, d: string): boolean =>
    Number(y) === year && monthIndex(m) + 1 === month && Number(d) === day;
  for (const match of text.matchAll(/\b([A-Za-z]{3,9}\.?)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})(?!\d)/g)) {
    if (matchesParts(match[3], match[1], match[2])) return true;
  }
  for (const match of text.matchAll(/(?<!\d)(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9}\.?),?\s+(\d{4})(?!\d)/g)) {
    if (matchesParts(match[3], match[2], match[1])) return true;
  }
  return false;
}

const BOUNDARY_VALUE_MASK = '<boundary-value>';

/**
 * Replace every occurrence of the given literals in a text with one
 * placeholder (numbers with their currency marker or "cents" suffix, dates in
 * every recognized form). Branch outcome signatures are compared after this,
 * so an echoed input amount never makes two identical outcomes look distinct.
 */
function maskValueLiterals(text: string, specs: TextValueSpec[]): string {
  let out = text;
  for (const spec of specs) {
    if (spec.unit === 'date') {
      const [year, month, day] = spec.value.split('-').map(Number);
      const matchesParts = (y: string, m: string, d: string): boolean =>
        Number(y) === year && monthIndex(m) + 1 === month && Number(d) === day;
      out = out
        .replace(new RegExp(`(?<!\\d)${escapeRegExp(spec.value)}(?!\\d)`, 'g'), BOUNDARY_VALUE_MASK)
        .replace(/\b([A-Za-z]{3,9}\.?)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})(?!\d)/g, (match, m: string, d: string, y: string) =>
          matchesParts(y, m, d) ? BOUNDARY_VALUE_MASK : match)
        .replace(/(?<!\d)(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9}\.?),?\s+(\d{4})(?!\d)/g, (match, d: string, m: string, y: string) =>
          matchesParts(y, m, d) ? BOUNDARY_VALUE_MASK : match);
      continue;
    }
    if (spec.unit === 'text') continue;
    const hits = scanNumberTokens(out).filter((token) =>
      spec.unit === 'money' ? moneyTokenIs(token, spec.value, spec.digits) : integerTokenIs(token, spec.value),
    );
    for (const token of hits.reverse()) {
      out = out.slice(0, token.start) + BOUNDARY_VALUE_MASK + out.slice(token.end);
    }
  }
  return out
    .replace(/(?:\p{Sc}|\b(?:USD|EUR|GBP|TRY|JPY|CHF|CAD|AUD|INR|CNY))\s?<boundary-value>/gu, BOUNDARY_VALUE_MASK)
    .replace(/<boundary-value>\s*(?:cents?|minor\s+units?)\b/giu, BOUNDARY_VALUE_MASK)
    .replace(/<boundary-value>\s?(?:\p{Sc}|(?:USD|EUR|GBP|TRY|JPY|CHF|CAD|AUD|INR|CNY)\b)/gu, BOUNDARY_VALUE_MASK);
}

function textContainsValue(text: string, spec: TextValueSpec): boolean {
  if (typeof text !== 'string' || text === '') return false;
  if (spec.unit === 'money') return moneyTokenMatches(text, spec.value, spec.digits);
  if (spec.unit === 'int' || spec.unit === 'duration') return integerTokenMatches(text, spec.value);
  if (spec.unit === 'date') return dateTokenMatches(text, spec.value);
  return containsLiteralPhrase(text, String(spec.value));
}

/**
 * The phrase occurs in the text as a whole token sequence: case and runs of
 * whitespace are ignored, but "0 days" is not found inside "10 days" and "5"
 * is not found inside "5.5" or "15".
 */
function containsLiteralPhrase(text: string, phrase: string): boolean {
  const needle = normalizeForText(phrase);
  if (needle === '') return false;
  const escaped = needle
    .split(' ')
    .map((part) => escapeRegExp(part))
    .join('\\s+');
  const re = new RegExp(`(?<![\\p{L}\\p{N}_]|\\p{N}[.,])${escaped}(?![\\p{L}\\p{N}_]|[.,]\\p{N})`, 'iu');
  return re.test(text);
}

function normalizeForText(value: string): string {
  return value.replace(/\s+/g, ' ').trim().toLowerCase();
}

function rawMatchesValue(raw: string | number | boolean, spec: TextValueSpec): boolean {
  if (typeof raw === 'boolean') return false;
  if (spec.unit === 'text') {
    return normalizeForText(String(raw)) === normalizeForText(String(spec.value));
  }
  if (typeof raw === 'number') {
    if (spec.unit === 'date') return false;
    return raw === spec.value;
  }
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (trimmed === '') return false;
  if (spec.unit === 'date') return trimmed === spec.value;
  if (trimmed === String(spec.value)) return true;
  if (spec.unit === 'money') {
    return moneyTokenMatches(trimmed, spec.value, spec.digits);
  }
  return integerTokenMatches(trimmed, spec.value);
}

function caseCarriesLiteral(caseDef: TestCase, spec: TextValueSpec): boolean {
  for (const step of caseDef.steps) {
    for (const item of step.items ?? []) {
      for (const input of item.input_values ?? []) {
        if (rawMatchesValue(input, spec)) return true;
      }
      if (item.expected_value !== undefined && rawMatchesValue(item.expected_value, spec)) return true;
      if (textContainsValue(item.text, spec)) return true;
    }
  }
  return false;
}

function boundaryValueGrounded(statementText: string, design: BoundaryDesign, digits: number): boolean {
  if (design.unit === 'money') {
    return moneyTokenMatches(statementText, Number(design.value), digits);
  }
  if (design.unit === 'date') return dateTokenMatches(statementText, String(design.value));
  return integerTokenMatches(statementText, Number(design.value));
}

function deriveActorUniverse(profile?: TargetProfile): string[] {
  return Array.from(new Set(['anonymous', ...Object.keys(profile?.actors ?? {})])).sort();
}

function findReadyTargetCases(
  out: AreaCasesOutput,
  ruleId: string,
  point: string,
): TestCase[] {
  return out.cases.filter(
    (caseDef) =>
      caseDef.status === 'ready' &&
      Array.isArray(caseDef.design_targets) &&
      caseDef.design_targets.some((target) => target.rule_id === ruleId && target.point === point),
  );
}

function hasRefusalStep(caseDef: TestCase): boolean {
  return caseDef.steps.some((step) => step.is_refusal === true);
}

function hasPositiveExpectation(caseDef: TestCase): boolean {
  return caseDef.steps.some(
    (step) =>
      step.is_refusal !== true &&
      (step.items ?? []).some((item) => item.kind === 'expectation'),
  );
}

function ruleCoveringCases(out: AreaCasesOutput, ruleId: string): TestCase[] {
  return out.cases.filter(
    (caseDef) =>
      (Array.isArray(caseDef.covers_rules) && caseDef.covers_rules.includes(ruleId)) ||
      (Array.isArray(caseDef.design_targets) && caseDef.design_targets.some((target) => target.rule_id === ruleId)),
  );
}

function itemCitesSource(item: CaseCheckItem, source: string): boolean {
  if (Array.isArray(item.sources) && item.sources.includes(source)) return true;
  return typeof item.source === 'string' && item.source === source;
}

function stepCitesSource(step: TestCase['steps'][number], source: string): boolean {
  if (Array.isArray(step.sources) && step.sources.includes(source)) return true;
  return (step.items ?? []).some((item) => item.kind === 'expectation' && itemCitesSource(item, source));
}

function stepCarriesLiteral(step: TestCase['steps'][number], spec: TextValueSpec): boolean {
  for (const item of step.items ?? []) {
    for (const input of item.input_values ?? []) if (rawMatchesValue(input, spec)) return true;
    if (item.expected_value !== undefined && rawMatchesValue(item.expected_value, spec)) return true;
    if (textContainsValue(item.text, spec)) return true;
  }
  return false;
}

/**
 * The branch outcome signatures for one boundary point of one case: only the
 * step(s) that carry that point's literal or cite the rule source, and inside
 * them only expectation items citing the rule where present, preferring
 * explicit expected_value over free text and ignoring input-value echoes.
 * Every boundary point literal (`maskSpecs`) is masked in the signatures, so
 * "an expense of $999.99 is approved" and "an expense of $1,000.01 is
 * approved" are one outcome, not two.
 */
function branchOutcomeSignatures(
  caseDef: TestCase,
  ruleSource: string,
  spec: TextValueSpec,
  maskSpecs: TextValueSpec[],
): string[] {
  let steps = caseDef.steps.filter((step) => stepCitesSource(step, ruleSource) && stepCarriesLiteral(step, spec));
  if (steps.length === 0) steps = caseDef.steps.filter((step) => stepCarriesLiteral(step, spec));
  if (steps.length === 0) steps = caseDef.steps.filter((step) => stepCitesSource(step, ruleSource));
  const items = steps.flatMap((step) =>
    (step.items ?? []).filter((item) => item.kind === 'expectation' && item.role !== 'unchanged'),
  );
  const cited = items.filter((item) => itemCitesSource(item, ruleSource));
  const pool = cited.length > 0 ? cited : items;
  const valuedAll = pool.filter((item) => item.expected_value !== undefined);
  const valued = valuedAll.filter((item) => !rawMatchesValue(item.expected_value as string | number | boolean, spec));
  const chosenValued = valued.length > 0 ? valued : valuedAll;
  if (chosenValued.length > 0) {
    return chosenValued
      .map((item) => `value:${maskValueLiterals(String(item.expected_value ?? ''), maskSpecs)}`)
      .filter((signature) => signature !== 'value:');
  }
  return pool
    .map((item) => `text:${maskValueLiterals(item.text ?? '', maskSpecs)}`)
    .filter((signature) => signature.trim() !== 'text:');
}

/**
 * A refusal step itself expects a literal denied status: the code appears in
 * the refusal step's `expected` or in one of its expectation items (value or
 * text). A code in a setup step, an action or an input value does not count.
 */
function refusalStepCarriesStatusCode(caseDef: TestCase, codes: number[]): boolean {
  const codeSet = new Set(codes.map((code) => String(code)));
  const textMatches = (text: unknown): boolean => {
    if (typeof text !== 'string') return false;
    for (const match of text.matchAll(/(?<![\p{L}\p{N}_.])(\d{3})(?![\p{N}]|[.,]\p{N})/gu)) {
      if (codeSet.has(match[1])) return true;
    }
    return false;
  };
  for (const step of caseDef.steps) {
    if (step.is_refusal !== true) continue;
    if (textMatches(step.expected)) return true;
    for (const item of step.items ?? []) {
      if (item.kind !== 'expectation') continue;
      if (typeof item.expected_value === 'number' && codeSet.has(String(item.expected_value))) return true;
      if (textMatches(item.expected_value)) return true;
      if (textMatches(item.text)) return true;
    }
  }
  return false;
}

/**
 * Independent single-condition flips: a condition passes only when two rows
 * take different values for it while every other declared condition keeps the
 * same value, so two conditions flipping in lockstep never show either one's
 * own effect.
 */
function independentFlipChecks(conditions: string[], rows: DecisionTableDesign['rows']): ConditionFlipCheck[] {
  const valueOf = (row: DecisionTableDesign['rows'][number], condition: string): string | undefined => {
    const value = row?.when?.[condition];
    return value === undefined ? undefined : `${typeof value}:${String(value)}`;
  };
  return conditions.map((condition) => {
    const values = rows
      .map((row) => row?.when?.[condition])
      .filter((value): value is boolean | string => value !== undefined);
    const others = conditions.filter((other) => other !== condition);
    let ok = false;
    for (let i = 0; i < rows.length && !ok; i += 1) {
      for (let j = i + 1; j < rows.length && !ok; j += 1) {
        const a = valueOf(rows[i], condition);
        const b = valueOf(rows[j], condition);
        if (a === undefined || b === undefined || a === b) continue;
        ok = others.every((other) => {
          const x = valueOf(rows[i], other);
          return x !== undefined && x === valueOf(rows[j], other);
        });
      }
    }
    return { condition, values, ok };
  });
}

/** Compute every deterministic obligation of one rule (pure; no statement grounding). */
export function computeRuleObligations(rule: AtomicRule, profile?: TargetProfile): RuleObligation {
  const ruleKind = (rule.rule_kind ?? 'plain') as RuleKind;
  const design = rule.design as Record<string, unknown> | undefined;
  const exemptReason =
    rule.design_exempt && isMeaningfulExemptReason(rule.design_exempt.reason)
      ? rule.design_exempt.reason.trim()
      : undefined;
  const exempt = exemptReason !== undefined;
  const obligation: RuleObligation = {
    rule_id: rule.rule_id,
    source: rule.source,
    rule_kind: ruleKind,
    technique: ruleKind,
    points: [],
    requires_negative_case: false,
    oracle_required:
      ruleKind === 'independent_oracle' ||
      Boolean(design && typeof design === 'object' && design.oracle === 'independent'),
    condition_flip_checks: [],
    state_transition_forbidden_mode: 'none',
    ...(exemptReason === undefined ? {} : { design_exempt: { reason: exemptReason } }),
    exempt,
  };

  if (ruleKind === 'plain' || ruleKind === 'independent_oracle') return obligation;

  if (!design || typeof design !== 'object' || Array.isArray(design)) {
    obligation.design_problem = `design is required for rule_kind ${ruleKind}`;
    return obligation;
  }

  if (ruleKind === 'boundary') {
    try {
      const boundary = design as unknown as BoundaryDesign;
      if (!['money', 'int', 'date', 'duration'].includes(String(boundary.unit))) {
        throw new Error(`invalid boundary unit ${String(boundary.unit)}`);
      }
      if (
        boundary.outcome_mode !== undefined &&
        boundary.outcome_mode !== 'refusal' &&
        boundary.outcome_mode !== 'branch'
      ) {
        throw new Error(`invalid boundary outcome_mode ${String(boundary.outcome_mode)}`);
      }
      if (boundary.unit === 'date') {
        if (typeof boundary.value !== 'string' || !isValidCalendarDate(boundary.value)) {
          throw new Error(`invalid boundary date ${String(boundary.value)}`);
        }
      } else if (typeof boundary.value !== 'number' || !Number.isInteger(boundary.value)) {
        throw new Error(`boundary value must be an integer for unit ${boundary.unit}`);
      }
      if (typeof boundary.step !== 'number' || !Number.isInteger(boundary.step) || boundary.step <= 0) {
        throw new Error(`boundary step must be a positive integer`);
      }
      if (!['lte', 'gte', 'lt', 'gt', 'eq'].includes(String(boundary.allowed_side))) {
        throw new Error(`invalid allowed_side ${String(boundary.allowed_side)}`);
      }
      const branchMode = boundary.outcome_mode === 'branch';
      for (const point of computeBoundaryPoints(boundary)) {
        obligation.points.push({
          point: point.point,
          kind: point.valid ? 'valid' : 'invalid',
          label: branchMode
            ? `${point.position} (branch outcome: ${point.valid ? 'accepted side' : 'other branch'})`
            : `${point.position} (${point.valid ? 'valid' : 'invalid'})`,
          value: point.value,
          valid: point.valid,
          position: point.position,
          requires_refusal: branchMode ? false : !point.valid,
        });
      }
      obligation.requires_negative_case = !branchMode;
    } catch (error) {
      obligation.design_problem = (error as Error).message;
    }
    return obligation;
  }

  if (ruleKind === 'equivalence') {
    const equivalence = design as unknown as EquivalenceDesign;
    if (!Array.isArray(equivalence.partitions) || equivalence.partitions.length === 0) {
      obligation.design_problem = 'equivalence partitions must be a non-empty array';
      return obligation;
    }
    let hasInvalid = false;
    for (const partition of equivalence.partitions) {
      const valid = partition.valid === true;
      if (!valid) hasInvalid = true;
      obligation.points.push({
        point: partition.id,
        kind: valid ? 'valid' : 'invalid',
        label: `partition ${partition.id} (${valid ? 'valid' : 'invalid'})`,
        value: partition.representative,
        representative: partition.representative,
        partition_id: partition.id,
        valid,
      });
    }
    obligation.requires_negative_case = hasInvalid;
    return obligation;
  }

  if (ruleKind === 'state_transition') {
    const stateMachine = design as unknown as StateTransitionDesign;
    const states = Array.isArray(stateMachine.states) ? stateMachine.states : [];
    const events = Array.isArray(stateMachine.events) ? stateMachine.events : [];
    const transitions = Array.isArray(stateMachine.transitions) ? stateMachine.transitions : [];
    if (states.length === 0 || events.length === 0) {
      obligation.design_problem = 'state_transition requires non-empty states and events';
      return obligation;
    }
    const transitionKeys = new Set<string>();
    for (const transition of transitions) {
      transitionKeys.add(`${transition.from}\u0000${transition.event}`);
      obligation.points.push({
        point: `${transition.from}->${transition.event}->${transition.to}`,
        kind: 'transition',
        label: `valid transition ${transition.from} -> ${transition.event} -> ${transition.to}`,
        from: transition.from,
        event: transition.event,
        to: transition.to,
        valid: true,
      });
    }
    const forbidden: ObligationPoint[] = [];
    for (const state of states) {
      for (const event of events) {
        if (transitionKeys.has(`${state}\u0000${event}`)) continue;
        forbidden.push({
          point: `${state}->${event}`,
          kind: 'forbidden',
          label: `forbidden pair (${state}, ${event})`,
          from: state,
          event,
          valid: false,
          requires_refusal: true,
        });
      }
    }
    obligation.points.push(...forbidden);
    obligation.state_transition_forbidden_mode =
      forbidden.length === 0 ? 'none' : forbidden.length <= 6 ? 'all' : 'per_from';
    obligation.requires_negative_case = true;
    return obligation;
  }

  if (ruleKind === 'decision_table') {
    const table = design as unknown as DecisionTableDesign;
    if (!Array.isArray(table.conditions) || table.conditions.length === 0) {
      obligation.design_problem = 'decision_table conditions must be a non-empty array';
      return obligation;
    }
    if (!Array.isArray(table.rows) || table.rows.length === 0) {
      obligation.design_problem = 'decision_table rows must be a non-empty array';
      return obligation;
    }
    for (const row of table.rows) {
      obligation.points.push({
        point: row.id,
        kind: 'row',
        label: `row ${row.id}: ${row.then}`,
        value: row.then,
        valid: true,
      });
    }
    obligation.condition_flip_checks = independentFlipChecks(table.conditions, table.rows);
    obligation.requires_negative_case = true;
    return obligation;
  }

  if (ruleKind === 'rbac') {
    const rbac = design as unknown as RbacDesign;
    if (!Array.isArray(rbac.allowed_actors)) {
      obligation.design_problem = 'rbac allowed_actors must be an array';
      return obligation;
    }
    const allowed = new Set(rbac.allowed_actors);
    const statusCodes = [401, 403, ...(typeof rbac.denied_status === 'number' ? [rbac.denied_status] : [])];
    for (const actor of deriveActorUniverse(profile)) {
      const isAllowed = allowed.has(actor);
      obligation.points.push({
        point: actor,
        kind: isAllowed ? 'allowed' : 'denied',
        label: `${isAllowed ? 'allowed' : 'denied'} actor ${actor}`,
        valid: isAllowed,
        requires_positive: isAllowed,
        requires_refusal: !isAllowed,
        ...(isAllowed ? {} : { status_codes: Array.from(new Set(statusCodes)) }),
      });
    }
    obligation.requires_negative_case = true;
    return obligation;
  }

  return obligation;
}

function buildStatementTextMap(out: AreaCasesOutput, statements?: StatementTextInput): Map<string, string> {
  const map = new Map<string, string>();
  for (const decomposition of out.statement_parts ?? []) {
    if (!decomposition || typeof decomposition.statement_id !== 'string') continue;
    const text = (decomposition.parts ?? [])
      .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join(' ');
    if (text) map.set(decomposition.statement_id, text);
  }
  if (Array.isArray(statements)) {
    for (const statement of statements) {
      if (statement && typeof statement.id === 'string' && typeof statement.text === 'string') {
        map.set(statement.id, statement.text);
      }
    }
  } else if (statements instanceof Map) {
    for (const [id, text] of statements.entries()) {
      if (typeof id === 'string' && typeof text === 'string') map.set(id, text);
    }
  } else if (statements && typeof statements === 'object') {
    for (const [id, text] of Object.entries(statements)) {
      if (typeof text === 'string') map.set(id, text);
    }
  }
  return map;
}

/** Every Schema v3 refusal step needs an expectation item with role "unchanged". */
export function checkRefusalUnchanged(out: AreaCasesOutput): string[] {
  const errors: string[] = [];
  for (const caseDef of out.cases) {
    for (const [index, step] of caseDef.steps.entries()) {
      if (step.is_refusal !== true) continue;
      const hasUnchanged = (step.items ?? []).some(
        (item) => item.kind === 'expectation' && item.role === 'unchanged',
      );
      if (!hasUnchanged) {
        errors.push(
          `case ${caseDef.id} step ${index + 1} is a refusal and requires an expectation item with role "unchanged"`,
        );
      }
    }
  }
  return errors;
}

function emptySummary(): DesignCoverageSummary {
  return {
    rules: 0,
    techniques: {},
    points: 0,
    covered_points: 0,
    uncovered_points: 0,
    design_exempt: 0,
    refusal_steps: 0,
    refusal_steps_ok: 0,
  };
}

function checkAreaDesignObligationsInternal(
  out: AreaCasesOutput,
  profile: TargetProfile | undefined,
  statements: StatementTextInput | undefined,
  areaLabel: string,
): DesignGateResult {
  const errors: string[] = [];
  const rulesOut: DesignCoverageRule[] = [];
  const waivers: DesignWaiver[] = [];
  const refusalSteps: RefusalStepCoverage[] = [];
  const summary = emptySummary();
  const statementTexts = buildStatementTextMap(out, statements);
  const digits = moneyDigits(profile);

  // Global refusal_unchanged obligation: every Schema v3 refusal step needs
  // an expectation item with role "unchanged".
  for (const caseDef of out.cases) {
    for (const [index, step] of caseDef.steps.entries()) {
      if (step.is_refusal !== true) continue;
      const unchangedItems = (step.items ?? [])
        .filter((item) => item.kind === 'expectation' && item.role === 'unchanged')
        .map((item) => item.id);
      const ok = unchangedItems.length > 0;
      refusalSteps.push({
        case_id: caseDef.id,
        step: index + 1,
        step_id: `${caseDef.id}.${index + 1}`,
        unchanged_items: unchangedItems,
        ok,
      });
      if (!ok) {
        errors.push(
          `case ${caseDef.id} step ${index + 1} is a refusal and requires an expectation item with role "unchanged"`,
        );
      }
    }
  }

  for (const rule of out.rules) {
    const obligation = computeRuleObligations(rule, profile);
    const ruleErrors: string[] = [];
    const flag = (message: string): void => {
      ruleErrors.push(message);
      if (!obligation.exempt) errors.push(message);
    };
    const statementText = statementTexts.get(rule.source) ?? '';
    const design = rule.design as Record<string, unknown> | undefined;

    if (obligation.rule_kind === 'plain' && !obligation.exempt) {
      const triggered = detectTriggeredTechniques(statementText, profile);
      if (triggered.length > 0) {
        flag(
          `rule ${rule.rule_id} cites statement ${rule.source} that triggers ${triggered.join(', ')} but declares rule_kind "plain" without design_exempt.reason`,
        );
      }
    }
    if (obligation.design_problem) {
      flag(`rule ${rule.rule_id} ${obligation.design_problem}`);
    }
    if (obligation.exempt && obligation.design_exempt) {
      waivers.push({
        area: areaLabel,
        rule_id: rule.rule_id,
        source: rule.source,
        reason: obligation.design_exempt.reason,
      });
      summary.design_exempt += 1;
    }

    const pointsOut: DesignCoveragePoint[] = obligation.points.map((point) => ({
      ...point,
      covered: false,
      covered_by: [],
    }));
    const markCovered = (index: number, caseId: string): void => {
      const point = pointsOut[index];
      point.covered = true;
      if (!point.covered_by.includes(caseId)) point.covered_by.push(caseId);
    };

    if (obligation.rule_kind === 'boundary' && !obligation.design_problem) {
      const boundary = design as unknown as BoundaryDesign;
      const branchMode = boundary.outcome_mode === 'branch';
      if (!obligation.exempt) {
        const display = boundaryDisplayValue(boundary, digits);
        if (!statementText) {
          flag(
            `rule ${rule.rule_id} boundary value ${display} cannot be grounded: cited statement ${rule.source} has no text`,
          );
        } else if (!boundaryValueGrounded(statementText, boundary, digits)) {
          flag(
            `rule ${rule.rule_id} boundary value ${display} does not appear in cited statement ${rule.source}`,
          );
        }
      }
      const acceptedSideOutcomes = new Set<string>();
      const otherSideOutcomes = new Set<string>();
      const pointSpec = (point: (typeof pointsOut)[number]): TextValueSpec =>
        boundary.unit === 'money'
          ? { unit: 'money', value: Number(point.value), digits }
          : boundary.unit === 'date'
            ? { unit: 'date', value: String(point.value) }
            : { unit: boundary.unit, value: Number(point.value) };
      const allPointSpecs = pointsOut.map(pointSpec);
      for (const [index, point] of pointsOut.entries()) {
        const target = findReadyTargetCases(out, rule.rule_id, point.point);
        const literalSpec = pointSpec(point);
        const withLiteral = target.filter((caseDef) => caseCarriesLiteral(caseDef, literalSpec));
        if (branchMode) {
          // Branch outcomes are all positive expectations (no refusal step is
          // required) and must still show distinct outcomes across the two sides.
          const covering = withLiteral.filter(hasPositiveExpectation);
          const sideSet = point.valid ? acceptedSideOutcomes : otherSideOutcomes;
          for (const caseDef of covering) {
            markCovered(index, caseDef.id);
            for (const signature of branchOutcomeSignatures(caseDef, rule.source, literalSpec, allPointSpecs)) sideSet.add(signature);
          }
          if (covering.length === 0) {
            flag(
              withLiteral.length > 0
                ? `rule ${rule.rule_id} boundary branch point ${point.point} needs a positive outcome case`
                : `rule ${rule.rule_id} missing boundary point ${point.point}`,
            );
          }
          continue;
        }
        // An accepted point is shown on a positive case; a refused point on a refusal case.
        const covering = withLiteral.filter(point.valid ? hasPositiveExpectation : hasRefusalStep);
        for (const caseDef of covering) markCovered(index, caseDef.id);
        if (covering.length === 0) {
          flag(
            withLiteral.length > 0
              ? `rule ${rule.rule_id} boundary point ${point.point} is ${point.valid ? 'valid and needs a positive case' : 'invalid and needs a refusal case'}`
              : `rule ${rule.rule_id} missing boundary point ${point.point}`,
          );
        }
      }
      if (branchMode) {
        const hasDistinctSideOutcome =
          [...acceptedSideOutcomes].some((sig) => !otherSideOutcomes.has(sig)) ||
          [...otherSideOutcomes].some((sig) => !acceptedSideOutcomes.has(sig));
        if (acceptedSideOutcomes.size === 0 || otherSideOutcomes.size === 0 || !hasDistinctSideOutcome) {
          flag(
            `rule ${rule.rule_id} boundary branch points must cover distinct outcomes across the boundary`,
          );
        }
      } else if (obligation.requires_negative_case) {
        const hasNegative = ruleCoveringCases(out, rule.rule_id).some(
          (caseDef) => caseDef.status === 'ready' && hasRefusalStep(caseDef),
        );
        if (!hasNegative) flag(`rule ${rule.rule_id} requires at least one negative/refusal case`);
      }
    } else if (obligation.rule_kind === 'equivalence' && !obligation.design_problem) {
      const equivalence = design as unknown as EquivalenceDesign;
      for (const [index, point] of pointsOut.entries()) {
        const target = findReadyTargetCases(out, rule.rule_id, point.point);
        const literalSpec: TextValueSpec = {
          unit: 'text',
          value: equivalence.partitions[index]?.representative ?? '',
        };
        const withLiteral = target.filter((caseDef) => caseCarriesLiteral(caseDef, literalSpec));
        // A valid partition is shown on a positive case; an invalid one on a refusal case.
        const covering = withLiteral.filter(point.valid ? hasPositiveExpectation : hasRefusalStep);
        for (const caseDef of covering) markCovered(index, caseDef.id);
        if (covering.length === 0) {
          flag(
            withLiteral.length > 0
              ? `rule ${rule.rule_id} equivalence partition ${point.point} is ${point.valid ? 'valid and needs a positive case' : 'invalid and needs a refusal case'}`
              : `rule ${rule.rule_id} missing equivalence partition ${point.point}`,
          );
        }
      }
      if (obligation.requires_negative_case) {
        const hasNegative = ruleCoveringCases(out, rule.rule_id).some(
          (caseDef) => caseDef.status === 'ready' && hasRefusalStep(caseDef),
        );
        if (!hasNegative) flag(`rule ${rule.rule_id} requires at least one negative/refusal case`);
      }
    } else if (obligation.rule_kind === 'state_transition' && !obligation.design_problem) {
      const forbiddenByFrom = new Map<string, DesignCoveragePoint[]>();
      for (const [index, point] of pointsOut.entries()) {
        if (point.kind === 'transition') {
          const target = findReadyTargetCases(out, rule.rule_id, point.point).filter(hasPositiveExpectation);
          for (const caseDef of target) markCovered(index, caseDef.id);
          if (target.length === 0) {
            flag(
              `rule ${rule.rule_id} missing state transition ${point.from}->${point.event}->${point.to} as a positive case`,
            );
          }
        } else if (point.kind === 'forbidden') {
          const target = findReadyTargetCases(out, rule.rule_id, point.point).filter(hasRefusalStep);
          for (const caseDef of target) markCovered(index, caseDef.id);
          const bucket = forbiddenByFrom.get(point.from ?? '') ?? [];
          bucket.push(pointsOut[index]);
          forbiddenByFrom.set(point.from ?? '', bucket);
          if (obligation.state_transition_forbidden_mode === 'all' && target.length === 0) {
            flag(
              `rule ${rule.rule_id} missing forbidden transition ${point.from}->${point.event} as a refusal case`,
            );
          }
        }
      }
      if (obligation.state_transition_forbidden_mode === 'per_from') {
        for (const [fromState, points] of forbiddenByFrom.entries()) {
          if (!points.some((point) => point.covered)) {
            const candidates = points.map((point) => point.point).join(', ');
            flag(
              `rule ${rule.rule_id} missing a refused forbidden event for state ${fromState} (candidates: ${candidates})`,
            );
          }
        }
      }
      if (obligation.requires_negative_case) {
        const hasNegative = ruleCoveringCases(out, rule.rule_id).some(
          (caseDef) => caseDef.status === 'ready' && hasRefusalStep(caseDef),
        );
        if (!hasNegative) flag(`rule ${rule.rule_id} requires at least one negative/refusal case`);
      }
    } else if (obligation.rule_kind === 'decision_table' && !obligation.design_problem) {
      const table = design as unknown as DecisionTableDesign;
      const coveredRowIds = new Set<string>();
      for (const [index, point] of pointsOut.entries()) {
        const target = findReadyTargetCases(out, rule.rule_id, point.point);
        for (const caseDef of target) markCovered(index, caseDef.id);
        if (target.length === 0) {
          flag(`rule ${rule.rule_id} missing decision row ${point.point}`);
        } else {
          coveredRowIds.add(point.point);
        }
      }
      const coveredRows = table.rows.filter((row) => coveredRowIds.has(row.id));
      obligation.condition_flip_checks = independentFlipChecks(table.conditions, coveredRows);
      for (const check of obligation.condition_flip_checks) {
        if (!check.ok) {
          flag(
            `rule ${rule.rule_id} decision condition "${check.condition}" does not flip independently: no two covered rows differ only in "${check.condition}"`,
          );
        }
      }
      if (obligation.requires_negative_case) {
        const hasNegative = ruleCoveringCases(out, rule.rule_id).some(
          (caseDef) => caseDef.status === 'ready' && hasRefusalStep(caseDef),
        );
        if (!hasNegative) flag(`rule ${rule.rule_id} requires at least one negative/refusal case`);
      }
    } else if (obligation.rule_kind === 'rbac' && !obligation.design_problem) {
      const rbac = design as unknown as RbacDesign;
      const universe = new Set(deriveActorUniverse(profile));
      for (const actor of rbac.allowed_actors ?? []) {
        if (!universe.has(actor)) {
          flag(`rule ${rule.rule_id} rbac allowed_actors names actor "${actor}" outside the target profile actor universe`);
        }
      }
      const baseCodes = [401, 403, ...(typeof rbac.denied_status === 'number' ? [rbac.denied_status] : [])];
      const acceptedCodes = Array.from(new Set(baseCodes));
      for (const [index, point] of pointsOut.entries()) {
        if (point.kind === 'allowed') {
          const target = findReadyTargetCases(out, rule.rule_id, point.point).filter(hasPositiveExpectation);
          for (const caseDef of target) markCovered(index, caseDef.id);
          if (target.length === 0) {
            flag(`rule ${rule.rule_id} missing allowed actor ${point.point} positive case`);
          }
        } else if (point.kind === 'denied') {
          const target = findReadyTargetCases(out, rule.rule_id, point.point).filter(
            (caseDef) => refusalStepCarriesStatusCode(caseDef, acceptedCodes),
          );
          for (const caseDef of target) markCovered(index, caseDef.id);
          if (target.length === 0) {
            flag(
              `rule ${rule.rule_id} missing denied actor ${point.point} refusal case with literal status code ${acceptedCodes.join(' or ')}`,
            );
          }
        }
      }
      if (obligation.requires_negative_case) {
        const hasNegative = ruleCoveringCases(out, rule.rule_id).some(
          (caseDef) => caseDef.status === 'ready' && hasRefusalStep(caseDef),
        );
        if (!hasNegative) flag(`rule ${rule.rule_id} requires at least one negative/refusal case`);
      }
    }

    let oracleCases: string[] | undefined;
    if (obligation.oracle_required) {
      const covering = ruleCoveringCases(out, rule.rule_id);
      oracleCases = covering.map((caseDef) => caseDef.id);
      for (const caseDef of covering) {
        const allItems: Array<{ item: CaseCheckItem; stepKind: string }> = [];
        for (const step of caseDef.steps) {
          for (const item of step.items ?? []) allItems.push({ item, stepKind: step.kind });
        }
        const setupIds = new Set(
          allItems.filter(({ item }) => item.kind === 'setup').map(({ item }) => item.id),
        );
        for (const { item } of allItems) {
          if (item.kind !== 'expectation') continue;
          if (item.expected_kind !== 'derived') {
            flag(
              `rule ${rule.rule_id} independent oracle expectation item ${item.id} must have expected_kind "derived"`,
            );
          }
          if (!Array.isArray(item.derived_from_items) || item.derived_from_items.length === 0) {
            flag(
              `rule ${rule.rule_id} independent oracle expectation item ${item.id} requires non-empty derived_from_items`,
            );
          } else {
            for (const refId of item.derived_from_items) {
              if (typeof refId !== 'string' || !setupIds.has(refId)) {
                flag(
                  `rule ${rule.rule_id} independent oracle item ${item.id} derived_from_items references "${String(refId)}", which is not a setup item in the same case`,
                );
              }
            }
          }
        }
      }
    }

    const technique = obligation.technique;
    summary.techniques[technique] = (summary.techniques[technique] ?? 0) + 1;
    summary.rules += 1;
    summary.points += pointsOut.length;
    summary.covered_points += pointsOut.filter((point) => point.covered).length;
    summary.uncovered_points += pointsOut.filter((point) => !point.covered).length;
    rulesOut.push({
      ...obligation,
      condition_flip_checks: obligation.condition_flip_checks,
      area: areaLabel,
      points: pointsOut,
      errors: ruleErrors,
      ...(oracleCases === undefined ? {} : { oracle_cases: oracleCases }),
    });
  }

  summary.refusal_steps = refusalSteps.length;
  summary.refusal_steps_ok = refusalSteps.filter((entry) => entry.ok).length;

  return { ok: errors.length === 0, errors, rules: rulesOut, refusal_steps: refusalSteps, waivers, summary };
}

/** Verify every Schema v3 design obligation of one area output. */
export function checkAreaDesignObligations(
  out: AreaCasesOutput,
  profile?: TargetProfile,
  statements?: StatementTextInput,
): DesignGateResult {
  return checkAreaDesignObligationsInternal(out, profile, statements, out.area ?? 'area');
}

/**
 * One Markdown table cell from untrusted text (design_exempt reasons, partition,
 * row, state and event names come from model output): every control or line
 * separator character becomes a space, backslashes are escaped before pipes so
 * a trailing `\` cannot unescape the pipe, and `<` cannot open an HTML tag.
 */
export function markdownCell(value: unknown): string {
  return String(value ?? '')
    .replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g, ' ')
    .replaceAll('\\', '\\\\')
    .replaceAll('|', '\\|')
    .replaceAll('<', '&lt;');
}

/** Render work/design-coverage.md for one area output or all area outputs. */
export function renderDesignCoverageMarkdown(
  out: AreaCasesOutput | AreaCasesOutput[],
  profile?: TargetProfile,
  statements?: StatementTextInput,
): string {
  const outputs = Array.isArray(out) ? out : [out];
  const results = outputs.map((entry) =>
    checkAreaDesignObligationsInternal(entry, profile, statements, entry.area ?? 'area'),
  );
  const summary = emptySummary();
  const rules: DesignCoverageRule[] = [];
  const waivers: DesignWaiver[] = [];
  const refusalSteps: RefusalStepCoverage[] = [];
  for (const result of results) {
    rules.push(...result.rules);
    waivers.push(...result.waivers);
    refusalSteps.push(...result.refusal_steps);
    summary.rules += result.summary.rules;
    summary.points += result.summary.points;
    summary.covered_points += result.summary.covered_points;
    summary.uncovered_points += result.summary.uncovered_points;
    summary.design_exempt += result.summary.design_exempt;
    summary.refusal_steps += result.summary.refusal_steps;
    summary.refusal_steps_ok += result.summary.refusal_steps_ok;
    for (const [technique, count] of Object.entries(result.summary.techniques)) {
      summary.techniques[technique] = (summary.techniques[technique] ?? 0) + count;
    }
  }
  const lines: string[] = [
    '# Design coverage',
    '',
    `- Skill: \`test-case-design\` version 1 (\`${skillVersionHash()}\`)`,
    `- Areas: ${outputs.length}`,
    `- Rules: ${summary.rules}`,
    `- Obligation points: ${summary.points} (covered ${summary.covered_points}, uncovered ${summary.uncovered_points})`,
    `- Refusal steps with untouched-state item: ${summary.refusal_steps_ok} of ${summary.refusal_steps}`,
    `- design_exempt waivers: ${summary.design_exempt}`,
    '',
    '## Rules',
    '',
    '| Area | Rule | Source | Technique | Computed points | Covered cases | Status |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  const cell = markdownCell;
  if (rules.length === 0) {
    lines.push('| _(none)_ | | | | | | |');
  }
  for (const rule of rules) {
    const pointsText =
      rule.points.length > 0
        ? rule.points
            .map((point) => `${point.point}${point.kind === 'valid' || point.kind === 'transition' || point.kind === 'row' || point.kind === 'allowed' ? '' : `[${point.kind}]`}`)
            .join(', ')
        : rule.oracle_required
          ? `derived_from_items (${rule.oracle_cases?.join(', ') || 'no covering case'})`
          : '-';
    const coveredCases =
      rule.points.length > 0
        ? Array.from(new Set(rule.points.flatMap((point) => point.covered_by))).sort().join(', ') || '-'
        : rule.oracle_cases?.join(', ') || '-';
    const status = rule.exempt
      ? `exempt: ${rule.design_exempt?.reason ?? ''}`
      : rule.errors.length > 0
        ? 'incomplete'
        : 'covered';
    lines.push(
      `| ${cell(rule.area)} | ${cell(rule.rule_id)} | ${cell(rule.source)} | ${cell(rule.technique)} | ${cell(pointsText)} | ${cell(coveredCases)} | ${cell(status)} |`,
    );
  }
  lines.push('');
  lines.push('## design_exempt waivers');
  lines.push('');
  if (waivers.length === 0) {
    lines.push('_No design_exempt waivers._');
  } else {
    lines.push('| Area | Rule | Source | Reason |');
    lines.push('| --- | --- | --- | --- |');
    for (const waiver of waivers) {
      lines.push(`| ${cell(waiver.area)} | ${cell(waiver.rule_id)} | ${cell(waiver.source)} | ${cell(waiver.reason)} |`);
    }
  }
  lines.push('');
  lines.push('## Refusal steps');
  lines.push('');
  if (refusalSteps.length === 0) {
    lines.push('_No refusal steps._');
  } else {
    lines.push('| Case | Step | Unchanged expectation items | Status |');
    lines.push('| --- | --- | --- | --- |');
    for (const entry of refusalSteps) {
      lines.push(
        `| ${cell(entry.case_id)} | ${entry.step} | ${cell(entry.unchanged_items.join(', ') || '-')} | ${entry.ok ? 'ok' : 'missing role unchanged'} |`,
      );
    }
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}
