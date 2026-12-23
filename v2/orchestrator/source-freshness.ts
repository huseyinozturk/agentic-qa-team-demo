// Source freshness (real, Phase 1c of docs/adr/startup-onboarding-roadmap.md).
//
// A statement carries the status of its document: `current`, `stale` or
// `unknown`; without one it counts as `current`, so every inventory written
// before this field existed keeps its meaning. An outdated document may still
// raise a question to the owner, but a rule, a check step or an expectation
// that rests on stale statements alone is refused: it would test yesterday's
// product. One current source (a current document, a ticket or an owner answer)
// next to the stale one is enough. An `unknown` source is allowed too, with a
// warning, because nobody has confirmed it: a new project can start with it, but
// a case that rests on such sources alone was only observed, never verified.
//
// Only requirement sources are counted. `Clarification C<n>`, `fixture:` and
// `profile:actors.` citations say nothing about the product's behavior, and
// neither does a statement whose parts the area itself reads as informational.
// None of them can make a stale expectation look supported.
import { getItemSources, type AreaCasesOutput, type AtomicRule, type TestCase } from '../schemas.ts';
import { isDeferredPart } from '../schemas-v3.ts';
import { isSourceFreshness, type SourceFreshness } from '../profile.ts';
import { namesDiscovery } from '../discovery/ids.ts';
import { OWNER_ANSWERS_FILE, OWNER_ANSWER_PREFIX, isOwnerAnswerStatementId } from '../owner-answers.ts';
import type { StatementEntry } from './workspace.ts';

export type FreshnessLookup = (source: string) => SourceFreshness | null;

/** An inventory entry that says it comes from a discovery and is no owner answer: only an edit by hand can write one. */
export function isUnconfirmedDiscovery(statement: StatementEntry): boolean {
  return statement.origin === 'discovery' && !isOwnerAnswerStatementId(statement.id);
}

/** The freshness of a cited source, or null when the citation is no requirement source. */
export function sourceFreshnessLookup(inventory: readonly StatementEntry[], ticketKeys: ReadonlySet<string>): FreshnessLookup {
  const stated = inventory.filter((statement) => !isUnconfirmedDiscovery(statement));
  const byId = new Map(stated.map((statement) => [statement.id, statement.status ?? 'current']));
  return (source) => {
    // An observation supports nothing, whatever the inventory says about it.
    if (namesDiscovery(source)) return null;
    const status = byId.get(source);
    // An unreadable status never counts as current; the gate also reports it.
    if (status !== undefined) return isSourceFreshness(status) ? status : 'stale';
    return ticketKeys.has(source) ? 'current' : null;
  };
}

/**
 * The statements an area reads as informational in every part, so they state no
 * requirement. A deferred part is one whose rule only comes later: it counts.
 */
export function informationalStatements(parts: AreaCasesOutput['statement_parts']): Set<string> {
  const informational = new Set<string>();
  const requirements = new Set<string>();
  for (const statement of Array.isArray(parts) ? parts : []) {
    for (const part of Array.isArray(statement?.parts) ? statement.parts : []) {
      const statesNothing = part?.kind === 'informational' && !isDeferredPart(part);
      (statesNothing ? informational : requirements).add(statement.statement_id);
    }
  }
  return new Set([...informational].filter((id) => !requirements.has(id)));
}

/**
 * `none`: no requirement source is cited at all, which other checks judge.
 * `stale-only`: every source is stale. `unconfirmed`: no source is current, and
 * at least one is `unknown`. `mixed`: a current source next to others.
 */
export type CitationSupport = 'none' | 'stale-only' | 'unconfirmed' | 'mixed' | 'current';

/**
 * How well a set of citations supports an expectation today. An informational
 * statement gives no support, but it still counts as stale when it is.
 */
export function citationSupport(
  sources: readonly string[],
  freshness: FreshnessLookup,
  informational: ReadonlySet<string> = new Set(),
): CitationSupport {
  const statuses = sources.flatMap((source) => {
    const status = freshness(source);
    return status === null || (status !== 'stale' && informational.has(source)) ? [] : [status];
  });
  if (statuses.length === 0) return 'none';
  if (statuses.every((status) => status === 'stale')) return 'stale-only';
  if (!statuses.includes('current')) return 'unconfirmed';
  return statuses.every((status) => status === 'current') ? 'current' : 'mixed';
}

export function ruleSources(rule: AtomicRule): string[] {
  const design = (rule as { design?: { sources?: unknown } }).design;
  const further = Array.isArray(design?.sources) ? design.sources.filter((source): source is string => typeof source === 'string') : [];
  return [...new Set([rule.source, ...further])];
}

/** The citations a ready case's expectations rest on: each check step and each expectation item. */
export function expectationCitations(testCase: TestCase): Array<{ where: string; sources: string[] }> {
  return (testCase.steps ?? []).flatMap((step, index) => [
    ...(step.kind === 'check' ? [{ where: `step ${index + 1}`, sources: step.sources ?? [] }] : []),
    ...(step.items ?? [])
      .filter((item) => item.kind === 'expectation')
      .map((item) => ({ where: `item ${item.id}`, sources: getItemSources(item) })),
  ]);
}

const ASK_THE_OWNER = 'or ask the owner with a kind:"gap" clarification whether it still applies';
// Only a permission or lifecycle rule can name further sources, so a rule is best read from a current one.
const FIX_RULE = `read the rule from a current source or an owner answer (OWNER-ANS A<n>) and mark the outdated statement informational, ${ASK_THE_OWNER}`;
const FIX_EXPECTATION = `cite a current source or an owner answer (OWNER-ANS A<n>) with it, ${ASK_THE_OWNER}`;

function listed(sources: readonly string[], freshness: FreshnessLookup, wanted: SourceFreshness): string {
  return [...new Set(sources)].filter((source) => freshness(source) === wanted).join(', ');
}

/** Why a citation that looks like support is none, for the refusal the Analyst reads. */
function withoutSupport(sources: readonly string[], freshness: FreshnessLookup, informational: ReadonlySet<string>): string {
  const names = [...new Set(sources)].filter((source) => informational.has(source) && freshness(source) !== 'stale');
  return names.length > 0 ? `; ${names.join(', ')} is only informational in this area and supports nothing` : '';
}

function advisory(where: string, sources: readonly string[], freshness: FreshnessLookup, onlyUnconfirmed: boolean): string {
  const parts = (['stale', 'unknown'] as const).flatMap((status) => {
    const names = listed(sources, freshness, status);
    return names ? [`${status}: ${names}`] : [];
  });
  return `${where} ${onlyUnconfirmed ? 'rests only' : 'also rests'} on sources that are not confirmed current (${parts.join('; ')})`;
}

/** The freshness part of the Analyst gate, for every schema version. */
export function checkSourceFreshness(
  out: AreaCasesOutput,
  inventory: readonly StatementEntry[],
  ticketKeys: ReadonlySet<string>,
): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  for (const statement of inventory) {
    if (statement.status !== undefined && !isSourceFreshness(statement.status)) {
      errors.push(`statement ${statement.id} has an invalid source status "${String(statement.status)}" (fail-closed)`);
    }
  }
  const freshness = sourceFreshnessLookup(inventory, ticketKeys);
  const informational = informationalStatements(out.statement_parts);
  const staleOnly = (sources: readonly string[]): string =>
    `(${listed(sources, freshness, 'stale')}${withoutSupport(sources, freshness, informational)})`;
  for (const rule of out.rules) {
    const sources = ruleSources(rule);
    const support = citationSupport(sources, freshness, informational);
    if (support === 'stale-only') {
      errors.push(`rule ${rule.rule_id} cites only stale sources ${staleOnly(sources)}: ${FIX_RULE}`);
    } else if (support === 'mixed' || support === 'unconfirmed') {
      warnings.push(advisory(`rule ${rule.rule_id}`, sources, freshness, support === 'unconfirmed'));
    }
  }
  for (const testCase of out.cases) {
    if (testCase.status !== 'ready') continue;
    const weak: string[] = [];
    const supports = expectationCitations(testCase).map(({ where, sources }) => {
      const support = citationSupport(sources, freshness, informational);
      if (support === 'stale-only') {
        errors.push(`case ${testCase.id} ${where} expects a result that only stale sources state ${staleOnly(sources)}: ${FIX_EXPECTATION}`);
      } else if (support === 'mixed' || support === 'unconfirmed') {
        weak.push(...sources);
      }
      return support;
    });
    const onlyUnconfirmed = !supports.includes('mixed') && !supports.includes('current');
    if (weak.length > 0) warnings.push(advisory(`case ${testCase.id}`, weak, freshness, onlyUnconfirmed));
  }
  return { errors, warnings };
}

/**
 * True when the case rests on a requirement that still applies: at least one
 * rule or expectation cites a source confirmed as current, and none of them
 * rests on stale sources alone. A case that rests on `unknown` sources, with or
 * without stale ones, was only observed when it passed, and so was one that
 * names a rule the area does not hold.
 */
export function caseHasCurrentRequirement(
  testCase: TestCase,
  area: Pick<AreaCasesOutput, 'rules' | 'statement_parts'>,
  freshness: FreshnessLookup,
): boolean {
  const byId = new Map(area.rules.map((rule) => [rule.rule_id, rule]));
  const covered = (testCase.covers_rules ?? []).map((id) => byId.get(id));
  if (covered.includes(undefined)) return false;
  const informational = informationalStatements(area.statement_parts);
  const support = [
    ...expectationCitations(testCase).map((entry) => entry.sources),
    ...(covered as AtomicRule[]).map(ruleSources),
  ].map((sources) => citationSupport(sources, freshness, informational));
  return !support.includes('stale-only') && support.some((entry) => entry === 'current' || entry === 'mixed');
}

// ---------------------------------------------------------------- what the roles are told

function filesWith(inventory: readonly StatementEntry[], status: SourceFreshness): string {
  return [...new Set(inventory.filter((statement) => statement.status === status).map((statement) => `inputs/${statement.file}`))].sort().join(', ');
}

/** Prompt lines for the Strategist; empty when every source is current and no owner answer exists. */
export function strategistSourceNotes(inventory: readonly StatementEntry[], hasOwnerAnswers: boolean): string[] {
  const stale = filesWith(inventory, 'stale');
  return [
    ...(stale ? [`- Outdated documents: ${stale}. Group their statements with the current sources of the same behavior, never on their own as if they still applied.`] : []),
    ...(hasOwnerAnswers
      ? [`- ${OWNER_ANSWERS_FILE} holds the owner's approved requirements. Every statement "${OWNER_ANSWER_PREFIX} A<n>" of the inventory MUST be an input of the group it belongs to (origin_ref names the area that asked), or be in excluded with a reason (enforced mechanically). An entry with status "revoked" is no input.`]
      : []),
  ];
}

/** Prompt lines for the Analyst; empty when every source is current and no owner answer exists. */
export function analystSourceNotes(inventory: readonly StatementEntry[], hasOwnerAnswers: boolean): string[] {
  const stale = filesWith(inventory, 'stale');
  const unknown = filesWith(inventory, 'unknown');
  return [
    ...(stale
      ? [`- Outdated documents: ${stale}. A rule, check step or expectation that cites only their statements is refused. Cite a current source that states the behavior with them (an informational statement does not count), mark a part that a current source replaced as informational, or ask with a kind:"gap" clarification whether it still applies.`]
      : []),
    ...(unknown ? [`- Documents nobody has confirmed as current: ${unknown}. Where a current source describes the same behavior, cite that one too.`] : []),
    ...(hasOwnerAnswers
      ? [`- ${OWNER_ANSWERS_FILE} holds the owner's approved requirements. Cite an answer by its id, "${OWNER_ANSWER_PREFIX} A<n>", like any other current source, and do not ask again what it already answers: a vague or open part that an answer settles becomes informational, with the answer id in its reason. An entry with status "revoked" is no requirement: never cite it.`]
      : []),
  ];
}
