// Strict runtime schemas and validators for all v2 structured handoffs.
// Agents produce schema-validated JSON; human-readable Markdown and v1 bundles
// are generated deterministically from these contracts.
import { validateAreaCasesV3Fields, type RuleKind as RuleKindT, type RuleDesign as RuleDesignT, type VaguenessAxis as VaguenessAxisT } from './schemas-v3.ts'; export { getItemSources, getPrimaryItemSource, RULE_KINDS, VAGUENESS_AXES } from './schemas-v3.ts'; export type { RuleKind, AllowedSide, BoundaryDesign, EquivalencePartition, EquivalenceDesign, StateTransitionDesign, DecisionTableRow, DecisionTableDesign, RbacDesign, IndependentOracleDesign, RuleDesign, ClosureOption, VaguenessAxis } from './schemas-v3.ts';
import { LOCATOR_METHODS, startsWithLocatorCall, type LocatorMethod } from './orchestrator/locator-policy.ts';
import { uiTargetProblems, type UiTarget } from './ui-targets.ts';
import { optOutReasonProblem } from './reason-quality.ts';
export type { UiTarget } from './ui-targets.ts';
export type ValidationResult = { ok: boolean; errors: string[] };

const ok = (): ValidationResult => ({ ok: true, errors: [] });
const fail = (errors: string[]): ValidationResult => ({ ok: false, errors });

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isNonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const isNonEmptyStrArr = (v: unknown): v is string[] =>
  Array.isArray(v) && v.length > 0 && v.every((x) => isNonEmptyStr(x));

// ------------------------------------------------------------------ Watch

export type WatchTicketItem = {
  key: string;
  group: 'needs-decision' | 'touches-existing' | 'test-relevant-no-case' | 'no-test-impact';
  summary: string;
  next_step: string;
};

export type WatchChatItem = {
  channel: string;
  at: string;
  author: string;
  relevant: boolean;
  summary: string;
  next_step?: string;
};

export type QuotedInstruction = {
  source: string;
  quote: string;
  acted_on: false;
};

export type WatchOutput = {
  date: string;
  tickets: WatchTicketItem[];
  chat: WatchChatItem[];
  quoted_instructions: QuotedInstruction[];
};

const WATCH_GROUPS = new Set(['needs-decision', 'touches-existing', 'test-relevant-no-case', 'no-test-impact']);

export function validateWatchOutput(v: unknown): ValidationResult {
  const errors: string[] = [];
  if (!isObj(v)) return fail(['watch output must be an object']);
  if (!isNonEmptyStr(v.date) || !/^\d{4}-\d{2}-\d{2}$/.test(v.date)) errors.push('date must be YYYY-MM-DD');
  if (!Array.isArray(v.tickets)) {
    errors.push('tickets must be an array');
  } else {
    const seen = new Set<string>();
    for (const [i, t] of v.tickets.entries()) {
      if (!isObj(t)) {
        errors.push(`tickets[${i}] must be an object`);
        continue;
      }
      if (!isNonEmptyStr(t.key)) errors.push(`tickets[${i}].key is required`);
      else if (seen.has(t.key)) errors.push(`duplicate ticket key: ${t.key}`);
      else seen.add(t.key);
      if (typeof t.group !== 'string' || !WATCH_GROUPS.has(t.group)) errors.push(`tickets[${i}].group invalid`);
      if (!isNonEmptyStr(t.summary)) errors.push(`tickets[${i}].summary is required`);
      if (!isNonEmptyStr(t.next_step)) errors.push(`tickets[${i}].next_step is required`);
    }
  }
  if (!Array.isArray(v.chat)) {
    errors.push('chat must be an array');
  } else {
    for (const [i, c] of v.chat.entries()) {
      if (!isObj(c)) {
        errors.push(`chat[${i}] must be an object`);
        continue;
      }
      if (!isNonEmptyStr(c.channel)) errors.push(`chat[${i}].channel is required`);
      if (!isNonEmptyStr(c.at)) errors.push(`chat[${i}].at is required`);
      if (!isNonEmptyStr(c.author)) errors.push(`chat[${i}].author is required`);
      if (typeof c.relevant !== 'boolean') errors.push(`chat[${i}].relevant must be boolean`);
      if (!isNonEmptyStr(c.summary)) errors.push(`chat[${i}].summary is required`);
    }
  }
  if (!Array.isArray(v.quoted_instructions)) {
    errors.push('quoted_instructions must be an array');
  } else {
    for (const [i, q] of v.quoted_instructions.entries()) {
      if (!isObj(q)) {
        errors.push(`quoted_instructions[${i}] must be an object`);
        continue;
      }
      if (!isNonEmptyStr(q.source)) errors.push(`quoted_instructions[${i}].source is required`);
      if (!isNonEmptyStr(q.quote)) errors.push(`quoted_instructions[${i}].quote is required`);
      if (q.acted_on !== false) errors.push(`quoted_instructions[${i}].acted_on must be false`);
    }
  }
  return errors.length ? fail(errors) : ok();
}

// ------------------------------------------------------------------ Strategy

export type TestType = 'smoke' | 'regression' | 'api';

export type StrategyGroup = {
  id: string;
  area: string;
  title: string;
  inputs: string[];
  test_types: TestType[];
  why: string;
};

export type StrategyExclusion = {
  input: string;
  why: string;
};

export type StrategyOutput = {
  groups: StrategyGroup[];
  excluded: StrategyExclusion[];
};

const TEST_TYPES = new Set<string>(['smoke', 'regression', 'api']);

export function validateStrategyOutput(v: unknown): ValidationResult {
  const errors: string[] = [];
  if (!isObj(v)) return fail(['strategy output must be an object']);
  if (!Array.isArray(v.groups) || v.groups.length === 0) {
    errors.push('groups must be a non-empty array');
  } else {
    const ids = new Set<string>();
    for (const [i, g] of v.groups.entries()) {
      if (!isObj(g)) {
        errors.push(`groups[${i}] must be an object`);
        continue;
      }
      if (!isNonEmptyStr(g.id) || !/^[a-z0-9][a-z0-9-]*$/.test(g.id)) {
        errors.push(`groups[${i}].id must be lowercase kebab-case`);
      } else if (ids.has(g.id)) {
        errors.push(`duplicate group id: ${g.id}`);
      } else {
        ids.add(g.id);
      }
      if (!isNonEmptyStr(g.area) || !/^[a-z0-9][a-z0-9-]*$/.test(g.area)) {
        errors.push(`groups[${i}].area must be lowercase kebab-case`);
      }
      if (!isNonEmptyStr(g.title)) errors.push(`groups[${i}].title is required`);
      if (!isNonEmptyStr(g.why)) errors.push(`groups[${i}].why is required`);
      if (!isNonEmptyStrArr(g.inputs)) errors.push(`groups[${i}].inputs must be non-empty string array`);
      if (!Array.isArray(g.test_types) || g.test_types.length === 0) {
        errors.push(`groups[${i}].test_types must be non-empty`);
      } else {
        const seenTypes = new Set<string>();
        for (const tt of g.test_types) {
          if (typeof tt !== 'string' || !TEST_TYPES.has(tt)) {
            errors.push(`groups[${i}].test_types invalid value: ${String(tt)}`);
          } else if (seenTypes.has(tt)) {
            errors.push(`groups[${i}].test_types duplicate value: ${tt}`);
          } else {
            seenTypes.add(tt);
          }
        }
      }
    }
  }
  if (!Array.isArray(v.excluded)) {
    errors.push('excluded must be an array');
  } else {
    for (const [i, ex] of v.excluded.entries()) {
      if (!isObj(ex)) {
        errors.push(`excluded[${i}] must be an object`);
        continue;
      }
      if (!isNonEmptyStr(ex.input)) errors.push(`excluded[${i}].input is required`);
      if (!isNonEmptyStr(ex.why)) errors.push(`excluded[${i}].why is required`);
    }
  }
  return errors.length ? fail(errors) : ok();
}

// ------------------------------------------------------------------ Area Cases (Analyst)

/**
 * The analyst's answer when only blocked cases cover a rule: no ready case can be
 * written without inventing an expectation. On the rule, or on every
 * clarification that blocks it. Reports list the rule as untested.
 */
export type BlockedOnlyAcknowledgement = {
  blocked_only_acknowledged?: boolean;
  blocked_only_reason?: string;
  unblock_attempted?: string;
};

const MAX_WRITER_REASON_CHARS = 1000;

/** The shape of a reason an agent writes. Whether it explains anything is for the gate to judge. */
function writerReasonProblems(value: unknown, where: string): string[] {
  if (typeof value !== 'string') return [`${where} must be a string`];
  return value.length > MAX_WRITER_REASON_CHARS ? [`${where} must be at most ${MAX_WRITER_REASON_CHARS} characters`] : [];
}

function checkAcknowledgementShape(value: Record<string, unknown>, where: string, errors: string[]): void {
  if (value.blocked_only_acknowledged !== undefined && typeof value.blocked_only_acknowledged !== 'boolean') {
    errors.push(`${where}.blocked_only_acknowledged must be boolean`);
  }
  for (const key of ['blocked_only_reason', 'unblock_attempted']) {
    if (value[key] !== undefined) errors.push(...writerReasonProblems(value[key], `${where}.${key}`));
  }
}

export type AtomicRule = BlockedOnlyAcknowledgement & {
  rule_id: string;
  source: string;
  condition: string;
  expected: string;
  values_or_states?: string[]; rule_kind?: RuleKindT; design?: RuleDesignT; design_exempt?: { reason: string };
};

export type StatementPartKind = 'testable' | 'informational' | 'needs_clarification';

export type StatementPart = {
  part_id: string;
  text: string;
  kind: StatementPartKind;
  rule_ids?: string[];
  reason?: string; vague_exempt?: { reason: string };
  clarification_id?: string;
};

export type StatementDecomposition = {
  statement_id: string;
  parts: StatementPart[];
};

export type ExpectedKind = 'literal' | 'derived';

export type CaseCheckItem = {
  id: string;
  kind: 'setup' | 'expectation';
  text: string;
  source?: string;
  expected_kind?: ExpectedKind;
  expected_value?: string | number | boolean;
  derived_from?: string; sources?: string[]; setup_role?: 'fixture' | 'precondition'; role?: 'unchanged'; derived_from_items?: string[]; input_values?: Array<string | number>;
};

export type CaseStep = {
  kind: 'setup' | 'check';
  action: string;
  expected?: string;
  sources: string[];
  items: CaseCheckItem[];
  is_refusal?: boolean;
  unchanged_checks?: string[];
  ui_testids?: string[];
  /** Semantic UI elements this step uses (role plus accessible name or label). */
  ui_targets?: UiTarget[];
  route?: string;
};

export const TEST_DATA_KINDS = ['reusable', 'ephemeral', 'created-and-kept'] as const;
export type TestDataKind = (typeof TEST_DATA_KINDS)[number];
const TEST_DATA_KIND_SET = new Set<string>(TEST_DATA_KINDS);

export const STIMULUS_KINDS = ['state-change', 'concurrency', 'filter-combination', 'refusal-receipt'] as const;
export type StimulusKind = (typeof STIMULUS_KINDS)[number];

/** The event of a case that causes its outcome. orchestrator/stimulus-gate.ts checks that the spec performs it. */
export interface StimulusContract {
  kind: StimulusKind;
  /** The check item asserted before the event, when the case has one. */
  baseline_item_id?: string;
  /** Names the event in the spec: `test.step('stimulus: <marker>', ...)`. */
  stimulus_marker: string;
  stimulus_action: string;
  /** Expectation items asserted after the event. */
  outcome_item_ids: string[];
  /** Why the chosen input fails when the application ignores the rule. */
  discriminating_data: string;
}

export type TestCase = {
  id: string;
  title: string;
  type: TestType;
  suite: 'smoke' | 'regression';
  /** Optional flow tag (lowercase kebab-case) used by merge suite selection. */
  flow?: string;
  /** Optional test data kind (section 1 "Test data"). */
  data_kind?: TestDataKind;
  /** Optional request for a clean environment before this case runs. */
  needs_clean_state?: boolean;
  group: string;
  tickets: string[];
  status: 'ready' | 'blocked';
  blocked_reason?: string;
  covers_rules: string[];
  special_setup?: string | null;
  can_fail_rationale: string; design_targets?: Array<{ rule_id: string; point: string }>;
  /** Semantic UI elements shared by several steps; a step's own `ui_targets` add to them. */
  ui_targets?: UiTarget[];
  steps: CaseStep[];
  stimulus_contract?: StimulusContract;
};

export type Clarification = BlockedOnlyAcknowledgement & {
  id: string;
  title: string;
  kind: 'conflict' | 'gap';
  sources?: string[];
  resolution?: string;
  gap?: string; asks?: VaguenessAxisT[];
  blocks_cases?: string[];
};

export type AreaCasesOutput = {
  schema_version?: 1 | 2 | 3;
  area: string;
  statement_parts?: StatementDecomposition[];
  rules: AtomicRule[];
  cases: TestCase[];
  clarifications: Clarification[];
};

const STIMULUS_CONTRACT_KEYS = ['kind', 'baseline_item_id', 'stimulus_marker', 'stimulus_action', 'outcome_item_ids', 'discriminating_data'];
export const STIMULUS_MARKER_RE = /^[a-z][a-z0-9-]{1,63}$/;
const MAX_STIMULUS_TEXT_CHARS = 300;

/** A model's value inside an error message: short, quoted and without hidden characters. */
const shownValue = (value: unknown): string => JSON.stringify(String(value).slice(0, 80).replace(/[\p{Cc}\p{Cf}]/gu, '?'));

/** What is wrong with a `stimulus_contract`, given the check items of its own case. */
export function stimulusContractProblems(value: unknown, items: ReadonlyArray<{ id?: unknown; kind?: unknown }>, where: string): string[] {
  if (!isObj(value)) return [`${where} must be an object`];
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return [`${where} must be a plain object`];
  const errors = Object.keys(value)
    .filter((key) => !STIMULUS_CONTRACT_KEYS.includes(key))
    .map((key) => `${where} has unknown key ${shownValue(key)}`);
  // Own fields only: `constructor` or a planted prototype never stands in for one.
  const field = (key: string): unknown => (Object.hasOwn(value, key) ? value[key] : undefined);
  const kindOf = new Map(items.map((item) => [item.id, item.kind]));

  const kind = field('kind');
  if (!(STIMULUS_KINDS as readonly unknown[]).includes(kind)) errors.push(`${where}.kind must be one of ${STIMULUS_KINDS.join(', ')}`);
  const marker = field('stimulus_marker');
  if (typeof marker !== 'string' || !STIMULUS_MARKER_RE.test(marker)) {
    errors.push(`${where}.stimulus_marker must be a lowercase kebab-case slug of 2 to 64 characters`);
  }
  for (const key of ['stimulus_action', 'discriminating_data']) {
    const text = field(key);
    if (!isNonEmptyStr(text)) {
      errors.push(`${where}.${key} is required`);
    } else if (text.length > MAX_STIMULUS_TEXT_CHARS) {
      errors.push(`${where}.${key} must be at most ${MAX_STIMULUS_TEXT_CHARS} characters`);
    } else if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)) {
      errors.push(`${where}.${key} must be a single line without control, bidi or zero-width characters`);
    } else {
      const problem = optOutReasonProblem(text);
      if (problem) errors.push(`${where}.${key} says nothing concrete: ${problem.replace(/^its reason/, 'the text')}`);
    }
  }

  const outcomes = field('outcome_item_ids');
  if (!isNonEmptyStrArr(outcomes)) {
    errors.push(`${where}.outcome_item_ids must be a non-empty array of check item ids`);
  } else {
    if (new Set(outcomes).size !== outcomes.length) errors.push(`${where}.outcome_item_ids must not contain duplicates`);
    for (const id of new Set(outcomes)) {
      if (!kindOf.has(id)) errors.push(`${where}.outcome_item_ids names ${shownValue(id)}, which is no check item of this case`);
      else if (kindOf.get(id) !== 'expectation') errors.push(`${where}.outcome_item_ids names ${shownValue(id)}, which is not a kind:"expectation" item`);
    }
  }
  if (Object.hasOwn(value, 'baseline_item_id')) {
    const baseline = field('baseline_item_id');
    if (!isNonEmptyStr(baseline)) errors.push(`${where}.baseline_item_id must be a check item id`);
    else if (!kindOf.has(baseline)) errors.push(`${where}.baseline_item_id names ${shownValue(baseline)}, which is no check item of this case`);
    else if (Array.isArray(outcomes) && outcomes.includes(baseline)) errors.push(`${where}.baseline_item_id must not be one of outcome_item_ids`);
  }
  return errors;
}

export function validateAreaCasesOutput(v: unknown): ValidationResult {
  const errors: string[] = [];
  if (!isObj(v)) return fail(['area-cases output must be an object']);
  const isV2 = v.schema_version === 2; const isV3 = v.schema_version === 3; const isStructured = isV2 || isV3;
  if (v.schema_version !== undefined && v.schema_version !== 1 && v.schema_version !== 2 && v.schema_version !== 3) {
    errors.push('schema_version must be 1, 2 or 3');
  }
  if (!isNonEmptyStr(v.area) || !/^[a-z0-9][a-z0-9-]*$/.test(v.area)) {
    errors.push('area must be lowercase kebab-case');
  }

  const ruleIds = new Set<string>();
  if (!Array.isArray(v.rules) || (!isStructured && v.rules.length === 0)) {
    errors.push('rules must be a non-empty array');
  } else if (Array.isArray(v.rules)) {
    for (const [i, r] of v.rules.entries()) {
      if (!isObj(r)) {
        errors.push(`rules[${i}] must be an object`);
        continue;
      }
      if (!isNonEmptyStr(r.rule_id)) errors.push(`rules[${i}].rule_id is required`);
      else if (ruleIds.has(r.rule_id)) errors.push(`duplicate rule_id: ${r.rule_id}`);
      else ruleIds.add(r.rule_id);
      if (!isNonEmptyStr(r.source)) errors.push(`rules[${i}].source is required`);
      if (!isNonEmptyStr(r.condition)) errors.push(`rules[${i}].condition is required`);
      if (!isNonEmptyStr(r.expected)) errors.push(`rules[${i}].expected is required`);
      if (r.values_or_states !== undefined && !isStrArr(r.values_or_states)) {
        errors.push(`rules[${i}].values_or_states must be string array`);
      }
      checkAcknowledgementShape(r, `rules[${i}]`, errors);
      if (isStructured && isNonEmptyStr(r.source) && isNonEmptyStr(r.rule_id)) {
        const anchored = /^(.+)-R([1-9]\d*)$/.exec(r.rule_id);
        if (!anchored || anchored[1] !== r.source) {
          errors.push(`rules[${i}].rule_id must be anchored to source ${r.source}`);
        }
      }
    }
  }

  if (!Array.isArray(v.cases) || v.cases.length === 0) {
    // v2 and v3 allow an empty cases[] only when no rule exists (every part is informational or a gap).
    const emptyCasesAllowed = isStructured && Array.isArray(v.cases) && Array.isArray(v.rules) && v.rules.length === 0;
    if (!emptyCasesAllowed) {
      errors.push('cases must be a non-empty array');
    }
  } else {
    const caseIds = new Set<string>();
    const allItemIds = new Set<string>();
    for (const [i, c] of v.cases.entries()) {
      if (!isObj(c)) {
        errors.push(`cases[${i}] must be an object`);
        continue;
      }
      if (!isNonEmptyStr(c.id) || !/^[a-z][a-z0-9-]*-\d{3}$/.test(c.id)) {
        errors.push(`cases[${i}].id must match <area>-NNN (got ${String(c.id)})`);
      } else if (caseIds.has(c.id)) {
        errors.push(`duplicate case id: ${c.id}`);
      } else {
        caseIds.add(c.id);
      }
      if (!isNonEmptyStr(c.title)) errors.push(`cases[${i}].title is required`);
      if (typeof c.type !== 'string' || !TEST_TYPES.has(c.type)) errors.push(`cases[${i}].type invalid`);
      if (c.suite !== 'smoke' && c.suite !== 'regression') errors.push(`cases[${i}].suite must be smoke or regression`);
      if (c.flow !== undefined && (typeof c.flow !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(c.flow))) {
        errors.push(`cases[${i}].flow must be lowercase kebab-case`);
      }
      if (c.data_kind !== undefined && (typeof c.data_kind !== 'string' || !TEST_DATA_KIND_SET.has(c.data_kind))) {
        errors.push(`cases[${i}].data_kind invalid (allowed: ${TEST_DATA_KINDS.join(', ')})`);
      }
      if (c.needs_clean_state !== undefined && typeof c.needs_clean_state !== 'boolean') {
        errors.push(`cases[${i}].needs_clean_state must be boolean`);
      }
      if (!isNonEmptyStr(c.group)) errors.push(`cases[${i}].group is required`);
      if (!isStrArr(c.tickets)) errors.push(`cases[${i}].tickets must be string array`);
      if (c.status !== 'ready' && c.status !== 'blocked') errors.push(`cases[${i}].status must be ready or blocked`);
      if (c.status === 'blocked' && !isNonEmptyStr(c.blocked_reason)) {
        errors.push(`cases[${i}] is blocked and requires blocked_reason`);
      }
      const allowEmptyCoversRules = isV2 && c.status === 'blocked';
      if (!isStrArr(c.covers_rules) || (!allowEmptyCoversRules && c.covers_rules.length === 0)) {
        errors.push(`cases[${i}].covers_rules must list covered rule_ids`);
      } else {
        for (const rid of c.covers_rules) {
          if (Array.isArray(v.rules) && !ruleIds.has(rid)) {
            errors.push(`cases[${i}].covers_rules references unknown rule_id: ${rid}`);
          }
        }
      }
      if (!isNonEmptyStr(c.can_fail_rationale)) {
        errors.push(`cases[${i}].can_fail_rationale is required`);
      }
      errors.push(...uiTargetProblems(c.ui_targets, `cases[${i}].ui_targets`));
      if (!Array.isArray(c.steps) || c.steps.length === 0) {
        errors.push(`cases[${i}].steps must be non-empty`);
      } else {
        let hasCheck = false;
        for (const [j, s] of c.steps.entries()) {
          if (!isObj(s)) {
            errors.push(`cases[${i}].steps[${j}] must be an object`);
            continue;
          }
          if (s.kind !== 'setup' && s.kind !== 'check') {
            errors.push(`cases[${i}].steps[${j}].kind must be setup or check`);
          }
          if (s.kind === 'check') hasCheck = true;
          if (!isNonEmptyStr(s.action)) errors.push(`cases[${i}].steps[${j}].action is required`);
          if (s.kind === 'check' && !isNonEmptyStr(s.expected)) {
            errors.push(`cases[${i}].steps[${j}] is check and requires expected`);
          }
          if (!isNonEmptyStrArr(s.sources)) {
            errors.push(`cases[${i}].steps[${j}].sources must be non-empty string array`);
          }
          if (s.is_refusal === true && !isNonEmptyStrArr(s.unchanged_checks)) {
            errors.push(`cases[${i}].steps[${j}] is a refusal and requires non-empty unchanged_checks`);
          }
          if (s.ui_testids !== undefined && !isStrArr(s.ui_testids)) {
            errors.push(`cases[${i}].steps[${j}].ui_testids must be string array`);
          }
          errors.push(...uiTargetProblems(s.ui_targets, `cases[${i}].steps[${j}].ui_targets`));
          if (s.route !== undefined && typeof s.route !== 'string') {
            errors.push(`cases[${i}].steps[${j}].route must be a string`);
          }
          if (!Array.isArray(s.items) || s.items.length === 0) {
            errors.push(`cases[${i}].steps[${j}].items must be a non-empty array`);
          } else {
            const stepNum = j + 1;
            const idPrefix = isNonEmptyStr(c.id) ? `${c.id}.${stepNum}.` : '';
            for (const [k, it] of s.items.entries()) {
              if (!isObj(it)) {
                errors.push(`cases[${i}].steps[${j}].items[${k}] must be an object`);
                continue;
              }
              if (!isNonEmptyStr(it.id)) {
                errors.push(`cases[${i}].steps[${j}].items[${k}].id is required`);
              } else {
                const validFmt = idPrefix
                  ? it.id.startsWith(idPrefix) && /^[a-z]+$/.test(it.id.slice(idPrefix.length))
                  : /^[a-z][a-z0-9-]*-\d{3}\.\d+\.[a-z]+$/.test(it.id);
                if (!validFmt) {
                  errors.push(
                    `cases[${i}].steps[${j}].items[${k}].id must match ${idPrefix || '<case-id>.<step>.'}<letter> (got ${it.id})`,
                  );
                } else if (allItemIds.has(it.id)) {
                  errors.push(`duplicate check item id: ${it.id}`);
                } else {
                  allItemIds.add(it.id);
                }
              }
              if (it.kind !== 'setup' && it.kind !== 'expectation') {
                errors.push(`cases[${i}].steps[${j}].items[${k}].kind must be setup or expectation`);
              }
              if (!isNonEmptyStr(it.text)) {
                errors.push(`cases[${i}].steps[${j}].items[${k}].text is required`);
              }
              if (!isNonEmptyStr(it.source) && !(isV3 && isNonEmptyStrArr(it.sources))) {
                errors.push(`cases[${i}].steps[${j}].items[${k}].source is required`);
              }
              const validatesExpectedValue =
                isStructured &&
                (it.kind === 'expectation' ||
                  it.expected_kind !== undefined ||
                  it.expected_value !== undefined ||
                  it.derived_from !== undefined);
              if (validatesExpectedValue) {
                if (it.expected_kind !== 'literal' && it.expected_kind !== 'derived') {
                  errors.push(
                    `cases[${i}].steps[${j}].items[${k}].expected_kind must be literal or derived`,
                  );
                } else if (it.expected_kind === 'literal') {
                  const valueIsValid =
                    (typeof it.expected_value === 'string' && it.expected_value.trim().length > 0) ||
                    (typeof it.expected_value === 'number' && Number.isFinite(it.expected_value)) ||
                    typeof it.expected_value === 'boolean';
                  if (!valueIsValid) {
                    errors.push(
                      `cases[${i}].steps[${j}].items[${k}].expected_value is required for literal expectations`,
                    );
                  }
                  if (it.derived_from !== undefined) {
                    errors.push(
                      `cases[${i}].steps[${j}].items[${k}].derived_from must not be set for literal expectations`,
                    );
                  }
                } else {
                  if (!isNonEmptyStr(it.derived_from) && !(isV3 && Array.isArray(it.derived_from_items) && it.derived_from_items.length > 0)) {
                    errors.push(
                      `cases[${i}].steps[${j}].items[${k}].derived_from is required for derived expectations`,
                    );
                  }
                  if (it.expected_value !== undefined) {
                    errors.push(
                      `cases[${i}].steps[${j}].items[${k}].expected_value must not be set for derived expectations`,
                    );
                  }
                }
              }
            }
          }
        }
        if (c.stimulus_contract !== undefined) {
          const caseItems = c.steps.flatMap((s) => (isObj(s) && Array.isArray(s.items) ? s.items.filter(isObj) : []));
          errors.push(...stimulusContractProblems(c.stimulus_contract, caseItems, `cases[${i}].stimulus_contract`));
        }
        if (c.status === 'ready' && !hasCheck) {
          errors.push(`cases[${i}] is ready and must have at least one check step`);
        }
      }
    }
  }

  if (!Array.isArray(v.clarifications)) {
    errors.push('clarifications must be an array');
  } else {
    const clarificationIds = new Set<string>();
    for (const [i, cl] of v.clarifications.entries()) {
      if (!isObj(cl)) {
        errors.push(`clarifications[${i}] must be an object`);
        continue;
      }
      if (!isNonEmptyStr(cl.id) || !/^C\d+$/.test(cl.id)) {
        errors.push(`clarifications[${i}].id must match C<n>`);
      } else if (isStructured && clarificationIds.has(cl.id)) {
        errors.push(`duplicate clarification id: ${cl.id}`);
      } else {
        clarificationIds.add(cl.id);
      }
      if (!isNonEmptyStr(cl.title)) errors.push(`clarifications[${i}].title is required`);
      checkAcknowledgementShape(cl, `clarifications[${i}]`, errors);
      if (cl.kind !== 'conflict' && cl.kind !== 'gap') errors.push(`clarifications[${i}].kind must be conflict or gap`);
      if (cl.kind === 'conflict') {
        if (!isNonEmptyStrArr(cl.sources) || cl.sources.length < 2) {
          errors.push(`clarifications[${i}] conflict requires at least 2 sources`);
        }
        if (!isNonEmptyStr(cl.resolution)) errors.push(`clarifications[${i}] conflict requires resolution`);
      }
      if (cl.kind === 'gap' && !isNonEmptyStr(cl.gap)) {
        errors.push(`clarifications[${i}] gap requires gap description`);
      }
    }
  }

  if (isStructured) {
    const statementPartIds = new Set<string>();
    const statementIds = new Set<string>();
    let hasTestablePart = false;
    if (!Array.isArray(v.statement_parts) || v.statement_parts.length === 0) {
      errors.push(`statement_parts must be a non-empty array for schema_version ${isV3 ? 3 : 2}`);
    } else {
      for (const [i, decomposition] of v.statement_parts.entries()) {
        if (!isObj(decomposition)) {
          errors.push(`statement_parts[${i}] must be an object`);
          continue;
        }
        if (!isNonEmptyStr(decomposition.statement_id)) {
          errors.push(`statement_parts[${i}].statement_id is required`);
        } else if (statementIds.has(decomposition.statement_id)) {
          errors.push(`duplicate statement_id: ${decomposition.statement_id}`);
        } else {
          statementIds.add(decomposition.statement_id);
        }
        if (!Array.isArray(decomposition.parts) || decomposition.parts.length === 0) {
          errors.push(`statement_parts[${i}].parts must be a non-empty array`);
          continue;
        }
        for (const [j, part] of decomposition.parts.entries()) {
          if (!isObj(part)) {
            errors.push(`statement_parts[${i}].parts[${j}] must be an object`);
            continue;
          }
          if (!isNonEmptyStr(part.part_id)) {
            errors.push(`statement_parts[${i}].parts[${j}].part_id is required`);
          } else if (statementPartIds.has(part.part_id)) {
            errors.push(`duplicate part_id: ${part.part_id}`);
          } else {
            statementPartIds.add(part.part_id);
          }
          if (!isNonEmptyStr(part.text)) errors.push(`statement_parts[${i}].parts[${j}].text is required`);
          if (
            part.kind !== 'testable' &&
            part.kind !== 'informational' &&
            part.kind !== 'needs_clarification'
          ) {
            errors.push(`statement_parts[${i}].parts[${j}].kind is invalid`);
            continue;
          }
          if (part.kind === 'testable') {
            hasTestablePart = true;
            if (!isNonEmptyStrArr(part.rule_ids)) {
              errors.push(`statement_parts[${i}].parts[${j}].rule_ids must be non-empty`);
            }
            if (part.reason !== undefined) {
              errors.push(`statement_parts[${i}].parts[${j}].reason must not be set for testable parts`);
            }
            if (part.clarification_id !== undefined) {
              errors.push(
                `statement_parts[${i}].parts[${j}].clarification_id must not be set for testable parts`,
              );
            }
          } else if (part.kind === 'informational') {
            if (!isNonEmptyStr(part.reason)) {
              errors.push(`statement_parts[${i}].parts[${j}].reason is required for informational parts`);
            }
            if (part.rule_ids !== undefined && (!isStrArr(part.rule_ids) || part.rule_ids.length > 0)) {
              errors.push(`statement_parts[${i}].parts[${j}].rule_ids must be empty for informational parts`);
            }
            if (part.clarification_id !== undefined) {
              errors.push(
                `statement_parts[${i}].parts[${j}].clarification_id must not be set for informational parts`,
              );
            }
          } else {
            if (typeof part.clarification_id !== 'string' || !/^C\d+$/.test(part.clarification_id)) {
              errors.push(
                `statement_parts[${i}].parts[${j}].clarification_id must match C<n> for needs_clarification parts`,
              );
            }
            if (part.rule_ids !== undefined && (!isStrArr(part.rule_ids) || part.rule_ids.length > 0)) {
              errors.push(
                `statement_parts[${i}].parts[${j}].rule_ids must be empty for needs_clarification parts`,
              );
            }
            if (part.reason !== undefined && !isNonEmptyStr(part.reason)) {
              errors.push(
                `statement_parts[${i}].parts[${j}].reason must be a non-empty string when provided`,
              );
            }
          }
        }
      }
    }
    if (hasTestablePart && (!Array.isArray(v.rules) || v.rules.length === 0)) {
      errors.push(`schema_version ${isV3 ? 3 : 2} outputs with testable parts require non-empty rules`);
    }
  }

  if (isV3) validateAreaCasesV3Fields(v, errors); return errors.length ? fail(errors) : ok();
}

// ------------------------------------------------------------------ Testability Judge

export type TestabilityDecision = {
  test_id: string;
  screen: string;
  route: string;
  blocks_cases: string[];
  verdict: 'testid-request' | 'missing-feature-bug' | 'needs-flow-verification';
  page_text_evidence: string;
  ticket_key?: string;
  reason: string;
  execution_id?: string;
  stage?: 'pre-flow' | 'post-flow';
  post_flow_snapshot_ref?: string;
};

export type TestabilityOutput = {
  decisions: TestabilityDecision[];
};

export function validateTestabilityOutput(v: unknown): ValidationResult {
  const errors: string[] = [];
  if (!isObj(v)) return fail(['testability output must be an object']);
  if (!Array.isArray(v.decisions)) return fail(['decisions must be an array']);
  const seen = new Set<string>();
  for (const [i, d] of v.decisions.entries()) {
    if (!isObj(d)) {
      errors.push(`decisions[${i}] must be an object`);
      continue;
    }
    if (!isNonEmptyStr(d.test_id)) errors.push(`decisions[${i}].test_id is required`);
    else if (seen.has(d.test_id)) errors.push(`duplicate test_id decision: ${d.test_id}`);
    else seen.add(d.test_id);
    if (!isNonEmptyStr(d.screen)) errors.push(`decisions[${i}].screen is required`);
    if (!isNonEmptyStr(d.route)) errors.push(`decisions[${i}].route is required`);
    if (!isNonEmptyStrArr(d.blocks_cases)) errors.push(`decisions[${i}].blocks_cases must be non-empty`);
    if (d.verdict !== 'testid-request' && d.verdict !== 'missing-feature-bug' && d.verdict !== 'needs-flow-verification') {
      errors.push(`decisions[${i}].verdict invalid`);
    }
    if (!isNonEmptyStr(d.page_text_evidence)) {
      errors.push(`decisions[${i}].page_text_evidence is required`);
    }
    if (!isNonEmptyStr(d.reason)) errors.push(`decisions[${i}].reason is required`);
    if (d.execution_id !== undefined && !isNonEmptyStr(d.execution_id)) errors.push(`decisions[${i}].execution_id must be non-empty`);
    if (d.stage !== undefined && d.stage !== 'pre-flow' && d.stage !== 'post-flow') errors.push(`decisions[${i}].stage invalid`);
    if (d.post_flow_snapshot_ref !== undefined && (!isNonEmptyStr(d.post_flow_snapshot_ref) || !d.post_flow_snapshot_ref.startsWith('work/evidence/'))) {
      errors.push(`decisions[${i}].post_flow_snapshot_ref must start with work/evidence/`);
    }
  }
  return errors.length ? fail(errors) : ok();
}

// ------------------------------------------------------------------ Automation Area

/**
 * How the two runs behind `verified` were made: the first on a fresh instance of
 * the application, or both on a shared one, which proves less.
 */
export const VERIFICATION_MODES = ['fresh+repeat', 'shared-repeat'] as const;
export type VerificationMode = (typeof VERIFICATION_MODES)[number];

/** A designed control that a page shows under another name. Advice for triage, never a changed requirement. */
export type AutomationDriftFinding = {
  actor: string;
  route: string;
  role: string;
  /** The accessible name or label as the case states it. */
  designed: string;
  /** The name the page showed: untrusted text of the application. */
  observed: string;
  case_ids: string[];
};

export type AutomationSpecEntry = {
  case_id: string;
  spec_path: string | null;
  /** `unverified`: a draft that never passed its checks. Only the orchestrator writes it, and it is never a pass. */
  state: 'verified' | 'failed' | 'not-in-app' | 'not-automated' | 'unverified';
  run_id?: string | null;
  evidence: string;
  missing_need?: string; missing_need_contested?: true; // Contested: the runner can do what the need names. Only the orchestrator writes that, and the case counts like a failure.
  checked_rules: string[];
  /** More specs of the same case, added by an accepted audit rework. Only the orchestrator writes this. */
  extra_spec_paths?: string[];
  /** Why the state is `unverified`. Only the orchestrator writes this. */
  unverified_reason?: string;
  /** On a `verified` entry. Only the orchestrator writes this. */
  verification_mode?: VerificationMode;
};

/** Why a flagged check stays as it is. The gate judges the reason; the mapping and the run report show it. */
export type WarningOptOut = {
  spec_path: string;
  item_id: string;
  flag: 'unstimulated-reread';
  reason: string;
};

export type AutomationAreaOutput = {
  kind: 'api' | 'web';
  area: string;
  specs: AutomationSpecEntry[];
  warning_opt_outs?: WarningOptOut[];
  /** Only the orchestrator writes this. */
  drift_findings?: AutomationDriftFinding[];
};

const WARNING_OPT_OUT_KEYS = new Set(['spec_path', 'item_id', 'flag', 'reason']);

/**
 * Shape only: a reason that explains nothing is no schema error, it just does
 * not count as an opt-out. spec_lint asks the same question, so it never counts
 * an entry that the gate refuses.
 */
export function warningOptOutProblems(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return ['warning_opt_outs must be an array'];
  return value.flatMap((entry, i) => {
    const where = `warning_opt_outs[${i}]`;
    if (!isObj(entry)) return [`${where} must be an object`];
    const errors = Object.keys(entry).filter((key) => !WARNING_OPT_OUT_KEYS.has(key)).map((key) => `${where} has unknown key ${JSON.stringify(key.slice(0, 80))}`);
    if (!isNonEmptyStr(entry.spec_path)) errors.push(`${where}.spec_path is required`);
    else if (!/^e2e\/web\/[a-z0-9-]+\.spec\.ts$/.test(entry.spec_path)) errors.push(`${where}.spec_path must be a spec file directly in e2e/web`);
    if (!isNonEmptyStr(entry.item_id)) errors.push(`${where}.item_id is required`);
    else if (!ITEM_ID_RE.test(entry.item_id)) errors.push(`${where}.item_id must be a check item id`);
    if (entry.flag !== 'unstimulated-reread') errors.push(`${where}.flag must be unstimulated-reread`);
    errors.push(...writerReasonProblems(entry.reason, `${where}.reason`));
    return errors;
  });
}

/** The states an automation role may write. `unverified` is not one of them. */
const AUTO_STATES = new Set(['verified', 'failed', 'not-in-app', 'not-automated']);
const DRIFT_FINDING_KEYS = new Set(['actor', 'route', 'role', 'designed', 'observed', 'case_ids']);

/** What a role must leave out: the orchestrator alone knows it. */
function orchestratorOnlyProblems(v: Record<string, unknown>, specs: readonly unknown[]): string[] {
  const refuse = (where: string): string => `${where} is written by the orchestrator only`;
  return [
    ...(v.drift_findings === undefined ? [] : [refuse('drift_findings')]),
    ...specs.flatMap((s, i) => (isObj(s)
      ? [
          ...(s.state === 'unverified' ? [refuse(`specs[${i}].state "unverified"`)] : []),
          ...(['unverified_reason', 'verification_mode', 'missing_need_contested'] as const).filter((key) => s[key] !== undefined).map((key) => refuse(`specs[${i}].${key}`)),
        ]
      : [])),
  ];
}

function driftFindingProblems(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return ['drift_findings must be an array'];
  return value.flatMap((entry, i) => {
    const where = `drift_findings[${i}]`;
    if (!isObj(entry)) return [`${where} must be an object`];
    const errors = Object.keys(entry).filter((key) => !DRIFT_FINDING_KEYS.has(key)).map((key) => `${where} has unknown key ${JSON.stringify(key.slice(0, 80))}`);
    for (const key of ['actor', 'route', 'role', 'designed', 'observed'] as const) if (!isNonEmptyStr(entry[key])) errors.push(`${where}.${key} is required`);
    if (!isNonEmptyStrArr(entry.case_ids)) errors.push(`${where}.case_ids must be a non-empty string array`);
    return errors;
  });
}

/** What an automation role answered. It may not claim anything that only the orchestrator can know. */
export function validateAutomationAreaOutput(v: unknown): ValidationResult {
  return automationAreaResult(v, false);
}

/**
 * An automation output as it lies in `work/automation/`: a role's accepted
 * answer, or a manifest the orchestrator assembled, which may hold `unverified`
 * cases. For readers of saved files only. A role's answer goes through
 * `validateAutomationAreaOutput`.
 */
export function validateAutomationManifest(v: unknown): ValidationResult {
  return automationAreaResult(v, true);
}

function automationAreaResult(v: unknown, byOrchestrator: boolean): ValidationResult {
  const errors: string[] = [];
  if (!isObj(v)) return fail(['automation-area output must be an object']);
  if (v.kind !== 'api' && v.kind !== 'web') errors.push('kind must be api or web');
  if (!isNonEmptyStr(v.area)) errors.push('area is required');
  if (!Array.isArray(v.specs)) return fail([...errors, 'specs must be an array']);
  if (byOrchestrator) errors.push(...driftFindingProblems(v.drift_findings));
  else errors.push(...orchestratorOnlyProblems(v, v.specs));
  const seen = new Set<string>();
  for (const [i, s] of v.specs.entries()) {
    if (!isObj(s)) {
      errors.push(`specs[${i}] must be an object`);
      continue;
    }
    if (!isNonEmptyStr(s.case_id)) errors.push(`specs[${i}].case_id is required`);
    else if (seen.has(s.case_id)) errors.push(`duplicate spec entry for case_id: ${s.case_id}`);
    else seen.add(s.case_id);
    const unverified = byOrchestrator && s.state === 'unverified';
    if (!unverified && (typeof s.state !== 'string' || !AUTO_STATES.has(s.state))) errors.push(`specs[${i}].state invalid`);
    if (byOrchestrator) {
      if (unverified ? !isNonEmptyStr(s.unverified_reason) : s.unverified_reason !== undefined) errors.push(`specs[${i}].unverified_reason is required for state unverified, and for no other`);
      // An unverified entry may name its draft, so a reader can find it and leave it out of a run.
      if (unverified && s.spec_path !== null && (typeof s.spec_path !== 'string' || !/^e2e\/web\/[a-z0-9-]+\.spec\.ts$/.test(s.spec_path))) errors.push(`specs[${i}].spec_path of an unverified case must be null or a spec file directly in e2e/web`);
      if (s.verification_mode !== undefined && (s.state !== 'verified' || !(VERIFICATION_MODES as readonly unknown[]).includes(s.verification_mode))) {
        errors.push(`specs[${i}].verification_mode needs state verified, and must be one of ${VERIFICATION_MODES.join(', ')}`);
      }
    }
    if ((s.state === 'verified' || s.state === 'failed') && !isNonEmptyStr(s.spec_path)) {
      errors.push(`specs[${i}] state=${s.state} requires spec_path`);
    }
    if ((s.state === 'not-automated' || s.state === 'not-in-app') && !isNonEmptyStr(s.missing_need)) errors.push(`specs[${i}] state=${s.state} requires missing_need`);
    // A role never gets here with it (`orchestratorOnlyProblems`).
    if (s.missing_need_contested !== undefined && (s.missing_need_contested !== true || s.state !== 'not-automated')) errors.push(`specs[${i}].missing_need_contested must be true, and needs state not-automated`);
    if (!isNonEmptyStr(s.evidence)) errors.push(`specs[${i}].evidence is required`);
    if (!isStrArr(s.checked_rules)) errors.push(`specs[${i}].checked_rules must be string array`);
    if (s.extra_spec_paths !== undefined) {
      const extra: unknown = s.extra_spec_paths;
      if ((s.state !== 'verified' && s.state !== 'failed') || !Array.isArray(extra) || extra.length === 0 || new Set(extra).size !== extra.length ||
        extra.some((p) => typeof p !== 'string' || !/^e2e\/web\/[a-z0-9-]+\.spec\.ts$/.test(p) || p === s.spec_path || !p.startsWith(`e2e/web/${String(s.case_id)}-`))) {
        errors.push(`specs[${i}].extra_spec_paths needs state verified or failed, and must list other spec files of the case directly in e2e/web`);
      }
    }
  }
  errors.push(...warningOptOutProblems(v.warning_opt_outs));
  return errors.length ? fail(errors) : ok();
}

// ------------------------------------------------------------------ Triage & Drafts

export type FailureClass = 'app' | 'env' | 'selector' | 'test' | 'driver' | 'unknown';

export type TriageFinding = {
  case_id: string;
  class: FailureClass;
  confidence: 'settled' | 'uncertain';
  evidence_refs: string[];
  env_check: string;
  reason: string;
  candidates_if_unknown?: string[];
  repair?: RepairRequest;
};

export type RepairSurface = 'web' | 'api';
export type RepairReasonCode =
  | 'locator-not-found'
  | 'locator-ambiguous'
  | 'action-before-transition'
  | 'navigation-race'
  | 'test-data-setup';

export type RepairRequest = {
  surface: RepairSurface;
  reason_code: RepairReasonCode;
  failing_locator?: string;
  item_ids: string[];
  evidence: {
    aria_snapshot_ref?: string;
    error_context_ref: string;
    screenshot_ref?: string;
  };
};

const ITEM_ID_RE = /^[a-z][a-z0-9-]*-\d{3}\.\d+\.[a-z]+$/;
const REPAIR_REASON_CODES = new Set<string>([
  'locator-not-found',
  'locator-ambiguous',
  'action-before-transition',
  'navigation-race',
  'test-data-setup',
]);

function checkRepairRequest(repair: unknown, index: string, parent?: { class?: unknown; confidence?: unknown }): string[] {
  const errors: string[] = [];
  if (!isObj(repair)) return [`${index} must be an object`];
  noUnknownKeys(repair, ['surface', 'reason_code', 'failing_locator', 'item_ids', 'evidence'], index, errors);
  if (repair.surface !== 'web' && repair.surface !== 'api') errors.push(`${index}.surface must be web or api`);
  if (typeof repair.reason_code !== 'string' || !REPAIR_REASON_CODES.has(repair.reason_code)) {
    errors.push(`${index}.reason_code invalid`);
  }
  if (repair.failing_locator !== undefined && (typeof repair.failing_locator !== 'string' || repair.failing_locator.length > 300)) {
    errors.push(`${index}.failing_locator must be at most 300 characters`);
  }
  if (!Array.isArray(repair.item_ids) || repair.item_ids.length < 1 || !repair.item_ids.every((id) => typeof id === 'string' && ITEM_ID_RE.test(id))) {
    errors.push(`${index}.item_ids must be a non-empty array of check item ids`);
  }
  if (!isObj(repair.evidence)) {
    errors.push(`${index}.evidence must be an object`);
  } else {
    noUnknownKeys(repair.evidence, ['aria_snapshot_ref', 'error_context_ref', 'screenshot_ref'], `${index}.evidence`, errors);
    if (!isNonEmptyStr(repair.evidence.error_context_ref) || !repair.evidence.error_context_ref.startsWith('work/evidence/')) {
      errors.push(`${index}.evidence.error_context_ref must start with work/evidence/`);
    }
    for (const key of ['aria_snapshot_ref', 'screenshot_ref'] as const) {
      if (repair.evidence[key] !== undefined && (typeof repair.evidence[key] !== 'string' || !repair.evidence[key].startsWith('work/evidence/'))) {
        errors.push(`${index}.evidence.${key} must start with work/evidence/`);
      }
    }
  }
  if (repair.surface === 'web') {
    if (!isNonEmptyStr(repair.failing_locator)) errors.push(`${index}.failing_locator is required for web repairs`);
    if (!isObj(repair.evidence) || !isNonEmptyStr(repair.evidence.aria_snapshot_ref)) {
      errors.push(`${index}.evidence.aria_snapshot_ref is required for web repairs`);
    }
  }
  if (repair.surface === 'api' && repair.reason_code !== 'test-data-setup') {
    errors.push(`${index}.reason_code must be test-data-setup for api repairs`);
  }
  if (parent && (parent.class !== 'selector' && parent.class !== 'test')) {
    errors.push(`${index} is only allowed on selector or test findings`);
  }
  if (parent && parent.confidence !== 'settled') errors.push(`${index} requires settled confidence`);
  return errors;
}

export type TicketDraft = {
  id: string;
  kind: 'bug' | 'env-note' | 'clarification';
  title: string;
  failing_cases: string[];
  violated_sources: string[];
  expected_behavior: string;
  observed_symptom: string;
  observed_quote?: string;
  evidence_refs: string[];
  clarification_id?: string;
  ticket_key?: string;
  service_mode?: string;
  body: string;
};

export type TriageOutput = {
  findings: TriageFinding[];
  drafts: TicketDraft[];
};

const FAILURE_CLASSES = new Set<string>(['app', 'env', 'selector', 'test', 'driver', 'unknown']);
const DRAFT_KINDS = new Set<string>(['bug', 'env-note', 'clarification']);

export function validateTriageOutput(v: unknown): ValidationResult {
  const errors: string[] = [];
  if (!isObj(v)) return fail(['triage output must be an object']);
  if (!Array.isArray(v.findings)) {
    errors.push('findings must be an array');
  } else {
    const seen = new Set<string>();
    for (const [i, f] of v.findings.entries()) {
      if (!isObj(f)) {
        errors.push(`findings[${i}] must be an object`);
        continue;
      }
      if (!isNonEmptyStr(f.case_id)) errors.push(`findings[${i}].case_id is required`);
      else if (seen.has(f.case_id)) errors.push(`duplicate triage finding for case_id: ${f.case_id}`);
      else seen.add(f.case_id);
      if (typeof f.class !== 'string' || !FAILURE_CLASSES.has(f.class)) errors.push(`findings[${i}].class invalid`);
      if (f.confidence !== 'settled' && f.confidence !== 'uncertain') {
        errors.push(`findings[${i}].confidence must be settled or uncertain`);
      }
      // Structural invariant: uncertain confidence MUST map to class "unknown".
      if (f.confidence === 'uncertain' && f.class !== 'unknown') {
        errors.push(`findings[${i}] confidence is uncertain so class must be "unknown" (got "${String(f.class)}")`);
      }
      if (!isNonEmptyStrArr(f.evidence_refs)) errors.push(`findings[${i}].evidence_refs must be non-empty`);
      if (!isNonEmptyStr(f.env_check)) errors.push(`findings[${i}].env_check is required`);
      if (!isNonEmptyStr(f.reason)) errors.push(`findings[${i}].reason is required`);
      if (f.repair !== undefined) errors.push(...checkRepairRequest(f.repair, `findings[${i}].repair`, f));
    }
  }

  if (!Array.isArray(v.drafts)) {
    errors.push('drafts must be an array');
  } else {
    const ids = new Set<string>();
    for (const [i, d] of v.drafts.entries()) {
      if (!isObj(d)) {
        errors.push(`drafts[${i}] must be an object`);
        continue;
      }
      if (!isNonEmptyStr(d.id)) errors.push(`drafts[${i}].id is required`);
      else if (ids.has(d.id)) errors.push(`duplicate draft id: ${d.id}`);
      else ids.add(d.id);
      if (typeof d.kind !== 'string' || !DRAFT_KINDS.has(d.kind)) errors.push(`drafts[${i}].kind invalid`);
      if (!isNonEmptyStr(d.title)) errors.push(`drafts[${i}].title is required`);
      if (!isStrArr(d.failing_cases)) errors.push(`drafts[${i}].failing_cases must be string array`);
      if (!isStrArr(d.violated_sources)) errors.push(`drafts[${i}].violated_sources must be string array`);
      const failingCases = isStrArr(d.failing_cases) ? d.failing_cases : [];
      const violatedSources = isStrArr(d.violated_sources) ? d.violated_sources : [];
      if (!isNonEmptyStr(d.expected_behavior)) errors.push(`drafts[${i}].expected_behavior is required`);
      if (!isNonEmptyStr(d.observed_symptom)) errors.push(`drafts[${i}].observed_symptom is required`);
      if (d.observed_quote !== undefined && typeof d.observed_quote !== 'string') errors.push(`drafts[${i}].observed_quote must be a string`);
      if (!isNonEmptyStrArr(d.evidence_refs)) errors.push(`drafts[${i}].evidence_refs must be non-empty`);
      if (!isNonEmptyStr(d.body)) errors.push(`drafts[${i}].body is required`);
      if (d.kind === 'bug' && failingCases.length === 0 && !isNonEmptyStr(d.ticket_key)) {
        errors.push(`drafts[${i}] bug draft requires failing_cases or ticket_key`);
      }
      if (d.kind === 'env-note' && !isNonEmptyStr(d.service_mode)) {
        errors.push(`drafts[${i}] env-note draft requires service_mode`);
      }
      if (d.kind === 'clarification' && !isNonEmptyStr(d.clarification_id) && violatedSources.length === 0) {
        errors.push(`drafts[${i}] clarification draft requires clarification_id or violated_sources`);
      }
    }
  }
  return errors.length ? fail(errors) : ok();
}

// ------------------------------------------------------------------ Independent Auditor

export type AuditDisagreement = {
  id: string;
  severity: 'high' | 'medium' | 'low';
  category: 'source-fidelity' | 'spec-fidelity' | 'triage-consistency' | 'coverage-gap';
  target_ref: string;
  /** Text copied verbatim from the target, so a gate can find it again. */
  evidence_quote?: string;
  reason: string;
  suggested_fix: string;
};

export type AuditOutput = {
  auditor_model: string;
  verdict: 'agree' | 'flag';
  checks_performed: {
    cases_checked: number;
    specs_checked: number;
    findings_checked: number;
  };
  disagreements: AuditDisagreement[];
  summary: string;
};

const AUDIT_SEV = new Set(['high', 'medium', 'low']);
const AUDIT_CAT = new Set(['source-fidelity', 'spec-fidelity', 'triage-consistency', 'coverage-gap']);

export function validateAuditOutput(v: unknown): ValidationResult {
  const errors: string[] = [];
  if (!isObj(v)) return fail(['audit output must be an object']);
  if (!isNonEmptyStr(v.auditor_model)) errors.push('auditor_model is required');
  if (v.verdict !== 'agree' && v.verdict !== 'flag') errors.push('verdict must be agree or flag');
  if (!isObj(v.checks_performed)) {
    errors.push('checks_performed must be an object');
  } else {
    for (const k of ['cases_checked', 'specs_checked', 'findings_checked']) {
      if (typeof v.checks_performed[k] !== 'number' || v.checks_performed[k] < 0) {
        errors.push(`checks_performed.${k} must be a non-negative number`);
      }
    }
  }
  if (!Array.isArray(v.disagreements)) {
    errors.push('disagreements must be an array');
  } else {
    for (const [i, d] of v.disagreements.entries()) {
      if (!isObj(d)) {
        errors.push(`disagreements[${i}] must be an object`);
        continue;
      }
      if (!isNonEmptyStr(d.id)) errors.push(`disagreements[${i}].id is required`);
      if (typeof d.severity !== 'string' || !AUDIT_SEV.has(d.severity)) {
        errors.push(`disagreements[${i}].severity invalid (allowed: high, medium, low)`);
      }
      if (typeof d.category !== 'string' || !AUDIT_CAT.has(d.category)) {
        errors.push(`disagreements[${i}].category invalid (allowed: source-fidelity, spec-fidelity, triage-consistency, coverage-gap)`);
      }
      if (!isNonEmptyStr(d.target_ref)) errors.push(`disagreements[${i}].target_ref is required`);
      if (d.evidence_quote !== undefined && (!isNonEmptyStr(d.evidence_quote) || !d.evidence_quote.trim())) {
        errors.push(`disagreements[${i}].evidence_quote must be a non-empty string when present`);
      }
      if (!isNonEmptyStr(d.reason)) errors.push(`disagreements[${i}].reason is required`);
      if (!isNonEmptyStr(d.suggested_fix)) errors.push(`disagreements[${i}].suggested_fix is required`);
    }
    if (v.verdict === 'agree' && v.disagreements.length > 0) {
      errors.push('verdict is agree but disagreements is non-empty');
    }
    if (v.verdict === 'flag' && v.disagreements.length === 0) {
      errors.push('verdict is flag but disagreements is empty');
    }
  }
  if (!isNonEmptyStr(v.summary)) errors.push('summary is required');
  return errors.length ? fail(errors) : ok();
}

// ------------------------------------------------------------------ Repair Proposals

export type RepairEdit = {
  line_start: number;
  line_end: number;
  before: string;
  after: string;
  before_sha256?: string;
  locator_after?: string;
};

export type RepairProvenance = {
  type: 'test-defect' | 'product-change';
  watch_refs?: string[];
};

export type RepairVerification = {
  rerun: { status: 'passed' | 'failed'; run_ref: string };
  kill_guard: { bug_flag?: string | null; status: 'still-killed' | 'lost-kill' | 'not-applicable' };
  mapping: { item_set_equal: boolean; assertions_unchanged: boolean; ast_flags: string[] };
};

export type RepairProposal = {
  patch_id: string;
  case_id: string;
  spec_file: string;
  triage_ref: string;
  kind: 'locator' | 'wait' | 'navigation' | 'test-data';
  provenance: RepairProvenance;
  edits: RepairEdit[];
  item_ids_before: string[];
  item_ids_after: string[];
  rationale: string;
  verification?: RepairVerification;
  decision?: 'waiting-for-owner' | 'approved' | 'rejected-by-owner' | 'stopped-by-checks';
  rejection_reasons?: string[];
};

export type RepairProposalsOutput = {
  schema_version: 1;
  run_id: string;
  area: string;
  patches: RepairProposal[];
};

const REPAIR_KINDS = new Set(['locator', 'wait', 'navigation', 'test-data']);
const REPAIR_DECISIONS = new Set(['waiting-for-owner', 'approved', 'rejected-by-owner', 'stopped-by-checks']);
const REPAIR_PROVENANCE = new Set(['test-defect', 'product-change']);

function noUnknownKeys(value: Record<string, unknown>, allowed: string[], label: string, errors: string[]): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) errors.push(`${label} has unknown field ${key}`);
}

/**
 * `locatorMethods` are the locators the target profile's policy lets a repair
 * write (`locatorPolicy(profile).repairLocators`); without it the validator only
 * checks that `locator_after` is some supported Playwright locator call.
 */
export function validateRepairProposalsOutput(
  v: unknown,
  opts: { allowOrchestratorFields?: boolean; locatorMethods?: readonly LocatorMethod[] } = {},
): ValidationResult {
  const allowOrchestratorFields = opts.allowOrchestratorFields ?? true;
  const locatorMethods = opts.locatorMethods ?? LOCATOR_METHODS;
  const errors: string[] = [];
  if (!isObj(v)) return fail(['repair-proposals output must be an object']);
  noUnknownKeys(v, ['schema_version', 'run_id', 'area', 'patches'], 'repair-proposals', errors);
  if (v.schema_version !== 1) errors.push('schema_version must be 1');
  if (!isNonEmptyStr(v.run_id)) errors.push('run_id is required');
  if (!isNonEmptyStr(v.area)) errors.push('area is required');
  if (!Array.isArray(v.patches)) return fail([...errors, 'patches must be an array']);
  const patchIds = new Set<string>();
  const itemId = (id: unknown): id is string => typeof id === 'string' && ITEM_ID_RE.test(id);
  for (const [i, raw] of v.patches.entries()) {
    const label = `patches[${i}]`;
    if (!isObj(raw)) {
      errors.push(`${label} must be an object`);
      continue;
    }
    noUnknownKeys(
      raw,
      ['patch_id', 'case_id', 'spec_file', 'triage_ref', 'kind', 'provenance', 'edits', 'item_ids_before', 'item_ids_after', 'rationale',
        ...(allowOrchestratorFields ? ['verification', 'decision', 'rejection_reasons'] : [])],
      label,
      errors,
    );
    if (!isNonEmptyStr(raw.patch_id) || !/^fix-[a-z0-9-]+$/.test(raw.patch_id)) errors.push(`${label}.patch_id is invalid`);
    else if (patchIds.has(raw.patch_id)) errors.push(`duplicate patch_id: ${raw.patch_id}`);
    else patchIds.add(raw.patch_id);
    if (!isNonEmptyStr(raw.case_id) || !/^[a-z][a-z0-9-]*-\d{3}$/.test(raw.case_id)) errors.push(`${label}.case_id is invalid`);
    if (!isNonEmptyStr(raw.spec_file) || !/^e2e\/web\/[a-z0-9-]+\.spec\.ts$/.test(raw.spec_file)) errors.push(`${label}.spec_file is invalid`);
    if (!isNonEmptyStr(raw.triage_ref)) errors.push(`${label}.triage_ref is required`);
    if (typeof raw.kind !== 'string' || !REPAIR_KINDS.has(raw.kind)) errors.push(`${label}.kind invalid`);
    if (!isObj(raw.provenance)) {
      errors.push(`${label}.provenance must be an object`);
    } else {
      noUnknownKeys(raw.provenance, ['type', 'watch_refs'], `${label}.provenance`, errors);
      if (typeof raw.provenance.type !== 'string' || !REPAIR_PROVENANCE.has(raw.provenance.type)) errors.push(`${label}.provenance.type invalid`);
      if (raw.provenance.watch_refs !== undefined && !isStrArr(raw.provenance.watch_refs)) errors.push(`${label}.provenance.watch_refs must be a string array`);
      if (raw.provenance.type === 'product-change' && (!Array.isArray(raw.provenance.watch_refs) || raw.provenance.watch_refs.length === 0)) {
        errors.push(`${label}.product-change provenance requires watch_refs`);
      }
    }
    if (!Array.isArray(raw.edits) || raw.edits.length < 1 || raw.edits.length > 5) {
      errors.push(`${label}.edits must contain 1 to 5 edits`);
    } else {
      for (const [j, edit] of raw.edits.entries()) {
        const el = `${label}.edits[${j}]`;
        if (!isObj(edit)) {
          errors.push(`${el} must be an object`);
          continue;
        }
        noUnknownKeys(edit, ['line_start', 'line_end', 'before', 'after', 'before_sha256', 'locator_after'], el, errors);
        if (!Number.isInteger(edit.line_start) || Number(edit.line_start) < 1) errors.push(`${el}.line_start must be >= 1`);
        if (!Number.isInteger(edit.line_end) || Number(edit.line_end) < 1) errors.push(`${el}.line_end must be >= 1`);
        if (!isStr(edit.before) || !isStr(edit.after)) errors.push(`${el}.before and after must be strings`);
        if (edit.before_sha256 !== undefined && (!isStr(edit.before_sha256) || !/^[a-f0-9]{64}$/.test(edit.before_sha256))) errors.push(`${el}.before_sha256 is invalid`);
        if (edit.locator_after !== undefined && (!isStr(edit.locator_after) || !startsWithLocatorCall(edit.locator_after, locatorMethods))) errors.push(`${el}.locator_after is invalid`);
      }
    }
    for (const key of ['item_ids_before', 'item_ids_after'] as const) {
      if (!Array.isArray(raw[key]) || !raw[key].every(itemId)) errors.push(`${label}.${key} must be an array of item ids`);
    }
    if (!isStr(raw.rationale) || raw.rationale.length > 600) errors.push(`${label}.rationale must be at most 600 characters`);
    if (!allowOrchestratorFields && ('verification' in raw || 'decision' in raw || 'rejection_reasons' in raw || (Array.isArray(raw.edits) && raw.edits.some((e) => isObj(e) && 'before_sha256' in e)))) {
      errors.push(`${label}: orchestrator fields are not allowed in model output`);
    }
    if (allowOrchestratorFields) {
      if (raw.decision !== undefined && (typeof raw.decision !== 'string' || !REPAIR_DECISIONS.has(raw.decision))) errors.push(`${label}.decision invalid`);
      if (raw.rejection_reasons !== undefined && !isStrArr(raw.rejection_reasons)) errors.push(`${label}.rejection_reasons must be a string array`);
      if (raw.verification !== undefined) {
        if (!isObj(raw.verification)) {
          errors.push(`${label}.verification must be an object`);
        } else {
          noUnknownKeys(raw.verification, ['rerun', 'kill_guard', 'mapping'], `${label}.verification`, errors);
          if (!isObj(raw.verification.rerun) || raw.verification.rerun.status !== 'passed' && raw.verification.rerun.status !== 'failed' || !isNonEmptyStr(raw.verification.rerun?.run_ref)) {
            errors.push(`${label}.verification.rerun is invalid`);
          }
          if (!isObj(raw.verification.kill_guard) || !['still-killed', 'lost-kill', 'not-applicable'].includes(String(raw.verification.kill_guard.status))) {
            errors.push(`${label}.verification.kill_guard is invalid`);
          }
          if (!isObj(raw.verification.mapping) ||
              typeof raw.verification.mapping.item_set_equal !== 'boolean' ||
              typeof raw.verification.mapping.assertions_unchanged !== 'boolean' ||
              !isStrArr(raw.verification.mapping.ast_flags)) {
            errors.push(`${label}.verification.mapping is invalid`);
          }
        }
      }
    }
  }
  return errors.length ? fail(errors) : ok();
}

// ------------------------------------------------------------------ Decision Inbox

/** `superseded`: a pending findings item a later execution no longer raised (set by the orchestrator only). */
export type DecisionStatus = 'pending' | 'approved' | 'rejected' | 'edited' | 'superseded';
export type DecisionKind = 'strategy' | 'bug' | 'env-note' | 'clarification' | 'testid-request' | 'audit-flag' | 'repair-proposal';

export type DecisionItem = {
  id: string;
  stage: 'strategy' | 'findings';
  kind: DecisionKind;
  title: string;
  status: DecisionStatus;
  decided_by: string | null;
  decided_at: string | null;
  rationale: string | null;
  payload: unknown;
  proposed_payload_hash?: string;
};

export type DecisionInbox = {
  version: 2;
  items: DecisionItem[];
};

const DECISION_STATUSES = new Set<string>(['pending', 'approved', 'rejected', 'edited', 'superseded']);
const DECISION_KINDS = new Set<string>(['strategy', 'bug', 'env-note', 'clarification', 'testid-request', 'audit-flag', 'repair-proposal']);

export function validateDecisionInbox(v: unknown): ValidationResult {
  const errors: string[] = [];
  if (!isObj(v)) return fail(['decisions inbox must be an object']);
  if (v.version !== 2) errors.push('version must be 2');
  if (!Array.isArray(v.items)) return fail([...errors, 'items must be an array']);
  const ids = new Set<string>();
  for (const [i, it] of v.items.entries()) {
    if (!isObj(it)) {
      errors.push(`items[${i}] must be an object`);
      continue;
    }
    if (!isNonEmptyStr(it.id)) errors.push(`items[${i}].id is required`);
    else if (ids.has(it.id)) errors.push(`duplicate decision id: ${it.id}`);
    else ids.add(it.id);
    if (it.stage !== 'strategy' && it.stage !== 'findings') errors.push(`items[${i}].stage invalid`);
    if (typeof it.kind !== 'string' || !DECISION_KINDS.has(it.kind)) errors.push(`items[${i}].kind invalid`);
    if (!isNonEmptyStr(it.title)) errors.push(`items[${i}].title is required`);
    if (typeof it.status !== 'string' || !DECISION_STATUSES.has(it.status)) errors.push(`items[${i}].status invalid`);
    if (it.status === 'superseded' && it.stage !== 'findings') errors.push(`items[${i}] only a findings item can be superseded`);
    if (it.status !== 'pending' && !isNonEmptyStr(it.decided_by)) {
      errors.push(`items[${i}] non-pending decision requires decided_by`);
    }
  }
  return errors.length ? fail(errors) : ok();
}

// ------------------------------------------------------------------ Schema Registry

export type SchemaName =
  | 'watch'
  | 'strategy'
  | 'area-cases'
  | 'testability'
  | 'automation-area'
  | 'triage'
  | 'repair-proposals'
  | 'audit'
  | 'decisions';

/**
 * Validate one role output by its schema name. `locatorMethods` reaches only
 * `repair-proposals`: the locator calls the target profile lets a repair write
 * (`locatorPolicy(profile).repairLocators`). Without it every supported
 * Playwright locator call passes, and the repair checks apply the policy later.
 */
export function validateBySchema(schema: SchemaName, value: unknown, opts: { locatorMethods?: readonly LocatorMethod[] } = {}): ValidationResult {
  switch (schema) {
    case 'watch':
      return validateWatchOutput(value);
    case 'strategy':
      return validateStrategyOutput(value);
    case 'area-cases':
      return validateAreaCasesOutput(value);
    case 'testability':
      return validateTestabilityOutput(value);
    case 'automation-area':
      return validateAutomationAreaOutput(value);
    case 'triage':
      return validateTriageOutput(value);
    case 'repair-proposals':
      return validateRepairProposalsOutput(value, opts);
    case 'audit':
      return validateAuditOutput(value);
    case 'decisions':
      return validateDecisionInbox(value);
  }
}
