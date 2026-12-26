// Schema v3 (pinned test design) types, item-source helpers and field
// validation. Kept in a separate module so v2/schemas.ts keeps the exact
// source line numbers its decision record cites; v2/schemas.ts re-exports the
// public surface and calls validateAreaCasesV3Fields only for schema_version 3.
import { UNSAFE_TEXT_RE } from './profile.ts';

export const RULE_KINDS = [
  'boundary',
  'equivalence',
  'state_transition',
  'decision_table',
  'rbac',
  'independent_oracle',
  'plain',
] as const;
export type RuleKind = (typeof RULE_KINDS)[number];

export type AllowedSide = 'lte' | 'gte' | 'lt' | 'gt' | 'eq';
type OracleOption = { oracle?: string };
export type BoundaryOutcomeMode = 'refusal' | 'branch';
export type BoundaryDesign = OracleOption & {
  value: number | string;
  unit: 'money' | 'int' | 'date' | 'duration';
  step: number;
  allowed_side: AllowedSide;
  /**
   * `refusal` (default): invalid points are covered by refusal cases.
   * `branch`: all computed points are covered as positive outcomes across
   * distinct outcomes without forcing a refusal step on the non-refusal branch.
   */
  outcome_mode?: BoundaryOutcomeMode;
};
export type EquivalencePartition = { id: string; valid: boolean; representative: string };
export type EquivalenceDesign = OracleOption & { partitions: EquivalencePartition[] };
/**
 * How a permission or lifecycle rule treats what its source leaves unsaid.
 * `closure` is normally read from the cited text; a rule sets it to quote the
 * closing phrase (`closure_quote`) or to say that a refusing phrase is about
 * something else (`open`). `clarification_id` names the gap question about the
 * actors or transitions no source decides. `sources` lists further statements
 * the model is read from, such as the other rows of a transition table.
 */
export type ClosureOption = {
  closure?: 'stated' | 'open';
  closure_quote?: string;
  clarification_id?: string;
  sources?: string[];
};
export type StateTransitionDesign = OracleOption & ClosureOption & {
  states: string[];
  events: string[];
  transitions: Array<{ from: string; event: string; to: string }>;
};
export type DecisionTableRow = { id: string; when: Record<string, boolean | string>; then: string };
export type DecisionTableDesign = OracleOption & { conditions: string[]; rows: DecisionTableRow[] };
export type RbacDesign = OracleOption & ClosureOption & { action: string; allowed_actors: string[]; denied_status?: number };
export type IndependentOracleDesign = OracleOption & { method?: string };
export type RuleDesign =
  | BoundaryDesign
  | EquivalenceDesign
  | StateTransitionDesign
  | DecisionTableDesign
  | RbacDesign
  | IndependentOracleDesign;

/** What a vague statement leaves out; each axis is one standard question to the owner. */
export const VAGUENESS_AXES = ['operations', 'actors', 'states', 'limits', 'threshold', 'conditions'] as const;
export type VaguenessAxis = (typeof VAGUENESS_AXES)[number];

type ItemSourceFields = { source?: string; sources?: string[] };

/**
 * All cited sources of a check item: the v2 `source` plus every v3 `sources[]`
 * entry, in order and without duplicates. Schema v3 requires `source` (when
 * present) to equal `sources[0]`, so a v3 item yields exactly `sources[]`; a v2
 * item that carries a stray `sources[]` still has its `source` checked, so no
 * reader can use a source the gate never validated.
 */
export function getItemSources(item: ItemSourceFields): string[] {
  const out: string[] = [];
  if (typeof item.source === 'string' && item.source.trim().length > 0) out.push(item.source);
  if (Array.isArray(item.sources)) {
    for (const value of item.sources) {
      if (typeof value === 'string' && value.trim().length > 0 && !out.includes(value)) out.push(value);
    }
  }
  return out;
}

/**
 * A Schema v3 fixture setup item (test data, not a source claim), which the
 * faithfulness samplers skip. Only a schema_version 3 area validates
 * `setup_role` (and only on setup items), so a v2 area or an expectation item
 * can never opt out of faithfulness sampling by carrying `setup_role`.
 */
export function isFixtureSetupItem(item: { kind?: unknown; setup_role?: unknown }, schemaVersion: unknown): boolean {
  return schemaVersion === 3 && item.kind === 'setup' && item.setup_role === 'fixture';
}

/** The primary source of a check item: `source ?? sources[0]`. */
export function getPrimaryItemSource(item: ItemSourceFields): string {
  const primary = item.source ?? item.sources?.[0] ?? '';
  return typeof primary === 'string' ? primary : '';
}

const PLACEHOLDER_EXEMPT_REASONS = new Set([
  'n/a',
  'na',
  'none',
  'null',
  'undefined',
  'todo',
  'tbd',
  'skip',
  'skipped',
  'exempt',
  'waived',
  'no reason',
  'not applicable',
]);

/**
 * A design_exempt reason that actually explains the waiver: at least 10
 * characters and two words of letters, and not a placeholder such as "n/a",
 * "TBD" or "not applicable".
 */
export function isMeaningfulExemptReason(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (text.length < 10) return false;
  if (PLACEHOLDER_EXEMPT_REASONS.has(text.toLowerCase().replace(/[.!]+$/, ''))) return false;
  return (text.match(/\p{L}{2,}/gu) ?? []).length >= 2;
}

/** Words that say a source is fine without saying what it states (English and folded Turkish). */
const HOLLOW_REASON_WORDS = new Set(
  (
    'the a an is are was were be been this that it its as of in on at to for by and or not no with from than then so we you they ' +
    'already concrete clear clearly source sources statement statements text wording word words requirement requirements rule rules ' +
    'part parts spec specification document documentation docs prd owner owners product team approved approves approve approval confirmed ' +
    'confirms confirm ok okay fine good enough sufficient sufficiently explicit explicitly specific specifically precise precisely defined ' +
    'definition obvious obviously known understood vague vagueness exempt exempted waived waiver reason testable test tested valid correct self ' +
    'explanatory evident standard normal usual usually here there given stated states state says said say makes make made mean means meaning ' +
    'meant measurable measured only just very quite all any need needed needs question questions reviewed accepted accept has have does do can ' +
    'zaten somut net acik açik açikça kaynak kaynakta kaynağin kaynaği ifade ifadesi metin metinde metni madde kural gereksinim belge doküman ' +
    'sahibi sahip onayladi onayli onaylandi onay yeterli yeterince belli belirli kesin tanimli tanimlanmiş anlaşilir ve veya bir bu şu o da de ' +
    'ile için gibi olarak olan var yok değil tamam uygun doğru geçerli standart normal ürün ekip test edilebilir ölçülebilir çok daha en'
  ).split(' '),
);

/** The words and numbers of a reason that point at something, folded for comparison. */
export function informativeWords(text: string): string[] {
  const folded = text.normalize('NFC').replace(/[İIı]/gu, 'i').toLowerCase();
  return Array.from(new Set(folded.match(/[\p{L}\p{N}]+/gu) ?? [])).filter((word) => !HOLLOW_REASON_WORDS.has(word));
}

/** At least two informative words: "already concrete" and "owner approved" explain nothing. */
export function isConcreteVagueReason(value: unknown): value is string {
  return isMeaningfulExemptReason(value) && informativeWords(value).length >= 2;
}

/**
 * The reason of a part whose rule is not in this output: a promoted case brings
 * only its own rules, and the other parts of the statement wait for theirs.
 */
export const DEFERRED_PART_REASON = 'Deferred: the rule of this part comes with another case suggestion.';

export function isDeferredPart(part: { kind?: unknown; reason?: unknown }): boolean {
  return part.kind === 'informational' && part.reason === DEFERRED_PART_REASON;
}

const MAX_MODEL_NOTE_CHARS = 400;

/** Model text that reaches prompts and Markdown reports: one bounded line without hidden characters. */
function checkNoteText(value: string, where: string, errors: string[]): void {
  if (value.length > MAX_MODEL_NOTE_CHARS) errors.push(`${where} must be at most ${MAX_MODEL_NOTE_CHARS} characters`);
  if (UNSAFE_TEXT_RE.test(value)) errors.push(`${where} must be a single line without control, bidi or zero-width characters`);
}

type PlainObject = Record<string, unknown>;

const RULE_KIND_SET = new Set<string>(RULE_KINDS);
const ALLOWED_SIDES = new Set<string>(['lte', 'gte', 'lt', 'gt', 'eq']);

function isObj(value: unknown): value is PlainObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyStr(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isNonEmptyStrArr(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((item) => isNonEmptyStr(item));
}

function checkUnknownKeys(value: PlainObject, allowed: string[], where: string, errors: string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) errors.push(`${where} has unknown field ${key}`);
  }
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

function validateOracleLikeDesign(design: PlainObject, where: string, errors: string[]): void {
  checkUnknownKeys(design, ['oracle', 'method'], where, errors);
  validateOracleOption(design, where, errors);
  if (design.method !== undefined && !isNonEmptyStr(design.method)) {
    errors.push(`${where}.method must be a non-empty string`);
  }
}

// `oracle` is a switch, not free text: any value other than exactly
// "independent" (such as "Independent" or "computed independently") would
// otherwise silently skip the independent-oracle obligation.
function validateOracleOption(design: PlainObject, where: string, errors: string[]): void {
  if (design.oracle !== undefined && design.oracle !== 'independent') {
    errors.push(`${where}.oracle must be "independent" when present`);
  }
}

const CLOSURE_KEYS = ['closure', 'closure_quote', 'clarification_id', 'sources'];

function validateClosureOption(design: PlainObject, where: string, errors: string[]): void {
  if (design.closure !== undefined && design.closure !== 'stated' && design.closure !== 'open') {
    errors.push(`${where}.closure must be stated or open (a closure is never assumed)`);
  }
  if (design.closure_quote !== undefined) {
    if (!isNonEmptyStr(design.closure_quote)) errors.push(`${where}.closure_quote must be a non-empty string`);
    else if (design.closure === 'open') errors.push(`${where}.closure_quote must not be set when closure is open`);
    if (typeof design.closure_quote === 'string') checkNoteText(design.closure_quote, `${where}.closure_quote`, errors);
  }
  if (
    design.clarification_id !== undefined &&
    (typeof design.clarification_id !== 'string' || !/^C\d+$/.test(design.clarification_id))
  ) {
    errors.push(`${where}.clarification_id must match C<n>`);
  }
  if (design.sources !== undefined) {
    if (!isNonEmptyStrArr(design.sources)) errors.push(`${where}.sources must be a non-empty array of strings`);
    else if (new Set(design.sources).size !== design.sources.length) errors.push(`${where}.sources must not contain duplicates`);
  }
}

function validateRuleDesignV3(kind: string, design: PlainObject, where: string, errors: string[]): void {
  if (kind !== 'independent_oracle') validateOracleOption(design, where, errors);
  if (kind === 'boundary') {
    checkUnknownKeys(design, ['value', 'unit', 'step', 'allowed_side', 'oracle', 'outcome_mode'], where, errors);
    if (
      design.outcome_mode !== undefined &&
      design.outcome_mode !== 'refusal' &&
      design.outcome_mode !== 'branch'
    ) {
      errors.push(`${where}.outcome_mode must be one of refusal, branch`);
    }
    const unit = design.unit;
    if (unit !== 'money' && unit !== 'int' && unit !== 'date' && unit !== 'duration') {
      errors.push(`${where}.unit must be one of money, int, date, duration`);
    } else if (unit === 'date') {
      if (!isNonEmptyStr(design.value) || !isValidCalendarDate(design.value)) {
        errors.push(`${where}.value must be a valid YYYY-MM-DD date string for unit date`);
      }
    } else if (typeof design.value !== 'number' || !Number.isInteger(design.value)) {
      errors.push(`${where}.value must be an integer for unit ${unit}`);
    }
    if (typeof design.step !== 'number' || !Number.isInteger(design.step) || design.step <= 0) {
      errors.push(`${where}.step must be a positive integer`);
    }
    if (typeof design.allowed_side !== 'string' || !ALLOWED_SIDES.has(design.allowed_side)) {
      errors.push(`${where}.allowed_side must be one of lte, gte, lt, gt, eq`);
    }
    return;
  }
  if (kind === 'equivalence') {
    checkUnknownKeys(design, ['partitions', 'oracle'], where, errors);
    if (!Array.isArray(design.partitions) || design.partitions.length === 0) {
      errors.push(`${where}.partitions must be a non-empty array`);
      return;
    }
    const ids = new Set<string>();
    for (const [index, rawPartition] of design.partitions.entries()) {
      const label = `${where}.partitions[${index}]`;
      if (!isObj(rawPartition)) {
        errors.push(`${label} must be an object`);
        continue;
      }
      checkUnknownKeys(rawPartition, ['id', 'valid', 'representative'], label, errors);
      if (!isNonEmptyStr(rawPartition.id)) errors.push(`${label}.id is required`);
      else if (ids.has(rawPartition.id)) errors.push(`${label}.id is duplicated: ${rawPartition.id}`);
      else ids.add(rawPartition.id);
      if (typeof rawPartition.valid !== 'boolean') errors.push(`${label}.valid must be boolean`);
      if (!isNonEmptyStr(rawPartition.representative)) errors.push(`${label}.representative is required`);
    }
    return;
  }
  if (kind === 'state_transition') {
    checkUnknownKeys(design, ['states', 'events', 'transitions', 'oracle', ...CLOSURE_KEYS], where, errors);
    validateClosureOption(design, where, errors);
    let states: string[] | null = null;
    let events: string[] | null = null;
    if (!isNonEmptyStrArr(design.states)) {
      errors.push(`${where}.states must be a non-empty array of strings`);
    } else {
      states = design.states;
      if (new Set(states).size !== states.length) errors.push(`${where}.states must not contain duplicates`);
    }
    if (!isNonEmptyStrArr(design.events)) {
      errors.push(`${where}.events must be a non-empty array of strings`);
    } else {
      events = design.events;
      if (new Set(events).size !== events.length) errors.push(`${where}.events must not contain duplicates`);
    }
    if (!Array.isArray(design.transitions)) {
      errors.push(`${where}.transitions must be an array`);
      return;
    }
    const stateSet = new Set(states ?? []);
    const eventSet = new Set(events ?? []);
    const seen = new Set<string>();
    for (const [index, rawTransition] of design.transitions.entries()) {
      const label = `${where}.transitions[${index}]`;
      if (!isObj(rawTransition)) {
        errors.push(`${label} must be an object`);
        continue;
      }
      checkUnknownKeys(rawTransition, ['from', 'event', 'to'], label, errors);
      if (!isNonEmptyStr(rawTransition.from)) errors.push(`${label}.from is required`);
      else if (states && !stateSet.has(rawTransition.from)) errors.push(`${label}.from is not a declared state: ${rawTransition.from}`);
      if (!isNonEmptyStr(rawTransition.event)) errors.push(`${label}.event is required`);
      else if (events && !eventSet.has(rawTransition.event)) errors.push(`${label}.event is not a declared event: ${rawTransition.event}`);
      if (!isNonEmptyStr(rawTransition.to)) errors.push(`${label}.to is required`);
      else if (states && !stateSet.has(rawTransition.to)) errors.push(`${label}.to is not a declared state: ${rawTransition.to}`);
      if (isNonEmptyStr(rawTransition.from) && isNonEmptyStr(rawTransition.event) && isNonEmptyStr(rawTransition.to)) {
        const key = `${rawTransition.from}\u0000${rawTransition.event}\u0000${rawTransition.to}`;
        if (seen.has(key)) errors.push(`${label} duplicates a transition`);
        seen.add(key);
      }
    }
    return;
  }
  if (kind === 'decision_table') {
    checkUnknownKeys(design, ['conditions', 'rows', 'oracle'], where, errors);
    let conditionSet: Set<string> | null = null;
    if (!isNonEmptyStrArr(design.conditions)) {
      errors.push(`${where}.conditions must be a non-empty array of strings`);
    } else {
      if (new Set(design.conditions).size !== design.conditions.length) {
        errors.push(`${where}.conditions must not contain duplicates`);
      }
      conditionSet = new Set(design.conditions);
    }
    if (!Array.isArray(design.rows) || design.rows.length === 0) {
      errors.push(`${where}.rows must be a non-empty array`);
      return;
    }
    const ids = new Set<string>();
    for (const [index, rawRow] of design.rows.entries()) {
      const label = `${where}.rows[${index}]`;
      if (!isObj(rawRow)) {
        errors.push(`${label} must be an object`);
        continue;
      }
      checkUnknownKeys(rawRow, ['id', 'when', 'then'], label, errors);
      if (!isNonEmptyStr(rawRow.id)) errors.push(`${label}.id is required`);
      else if (ids.has(rawRow.id)) errors.push(`${label}.id is duplicated: ${rawRow.id}`);
      else ids.add(rawRow.id);
      if (!isObj(rawRow.when)) {
        errors.push(`${label}.when must be an object`);
      } else {
        for (const [key, value] of Object.entries(rawRow.when)) {
          if (conditionSet && !conditionSet.has(key)) errors.push(`${label}.when has unknown condition ${key}`);
          if (typeof value !== 'boolean' && !isNonEmptyStr(value)) {
            errors.push(`${label}.when.${key} must be boolean or a non-empty string`);
          }
        }
        if (conditionSet) {
          for (const condition of conditionSet) {
            if (!Object.prototype.hasOwnProperty.call(rawRow.when, condition)) {
              errors.push(`${label}.when is missing condition ${condition}`);
            }
          }
        }
      }
      if (!isNonEmptyStr(rawRow.then)) errors.push(`${label}.then is required`);
    }
    return;
  }
  if (kind === 'rbac') {
    checkUnknownKeys(design, ['action', 'allowed_actors', 'denied_status', 'oracle', ...CLOSURE_KEYS], where, errors);
    validateClosureOption(design, where, errors);
    if (!isNonEmptyStr(design.action)) errors.push(`${where}.action is required`);
    // An empty list is a source that only refuses ("Viewers cannot delete invoices").
    if (!Array.isArray(design.allowed_actors) || !design.allowed_actors.every((actor) => isNonEmptyStr(actor))) {
      errors.push(`${where}.allowed_actors must be an array of non-empty strings`);
    } else if (new Set(design.allowed_actors).size !== design.allowed_actors.length) {
      errors.push(`${where}.allowed_actors must not contain duplicates`);
    }
    if (design.denied_status !== undefined) {
      if (
        typeof design.denied_status !== 'number' ||
        !Number.isInteger(design.denied_status) ||
        design.denied_status < 100 ||
        design.denied_status > 599
      ) {
        errors.push(`${where}.denied_status must be an integer HTTP status code`);
      }
    }
    return;
  }
  if (kind === 'independent_oracle') {
    validateOracleLikeDesign(design, where, errors);
  }
}

/** Validate the Schema v3-only fields of an already v2-validated area output. */
export function validateAreaCasesV3Fields(raw: PlainObject, errors: string[]): void {
  const rules = Array.isArray(raw.rules) ? raw.rules : [];
  const ruleIds = new Set<string>();
  for (const rule of rules) {
    if (isObj(rule) && isNonEmptyStr(rule.rule_id)) ruleIds.add(rule.rule_id);
  }
  for (const [i, r] of rules.entries()) {
    if (!isObj(r)) continue;
    const kind = r.rule_kind;
    if (typeof kind !== 'string' || !RULE_KIND_SET.has(kind)) {
      errors.push(
        `rules[${i}].rule_kind is required and must be one of boundary, equivalence, state_transition, decision_table, rbac, independent_oracle, plain`,
      );
    } else if (kind === 'plain') {
      if (r.design !== undefined) {
        if (!isObj(r.design)) errors.push(`rules[${i}].design must be an object`);
        else validateOracleLikeDesign(r.design, `rules[${i}].design`, errors);
      }
    } else if (!isObj(r.design)) {
      errors.push(`rules[${i}].design is required for rule_kind ${kind}`);
    } else {
      validateRuleDesignV3(kind, r.design, `rules[${i}].design`, errors);
    }
    if (r.design_exempt !== undefined) {
      if (!isObj(r.design_exempt)) {
        errors.push(`rules[${i}].design_exempt must be an object`);
      } else {
        checkUnknownKeys(r.design_exempt, ['reason'], `rules[${i}].design_exempt`, errors);
        // The waiver answers "this wording triggers a technique, yet the rule is plain". A typed rule has nothing to waive.
        if (kind !== 'plain') errors.push(`rules[${i}].design_exempt is only allowed with rule_kind "plain"`);
        if (typeof r.design_exempt.reason === 'string') checkNoteText(r.design_exempt.reason, `rules[${i}].design_exempt.reason`, errors);
        if (!isNonEmptyStr(r.design_exempt.reason)) {
          errors.push(`rules[${i}].design_exempt.reason is required`);
        } else if (!isMeaningfulExemptReason(r.design_exempt.reason)) {
          errors.push(
            `rules[${i}].design_exempt.reason must explain the waiver (at least two words and 10 characters, not a placeholder such as n/a)`,
          );
        }
      }
    }
  }

  const gapIds = new Set<string>();
  for (const [i, cl] of (Array.isArray(raw.clarifications) ? raw.clarifications : []).entries()) {
    if (!isObj(cl)) continue;
    if (cl.kind === 'gap' && isNonEmptyStr(cl.id)) gapIds.add(cl.id);
    if (cl.sources !== undefined && !isNonEmptyStrArr(cl.sources)) {
      errors.push(`clarifications[${i}].sources must be a non-empty array of strings when provided`);
    }
    if (cl.asks === undefined) continue;
    if (cl.kind !== 'gap') errors.push(`clarifications[${i}].asks is only allowed on a gap clarification`);
    if (!isNonEmptyStrArr(cl.asks) || !cl.asks.every((axis) => (VAGUENESS_AXES as readonly string[]).includes(axis))) {
      errors.push(`clarifications[${i}].asks must be a non-empty array of ${VAGUENESS_AXES.join(', ')}`);
    } else if (new Set(cl.asks).size !== cl.asks.length) {
      errors.push(`clarifications[${i}].asks must not contain duplicates`);
    }
  }
  for (const [i, r] of rules.entries()) {
    if (!isObj(r) || !isObj(r.design) || !isNonEmptyStr(r.design.clarification_id)) continue;
    if (!gapIds.has(r.design.clarification_id)) {
      errors.push(`rules[${i}].design.clarification_id must reference a gap clarification: ${r.design.clarification_id}`);
    }
  }
  for (const [i, decomposition] of (Array.isArray(raw.statement_parts) ? raw.statement_parts : []).entries()) {
    if (!isObj(decomposition) || !Array.isArray(decomposition.parts)) continue;
    for (const [j, part] of decomposition.parts.entries()) {
      if (!isObj(part) || part.vague_exempt === undefined) continue;
      const label = `statement_parts[${i}].parts[${j}].vague_exempt`;
      if (part.kind !== 'testable') errors.push(`${label} is only allowed on testable parts`);
      if (!isObj(part.vague_exempt)) {
        errors.push(`${label} must be an object`);
      } else {
        checkUnknownKeys(part.vague_exempt, ['reason'], label, errors);
        if (!isConcreteVagueReason(part.vague_exempt.reason)) {
          errors.push(
            `${label}.reason must explain what the source makes concrete, in the source's own words ("already concrete" or "owner approved" explains nothing)`,
          );
        }
        if (typeof part.vague_exempt.reason === 'string') checkNoteText(part.vague_exempt.reason, `${label}.reason`, errors);
      }
    }
  }

  const cases = Array.isArray(raw.cases) ? raw.cases : [];
  for (const [i, c] of cases.entries()) {
    if (!isObj(c)) continue;
    if (c.design_targets !== undefined) {
      if (!Array.isArray(c.design_targets)) {
        errors.push(`cases[${i}].design_targets must be an array`);
      } else {
        const seenTargets = new Set<string>();
        for (const [t, target] of c.design_targets.entries()) {
          const label = `cases[${i}].design_targets[${t}]`;
          if (!isObj(target)) {
            errors.push(`${label} must be an object`);
            continue;
          }
          checkUnknownKeys(target, ['rule_id', 'point'], label, errors);
          if (!isNonEmptyStr(target.rule_id)) errors.push(`${label}.rule_id is required`);
          else if (!ruleIds.has(target.rule_id)) {
            errors.push(`${label}.rule_id references unknown rule_id: ${target.rule_id}`);
          }
          if (!isNonEmptyStr(target.point)) errors.push(`${label}.point is required`);
          if (isNonEmptyStr(target.rule_id) && isNonEmptyStr(target.point)) {
            const key = `${target.rule_id}\u0000${target.point}`;
            if (seenTargets.has(key)) errors.push(`${label} duplicates design target ${target.rule_id} ${target.point}`);
            seenTargets.add(key);
          }
        }
      }
    }
    const steps = Array.isArray(c.steps) ? c.steps : [];
    // derived_from_items may only name setup items of this same case.
    const caseSetupItemIds = new Set<string>();
    for (const s of steps) {
      if (!isObj(s) || !Array.isArray(s.items)) continue;
      for (const it of s.items) {
        if (isObj(it) && it.kind === 'setup' && isNonEmptyStr(it.id)) caseSetupItemIds.add(it.id);
      }
    }
    for (const [j, s] of steps.entries()) {
      if (!isObj(s)) continue;
      const items = Array.isArray(s.items) ? s.items : [];
      for (const [k, it] of items.entries()) {
        if (!isObj(it)) continue;
        const label = `cases[${i}].steps[${j}].items[${k}]`;
        if (!isNonEmptyStrArr(it.sources)) {
          errors.push(`${label}.sources must be a non-empty array of strings for schema_version 3`);
        }
        if (it.source !== undefined) {
          if (!isNonEmptyStr(it.source)) {
            errors.push(`${label}.source must be a non-empty string when provided`);
          } else if (Array.isArray(it.sources) && it.sources.length > 0 && typeof it.sources[0] === 'string' && it.source !== it.sources[0]) {
            errors.push(`${label}.source must equal sources[0]`);
          }
        }
        if (it.setup_role !== undefined) {
          if (it.kind !== 'setup') {
            errors.push(`${label}.setup_role is only allowed on setup items`);
          } else if (it.setup_role !== 'fixture' && it.setup_role !== 'precondition') {
            errors.push(`${label}.setup_role must be fixture or precondition`);
          }
        }
        if (it.role !== undefined) {
          if (it.kind !== 'expectation') {
            errors.push(`${label}.role is only allowed on expectation items`);
          } else if (it.role !== 'unchanged') {
            errors.push(`${label}.role must be "unchanged"`);
          }
        }
        if (it.derived_from_items !== undefined) {
          if (!isNonEmptyStrArr(it.derived_from_items)) {
            errors.push(`${label}.derived_from_items must be a non-empty array of strings`);
          } else {
            if (new Set(it.derived_from_items).size !== it.derived_from_items.length) {
              errors.push(`${label}.derived_from_items must not contain duplicates`);
            }
            for (const ref of it.derived_from_items) {
              if (!caseSetupItemIds.has(ref)) {
                errors.push(`${label}.derived_from_items references "${ref}", which is not a setup item in the same case`);
              }
            }
          }
          if (it.expected_kind !== 'derived') {
            errors.push(`${label}.derived_from_items is only allowed when expected_kind is derived`);
          }
        }
        if (it.input_values !== undefined) {
          if (
            !Array.isArray(it.input_values) ||
            it.input_values.some(
              (value) => !(typeof value === 'number' && Number.isFinite(value)) && !isNonEmptyStr(value),
            )
          ) {
            errors.push(`${label}.input_values must be an array of strings or finite numbers`);
          }
        }
      }
    }
  }
}
