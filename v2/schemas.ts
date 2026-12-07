// Strict runtime schemas and validators for all v2 structured handoffs.
// Agents produce schema-validated JSON; human-readable Markdown and v1 bundles
// are generated deterministically from these contracts.

export type ValidationResult = { ok: boolean; errors: string[] };

const ok = (): ValidationResult => ({ ok: true, errors: [] });
const fail = (errors: string[]): ValidationResult => ({ ok: false, errors });

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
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

export type AtomicRule = {
  rule_id: string;
  source: string;
  condition: string;
  expected: string;
  values_or_states?: string[];
};

export type StatementPartKind = 'testable' | 'informational' | 'needs_clarification';

export type StatementPart = {
  part_id: string;
  text: string;
  kind: StatementPartKind;
  rule_ids?: string[];
  reason?: string;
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
  source: string;
  expected_kind?: ExpectedKind;
  expected_value?: string | number | boolean;
  derived_from?: string;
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
  route?: string;
};

export type TestCase = {
  id: string;
  title: string;
  type: TestType;
  suite: 'smoke' | 'regression';
  group: string;
  tickets: string[];
  status: 'ready' | 'blocked';
  blocked_reason?: string;
  covers_rules: string[];
  special_setup?: string | null;
  can_fail_rationale: string;
  steps: CaseStep[];
};

export type Clarification = {
  id: string;
  title: string;
  kind: 'conflict' | 'gap';
  sources?: string[];
  resolution?: string;
  gap?: string;
  blocks_cases?: string[];
};

export type AreaCasesOutput = {
  schema_version?: 1 | 2;
  area: string;
  statement_parts?: StatementDecomposition[];
  rules: AtomicRule[];
  cases: TestCase[];
  clarifications: Clarification[];
};

export function validateAreaCasesOutput(v: unknown): ValidationResult {
  const errors: string[] = [];
  if (!isObj(v)) return fail(['area-cases output must be an object']);
  const isV2 = v.schema_version === 2;
  if (v.schema_version !== undefined && v.schema_version !== 1 && v.schema_version !== 2) {
    errors.push('schema_version must be 1 or 2');
  }
  if (!isNonEmptyStr(v.area) || !/^[a-z0-9][a-z0-9-]*$/.test(v.area)) {
    errors.push('area must be lowercase kebab-case');
  }

  const ruleIds = new Set<string>();
  if (!Array.isArray(v.rules) || (!isV2 && v.rules.length === 0)) {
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
      if (isV2 && isNonEmptyStr(r.source) && isNonEmptyStr(r.rule_id)) {
        const anchored = /^(.+)-R([1-9]\d*)$/.exec(r.rule_id);
        if (!anchored || anchored[1] !== r.source) {
          errors.push(`rules[${i}].rule_id must be anchored to source ${r.source}`);
        }
      }
    }
  }

  if (!Array.isArray(v.cases) || v.cases.length === 0) {
    // v2 allows an empty cases[] only when no rule exists (every part is informational or a gap).
    const emptyCasesAllowed = isV2 && Array.isArray(v.cases) && Array.isArray(v.rules) && v.rules.length === 0;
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
          if (Array.isArray(v.rules) && (ruleIds.size > 0 || isV2) && !ruleIds.has(rid)) {
            errors.push(`cases[${i}].covers_rules references unknown rule_id: ${rid}`);
          }
        }
      }
      if (!isNonEmptyStr(c.can_fail_rationale)) {
        errors.push(`cases[${i}].can_fail_rationale is required`);
      }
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
              if (!isNonEmptyStr(it.source)) {
                errors.push(`cases[${i}].steps[${j}].items[${k}].source is required`);
              }
              const validatesExpectedValue =
                isV2 &&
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
                  if (!isNonEmptyStr(it.derived_from)) {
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
      } else if (isV2 && clarificationIds.has(cl.id)) {
        errors.push(`duplicate clarification id: ${cl.id}`);
      } else {
        clarificationIds.add(cl.id);
      }
      if (!isNonEmptyStr(cl.title)) errors.push(`clarifications[${i}].title is required`);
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

  if (isV2) {
    const statementPartIds = new Set<string>();
    const statementIds = new Set<string>();
    let hasTestablePart = false;
    if (!Array.isArray(v.statement_parts) || v.statement_parts.length === 0) {
      errors.push('statement_parts must be a non-empty array for schema_version 2');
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
      errors.push('schema_version 2 outputs with testable parts require non-empty rules');
    }
  }

  return errors.length ? fail(errors) : ok();
}

// ------------------------------------------------------------------ Testability Judge

export type TestabilityDecision = {
  test_id: string;
  screen: string;
  route: string;
  blocks_cases: string[];
  verdict: 'testid-request' | 'missing-feature-bug';
  page_text_evidence: string;
  ticket_key?: string;
  reason: string;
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
    if (d.verdict !== 'testid-request' && d.verdict !== 'missing-feature-bug') {
      errors.push(`decisions[${i}].verdict invalid`);
    }
    if (!isNonEmptyStr(d.page_text_evidence)) {
      errors.push(`decisions[${i}].page_text_evidence is required`);
    }
    if (!isNonEmptyStr(d.reason)) errors.push(`decisions[${i}].reason is required`);
  }
  return errors.length ? fail(errors) : ok();
}

// ------------------------------------------------------------------ Automation Area

export type AutomationSpecEntry = {
  case_id: string;
  spec_path: string | null;
  state: 'verified' | 'failed' | 'not-in-app' | 'not-automated';
  run_id?: string | null;
  evidence: string;
  missing_need?: string;
  checked_rules: string[];
};

export type AutomationAreaOutput = {
  kind: 'api' | 'web';
  area: string;
  specs: AutomationSpecEntry[];
};

const AUTO_STATES = new Set(['verified', 'failed', 'not-in-app', 'not-automated']);

export function validateAutomationAreaOutput(v: unknown): ValidationResult {
  const errors: string[] = [];
  if (!isObj(v)) return fail(['automation-area output must be an object']);
  if (v.kind !== 'api' && v.kind !== 'web') errors.push('kind must be api or web');
  if (!isNonEmptyStr(v.area)) errors.push('area is required');
  if (!Array.isArray(v.specs)) return fail([...errors, 'specs must be an array']);
  const seen = new Set<string>();
  for (const [i, s] of v.specs.entries()) {
    if (!isObj(s)) {
      errors.push(`specs[${i}] must be an object`);
      continue;
    }
    if (!isNonEmptyStr(s.case_id)) errors.push(`specs[${i}].case_id is required`);
    else if (seen.has(s.case_id)) errors.push(`duplicate spec entry for case_id: ${s.case_id}`);
    else seen.add(s.case_id);
    if (typeof s.state !== 'string' || !AUTO_STATES.has(s.state)) errors.push(`specs[${i}].state invalid`);
    if ((s.state === 'verified' || s.state === 'failed') && !isNonEmptyStr(s.spec_path)) {
      errors.push(`specs[${i}] state=${s.state} requires spec_path`);
    }
    if ((s.state === 'not-automated' || s.state === 'not-in-app') && !isNonEmptyStr(s.missing_need)) {
      errors.push(`specs[${i}] state=${s.state} requires missing_need`);
    }
    if (!isNonEmptyStr(s.evidence)) errors.push(`specs[${i}].evidence is required`);
    if (!isStrArr(s.checked_rules)) errors.push(`specs[${i}].checked_rules must be string array`);
  }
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
};

export type TicketDraft = {
  id: string;
  kind: 'bug' | 'env-note' | 'clarification';
  title: string;
  failing_cases: string[];
  violated_sources: string[];
  expected_behavior: string;
  observed_symptom: string;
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

// ------------------------------------------------------------------ Decision Inbox

export type DecisionStatus = 'pending' | 'approved' | 'rejected' | 'edited';
export type DecisionKind = 'strategy' | 'bug' | 'env-note' | 'clarification' | 'testid-request' | 'audit-flag';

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
};

export type DecisionInbox = {
  version: 2;
  items: DecisionItem[];
};

const DECISION_STATUSES = new Set<string>(['pending', 'approved', 'rejected', 'edited']);
const DECISION_KINDS = new Set<string>(['strategy', 'bug', 'env-note', 'clarification', 'testid-request', 'audit-flag']);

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
  | 'audit'
  | 'decisions';

export function validateBySchema(schema: SchemaName, value: unknown): ValidationResult {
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
    case 'audit':
      return validateAuditOutput(value);
    case 'decisions':
      return validateDecisionInbox(value);
  }
}
