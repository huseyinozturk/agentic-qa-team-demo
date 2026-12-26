// Schema v3 side of the case-suggestion flow (v2/case-suggestions.ts).
//
// A Schema v3 case means nothing without its context: the typed rule design,
// the statement parts a rule answers for and the question an open rule asks
// the owner. A v3 suggestion therefore carries that context, and it is checked
// the way it will be promoted: merged into the area's current cases file and
// run through the full Analyst gate with every design obligation. What the
// gate accepts is what `decide-suggestion` can write.
import { isDeepStrictEqual } from 'node:util';
import type { TargetProfile } from './profile.ts';
import {
  type AreaCasesOutput,
  type AtomicRule,
  type BlockedOnlyAcknowledgement,
  type Clarification,
  type ClosureOption,
  type StatementDecomposition,
  type StatementPart,
  type TestCase,
} from './schemas.ts';
import { DEFERRED_PART_REASON, isDeferredPart } from './schemas-v3.ts';
import type { StatementEntry } from './orchestrator/workspace.ts';
import { checkAreaCasesGate } from './orchestrator/gates.ts';
import { locatorPolicy, policyAllowsTestId } from './orchestrator/locator-policy.ts';
import { analystGapLines, analystShapeLine, analystUiElementLines } from './prompts.ts';

/** What a v3 suggestion needs beside its case and rules to be promoted later. */
export type SuggestionV3Context = {
  schema_version: 3;
  statement_parts: StatementDecomposition[];
  clarifications: Clarification[];
};

export const SUGGESTION_V3_CONTEXT_KEYS = ['schema_version', 'statement_parts', 'clarifications'] as const;

/** Schema v3 applies when the profile enforces test design or the area file already uses it. */
export function suggestionNeedsV3(profile: TargetProfile | null | undefined, existing: AreaCasesOutput | null | undefined): boolean {
  return profile?.test_design.enforce === true || existing?.schema_version === 3;
}

/** The v3 output that holds exactly one suggestion, for the schema check. */
export function standaloneV3Output(area: string, testCase: unknown, rules: unknown, context: SuggestionV3Context): Record<string, unknown> {
  return {
    schema_version: 3,
    area,
    statement_parts: context.statement_parts,
    rules,
    cases: [testCase],
    clarifications: context.clarifications,
  };
}

function askedClarification(rule: AtomicRule): string | undefined {
  return (rule.design as ClosureOption | undefined)?.clarification_id;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** The question a rule refers to, when the clarifications at hand hold it. */
export function ruleQuestion(rule: AtomicRule, clarifications: readonly Clarification[]): Clarification | undefined {
  const asked = askedClarification(rule);
  return asked === undefined ? undefined : clarifications.find((entry) => entry.id === asked);
}

/** A question that belongs to a rule the area or one of its open suggestions already has. */
export type RuleQuestion = { rule_id: string; question: Clarification };

/**
 * Every rule of an area and of its open suggestions, the area's first, with
 * the question each one asks. A new suggestion must not redefine any of them.
 */
export function knownAreaRules(
  existing: AreaCasesOutput | null,
  suggestions: ReadonlyArray<{ rules: AtomicRule[]; v3_context?: SuggestionV3Context }>,
): { rules: AtomicRule[]; questions: RuleQuestion[] } {
  const rules = new Map<string, AtomicRule>();
  const questions: RuleQuestion[] = [];
  const add = (rule: AtomicRule, clarifications: readonly Clarification[]): void => {
    if (rules.has(rule.rule_id)) return;
    rules.set(rule.rule_id, rule);
    const question = ruleQuestion(rule, clarifications);
    if (question) questions.push({ rule_id: rule.rule_id, question });
  };
  for (const rule of existing?.rules ?? []) add(rule, existing?.clarifications ?? []);
  for (const item of suggestions) for (const rule of item.rules) add(rule, item.v3_context?.clarifications ?? []);
  const byId = (a: { rule_id: string }, b: { rule_id: string }): number => a.rule_id.localeCompare(b.rule_id);
  return { rules: [...rules.values()].sort(byId), questions: questions.sort(byId) };
}

/** Why a rule had no ready case is a note on its coverage, not part of what a rule or a question says. */
export function withoutAcknowledgement<T extends BlockedOnlyAcknowledgement>(entry: T): T {
  const copy = cloneJson(entry);
  delete copy.blocked_only_acknowledged;
  delete copy.blocked_only_reason;
  delete copy.unblock_attempted;
  return copy;
}

/**
 * The same rule, whatever id its owner question has: an area renumbers a
 * question whose id is taken, and the rule still says the same. A rule that
 * asks and one that does not are different, and so are two that ask different
 * questions when both questions are at hand.
 */
export function sameRuleDefinition(a: AtomicRule, b: AtomicRule, questionA?: Clarification, questionB?: Clarification): boolean {
  if (questionA && questionB && !sameQuestion({ ...questionA, id: questionB.id }, questionB)) return false;
  const comparable = (rule: AtomicRule): AtomicRule => {
    const copy = withoutAcknowledgement(rule);
    if (askedClarification(copy) !== undefined) (copy.design as ClosureOption).clarification_id = 'asked';
    return copy;
  };
  return isDeepStrictEqual(comparable(a), comparable(b));
}

/**
 * The context one case needs: the statements its rules cite, in `source` or
 * `design.sources`, and the gap questions they refer to. Rule and case ids of
 * sibling suggestions are left out, because each suggestion is decided on its
 * own; a part that only a sibling's rule answers is kept as a deferred part, so
 * the statement still reads whole and the sibling can take the part up later.
 */
export function sliceSuggestionContext(
  source: { statement_parts?: StatementDecomposition[]; clarifications: Clarification[] },
  caseId: string,
  rules: AtomicRule[],
  existing: AreaCasesOutput | null,
): SuggestionV3Context {
  const cited = new Set(rules.flatMap((rule) => [rule.source, ...((rule.design as ClosureOption | undefined)?.sources ?? [])]));
  const known = new Set([...rules.map((rule) => rule.rule_id), ...(existing?.rules ?? []).map((rule) => rule.rule_id)]);
  const statementParts = (source.statement_parts ?? [])
    .filter((decomposition) => cited.has(decomposition.statement_id))
    .map((decomposition) => ({
      ...cloneJson(decomposition),
      parts: decomposition.parts.map((part): StatementPart => {
        if (part.kind !== 'testable') return cloneJson(part);
        const ruleIds = (part.rule_ids ?? []).filter((id) => known.has(id));
        return ruleIds.length > 0
          ? { ...cloneJson(part), rule_ids: ruleIds }
          : { part_id: part.part_id, text: part.text, kind: 'informational', reason: DEFERRED_PART_REASON };
      }),
    }));
  const asked = new Set([
    ...rules.map(askedClarification),
    ...statementParts.flatMap((decomposition) => decomposition.parts.map((part) => part.clarification_id)),
  ]);
  const knownCases = new Set([caseId, ...(existing?.cases ?? []).map((entry) => entry.id)]);
  return {
    schema_version: 3,
    statement_parts: statementParts,
    clarifications: source.clarifications
      .filter((entry) => asked.has(entry.id))
      .map((entry) => withBlockedCases(entry, (entry.blocks_cases ?? []).filter((id) => knownCases.has(id)))),
  };
}

function withBlockedCases(question: Clarification, caseIds: string[]): Clarification {
  const { blocks_cases: _dropped, ...rest } = cloneJson(question);
  return caseIds.length === 0 ? rest : { ...rest, blocks_cases: [...new Set(caseIds)] };
}

/** An edit may give the case a new id; the questions that block it follow. */
export function renameCaseInContext(context: SuggestionV3Context, from: string, to: string): SuggestionV3Context {
  if (from === to) return context;
  return {
    ...context,
    clarifications: context.clarifications.map((entry) =>
      withBlockedCases(entry, (entry.blocks_cases ?? []).map((id) => (id === from ? to : id))),
    ),
  };
}

const sameText = (a: string, b: string): boolean => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();

/** The same split of a statement; a deferred part is a testable one whose rule is not here yet. */
function sameDecomposition(a: StatementDecomposition, b: StatementDecomposition): boolean {
  const kindOf = (part: StatementPart): string => (isDeferredPart(part) ? 'testable' : part.kind);
  return (
    a.parts.length === b.parts.length &&
    a.parts.every((part, index) => kindOf(part) === kindOf(b.parts[index]) && sameText(part.text, b.parts[index].text))
  );
}

/** Statements with a part that waits for another suggestion. */
export function deferredStatementIds(parts: readonly StatementDecomposition[] | undefined): Set<string> {
  return new Set((parts ?? []).filter((entry) => entry.parts.some(isDeferredPart)).map((entry) => entry.statement_id));
}

/** `blocks_cases` may differ: it names cases, not the question. */
function sameQuestion(a: Clarification, b: Clarification): boolean {
  return isDeepStrictEqual({ ...withoutAcknowledgement(a), blocks_cases: null }, { ...withoutAcknowledgement(b), blocks_cases: null });
}

export type SuggestionV3Parts = {
  area: string;
  testCase: TestCase;
  rules: AtomicRule[];
  context: SuggestionV3Context;
};

/**
 * Add one suggestion to a v3 area. Rules and statements the area already has
 * must match; new part ids and question ids that are taken get a free one.
 */
export function mergeSuggestionV3(
  existing: AreaCasesOutput | null,
  suggestion: SuggestionV3Parts,
): { merged: AreaCasesOutput; errors: string[] } {
  const errors: string[] = [];
  const merged: AreaCasesOutput = existing
    ? cloneJson(existing)
    : { schema_version: 3, area: suggestion.area, statement_parts: [], rules: [], cases: [], clarifications: [] };
  if (merged.schema_version !== 3) {
    errors.push(
      `work/cases/${suggestion.area}.json has schema_version ${merged.schema_version ?? 1}, but this suggestion needs schema_version 3; run the analyst for area ${suggestion.area} again first`,
    );
    return { merged, errors };
  }
  const statementParts = (merged.statement_parts ??= []);

  const newRules: AtomicRule[] = [];
  const sharedRules: AtomicRule[] = [];
  for (const rule of suggestion.rules) {
    const prior = merged.rules.find((entry) => entry.rule_id === rule.rule_id);
    if (!prior) newRules.push(cloneJson(rule));
    else if (
      sameRuleDefinition(prior, rule, ruleQuestion(prior, merged.clarifications), ruleQuestion(rule, suggestion.context.clarifications))
    ) {
      sharedRules.push(rule);
    } else {
      errors.push(`rule_id ${rule.rule_id} already exists in work/cases/${suggestion.area}.json with a different definition`);
    }
  }

  // Questions keep their id unless the area already asks another one under it.
  const renamed = new Map<string, string>();
  const takeQuestion = (id: string): string => {
    const done = renamed.get(id);
    if (done !== undefined) return done;
    const question = suggestion.context.clarifications.find((entry) => entry.id === id);
    if (!question) {
      errors.push(`clarification ${id} is referenced but not part of the suggestion`);
      return id;
    }
    const same = merged.clarifications.find((entry) => sameQuestion({ ...entry, id }, question));
    let next = id;
    if (same) {
      next = same.id;
      // The question holds back this case too.
      const blocked = [...new Set([...(same.blocks_cases ?? []), ...(question.blocks_cases ?? [])])];
      if (blocked.length > 0) same.blocks_cases = blocked;
    } else {
      if (merged.clarifications.some((entry) => entry.id === id)) {
        const taken = new Set([...merged.clarifications, ...suggestion.context.clarifications].map((entry) => entry.id));
        for (let number = 1; taken.has(next); number += 1) next = `C${number}`;
      }
      merged.clarifications.push({ ...cloneJson(question), id: next });
    }
    renamed.set(id, next);
    return next;
  };
  for (const rule of newRules) {
    const asked = askedClarification(rule);
    if (asked !== undefined) (rule.design as ClosureOption).clarification_id = takeQuestion(asked);
  }
  // The area asks this question already; it may hold back the new case too.
  for (const rule of sharedRules) if (ruleQuestion(rule, suggestion.context.clarifications)) takeQuestion(askedClarification(rule)!);
  merged.rules.push(...newRules);

  const partIds = new Set(statementParts.flatMap((decomposition) => decomposition.parts.map((part) => part.part_id)));
  const freePartId = (id: string): string => {
    let candidate = id;
    for (let suffix = 2; partIds.has(candidate); suffix += 1) candidate = `${id}-${suffix}`;
    partIds.add(candidate);
    return candidate;
  };
  for (const decomposition of suggestion.context.statement_parts) {
    const prior = statementParts.find((entry) => entry.statement_id === decomposition.statement_id);
    if (!prior) {
      statementParts.push({
        statement_id: decomposition.statement_id,
        parts: decomposition.parts.map((part): StatementPart => ({
          ...cloneJson(part),
          part_id: freePartId(part.part_id),
          ...(part.clarification_id === undefined ? {} : { clarification_id: takeQuestion(part.clarification_id) }),
        })),
      });
      continue;
    }
    if (!sameDecomposition(prior, decomposition)) {
      errors.push(`statement ${decomposition.statement_id} is split differently in work/cases/${suggestion.area}.json; copy its existing parts`);
      continue;
    }
    for (const [index, part] of decomposition.parts.entries()) {
      if (part.kind !== 'testable') continue;
      const target = prior.parts[index];
      if (isDeferredPart(target)) {
        // The suggestion brings the rule this part waited for.
        prior.parts[index] = { ...cloneJson(part), part_id: target.part_id };
        continue;
      }
      target.rule_ids = [...new Set([...(target.rule_ids ?? []), ...(part.rule_ids ?? [])])];
    }
  }
  for (const rule of newRules) {
    const answered = statementParts.some(
      (decomposition) =>
        decomposition.statement_id === rule.source &&
        decomposition.parts.some((part) => part.kind === 'testable' && (part.rule_ids ?? []).includes(rule.rule_id)),
    );
    if (!answered) errors.push(`rule ${rule.rule_id} is not listed in a testable part of statement ${rule.source} in statement_parts[]`);
  }

  merged.cases.push(cloneJson(suggestion.testCase));
  return { merged, errors };
}

export type SuggestionV3GateInputs = {
  existing: AreaCasesOutput | null;
  inventory: StatementEntry[];
  ticketKeys: Set<string>;
  profile: TargetProfile | undefined;
};

function v3GateErrors(out: AreaCasesOutput, inputs: SuggestionV3GateInputs): string[] {
  return checkAreaCasesGate(out, [], inputs.inventory, inputs.ticketKeys, {
    minSchemaVersion: 3,
    // Promotion itself leaves parts deferred; only a model's own output may not.
    deferredStatements: deferredStatementIds(out.statement_parts),
    ...(inputs.profile === undefined ? {} : { profile: inputs.profile }),
  }).errors;
}

/**
 * Why no suggestion can be added to this area at all: its cases file has an
 * older schema or no longer passes the enforced gate itself. Checked before a
 * model runs, so no attempt is spent on an area that must be redone first.
 */
export function v3AreaProblems(area: string, inputs: SuggestionV3GateInputs): string[] {
  if (inputs.existing === null) return [];
  const redo = `run the analyst for area ${area} again before suggesting or promoting cases`;
  if (inputs.existing.schema_version !== 3) {
    return [`work/cases/${area}.json has schema_version ${inputs.existing.schema_version ?? 1}, but these suggestions need schema_version 3; ${redo}`];
  }
  if (inputs.profile?.test_design.enforce !== true) return [];
  const errors = v3GateErrors(inputs.existing, inputs);
  return errors.length === 0 ? [] : [`work/cases/${area}.json does not pass the current Schema v3 gate; ${redo}: ${errors.slice(0, 5).join('; ')}`];
}

/** Test ids a suggestion names although the profile declares none of them. */
function locatorProblems(testCase: TestCase, profile: TargetProfile | undefined): string[] {
  const policy = locatorPolicy(profile);
  if (!policy.semanticFirst) return [];
  const problems: string[] = [];
  for (const [index, step] of testCase.steps.entries()) {
    for (const id of step.ui_testids ?? []) {
      if (policyAllowsTestId(policy, id)) continue;
      problems.push(`step ${index + 1} names test id "${id}", which the target profile does not declare; name the element in ui_targets`);
    }
  }
  return problems;
}

/**
 * Check one suggestion exactly as it would be promoted. Problems the area file
 * already had on its own are not the suggestion's.
 */
export function checkSuggestionV3(
  suggestion: SuggestionV3Parts,
  inputs: SuggestionV3GateInputs,
): { merged: AreaCasesOutput; errors: string[] } {
  const { merged, errors } = mergeSuggestionV3(inputs.existing, suggestion);
  errors.push(...locatorProblems(suggestion.testCase, inputs.profile));
  if (errors.length > 0) return { merged, errors };
  const before = new Set(inputs.existing ? v3GateErrors(inputs.existing, inputs) : []);
  return { merged, errors: v3GateErrors(merged, inputs).filter((error) => !before.has(error)) };
}

/** The profile without the design obligations, for the checks a partial output can meet. */
export function withoutDesignEnforcement(profile: TargetProfile | undefined): TargetProfile | undefined {
  return profile && { ...profile, test_design: { ...profile.test_design, enforce: false } };
}

/** Prompt lines that replace the v2 schema instructions in v3 mode. */
export function suggestionV3TaskLines(
  area: string,
  profile: TargetProfile,
  existing: AreaCasesOutput | null,
  openQuestions: Clarification[],
): string[] {
  const enforced: TargetProfile = { ...profile, test_design: { ...profile.test_design, enforce: true } };
  return [
    '2. Return strict AreaCasesOutput JSON with schema_version: 3. Rules are anchored as "<statement id>-R1", "<statement id>-R2", ...; statement_parts[] decomposes every statement your rules cite, with its exact text preserved in order, and lists each rule in a testable part.',
    `   - Each case is reviewed and promoted on its own into work/cases/${area}.json and must pass every design check there. Prefer rules this area already covers. A case that brings a new rule covers every computed point of that rule itself, with one step per point. The rules of one statement may be split over several cases: list every rule in its testable part, and each case is stored with its own rules while the other parts wait for theirs.`,
    ...analystUiElementLines(locatorPolicy(enforced)),
    ...analystGapLines(enforced),
    ...(existing && existing.statement_parts && existing.statement_parts.length > 0
      ? [
          '',
          `Statement parts already in this area (copy the parts of a statement exactly and add your rule_id to the testable part it belongs to; a part with the reason "${DEFERRED_PART_REASON}" becomes testable when your rule answers it):`,
          JSON.stringify(existing.statement_parts),
        ]
      : []),
    ...(existing && existing.clarifications.length > 0
      ? ['Questions already asked in this area (reuse the same entry; give a new question an unused id):', JSON.stringify(existing.clarifications)]
      : []),
    ...(openQuestions.length > 0
      ? [
          "Questions asked by open suggestions of this area (when you reuse such a rule, ask the same question; if its id is already used above, give it a free one and use that id in the rule's design.clarification_id):",
          JSON.stringify(openQuestions),
        ]
      : []),
    'Required JSON shape:',
    analystShapeLine(enforced),
  ];
}
