// Schema v3 (pinned test design) types, item-source helpers and field
// validation. Kept in a separate module so v2/schemas.ts keeps the exact
// source line numbers its decision record cites; v2/schemas.ts re-exports the
// public surface and calls validateAreaCasesV3Fields only for schema_version 3.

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
export type StateTransitionDesign = OracleOption & {
  states: string[];
  events: string[];
  transitions: Array<{ from: string; event: string; to: string }>;
};
export type DecisionTableRow = { id: string; when: Record<string, boolean | string>; then: string };
export type DecisionTableDesign = OracleOption & { conditions: string[]; rows: DecisionTableRow[] };
export type RbacDesign = OracleOption & { action: string; allowed_actors: string[]; denied_status?: number };
export type IndependentOracleDesign = OracleOption & { method?: string };
export type RuleDesign =
  | BoundaryDesign
  | EquivalenceDesign
  | StateTransitionDesign
  | DecisionTableDesign
  | RbacDesign
  | IndependentOracleDesign;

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
    checkUnknownKeys(design, ['states', 'events', 'transitions', 'oracle'], where, errors);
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
    checkUnknownKeys(design, ['action', 'allowed_actors', 'denied_status', 'oracle'], where, errors);
    if (!isNonEmptyStr(design.action)) errors.push(`${where}.action is required`);
    if (!isNonEmptyStrArr(design.allowed_actors)) {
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
