// Deterministic mechanical gates. No model can override a failing gate.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  validateWatchOutput,
  validateStrategyOutput,
  validateAreaCasesOutput,
  getItemSources,
  validateTestabilityOutput,
  validateAutomationAreaOutput,
  validateTriageOutput,
  validateAuditOutput,
  type WatchOutput,
  type StrategyOutput,
  type StrategyGroup,
  type AreaCasesOutput,
  type AtomicRule,
  type ClosureOption,
  type StatementPart,
  type TestCase,
  type AutomationAreaOutput,
  type TriageOutput,
  type TestabilityOutput,
  type AuditOutput,
  type CaseCheckItem,
} from '../schemas.ts';
import { isDeferredPart } from '../schemas-v3.ts';
import type { StatementEntry, WorkspaceMeta } from './workspace.ts';
import { checkAndBuildAreaMapping, collectCaseItems, hasStepBeforeTestId, readMappingRows, writeMappingFiles, type SpecMappingRow, type StimulusDeletionStatus } from './mapping.ts';
import { assertNoWorkspaceSymlinkEscape } from '../adapters/sandbox.ts';
import { lintSpecFile } from '../broker/tools.ts';
import { listRegularFiles, readJsonFile, readRegularFile, resolveRegularFile } from './safe-fs.ts';
import { auditorAreaWebFiles, loadRolesManifest, resolveRoleReads, TRIAGE_SHARDS_DIR } from '../roles.ts';
import { escapeRegExp } from './cue-packs.ts';
import { checkAreaDesignObligations, checkRefusalUnchanged } from './design-obligations.ts';
import { locatorPolicy } from './locator-policy.ts';
import { caseLoopbackProblems } from './loopback-origin.ts';
import type { StimulusDeletionResult } from './stimulus-deletion.ts';
import { DELETION_KINDS, stimulusContractObligations } from './stimulus-gate.ts';
import { blockedOnlyFeedback, blockedOnlyRules, blockedOnlyWarnings, rereadFeedback, rereadWarnings } from './warning-routing.ts';
import { isOwnerAnswerStatementId } from '../owner-answers.ts';
import { decompositionCitations, discoveryCitations, namesDiscovery } from '../discovery/ids.ts';
import { checkSourceFreshness, isUnconfirmedDiscovery } from './source-freshness.ts';
import {
  profileApiStatementPattern,
  profileKnownBareRoutePattern,
  profileTicketKeyPattern,
  type TargetProfile,
} from '../profile.ts';
export { checkRepairProposal } from './repair.ts';

export type GateResult = {
  ok: boolean;
  errors: string[];
  warnings?: string[];
  /** The entries of `errors` that are warnings sent back to the writer. Present only when a gate was asked to route them. */
  routed?: string[];
};

type ProfileOption = TargetProfile | { profile?: TargetProfile } | undefined;

function profileFromOption(option: ProfileOption): TargetProfile | undefined {
  if (!option || typeof option !== 'object') return undefined;
  return 'profile' in option ? option.profile : (option as TargetProfile);
}

const ok = (warnings?: string[]): GateResult => ({ ok: true, errors: [], warnings });
const fail = (errors: string[], warnings?: string[]): GateResult => ({ ok: false, errors, warnings });
/** The verdict of a gate whose warnings may go back to the writer: `routed` rejects, beside any error. */
const routedResult = (errors: string[], warnings: string[] | undefined, routed: string[]): GateResult =>
  routed.length > 0 ? { ...fail([...errors, ...routed], warnings), routed } : errors.length ? fail(errors, warnings) : ok(warnings);

// One spec file per case, directly in e2e/web, named in kebab case.
const SPEC_PATH_RE = /^e2e\/web\/[a-z0-9-]+\.spec\.ts$/;

// ------------------------------------------------------------------ 1. Watch Gate

export function checkWatchGate(
  raw: unknown,
  watchData: {
    tickets?: Array<{ key: string }>;
    changedTickets?: Array<{ key: string }>;
    injectionSuspects?: Array<{ text?: string; source?: string }>;
    suspects?: Array<{ text?: string; source?: string }>;
  },
): GateResult {
  const schema = validateWatchOutput(raw);
  if (!schema.ok) return fail(schema.errors);
  const watch = raw as WatchOutput;
  const errors: string[] = [];

  // `tickets`/`injectionSuspects` are what the watch packet writes; the older
  // `changedTickets`/`suspects` names are still read so neither is dropped.
  const expectedKeys = new Set([...(watchData.tickets ?? []), ...(watchData.changedTickets ?? [])].map((t) => t.key));
  const reportedKeys = new Set(watch.tickets.map((t) => t.key));
  for (const k of expectedKeys) {
    if (!reportedKeys.has(k)) errors.push(`changed ticket missing from watch output: ${k}`);
  }
  for (const k of reportedKeys) {
    if (!expectedKeys.has(k)) errors.push(`invented ticket key not in watch diff: ${k}`);
  }
  if ([...(watchData.injectionSuspects ?? []), ...(watchData.suspects ?? [])].length > 0 && watch.quoted_instructions.length === 0) {
    errors.push('watch data flagged suspect instruction-like text(s) but quoted_instructions is empty');
  }

  return errors.length ? fail(errors) : ok();
}

// ------------------------------------------------------------------ 2. Strategy Gate

export type TrackerTicket = {
  key: string;
  type: string;
  status: string;
  sprint?: string | null;
};

const IN_SCOPE_STATUSES = new Set(['ready for test', 'QA failed', 'ready to release']);

/**
 * Matches exactly the statement IDs extracted from one ticket: tagged
 * `<KEY> AC<n>`, untagged `<KEY> AC-F<n>` and free-text `<KEY> P<n>`. A
 * prefix test would also accept another source's ID (`DOC PAYMENTS P1` for a
 * ticket keyed `DOC`).
 */
export function ticketStatementIdPattern(key: string): RegExp {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped} (?:AC\\d+|AC-F\\d+|P\\d+)$`);
}

export function checkStrategyGate(
  raw: unknown,
  inventory: StatementEntry[],
  tickets: TrackerTicket[],
  activeSprints: string[],
  profileOption?: ProfileOption,
): GateResult {
  const schema = validateStrategyOutput(raw);
  if (!schema.ok) return fail(schema.errors);
  const strat = raw as StrategyOutput;
  // What was observed is no input: neither under its own name nor as a statement of an edited inventory.
  const errors: string[] = unconfirmedDiscoveries(inventory);
  const apiStatementPattern = profileApiStatementPattern(profileFromOption(profileOption));
  for (const [where, input] of [
    ...strat.groups.flatMap((g) => g.inputs.map((inp) => [`group "${g.id}"`, inp])),
    ...strat.excluded.map((e) => ['excluded', e.input]),
  ]) {
    if (namesDiscovery(input)) errors.push(`${where}: input ${JSON.stringify(input)} names a discovery, which is no requirement source`);
  }

  const validStmtIds = new Set(inventory.map((s) => s.id));
  const validTicketKeys = new Set(tickets.map((t) => t.key));
  const activeSprintSet = new Set(activeSprints);

  const coveredInputs = new Set<string>();
  const excludedInputs = new Set(strat.excluded.map((e) => e.input));

  for (const g of strat.groups) {
    // Owner's hard rule 1: everything in smoke is also part of regression.
    if (g.test_types.includes('smoke') && !g.test_types.includes('regression')) {
      errors.push(`group "${g.id}": has test_type "smoke" without "regression" (owner rule: smoke => regression)`);
    }
    // Owner's hard rule 2: every group whose inputs include an API § section or
    // free-text API statement (`API P1`) gets "api".
    const hasApiInput = g.inputs.some((inp) => apiStatementPattern.test(inp));
    if (hasApiInput && !g.test_types.includes('api')) {
      errors.push(`group "${g.id}": includes API section(s) without test_type "api" (owner rule: API § => api)`);
    }

    for (const inp of g.inputs) {
      coveredInputs.add(inp);
      if (!validStmtIds.has(inp) && !validTicketKeys.has(inp)) {
        errors.push(`group "${g.id}": unknown input id "${inp}"`);
      }
    }
  }

  // Every active/in-scope story or bug ticket must be grouped or explicitly excluded.
  for (const t of tickets) {
    const inActiveSprint = Boolean(t.sprint && activeSprintSet.has(t.sprint));
    const statusLower = typeof t.status === 'string' ? t.status.toLowerCase() : '';
    const typeLower = typeof t.type === 'string' ? t.type.toLowerCase() : '';
    const inScopeStatus = IN_SCOPE_STATUSES.has(statusLower);
    if (!inActiveSprint && !inScopeStatus) continue;
    if (statusLower === 'done' || typeLower === 'chore' || typeLower === 'task') continue;

    const mentionedByKey = coveredInputs.has(t.key) || excludedInputs.has(t.key);
    const ticketStatementId = ticketStatementIdPattern(t.key);
    const mentionedByStatement = [...coveredInputs].some((x) => ticketStatementId.test(x));
    if (!mentionedByKey && !mentionedByStatement) {
      errors.push(`in-scope ticket ${t.key} (${t.status}) is neither in a strategy group nor in excluded`);
    }
  }

  // An answered question is settled, so its answer must reach an area (or be
  // excluded with a reason): otherwise nothing would ever test it.
  for (const s of inventory) {
    if (isOwnerAnswerStatementId(s.id) && !coveredInputs.has(s.id) && !excludedInputs.has(s.id)) {
      errors.push(`owner answer ${s.id} is neither in a strategy group nor in excluded`);
    }
  }

  return errors.length ? fail(errors) : ok();
}

// ------------------------------------------------------------------ 3. Area Cases Gate

/**
 * What was observed is not what is required: a rule, a case or a clarification
 * that names a discovery (`DISC-...`, `discovery:...`, the ledger), or takes an
 * expected value from one, is refused, even when the inventory was edited by
 * hand to hold such a statement. A discovery becomes citable only as the owner
 * answer a person wrote for it (v2/discovery/ledger.ts).
 */
function checkNoDiscoverySource(out: AreaCasesOutput, inventory: StatementEntry[]): string[] {
  const named = [
    ...decompositionCitations(out.statement_parts),
    ...out.rules.flatMap((rule) => discoveryCitations(rule, `rule ${rule.rule_id}`)),
    ...out.cases.flatMap((testCase) => discoveryCitations(testCase, `case ${testCase.id}`)),
    ...out.clarifications.flatMap((entry) => discoveryCitations(entry, `clarification ${entry.id}`)),
  ];
  return [
    ...named.map((where) => `${where} takes a discovery as its source; what the application does is no requirement: cite a documented source or an owner answer (OWNER-ANS A<n>)`),
    ...unconfirmedDiscoveries(inventory),
  ];
}

/** Inventory entries that say they come from a discovery although no person has stated them. */
function unconfirmedDiscoveries(inventory: readonly StatementEntry[]): string[] {
  return inventory.filter(isUnconfirmedDiscovery).map((statement) => `statement ${statement.id} comes from a discovery but is no owner answer (fail-closed)`);
}

export type AreaCasesV2Summary = {
  schema_version: 1 | 2 | 3;
  statements_decomposed: number;
  testable_parts: number;
  informational_parts: number;
  needs_clarification_parts: number;
  literal_expectations: number;
  derived_expectations: number;
};

export function summarizeAreaCasesV2(out: AreaCasesOutput): AreaCasesV2Summary {
  const schema_version = out.schema_version === 3 ? 3 : out.schema_version === 2 ? 2 : 1;
  const decompositions = out.statement_parts ?? [];
  let testable_parts = 0;
  let informational_parts = 0;
  let needs_clarification_parts = 0;
  for (const decomposition of decompositions) {
    for (const part of decomposition.parts) {
      if (part.kind === 'testable') testable_parts += 1;
      else if (part.kind === 'informational') informational_parts += 1;
      else if (part.kind === 'needs_clarification') needs_clarification_parts += 1;
    }
  }

  let literal_expectations = 0;
  let derived_expectations = 0;
  for (const c of out.cases) {
    for (const step of c.steps) {
      for (const item of step.items) {
        if (item.expected_kind === 'literal') literal_expectations += 1;
        if (item.expected_kind === 'derived') derived_expectations += 1;
      }
    }
  }

  return {
    schema_version,
    statements_decomposed: decompositions.length,
    testable_parts,
    informational_parts,
    needs_clarification_parts,
    literal_expectations,
    derived_expectations,
  };
}

type StatementToken = { value: string; start: number; end: number };

// Words and numbers, plus the symbols that change a rule's meaning: a part
// that turns "> 0" into "< 0", "≥ 10" into "≤ 10", "10%" into "10" or
// "$5" into "€5" must not match the statement it claims to quote.
function tokenizeStatementText(text: string): StatementToken[] {
  const tokens: StatementToken[] = [];
  for (const match of text.matchAll(/<=|>=|!=|==|[<>=%≤≥≠]|\p{Sc}|(?<![\p{L}\p{N}%)])[+-]\d+(?:\.\d+)?|\d+(?:\.\d+)?|[\p{L}\p{N}]+/gu)) {
    const start = match.index ?? 0;
    tokens.push({ value: match[0].toLowerCase(), start, end: start + match[0].length });
  }
  return tokens;
}

export function checkStatementPartsCoverage(
  statementId: string,
  statementText: string,
  parts: StatementPart[],
): string[] {
  const errors: string[] = [];
  const statementTokens = tokenizeStatementText(statementText);
  let cursor = 0;

  for (const part of parts) {
    const partTokens = tokenizeStatementText(part.text);
    if (partTokens.length === 0) {
      errors.push(`statement "${statementId}": part "${part.part_id}" has no text`);
      continue;
    }

    let matchIndex = -1;
    for (let i = cursor; i <= statementTokens.length - partTokens.length; i += 1) {
      let matches = true;
      for (let j = 0; j < partTokens.length; j += 1) {
        if (statementTokens[i + j]?.value !== partTokens[j].value) {
          matches = false;
          break;
        }
      }
      if (matches) {
        matchIndex = i;
        break;
      }
    }

    if (matchIndex < 0) {
      errors.push(
        `statement "${statementId}": part "${part.part_id}" does not match statement text in order: "${part.text}"`,
      );
      continue;
    }
    if (matchIndex > cursor) {
      const uncovered = statementText.slice(statementTokens[cursor].start, statementTokens[matchIndex - 1].end);
      errors.push(`statement "${statementId}": uncovered text left out of parts: "${uncovered}"`);
    }
    cursor = matchIndex + partTokens.length;
  }

  if (cursor < statementTokens.length) {
    const uncovered = statementText.slice(statementTokens[cursor].start, statementTokens[statementTokens.length - 1].end);
    errors.push(`statement "${statementId}": uncovered text left out of parts: "${uncovered}"`);
  }
  return errors;
}

export function checkAreaCasesGate(
  raw: unknown,
  areaGroups: StrategyGroup[],
  inventory: StatementEntry[],
  allTicketKeys: Set<string>,
  opts:
    | {
        requireV2?: boolean;
        minSchemaVersion?: 2 | 3;
        profile?: TargetProfile;
        /** Rules the area already has outside this output (a case suggestion); statement parts may list them. */
        areaRules?: AtomicRule[];
        /** Statements whose parts may wait for another case suggestion; nobody else may leave a part deferred. */
        deferredStatements?: ReadonlySet<string>;
        /** Send unacknowledged blocked-only rules back. The engine sets it until a job's one warning round is used. */
        routeWarnings?: boolean;
      }
    | TargetProfile = {},
): GateResult {
  const schema = validateAreaCasesOutput(raw);
  if (!schema.ok) return fail(schema.errors);
  const out = raw as AreaCasesOutput;
  const errors: string[] = [];
  const directProfile =
    typeof opts === 'object' && opts !== null && 'version' in opts && 'project' in opts
      ? (opts as TargetProfile)
      : undefined;
  const profile = directProfile ?? (opts as { profile?: TargetProfile }).profile;
  const requireV2 = directProfile ? false : (opts as { requireV2?: boolean }).requireV2 === true;
  const minSchemaVersion = directProfile ? undefined : (opts as { minSchemaVersion?: 2 | 3 }).minSchemaVersion;
  const enforceDesign = profile?.test_design.enforce === true;
  const isStructured = out.schema_version === 2 || out.schema_version === 3;
  const requiresV3 = enforceDesign || minSchemaVersion === 3;
  if (requiresV3) {
    if (typeof out.schema_version !== 'number' || out.schema_version < 3) {
      errors.push(
        enforceDesign
          ? 'schema_version must be 3 when test_design.enforce is true'
          : 'schema_version must be 3 for new analyst output',
      );
    }
  } else if (requireV2 && out.schema_version !== 2) {
    errors.push('schema_version must be 2 for new analyst output');
  }

  errors.push(...checkNoDiscoverySource(out, inventory));
  for (const [i, cl] of out.clarifications.entries()) {
    const blocks: unknown = cl.blocks_cases;
    if (blocks !== undefined && !(Array.isArray(blocks) && blocks.every((id) => typeof id === 'string'))) {
      errors.push(`clarifications[${i}].blocks_cases must be an array of case ids`);
    }
  }

  const validStmtIds = new Set(inventory.map((s) => s.id));
  const ticketKeyPattern = profileTicketKeyPattern(profile);
  const apiStatementPattern = profileApiStatementPattern(profile);
  // A ticket key input stands for every statement extracted from that ticket
  // (bench `AC<n>`, plus `AC-F<n>` and `P<n>` from free-text intake), so each
  // one needs a statement_parts entry and, when testable, a rule.
  const expandInputs = (inputs: string[]): string[] =>
    inputs.flatMap((input) => {
      if (!ticketKeyPattern.test(input) && !allTicketKeys.has(input)) return [input];
      const ticketStatementId = ticketStatementIdPattern(input);
      return inventory.filter((entry) => ticketStatementId.test(entry.id)).map((entry) => entry.id);
    });
  const clarIds = new Set(out.clarifications.map((c) => `Clarification ${c.id}`));
  const isValidSource = (src: string): boolean => {
    if (validStmtIds.has(src)) return true;
    if (clarIds.has(src)) return true;
    if (allTicketKeys.has(src)) return true;
    return false;
  };
  const isFixtureCitation = (src: string): boolean => src.startsWith('fixture:');
  const isProfileActorCitation = (src: string): boolean => src.startsWith('profile:actors.');

  if (isStructured) {
    const stmtById = new Map(inventory.map((s) => [s.id, s]));
    const areaRules = directProfile ? [] : ((opts as { areaRules?: AtomicRule[] }).areaRules ?? []);
    const deferredStatements = directProfile ? undefined : (opts as { deferredStatements?: ReadonlySet<string> }).deferredStatements;
    const ruleById = new Map([...areaRules, ...out.rules].map((r) => [r.rule_id, r]));
    const clarById = new Map(out.clarifications.map((c) => [c.id, c]));
    const decompositionById = new Map((out.statement_parts ?? []).map((d) => [d.statement_id, d]));
    const referencedGapClarifications = new Set<string>();

    for (const decomposition of out.statement_parts ?? []) {
      const statement = stmtById.get(decomposition.statement_id);
      if (!statement) {
        errors.push(`unknown statement ${decomposition.statement_id}`);
        continue;
      }
      errors.push(...checkStatementPartsCoverage(decomposition.statement_id, statement.text, decomposition.parts));
      for (const part of decomposition.parts) {
        if (isDeferredPart(part) && !deferredStatements?.has(decomposition.statement_id)) {
          errors.push(
            `statement "${decomposition.statement_id}" part "${part.part_id}" is marked deferred, which only a promoted case suggestion may do; mark it testable with its rule, needs_clarification, or informational with its own reason`,
          );
        }
        if (part.kind === 'testable') {
          for (const rid of part.rule_ids ?? []) {
            const rule = ruleById.get(rid);
            if (!rule) {
              errors.push(
                `statement "${decomposition.statement_id}" part "${part.part_id}" references unknown rule ${rid}`,
              );
            } else if (rule.source !== decomposition.statement_id) {
              errors.push(
                `statement "${decomposition.statement_id}" part "${part.part_id}" rule ${rid} has wrong source ${rule.source}`,
              );
            }
          }
        } else if (part.kind === 'needs_clarification') {
          const clarification = part.clarification_id ? clarById.get(part.clarification_id) : undefined;
          if (!clarification || clarification.kind !== 'gap') {
            errors.push(
              `statement "${decomposition.statement_id}" part "${part.part_id}" must reference a gap clarification: ${part.clarification_id ?? '(missing)'}`,
            );
          } else {
            referencedGapClarifications.add(clarification.id);
          }
        }
      }
    }

    // A v3 permission or lifecycle rule asks the owner about what its source
    // leaves open; the statement itself stays testable.
    if (out.schema_version === 3) {
      for (const rule of out.rules) {
        const asked = (rule.design as ClosureOption | undefined)?.clarification_id;
        if (asked !== undefined && clarById.get(asked)?.kind === 'gap') referencedGapClarifications.add(asked);
      }
    }
    for (const clarification of out.clarifications) {
      if (clarification.kind === 'gap' && !referencedGapClarifications.has(clarification.id)) {
        errors.push(`gap clarification ${clarification.id} is not referenced by any needs_clarification statement part`);
      }
    }

    for (const g of areaGroups) {
      for (const inp of isStructured ? expandInputs(g.inputs) : g.inputs) {
        if (!validStmtIds.has(inp)) continue;
        const decomposition = decompositionById.get(inp);
        if (!decomposition) {
          errors.push(`group "${g.id}" input "${inp}" has no statement_parts entry`);
          continue;
        }
      }
    }
  }

  for (const r of out.rules) {
    if (!isValidSource(r.source)) errors.push(`rule ${r.rule_id} cites unknown source: ${r.source}`);
  }
  for (const c of out.cases) {
    for (const [j, s] of c.steps.entries()) {
      for (const src of s.sources) {
        if (!isValidSource(src)) errors.push(`case ${c.id} step ${j + 1} cites unknown source: ${src}`);
      }
      for (const it of s.items ?? []) {
        for (const src of getItemSources(it)) {
          if (
            out.schema_version === 3 &&
            (isFixtureCitation(src) || isProfileActorCitation(src))
          ) {
            const fixtureEligible = it.kind === 'setup' && it.setup_role === 'fixture';
            if (!fixtureEligible) {
              errors.push(
                `case ${c.id} item ${it.id} cites ${src}, which is only allowed on a setup item with setup_role "fixture" in schema_version 3`,
              );
            } else if (isFixtureCitation(src)) {
              if (!/^fixture:[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(src)) {
                errors.push(`case ${c.id} item ${it.id} cites malformed fixture id: ${src}`);
              }
            } else {
              // The actor universe is the profile's actors plus anonymous (the
              // same universe the rbac obligation derives).
              const actor = src.slice('profile:actors.'.length);
              if (!profile) {
                errors.push(`case ${c.id} item ${it.id} cites ${src} but no target profile is pinned`);
              } else if (actor !== 'anonymous' && !Object.prototype.hasOwnProperty.call(profile.actors, actor)) {
                errors.push(
                  `case ${c.id} item ${it.id} cites unknown profile actor in ${src} (known actors: ${['anonymous', ...Object.keys(profile.actors)].join(', ')})`,
                );
              }
            }
          } else if (!isValidSource(src)) {
            errors.push(`case ${c.id} item ${it.id} cites unknown source: ${src}`);
          }
        }
      }
    }
  }

  errors.push(...caseLoopbackProblems(out.cases, profile));

  // Every atomic rule must be covered by at least one case.
  const coveredRuleIds = new Set<string>();
  for (const c of out.cases) {
    for (const rid of c.covers_rules) coveredRuleIds.add(rid);
  }
  for (const r of out.rules) {
    if (!coveredRuleIds.has(r.rule_id)) {
      errors.push(`atomic rule ${r.rule_id} (${r.source}) is not covered by any case`);
    }
  }

  // Every group input statement in this area must appear in at least one rule,
  // and every group with test_type "api" must have API cases covering all its API § inputs.
  const ruleSources = new Set(out.rules.map((r) => r.source));
  for (const g of areaGroups) {
    for (const inp of isStructured ? expandInputs(g.inputs) : g.inputs) {
      const decomposition = isStructured ? out.statement_parts?.find((d) => d.statement_id === inp) : undefined;
      const requiresRule =
        !isStructured ||
        (decomposition?.parts.some((part) => part.kind === 'testable') ?? false);
      if (validStmtIds.has(inp) && requiresRule && !ruleSources.has(inp)) {
        errors.push(`group "${g.id}" input "${inp}" has no atomic rule in area "${out.area}"`);
      }
    }
    if (g.test_types.includes('api')) {
      const apiCases = out.cases.filter((c) => c.group === g.id && c.type === 'api');
      const apiInputs = g.inputs.filter((x) => apiStatementPattern.test(x));
      const requiredApiInputs =
        isStructured
          ? apiInputs.filter((inp) => {
              const decomposition = out.statement_parts?.find((d) => d.statement_id === inp);
              return !decomposition || decomposition.parts.some((part) => part.kind === 'testable');
            })
          : apiInputs;
      // v2/v3 waive the API case only when nothing in the group is testable
      // (every statement input is informational or a gap).
      const hasTestableGroupInput =
        !isStructured ||
        g.inputs.some((inp) => {
          if (!validStmtIds.has(inp)) return true;
          const decomposition = out.statement_parts?.find((d) => d.statement_id === inp);
          return !decomposition || decomposition.parts.some((part) => part.kind === 'testable');
        });
      if (apiCases.length === 0 && hasTestableGroupInput) {
        errors.push(`group "${g.id}" requires test_type "api" but has no type:api case`);
      } else if (apiCases.length > 0) {
        const citedInApi = new Set<string>();
        for (const c of apiCases) {
          for (const s of c.steps) {
            for (const src of s.sources) citedInApi.add(src);
          }
        }
        for (const inp of requiredApiInputs) {
          if (!citedInApi.has(inp)) {
            errors.push(`group "${g.id}" API statement "${inp}" is not cited by any API case in that group`);
          }
        }
      }
    }
  }

  // An outdated document may raise a question, never settle an expectation.
  const freshness = checkSourceFreshness(out, inventory, allTicketKeys);
  errors.push(...freshness.errors);

  const blockedOnly = blockedOnlyRules(out);
  const baseWarnings = [...freshness.warnings, ...blockedOnlyWarnings(blockedOnly, out)];
  let warnings: string[] | undefined = baseWarnings.length > 0 ? baseWarnings : undefined;
  if (out.schema_version === 3) {
    if (requiresV3) {
      const design = checkAreaDesignObligations(out, profile, inventory);
      errors.push(...design.errors);
      if (design.warnings.length > 0) warnings = [...(warnings ?? []), ...design.warnings];
      if (enforceDesign) errors.push(...stimulusContractObligations(out.cases, out.rules));
    } else {
      errors.push(...checkRefusalUnchanged(out));
    }
  }

  const route = !directProfile && (opts as { routeWarnings?: boolean }).routeWarnings === true;
  return routedResult(errors, warnings, route ? blockedOnlyFeedback(blockedOnly) : []);
}

// ------------------------------------------------------------------ 4. Deterministic TestID Diff

export type MissingTestIdRef = {
  test_id: string;
  cases: string[];
  routes?: string[];
};

const VALID_APP_ROUTE_RE = /^\/([A-Za-z0-9_?=&.-][A-Za-z0-9/_?=&.-]*)?$/;
/** A hash route with the page it lives on: `/#/orders`, `/app#/settings?tab=2`, or `/#`, the first screen of the app. */
const FULL_HASH_ROUTE_RE = /^\/(?:[A-Za-z0-9_?=&.-][A-Za-z0-9/_?=&.-]*)?#(?:\/(?:[A-Za-z0-9_?=&.-][A-Za-z0-9/_?=&.-]*)?)?$/;

const declaredHashRoutes = (profile: TargetProfile | undefined): string[] =>
  profile === undefined || profile.project === 'tokenmart' ? [] : (profile.target.routes ?? []).filter((route) => route.includes('#'));

/**
 * The address under which a hash route of a project app opens, or null when the
 * text is none. `/#/orders` stays as it is: the server of a single-page app
 * knows no `/orders`. A short `#/orders` gets the page that `target.routes`
 * declares for it, else the page of the first hash route there. `/#`, or `#` for
 * short, is a route only where the profile declares it, because in a text a bare
 * `#` is often none. The bench app keeps its own rule, a hash route without the
 * `#`, which its page helpers add again; so does a project that declares no hash
 * route.
 */
function projectHashRoute(raw: string, profile: TargetProfile | undefined): string | null {
  if (profile === undefined || profile.project === 'tokenmart') return null;
  let route = raw;
  if (raw.startsWith('#')) {
    const declared = declaredHashRoutes(profile);
    const screen = raw.split('?')[0]!;
    const exact = declared.find((entry) => entry.slice(entry.indexOf('#')) === screen);
    const prefix =
      exact ??
      declared
        .filter((entry) => {
          const entryHash = entry.slice(entry.indexOf('#'));
          return entryHash.length > 2 && screen.startsWith(`${entryHash}/`);
        })
        .sort((a, b) => b.slice(b.indexOf('#')).length - a.slice(a.indexOf('#')).length)[0];
    const page = prefix ?? declared[0];
    if (page === undefined) return null;
    route = `${page.slice(0, page.indexOf('#'))}${raw}`;
  }
  if (route.endsWith('#') && !(profile.target.routes ?? []).includes(route)) return null;
  return FULL_HASH_ROUTE_RE.test(route) && !route.includes('//') && !hasDotSegment(route) ? route : null;
}

const hasDotSegment = (route: string): boolean => route.split(/[/?#]/).some((segment) => segment === '.' || segment === '..');

const TRAILING_PUNCTUATION_RE = /[.,;:!?]+$/;

/** The hash route a sentence names. A `..` at its end leaves the screen and is no full stop, so it is looked for before the punctuation goes. */
function hashRouteInText(raw: string, profile: TargetProfile | undefined): string | null {
  const route = projectHashRoute(raw.replace(TRAILING_PUNCTUATION_RE, ''), profile);
  if (route === null || !hasDotSegment(raw)) return route;
  // "Open /#/." names a declared route at the end of a sentence.
  return raw.endsWith('/.') && !hasDotSegment(raw.slice(0, -1)) && (profile?.target.routes ?? []).includes(route) ? route : null;
}

export function extractAppRoutes(text: string, profileOption?: ProfileOption): string[] {
  const routes = new Set<string>();
  const profile = profileFromOption(profileOption);
  const bareRoutePattern = profileKnownBareRoutePattern(profile);
  const hashRouted = declaredHashRoutes(profile).length > 0;
  const value = text.replace(/(^|[\s("'`])((?:\/[A-Za-z0-9/_?=&.-]*)?#(?:\/[A-Za-z0-9/_?=&.-]*|(?![^\s"'`)\]}>.,;:!?]|\s*\d)))/g, (match, lead: string, raw: string) => {
    const route = hashRouteInText(raw, profile);
    if (route !== null) routes.add(route);
    // What looks like a hash route and is none is no other route either: `#/../x` never becomes `/../x`.
    return route !== null || (hashRouted && !raw.endsWith('#')) ? `${lead} ` : match;
  });
  const re = /(?:^|[\s("'`])(#?\/[A-Za-z0-9_?=&.-][A-Za-z0-9/_?=&.-]*|#\/)/g;
  for (const match of value.matchAll(re)) {
    const raw = match[1].replace(TRAILING_PUNCTUATION_RE, '');
    if (raw.startsWith('//') || /^(?:https?:)?\/\//i.test(raw)) continue;
    const isHash = raw.startsWith('#');
    if (isHash && hashRouted) continue;
    const route = isHash ? raw.slice(1) : raw;
    if (!VALID_APP_ROUTE_RE.test(route) || /^\/(?:otp|admin|api|orders)(?:\/|$)/.test(route)) continue;
    if (!isHash) {
      if (!bareRoutePattern.test(route)) continue;
      // Ignore HTTP verb + API path references such as "POST /checkout" or "GET /cart".
      const prefix = value.slice(Math.max(0, (match.index ?? 0) - 12), (match.index ?? 0) + 1);
      if (/\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s*$/i.test(prefix)) continue;
    }
    routes.add(route === '' ? '/' : route);
  }
  return [...routes].sort();
}

export function extractCaseAppRoutes(c: TestCase, profileOption?: ProfileOption): string[] {
  const routes = new Set<string>();
  const values = [c.title];
  for (const s of c.steps) {
    values.push(s.action, s.expected ?? '');
    if (s.route) {
      const trimmed = s.route.trim();
      const profile = profileFromOption(profileOption);
      const hashRoute = projectHashRoute(trimmed, profile);
      const cleaned = trimmed.replace(/^#/, '');
      const hasProjectHash = trimmed.includes('#') && declaredHashRoutes(profile).length > 0;
      if (hashRoute !== null) routes.add(hashRoute);
      else if (
        !hasProjectHash &&
        VALID_APP_ROUTE_RE.test(cleaned) &&
        !cleaned.includes('//') &&
        !cleaned.split(/[/?#]/).includes('..') &&
        !/^\/(?:otp|admin|api|orders)(?:\/|$)/.test(cleaned)
      ) {
        routes.add(cleaned === '' ? '/' : cleaned);
      }
    }
  }
  for (const r of extractAppRoutes(values.join('\n'), profileOption)) routes.add(r);
  return [...routes].sort();
}

/**
 * Test ids the ready UI cases name that the app facts lack.
 *
 * Under a semantic-first profile only a declared allowlist makes an absent id a
 * question for the testability judge: with `testids` set to none, omitted or
 * all there is no id list to compare with, so nothing is missing.
 */
export function collectMissingTestIds(
  allCases: TestCase[],
  appTestIds: { static: string[]; dynamic: string[] },
  profile?: TargetProfile,
): MissingTestIdRef[] {
  const policy = locatorPolicy(profile);
  if (policy.testIds.mode === 'none' || policy.testIds.mode === 'all') return [];
  // A testid-only profile keeps the route pattern this diff has always used,
  // unless it declares hash routes, which that pattern would take apart.
  const routeProfile = policy.semanticFirst || declaredHashRoutes(profile).length > 0 ? profile : undefined;
  const staticSet = new Set(appTestIds.static);
  const dynamicPrefixes = appTestIds.dynamic;

  const isPresent = (id: string): boolean => {
    if (staticSet.has(id)) return true;
    const normalized = id.replace(/\$\{[^}]+\}/g, '');
    for (const pref of dynamicPrefixes) {
      if (id.startsWith(pref) || normalized === pref) return true;
    }
    return false;
  };

  const missingMap = new Map<string, { cases: Set<string>; routes: Set<string> }>();
  for (const c of allCases) {
    if (c.status !== 'ready' || c.type === 'api') continue;
    for (const s of c.steps) {
      for (const tid of s.ui_testids ?? []) {
        if (!isPresent(tid)) {
          const entry = missingMap.get(tid) ?? { cases: new Set<string>(), routes: new Set<string>() };
          entry.cases.add(c.id);
          for (const route of extractCaseAppRoutes(c, routeProfile)) entry.routes.add(route);
          missingMap.set(tid, entry);
        }
      }
    }
  }

  return [...missingMap.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([test_id, entry]) => ({
      test_id,
      cases: [...entry.cases].sort(),
      ...(entry.routes.size ? { routes: [...entry.routes].sort() } : {}),
    }));
}

export type TestabilityGateOptions = {
  cases?: TestCase[];
  /**
   * 'pre-flow' (Stage 4, first-render page text) may answer
   * needs-flow-verification; 'post-flow' (after Stage 6) must settle it.
   */
  stage?: 'pre-flow' | 'post-flow';
  workspaceDir?: string;
  /** Post-flow: the execution that produced each case's snapshot. */
  caseExecutionIds?: Record<string, string>;
  currentExecutionId?: string;
};

export { hasStepBeforeTestId };

export function checkTestabilityGate(
  raw: unknown,
  missingIds: MissingTestIdRef[],
  opts: TestabilityGateOptions = {},
): GateResult {
  const schema = validateTestabilityOutput(raw);
  if (!schema.ok) return fail(schema.errors);
  const out = raw as TestabilityOutput;
  const errors: string[] = [];
  const decided = new Set(out.decisions.map((d) => d.test_id));
  for (const m of missingIds) {
    if (!decided.has(m.test_id)) errors.push(`missing testability decision for test_id: ${m.test_id}`);
  }
  const postFlow = opts.stage === 'post-flow';
  const caseById = new Map((opts.cases ?? []).map((c) => [c.id, c]));
  for (const d of out.decisions) {
    const missing = missingIds.find((m) => m.test_id === d.test_id);
    if (!missing) {
      // Older callers pass no options; keep their unknown-id tolerance.
      if (opts.stage) errors.push(`testability decision references unknown missing test_id: ${d.test_id}`);
      continue;
    }
    const scopedCases = d.blocks_cases.filter((caseId) => missing.cases.includes(caseId));
    if (opts.stage && scopedCases.length === 0) errors.push(`${d.test_id}: blocks_cases names none of the cases that use it (${missing.cases.join(', ')})`);
    if (opts.stage) {
      for (const caseId of d.blocks_cases.filter((id) => !missing.cases.includes(id))) {
        errors.push(`${d.test_id}: blocks_cases names ${caseId}, which does not use it (${missing.cases.join(', ')})`);
      }
    }
    if (!postFlow) {
      // Settlement fields belong to the orchestrated post-flow pass only.
      if (d.stage === 'post-flow' || d.post_flow_snapshot_ref !== undefined || d.execution_id !== undefined) {
        errors.push(`${d.test_id}: a pre-flow decision cannot carry post-flow settlement fields`);
      }
      if (d.verdict === 'needs-flow-verification') {
        const reachedByFlow = scopedCases.some((caseId) => {
          const c = caseById.get(caseId);
          return c ? hasStepBeforeTestId(c, d.test_id) : false;
        });
        if (!reachedByFlow) {
          errors.push(`${d.test_id}: needs-flow-verification requires a case with a setup or interaction step before the step that lists the test id`);
        }
      }
      continue;
    }
    if (d.verdict === 'needs-flow-verification') {
      errors.push(`${d.test_id}: needs-flow-verification is not allowed in the post-flow settlement`);
      continue;
    }
    const allowedRefs = new Map(missing.cases.map((caseId) => [`work/evidence/${caseId}.aria-snapshot.md`, caseId]));
    const snapshotCase = d.post_flow_snapshot_ref ? allowedRefs.get(d.post_flow_snapshot_ref) : undefined;
    if (!d.post_flow_snapshot_ref) {
      errors.push(`${d.test_id}: post-flow decision must cite post_flow_snapshot_ref`);
    } else if (!snapshotCase) {
      errors.push(`${d.test_id}: post_flow_snapshot_ref ${d.post_flow_snapshot_ref} is not the snapshot of ${[...allowedRefs.keys()].join(' or ')}`);
    } else if (opts.workspaceDir && !fs.existsSync(path.join(opts.workspaceDir, d.post_flow_snapshot_ref))) {
      errors.push(`${d.test_id}: post-flow snapshot does not exist: ${d.post_flow_snapshot_ref}`);
    }
    const expectedExecution = (snapshotCase && opts.caseExecutionIds?.[snapshotCase]) ?? opts.currentExecutionId;
    if (expectedExecution !== undefined && d.execution_id !== expectedExecution) {
      errors.push(`${d.test_id}: post-flow decision cites execution_id ${String(d.execution_id)}, not the snapshot's execution ${expectedExecution}`);
    }
  }
  return errors.length ? fail(errors) : ok();
}

// ------------------------------------------------------------------ 5. Automation Area Gate

/** Reasons that say a role stopped early. None of them is a technical need. */
export const EXCUSE_RE = /\b(budget|too many cases|time limit|ran out of|out of turns|partial|skip(?:ped)? for now)\b/i;

// Heuristic check for loosened numeric latency thresholds (e.g. case says
// "under 4 seconds" / "< 4s", spec asserts `< 4500`).
function findLoosenedTimeThreshold(c: TestCase, specText: string): string | null {
  const caseText = c.steps.map((s) => `${s.action} ${s.expected ?? ''}`).join(' ');
  const m = /\b(?:under|less than|<)\s*(\d+(?:\.\d+)?)\s*(?:s|sec|seconds?)\b/i.exec(caseText);
  if (!m) return null;
  const maxMs = Math.round(Number(m[1]) * 1000);
  for (const assertMatch of specText.matchAll(/toBeLessThan(?:OrEqual)?\(\s*(\d+)\s*\)/g)) {
    const val = Number(assertMatch[1]);
    if (val > maxMs) {
      return `case ${c.id} requires < ${maxMs}ms, but spec asserts < ${val}ms (weakened threshold)`;
    }
  }
  return null;
}

export type AutomationGateOptions = {
  flowVerificationCases?: Set<string>;
  profile?: TargetProfile;
  /** Send flagged checks without an opt-out back. The engine sets it until a job's one warning round is used. */
  routeWarnings?: boolean;
  /** Test ids that only the flow verification of a case has shown, per case id. */
  flowVerifiedTestIds?: ReadonlyMap<string, ReadonlySet<string>>;
};

/** Runs one verified spec without its stimulus; see stimulus-deletion.ts. */
export type VerifyStimulusDeletion = (testCase: TestCase, specPath: string) => Promise<StimulusDeletionResult>;

/**
 * Judges the specs of one area. With `verifyStimulusDeletion` the gate also runs
 * every verified spec whose stimulus can be deleted, once nothing else is wrong,
 * and answers with a promise.
 */
export function checkAutomationAreaGate(
  raw: unknown, expectedCases: TestCase[], workspaceDir: string, allAreaCases: TestCase[] | undefined,
  opts: AutomationGateOptions & { verifyStimulusDeletion: VerifyStimulusDeletion },
): Promise<GateResult>;
export function checkAutomationAreaGate(
  raw: unknown, expectedCases: TestCase[], workspaceDir: string, allAreaCases?: TestCase[], opts?: AutomationGateOptions & { verifyStimulusDeletion?: undefined },
): GateResult;
export function checkAutomationAreaGate(
  raw: unknown,
  expectedCases: TestCase[],
  workspaceDir: string,
  allAreaCases?: TestCase[],
  opts: AutomationGateOptions & { verifyStimulusDeletion?: VerifyStimulusDeletion } = {},
): GateResult | Promise<GateResult> {
  const { result, out, rows } = judgeAutomationArea(raw, expectedCases, workspaceDir, allAreaCases, opts);
  const write = (): void => {
    if (!out || rows.length === 0) return;
    writeMappingFiles(workspaceDir, `work/mapping/${out.kind}-${out.area}.json`, rows, `work/mapping/${out.kind}-${out.area}.md`);
  };
  const verify = opts.verifyStimulusDeletion;
  if (!verify) {
    if (result.ok) write();
    return result;
  }
  return (async () => {
    if (!result.ok || !out) return result;
    const errors: string[] = [];
    const warnings = [...(result.warnings ?? [])];
    for (const c of expectedCases) {
      const contract = c.stimulus_contract;
      const entry = out.specs.find((s) => s.case_id === c.id);
      // A spec that fails on the application as it is has shown something already.
      if (!contract || !DELETION_KINDS.has(contract.kind) || entry?.state !== 'verified' || !entry.spec_path) continue;
      let deletion: { status: StimulusDeletionStatus; detail: string };
      try {
        deletion = await verify(c, entry.spec_path);
      } catch (error) {
        deletion = { status: 'inconclusive', detail: `the check could not run: ${error instanceof Error ? error.message : String(error)}` };
      }
      // Only a known answer goes on: anything else is an error, never a silent pass.
      if (!['sensitive', 'blind', 'inconclusive', 'not-run'].includes(deletion?.status)) {
        errors.push(`error:stimulus-deletion-invalid ${entry.spec_path} (case ${c.id}): the check returned the unknown status ${JSON.stringify(deletion?.status) ?? 'undefined'}`);
        continue;
      }
      for (const row of rows) if (row.case_id === c.id && row.stimulus) Object.assign(row.stimulus, { deletion: deletion.status, detail: deletion.detail });
      if (deletion.status === 'blind') errors.push(`error:stimulus-deletion-blind ${entry.spec_path} (case ${c.id}): ${deletion.detail}. Assert something only the stimulus can cause, for example that the changed source really shows its new value`);
      if (deletion.status === 'inconclusive' || deletion.status === 'not-run') warnings.push(`stimulus-deletion-${deletion.status} ${entry.spec_path} (case ${c.id}): ${deletion.detail}. Whether the spec depends on its stimulus is not shown`);
    }
    if (errors.length === 0) write();
    return routedResult(errors, warnings.length > 0 ? warnings : undefined, []);
  })();
}

/** Every check of the automation gate that runs nothing. Writes nothing. */
export function judgeAutomationArea(
  raw: unknown,
  expectedCases: TestCase[],
  workspaceDir: string,
  allAreaCases: TestCase[] | undefined,
  opts: AutomationGateOptions,
): { result: GateResult; out?: AutomationAreaOutput; rows: SpecMappingRow[] } {
  const schema = validateAutomationAreaOutput(raw);
  if (!schema.ok) return { result: fail(schema.errors), rows: [] };
  const out = raw as AutomationAreaOutput;
  const errors: string[] = [];

  const byCase = new Map(out.specs.map((s) => [s.case_id, s]));
  // Spec paths the loop below already rejected; linting them again would only
  // repeat the same problem in other words.
  const rejectedSpecPaths = new Set<string>();
  const seenSpecPaths = new Map<string, string>();
  for (const entry of out.specs) {
    // Asked of every entry, also one for a case that nobody expects.
    if (entry.extra_spec_paths !== undefined) errors.push(`case ${entry.case_id}: extra_spec_paths is written by the orchestrator only`);
    if (!entry.spec_path) continue;
    const previousCase = seenSpecPaths.get(entry.spec_path);
    if (previousCase && previousCase !== entry.case_id) {
      errors.push(`spec file ${entry.spec_path} is shared by cases ${previousCase} and ${entry.case_id}`);
    } else {
      seenSpecPaths.set(entry.spec_path, entry.case_id);
    }
  }
  for (const c of expectedCases) {
    const entry = byCase.get(c.id);
    if (!entry) {
      errors.push(`ready case ${c.id} was left out of automation output`);
      continue;
    }
    if (entry.state === 'not-automated' || entry.state === 'not-in-app') {
      // A needs-flow-verification case is automated and run like any other:
      // only its own steps can show whether the feature appears (Day 10).
      if (opts.flowVerificationCases?.has(c.id)) {
        errors.push(`case ${c.id}: needs flow verification, so it must be automated and run (state verified or failed), not ${entry.state}`);
      }
      if (entry.missing_need && EXCUSE_RE.test(entry.missing_need)) {
        errors.push(`case ${c.id}: invalid non-technical excuse in missing_need ("${entry.missing_need}")`);
      }
      continue;
    }
    // verified or failed MUST have an existing spec containing a real Playwright test()
    if (!entry.spec_path) {
      errors.push(`case ${c.id}: missing spec_path`);
      continue;
    }
    if (!SPEC_PATH_RE.test(entry.spec_path)) {
      errors.push(`case ${c.id}: invalid spec_path (${entry.spec_path})`);
      continue;
    }
    const absSpec = path.resolve(workspaceDir, entry.spec_path);
    const webRoot = path.resolve(workspaceDir, 'e2e', 'web');
    if (path.dirname(absSpec) !== webRoot || !fs.existsSync(absSpec)) {
      errors.push(`case ${c.id}: spec file does not exist (${entry.spec_path})`);
      rejectedSpecPaths.add(entry.spec_path);
      continue;
    }
    try {
      assertNoWorkspaceSymlinkEscape(workspaceDir, [absSpec]);
      if (!fs.realpathSync(absSpec).startsWith(`${fs.realpathSync(webRoot)}${path.sep}`)) {
        errors.push(`case ${c.id}: spec path escapes e2e/web (${entry.spec_path})`);
        rejectedSpecPaths.add(entry.spec_path);
        continue;
      }
    } catch (error) {
      errors.push(`case ${c.id}: unsafe spec path (${(error as Error).message})`);
      rejectedSpecPaths.add(entry.spec_path);
      continue;
    }
    const specText = fs.readFileSync(absSpec, 'utf8');
    if (!/\btest\s*\(/.test(specText)) {
      errors.push(`case ${c.id}: spec file ${entry.spec_path} contains no test(...) block`);
    }
    const loosened = findLoosenedTimeThreshold(c, specText);
    if (loosened) errors.push(loosened);
  }

  // Deterministic 1-to-1 case item <-> spec assertion mapping check
  const mapping = checkAndBuildAreaMapping(out, expectedCases, workspaceDir, allAreaCases);
  errors.push(...mapping.errors);
  // The same lint the broker's spec_lint tool runs (headers, tags, forbidden
  // constructs, service modes, test ids, imported helpers). Item mapping and
  // AST findings are reported by the mapping check above whenever it analyzed
  // the spec, so they are taken from the lint only for specs it skipped.
  const expectedIds = new Set(expectedCases.map((c) => c.id));
  const mappedSpecPaths = new Set(
    expectedCases.flatMap((c) => {
      const entry = byCase.get(c.id);
      return entry?.spec_path && entry.state !== 'not-automated' && entry.state !== 'not-in-app' && collectCaseItems(c).length > 0
        ? [entry.spec_path]
        : [];
    }),
  );
  const lintedSpecPaths = new Set<string>();
  for (const entry of out.specs) {
    if (entry.state === 'not-automated' || entry.state === 'not-in-app') continue;
    if (!entry.spec_path || !SPEC_PATH_RE.test(entry.spec_path)) continue;
    if (rejectedSpecPaths.has(entry.spec_path) || lintedSpecPaths.has(entry.spec_path)) continue;
    lintedSpecPaths.add(entry.spec_path);
    const lint = lintSpecFile(workspaceDir, entry.spec_path, allAreaCases ?? expectedCases, expectedIds, {
      ...(opts.profile === undefined ? {} : { profile: opts.profile }),
      ...(opts.flowVerifiedTestIds === undefined ? {} : { flowVerifiedTestIds: opts.flowVerifiedTestIds.get(entry.case_id) ?? new Set<string>() }),
    });
    for (const problem of lint.problems) {
      if (problem.rule === 'mapping') continue;
      if (problem.message.startsWith('AST ') && mappedSpecPaths.has(entry.spec_path)) continue;
      errors.push(`${entry.spec_path}:${problem.line} ${problem.rule}: ${problem.message}`);
    }
  }

  const routed = opts.routeWarnings ? rereadFeedback(mapping.rereads).map(({ message }) => message) : [];
  const warnings = rereadWarnings(mapping.rereads, out.warning_opt_outs).map(({ message }) => message);
  return { result: routedResult(errors, warnings.length > 0 ? warnings : undefined, routed), out, rows: mapping.rows };
}

// ------------------------------------------------------------------ 6. Triage & Audit Gates

export type TriageGateOptions = {
  /** The execution every failing case's packet must come from. */
  currentExecutionId?: string;
  /** Per-case execution ids, when cases were last run by different executions (approved repair reruns). */
  caseExecutionIds?: Record<string, string>;
  caseDefinitions?: TestCase[];
  requireObservedQuote?: boolean;
  statementIds?: Set<string> | string[];
  ticketKeys?: Set<string> | string[];
  /** Cases blocked by a missing test id: testability-judge owns them, so they get no repair request. */
  missingTestIdCases?: Set<string> | string[];
  /** The paths the job may read, where they are fewer than triage-drafter's `reads:` (a Stage 7 shard). Default: that list, without the shard files. */
  readScope?: readonly string[];
  /** Stage 7 shard only: the failing cases its drafts may name and whose evidence they may cite. */
  shardCaseIds?: readonly string[];
};

const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]/g;
/** Quote comparison: no ANSI colour codes, whitespace collapsed. */
export function normalizeQuoteText(value: string): string {
  return value.replace(ANSI_RE, '').replace(/\s+/g, ' ').trim();
}

function jsonStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) jsonStrings(v, out);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) jsonStrings(v, out);
  return out;
}

/** A workspace JSON file's picked strings, read as a strict regular file (no symlink in any segment). */
function readJsonSet(workspaceDir: string, relative: string, pick: (parsed: unknown) => string[]): Set<string> {
  const parsed = readJsonFile<unknown>(workspaceDir, relative);
  if (parsed === null) return new Set();
  try { return new Set(pick(parsed)); } catch { return new Set(); }
}

/**
 * The workspace paths triage-drafter may read (roles.yaml `reads:`): a path
 * ending in `/` is a folder grant, anything else one file. An evidence
 * reference outside this list is refused by spelling alone, before any file
 * is looked up, so the gate never reveals whether such a file exists or how
 * many lines it has. An unloadable manifest grants nothing (fail closed).
 */
function triageDrafterReads(): string[] {
  try {
    const role = loadRolesManifest().roles['triage-drafter'];
    return role ? resolveRoleReads(role).filter((read) => read !== TRIAGE_SHARDS_DIR && !read.includes('<') && !read.includes('*')) : [];
  } catch {
    return [];
  }
}

export function inReadScope(reads: readonly string[], rel: string): boolean {
  return reads.some((read) => (read.endsWith('/') ? rel.startsWith(read) : rel === read));
}

/**
 * A file evidence reference, parsed by spelling only: `#fragment` and a
 * `:line` (or `:start-end`) suffix are split off, and the rest is the
 * canonical workspace-relative path (`./work//evidence/x` is
 * `work/evidence/x`). Absolute paths, NUL bytes and `..` segments are null.
 */
export function parseEvidenceFileRef(ref: string): { rel: string; line?: number } | null {
  let clean = ref.replaceAll('\\', '/').replace(/#.*$/, '');
  let line: number | undefined;
  const lineMatch = /:(\d+)(?:-\d+)?$/.exec(clean);
  if (lineMatch) { line = Number(lineMatch[1]); clean = clean.slice(0, lineMatch.index); }
  if (!clean || clean.includes('\0') || clean.startsWith('/') || path.isAbsolute(clean) || clean.split('/').includes('..')) return null;
  const rel = path.posix.normalize(clean).replace(/^(?:\.\/)+/, '');
  if (!rel || rel === '.' || rel.startsWith('../') || rel.endsWith('/')) return null;
  return { rel, line };
}

/** The case a file directly under work/evidence/ belongs to, by the canonical spelling of its path. */
function evidenceCaseOf(rel: string): string | null {
  return /^work\/evidence\/([^/.]+)\./.exec(rel)?.[1] ?? null;
}

const NOT_REACHED_SLICE_RE = /^work\/triage-shards\/[^/]+\/not-reached\.json$/;
const TESTABILITY_RE = /^work\/(?:triage-shards\/[^/]+\/)?testability\.json$/;
const AREA_CASES_RE = /^work\/cases\/[^/]+\.json$/;
const ANNOUNCEMENT_FILES: ReadonlySet<string> = new Set(['work/watch.json', 'inputs/tracker/all-tickets.json']);

/**
 * The texts of a cited file that a draft may quote as what was observed:
 * - a file under work/evidence/ (the packet keeps the first 4,000 characters of
 *   the error context);
 * - the page text on which a testability decision rests. It is all there is for
 *   a missing feature that no failing case shows.
 * A clarification that names no failing case reports no behaviour of the
 * application. It says what the sources leave open, so it quotes the record of
 * that: a clarification of the case file, a ticket or a chat message. No other
 * draft may, because what a source expects is not an observation.
 * Everything else holds nothing to quote: triage's own output, the cases, the
 * other inputs and the raw run logs.
 */
function quotableTexts(draft: Pick<TriageOutput['drafts'][number], 'kind' | 'failing_cases'>, rel: string, text: string): string[] {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { /* not JSON after all */ }
  if (rel.startsWith('work/evidence/')) return rel.endsWith('.json') && parsed !== undefined ? jsonStrings(parsed) : [text];
  const listOf = (key: string): unknown[] => {
    const list = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>)[key] : undefined;
    return Array.isArray(list) ? list : [];
  };
  if (TESTABILITY_RE.test(rel)) return listOf('decisions').flatMap((d) => jsonStrings((d as { page_text_evidence?: unknown } | null)?.page_text_evidence));
  if (draft.kind !== 'clarification' || draft.failing_cases.length > 0) return [];
  if (AREA_CASES_RE.test(rel)) return jsonStrings(listOf('clarifications'));
  return ANNOUNCEMENT_FILES.has(rel) ? jsonStrings(parsed) : [];
}

/**
 * What only a Stage 7 shard has to keep to. A path is judged by its spelling, so a
 * reference to a file of another shard is refused whether or not that file exists.
 */
function shardProblems(out: TriageOutput, shardCaseIds: readonly string[]): string[] {
  const own = new Set(shardCaseIds);
  const errors: string[] = [];
  for (const { owner, refs } of [
    ...out.findings.map((f) => ({ owner: `finding ${f.case_id}`, refs: f.evidence_refs })),
    ...out.drafts.map((d) => ({ owner: `draft ${d.id}`, refs: d.evidence_refs })),
  ]) {
    // The slice says why cases have no result. It is no evidence, and nobody after the merge can open it.
    for (const ref of refs) if (NOT_REACHED_SLICE_RE.test(parseEvidenceFileRef(ref)?.rel ?? '')) errors.push(`${owner} cites ${ref}, which is context only and no evidence`);
  }
  for (const d of out.drafts) {
    for (const caseId of d.failing_cases) if (!own.has(caseId)) errors.push(`draft ${d.id} names ${caseId}, which is not a failing case of this triage shard`);
    for (const ref of d.evidence_refs) {
      const caseId = evidenceCaseOf(parseEvidenceFileRef(ref)?.rel ?? '');
      if (caseId !== null && !own.has(caseId)) errors.push(`draft ${d.id} cites evidence of ${caseId}, which is not a failing case of this triage shard: ${ref}`);
    }
  }
  return errors;
}

export function checkTriageGate(
  raw: unknown,
  failingCaseIds: string[],
  workspaceDir: string,
  opts: TriageGateOptions = {},
): GateResult {
  const schema = validateTriageOutput(raw);
  if (!schema.ok) return fail(schema.errors);
  const out = raw as TriageOutput;
  const errors: string[] = [];

  const triaged = new Set(out.findings.map((f) => f.case_id));
  for (const id of failingCaseIds) {
    if (!triaged.has(id)) errors.push(`failing case ${id} missing from triage findings`);
  }

  const root = path.resolve(workspaceDir);
  const caseById = new Map((opts.caseDefinitions ?? []).map((c) => [c.id, c]));
  if (caseById.size === 0) {
    // Case outputs sit in agent-writable work/: a symlink in any segment, a
    // special file or a real path outside the workspace is never read.
    for (const file of listRegularFiles(root, 'work/cases', '.json')) {
      const parsed = readJsonFile<{ cases?: unknown }>(root, `work/cases/${file.name}`);
      if (!parsed || !Array.isArray(parsed.cases)) continue; // malformed case output is reported by its own gate
      for (const c of parsed.cases as TestCase[]) if (c && typeof c.id === 'string') caseById.set(c.id, c);
    }
  }
  const itemIds = new Set([...caseById.values()].flatMap((c) => collectCaseItems(c).map((item) => item.id)));

  // An evidence reference is a case id, a check item id, or a file in
  // triage-drafter's own `reads:` (optionally with a #fragment or :line
  // suffix). A file outside that scope is refused by its spelling before any
  // lookup; one inside it must be a strict regular file with no symlink in
  // any segment and a real path inside the workspace (safe-fs).
  let readScope: string[] | null = null;
  const triageReads = (): string[] => (readScope ??= opts.readScope ? [...opts.readScope] : triageDrafterReads());
  type FileRef = { abs: string; rel: string; line?: number };
  type RefStatus = { status: 'id' } | { status: 'file'; file: FileRef } | { status: 'out-of-scope' } | { status: 'missing' };
  const classifyRef = (ref: string): RefStatus => {
    if (caseById.has(ref) || itemIds.has(ref)) return { status: 'id' };
    const parsed = parseEvidenceFileRef(ref);
    if (!parsed || !inReadScope(triageReads(), parsed.rel)) return { status: 'out-of-scope' };
    const abs = resolveRegularFile(root, parsed.rel);
    if (!abs) return { status: 'missing' };
    return { status: 'file', file: { abs, rel: parsed.rel, ...(parsed.line === undefined ? {} : { line: parsed.line }) } };
  };
  const resolveFile = (ref: string): FileRef | null => {
    const result = classifyRef(ref);
    return result.status === 'file' ? result.file : null;
  };
  /** null when the reference resolves; otherwise why it does not. */
  const refProblem = (ref: string): 'out-of-scope' | 'missing' | null => {
    const result = classifyRef(ref);
    if (result.status === 'id') return null;
    if (result.status !== 'file') return result.status;
    const { file } = result;
    if (file.line === undefined) return null;
    const text = readRegularFile(root, file.rel);
    if (text === null) return 'missing';
    return file.line >= 1 && file.line <= text.split('\n').length ? null : 'missing';
  };
  const refError = (owner: string, ref: string, problem: 'out-of-scope' | 'missing', missingText: string): string =>
    problem === 'out-of-scope'
      ? `${owner} cites ${ref}, which is not a case id, a check item id or a file in triage-drafter's reads (${triageReads().join(', ')})`
      : `${owner} ${missingText}: ${ref}`;
  const packetPath = (caseId: string): string => `work/evidence/${caseId}.json`;
  const snapshotPath = (caseId: string): string => `work/evidence/${caseId}.aria-snapshot.md`;
  // A file directly under work/evidence/ belongs to the case its name starts
  // with, however the reference is spelled (`./work/...`, `work//evidence/...`).
  const evidenceOwner = (ref: string): string | null => {
    const file = resolveFile(ref);
    return file ? evidenceCaseOf(file.rel) : null;
  };
  const readPacket = (caseId: string): Record<string, unknown> | null => {
    const parsed = readJsonFile<unknown>(root, packetPath(caseId));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  };
  const expectedExecution = (caseId: string): string | undefined => opts.caseExecutionIds?.[caseId] ?? opts.currentExecutionId;
  const grounded = opts.currentExecutionId !== undefined || opts.caseExecutionIds !== undefined;
  const failing = new Set(failingCaseIds);
  const missingTestIdCases = new Set(opts.missingTestIdCases ?? []);

  for (const f of out.findings) {
    for (const ref of f.evidence_refs) {
      const problem = refProblem(ref);
      if (problem) errors.push(refError(`finding ${f.case_id}`, ref, problem, 'references non-existent evidence file'));
      const owner = evidenceOwner(ref);
      if (owner && owner !== f.case_id) errors.push(`finding ${f.case_id} cites another case's packet: ${ref}`);
    }
    // Triage explains this execution's failures only.
    if (grounded && !failing.has(f.case_id)) errors.push(`finding ${f.case_id} is for a case that ${opts.shardCaseIds === undefined ? 'did not fail in this execution' : 'another part of the triage owns, or that did not fail'}`);
    if (grounded && failing.has(f.case_id)) {
      if (!f.evidence_refs.some((ref) => ref.replace(/[#:].*$/, '') === packetPath(f.case_id))) {
        errors.push(`finding ${f.case_id} must cite its own packet ${packetPath(f.case_id)}`);
      }
      const packet = readPacket(f.case_id);
      const expected = expectedExecution(f.case_id);
      if (!packet) errors.push(`finding ${f.case_id} packet ${packetPath(f.case_id)} is missing or unreadable`);
      else if (expected !== undefined && packet.execution_id !== expected) {
        errors.push(`finding ${f.case_id} cites a packet from execution ${String(packet.execution_id)}, not the current execution ${expected}`);
      }
    }
    if (f.repair) {
      const c = caseById.get(f.case_id);
      if (c) {
        const expectedSurface = c.type === 'api' ? 'api' : 'web';
        if (f.repair.surface !== expectedSurface) errors.push(`finding ${f.case_id} repair.surface ${f.repair.surface} does not match the ${c.type} case (expected ${expectedSurface})`);
      }
      if (!failing.has(f.case_id) && grounded) errors.push(`finding ${f.case_id} requests a repair for a case that did not fail in this execution`);
      if (missingTestIdCases.has(f.case_id)) errors.push(`finding ${f.case_id} requests a repair for a case blocked by a missing test id; testability-judge decides it (a bug draft or test id request), never a repair`);
      for (const id of f.repair.item_ids) if (!id.startsWith(`${f.case_id}.`)) errors.push(`finding ${f.case_id} repair names another case's check item ${id}`);
      const refs = [f.repair.evidence.error_context_ref, f.repair.evidence.aria_snapshot_ref, f.repair.evidence.screenshot_ref].filter((r): r is string => typeof r === 'string');
      for (const ref of refs) {
        const problem = refProblem(ref);
        if (problem) errors.push(refError(`finding ${f.case_id} repair evidence`, ref, problem, 'does not exist'));
        const owner = evidenceOwner(ref);
        if (owner && owner !== f.case_id) errors.push(`finding ${f.case_id} repair evidence belongs to another case: ${ref}`);
      }
      // The error context and the snapshot are the case's own files, spelled exactly.
      const exact: Array<[string, string | undefined, string]> = [
        ['error_context_ref', f.repair.evidence.error_context_ref, packetPath(f.case_id)],
        ['aria_snapshot_ref', f.repair.evidence.aria_snapshot_ref, snapshotPath(f.case_id)],
      ];
      for (const [field, ref, expected] of exact) {
        if (ref !== undefined && ref !== expected) errors.push(`finding ${f.case_id} repair ${field} must be exactly ${expected}, not ${ref}`);
      }
    }
  }

  const statementIds = opts.statementIds
    ? new Set(opts.statementIds)
    : readJsonSet(root, 'inputs/statement-inventory.json', (parsed) =>
        ((parsed as { statements?: Array<{ id?: unknown }> }).statements ?? []).flatMap((s) => (typeof s.id === 'string' ? [s.id] : [])));
  const ticketKeys = opts.ticketKeys
    ? new Set(opts.ticketKeys)
    : readJsonSet(root, 'inputs/tracker/all-tickets.json', (parsed) =>
        ((parsed as { tickets?: Array<{ key?: unknown }> }).tickets ?? []).flatMap((t) => (typeof t.key === 'string' ? [t.key] : [])));

  for (const d of out.drafts) {
    for (const ref of d.evidence_refs) {
      const problem = refProblem(ref);
      if (problem) errors.push(refError(`draft ${d.id}`, ref, problem, 'references non-existent evidence file'));
    }
    if (grounded && opts.shardCaseIds === undefined) {
      for (const caseId of d.failing_cases) {
        if (!failing.has(caseId)) errors.push(`draft ${d.id} cites ${caseId}, which did not fail in this execution`);
      }
    }
    if (statementIds.size > 0 || ticketKeys.size > 0) {
      for (const source of d.violated_sources) {
        if (!statementIds.has(source) && !ticketKeys.has(source)) errors.push(`draft ${d.id} cites ${source}, which is neither a statement id nor a ticket key`);
      }
    }
    const quote = typeof d.observed_quote === 'string' ? d.observed_quote : '';
    if (opts.requireObservedQuote && !quote.trim()) errors.push(`draft ${d.id} must include observed_quote`);
    if (quote.trim()) {
      const needle = normalizeQuoteText(quote);
      const found = d.evidence_refs.some((ref) => {
        // `rel` is the path safe-fs verified: no symlink in any segment, so a
        // link under work/evidence/ can never pull in another workspace file.
        const file = resolveFile(ref);
        const text = file && readRegularFile(root, file.rel);
        return typeof text === 'string' && quotableTexts(d, file!.rel, text).some((h) => normalizeQuoteText(h).includes(needle));
      });
      if (!found) errors.push(`draft ${d.id} observed_quote not found in its cited evidence: "${quote}"`);
    }
  }
  if (opts.shardCaseIds !== undefined) errors.push(...shardProblems(out, opts.shardCaseIds));
  return errors.length ? fail(errors) : ok();
}

export type AuditGateOptions = {
  scope?: 'area' | 'triage' | 'all';
  expectedFindings?: number;
  /** Grounded mode: resolve typed target_refs and verify evidence_quote. */
  workspaceDir?: string;
  /** The shard's area when scope is 'area'. */
  area?: string;
  /** Defaults to Boolean(workspaceDir). */
  grounded?: boolean;
  /** Adapter tool calls, used only to cross-check the auditor's self-reported counts. */
  toolTrace?: Array<{ tool: string; input?: unknown }>;
};

type ParsedAuditTarget =
  | { kind: 'case'; caseId: string }
  | { kind: 'item'; caseId: string; itemId: string }
  | { kind: 'spec'; file: string; line: number }
  | { kind: 'finding'; ref: string };

// The auditor reads only Playwright files under e2e/web/ (roles.yaml
// `auditor.reads`), so a spec target is that canonical relative spelling:
// no `./`, `//`, `..`, backslash or absolute path.
const AUDIT_SPEC_FILE_RE = /^e2e\/web\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.(?:[cm]?[jt]sx?)$/;
/** A quote must carry at least this many letters or digits, so `"."` or `"("` cannot ground a claim. */
const MIN_QUOTE_WORD_CHARS = 4;

export function parseAuditTarget(ref: string): ParsedAuditTarget | null {
  const caseMatch = /^case:([a-z][a-z0-9-]*-\d{3})$/.exec(ref);
  if (caseMatch) return { kind: 'case', caseId: caseMatch[1] };
  const itemMatch = /^item:(([a-z][a-z0-9-]*-\d{3})\.\d+\.[a-z]+)$/.exec(ref);
  if (itemMatch) return { kind: 'item', caseId: itemMatch[2], itemId: itemMatch[1] };
  // finding:<case id> names a triage finding (or the drafts for that failing
  // case); finding:<draft id> names a draft that has no failing case, such as
  // a clarification or an env note.
  const findingMatch = /^finding:([A-Za-z0-9][A-Za-z0-9._-]*)$/.exec(ref);
  if (findingMatch) return { kind: 'finding', ref: findingMatch[1] };
  const specMatch = /^spec:(.+):(\d+)$/.exec(ref);
  if (specMatch) {
    const file = specMatch[1];
    const line = Number(specMatch[2]);
    if (!AUDIT_SPEC_FILE_RE.test(file) || !Number.isSafeInteger(line) || line < 1) return null;
    return { kind: 'spec', file, line };
  }
  return null;
}

function auditTargetFiles(toolTrace: Array<{ tool: string; input?: unknown }>): string[] {
  const files = new Set<string>();
  for (const call of toolTrace) {
    if (typeof call.tool !== 'string' || call.tool.toLowerCase() !== 'read') continue;
    let input: unknown = call.input;
    if (typeof input === 'string') {
      const trimmed = input.trim();
      if (trimmed.startsWith('{')) {
        try { input = JSON.parse(trimmed); } catch { input = trimmed; }
      } else {
        input = trimmed;
      }
    }
    if (typeof input === 'string') {
      if (input) files.add(input.replace(/^file:\/\//, ''));
      continue;
    }
    if (input && typeof input === 'object' && !Array.isArray(input)) {
      for (const key of ['filePath', 'file_path', 'path', 'file', 'filename']) {
        const value = (input as Record<string, unknown>)[key];
        if (typeof value === 'string' && value) files.add(value);
      }
    }
  }
  return [...files];
}

/** A file's text and, for JSON, every string value in it, so a quote needs no JSON escaping. */
function quoteHaystacks(file: string, text: string): string[] {
  if (!file.endsWith('.json')) return [text];
  try {
    return [text, ...jsonStrings(JSON.parse(text))];
  } catch {
    return [text];
  }
}

export function checkAuditGate(raw: unknown, opts: AuditGateOptions = {}): GateResult {
  const schema = validateAuditOutput(raw);
  if (!schema.ok) return fail(schema.errors);
  const audit = raw as AuditOutput;
  const errors: string[] = [];
  const warnings: string[] = [];
  const scope = opts.scope ?? 'all';
  if (scope === 'triage') {
    if ((opts.expectedFindings ?? 0) > 0 && audit.checks_performed.findings_checked === 0) {
      errors.push('triage auditor checked zero findings/drafts');
    }
  } else if (audit.checks_performed.cases_checked === 0 && audit.checks_performed.specs_checked === 0) {
    errors.push('auditor checked zero cases and zero specs');
  }

  const grounded = opts.grounded ?? Boolean(opts.workspaceDir);
  if (grounded && !opts.workspaceDir) {
    errors.push('grounded audit gate requires a workspaceDir');
  }
  if (grounded && opts.workspaceDir) {
    const root = path.resolve(opts.workspaceDir);
    // Every read refuses a symlink anywhere in the path, a special file and a
    // file outside the workspace (safe-fs, the same rule as the sandbox).
    const readText = (relative: string): string | null => readRegularFile(root, relative);

    // An area shard reads only its own work/cases/<area>.json (roles.yaml
    // `auditor.reads.area`), so the gate loads that one file and never another
    // area's cases: a foreign case id gets the same answer whether it exists or not.
    const areaShard = scope === 'area' && Boolean(opts.area);
    const caseFiles = areaShard
      ? [`${opts.area}.json`]
      : listRegularFiles(root, 'work/cases', '.json').map((file) => file.name);
    const caseById = new Map<string, { caseDef: TestCase; area: string }>();
    for (const name of caseFiles) {
      const text = readText(`work/cases/${name}`);
      if (text === null) continue;
      try {
        const parsed = JSON.parse(text) as AreaCasesOutput;
        const area = typeof parsed.area === 'string' && parsed.area ? parsed.area : name.replace(/\.json$/, '');
        for (const caseDef of Array.isArray(parsed.cases) ? parsed.cases : []) {
          if (caseDef && typeof caseDef.id === 'string') caseById.set(caseDef.id, { caseDef, area });
        }
      } catch {
        // A malformed area output is reported by its own gate.
      }
    }

    // Stage 8 writes the consolidated table right before the audit; an area
    // shard's rows are its own `area` rows, never a guess from a file name.
    const mappingRowsByItem = new Map<string, SpecMappingRow>();
    for (const row of readMappingRows(root)) {
      if (scope === 'area' && row.area !== opts.area) continue;
      mappingRowsByItem.set(`${row.case_id}\u0000${row.item_id}`, row);
    }
    // The e2e/web files an area shard may cite are exactly the ones its jail
    // lets it read (resolveShardReadScope): the specs its own mapping names,
    // the helpers they import, and e2e/web/support.ts.
    let areaSpecs: Set<string> | null = null;
    if (scope === 'area' && opts.area) {
      try {
        areaSpecs = new Set(auditorAreaWebFiles(root, opts.area));
      } catch {
        areaSpecs = new Set();
      }
    }

    const statementTexts = new Map<string, string>();
    const inventoryText = readText('inputs/statement-inventory.json');
    if (inventoryText !== null) {
      try {
        const parsed = JSON.parse(inventoryText) as { statements?: Array<{ id?: unknown; text?: unknown }> };
        for (const statement of Array.isArray(parsed.statements) ? parsed.statements : []) {
          if (typeof statement?.id === 'string' && typeof statement.text === 'string') statementTexts.set(statement.id, statement.text);
        }
      } catch {
        // A malformed inventory is a strategy-gate problem, not an audit crash.
      }
    }
    const citedTexts = (ids: unknown[]): string[] =>
      [...new Set(ids)].flatMap((id) => {
        const text = typeof id === 'string' ? statementTexts.get(id) : undefined;
        return text === undefined ? [] : [text];
      });

    // finding: targets are refused for an area shard, which never reads triage.
    const triageText = areaShard ? null : readText('work/triage.json');
    let triageFindings: Array<Record<string, unknown>> = [];
    let triageDrafts: Array<Record<string, unknown>> = [];
    if (triageText !== null) {
      try {
        const parsed = JSON.parse(triageText) as { findings?: unknown; drafts?: unknown };
        if (Array.isArray(parsed.findings)) triageFindings = parsed.findings.filter((f): f is Record<string, unknown> => Boolean(f) && typeof f === 'object');
        if (Array.isArray(parsed.drafts)) triageDrafts = parsed.drafts.filter((d): d is Record<string, unknown> => Boolean(d) && typeof d === 'object');
      } catch {
        // Triage's own gate reports malformed output.
      }
    }
    // The evidence a triage auditor reads: a cited file directly under
    // work/evidence/ (packet, aria snapshot), never triage's or the audit's own output.
    const evidenceTexts = (refs: unknown): string[] => {
      const out: string[] = [];
      for (const ref of Array.isArray(refs) ? refs : []) {
        if (typeof ref !== 'string') continue;
        // The triage gate accepts `./work/...` or `work//evidence/...`; use the canonical spelling.
        const rel = path.posix.normalize(ref.replaceAll('\\', '/').replace(/#.*$/, '').replace(/:\d+(?:-\d+)?$/, ''));
        if (!/^work\/evidence\/[^/]+$/.test(rel)) continue;
        const text = readText(rel);
        if (text !== null) out.push(...quoteHaystacks(rel, text));
      }
      return out;
    };
    const caseEvidence = (caseId: string): string[] =>
      evidenceTexts([`work/evidence/${caseId}.json`, `work/evidence/${caseId}.aria-snapshot.md`]);

    for (const disagreement of audit.disagreements) {
      const quote = typeof disagreement.evidence_quote === 'string' ? disagreement.evidence_quote : '';
      if (!quote.trim()) {
        errors.push(`auditor disagreement ${disagreement.id}: evidence_quote is required in grounded mode for target ${disagreement.target_ref}`);
        continue;
      }
      const needle = normalizeQuoteText(quote);
      if ((needle.match(/[\p{L}\p{N}]/gu) ?? []).length < MIN_QUOTE_WORD_CHARS) {
        errors.push(
          `auditor disagreement ${disagreement.id}: evidence_quote "${quote}" is too short to find again; copy at least a few words from ${disagreement.target_ref}`,
        );
        continue;
      }
      const parsed = parseAuditTarget(disagreement.target_ref);
      if (!parsed) {
        errors.push(
          `auditor disagreement ${disagreement.id}: target_ref must be typed (case:<case id>, item:<case>.<step>.<letter>, spec:e2e/web/<file>:<line>, finding:<case id or draft id>), got "${disagreement.target_ref}"`,
        );
        continue;
      }
      if (scope === 'area' && parsed.kind === 'finding') {
        errors.push(`auditor disagreement ${disagreement.id}: finding:${parsed.ref} is not an area target; use case:, item:, or spec: (finding: belongs to the triage audit)`);
        continue;
      }
      if (scope === 'triage' && parsed.kind !== 'finding') {
        errors.push(`auditor disagreement ${disagreement.id}: a triage audit must target finding:<case id or draft id>, got "${disagreement.target_ref}"`);
        continue;
      }

      const haystacks: string[] = [];
      if (parsed.kind === 'case' || parsed.kind === 'item') {
        const entry = caseById.get(parsed.caseId);
        if (!entry) {
          // Decided by the id's spelling alone: an area shard learns nothing
          // about which foreign case ids exist.
          const foreign = areaShard && !parsed.caseId.startsWith(`${opts.area}-`);
          errors.push(
            foreign
              ? `auditor disagreement ${disagreement.id}: target_ref ${disagreement.target_ref} is outside area ${opts.area}`
              : `auditor disagreement ${disagreement.id}: target_ref ${disagreement.target_ref} does not resolve to a case in work/cases/`,
          );
          continue;
        }
        if (scope === 'area') {
          if (!opts.area) {
            errors.push(`auditor disagreement ${disagreement.id}: target_ref ${disagreement.target_ref} needs area scope to name its shard`);
            continue;
          }
          if (entry.area !== opts.area) {
            errors.push(`auditor disagreement ${disagreement.id}: target_ref ${disagreement.target_ref} is outside area ${opts.area}`);
            continue;
          }
        }
        const steps = Array.isArray(entry.caseDef.steps) ? entry.caseDef.steps : [];
        if (parsed.kind === 'case') {
          const sources = steps.flatMap((step) => [
            ...(Array.isArray(step?.sources) ? step.sources : []),
            ...(Array.isArray(step?.items) ? step.items.flatMap((item) => (item ? getItemSources(item) : [])) : []),
          ]);
          haystacks.push(...jsonStrings(entry.caseDef), ...citedTexts(sources));
        } else {
          let foundItem: CaseCheckItem | null = null;
          let foundStep: TestCase['steps'][number] | null = null;
          for (const step of steps) {
            const item = (Array.isArray(step?.items) ? step.items : []).find((candidate) => candidate?.id === parsed.itemId);
            if (item) {
              foundItem = item;
              foundStep = step;
              break;
            }
          }
          if (!foundItem || !foundStep) {
            errors.push(`auditor disagreement ${disagreement.id}: target_ref ${disagreement.target_ref} does not resolve to a check item in case ${parsed.caseId}`);
            continue;
          }
          // The item, its step's own action and expectation (never a sibling
          // item), the statements it cites, and its mapped assertion lines.
          haystacks.push(...jsonStrings(foundItem));
          if (foundItem.expected_value !== undefined) haystacks.push(String(foundItem.expected_value));
          for (const value of [foundStep.action, foundStep.expected]) if (typeof value === 'string') haystacks.push(value);
          haystacks.push(
            ...citedTexts([
              ...getItemSources(foundItem),
              ...(Array.isArray(foundStep.sources) ? foundStep.sources : []),
            ]),
          );
          const mappingRow = mappingRowsByItem.get(`${parsed.caseId}\u0000${parsed.itemId}`);
          if (mappingRow) {
            haystacks.push(...jsonStrings(mappingRow));
            for (const assertion of Array.isArray(mappingRow.assertions) ? mappingRow.assertions : []) {
              if (typeof assertion?.file !== 'string' || !AUDIT_SPEC_FILE_RE.test(assertion.file)) continue;
              const fileText = readText(assertion.file);
              if (fileText === null) continue;
              const lines = fileText.split('\n');
              if (Number.isInteger(assertion.line) && assertion.line >= 1 && assertion.line <= lines.length) haystacks.push(lines[assertion.line - 1]);
            }
          }
        }
      } else if (parsed.kind === 'spec') {
        if (scope === 'area') {
          if (!areaSpecs) {
            errors.push(`auditor disagreement ${disagreement.id}: spec targets need area scope to name their shard`);
            continue;
          }
          if (!areaSpecs.has(parsed.file)) {
            errors.push(`auditor disagreement ${disagreement.id}: target_ref ${disagreement.target_ref} is not a mapped spec file of area ${opts.area}, a helper it imports, or e2e/web/support.ts`);
            continue;
          }
        }
        const text = readText(parsed.file);
        if (text === null) {
          errors.push(`auditor disagreement ${disagreement.id}: target_ref ${disagreement.target_ref} does not resolve to a regular file inside the workspace`);
          continue;
        }
        const lines = text.split('\n');
        if (parsed.line > lines.length) {
          errors.push(`auditor disagreement ${disagreement.id}: target_ref ${disagreement.target_ref} line ${parsed.line} is outside the file (${lines.length} lines)`);
          continue;
        }
        const start = Math.max(1, parsed.line - 5);
        const end = Math.min(lines.length, parsed.line + 5);
        haystacks.push(lines.slice(start - 1, end).join('\n'));
      } else {
        const finding = triageFindings.find((candidate) => candidate.case_id === parsed.ref);
        const draftsForCase = triageDrafts.filter(
          (candidate) => Array.isArray(candidate.failing_cases) && (candidate.failing_cases as unknown[]).includes(parsed.ref),
        );
        const draftById = triageDrafts.find((candidate) => candidate.id === parsed.ref);
        if (!finding && draftsForCase.length === 0 && !draftById) {
          errors.push(`auditor disagreement ${disagreement.id}: target_ref ${disagreement.target_ref} does not resolve to a triage finding, a draft, or a draft for that case`);
          continue;
        }
        if (finding) {
          haystacks.push(...jsonStrings(finding), ...evidenceTexts(finding.evidence_refs), ...caseEvidence(parsed.ref));
        }
        for (const draft of draftsForCase) haystacks.push(...jsonStrings(draft), ...evidenceTexts(draft.evidence_refs));
        if (draftsForCase.length > 0 && !finding) haystacks.push(...caseEvidence(parsed.ref));
        if (draftById) {
          haystacks.push(...jsonStrings(draftById), ...evidenceTexts(draftById.evidence_refs));
          for (const caseId of Array.isArray(draftById.failing_cases) ? draftById.failing_cases : []) {
            if (typeof caseId === 'string' && /^[a-z][a-z0-9-]*-\d{3}$/.test(caseId)) haystacks.push(...caseEvidence(caseId));
          }
        }
      }

      const found = haystacks.some((haystack) => normalizeQuoteText(haystack).includes(needle));
      if (!found) {
        errors.push(
          `auditor disagreement ${disagreement.id}: evidence_quote not found in target ${disagreement.target_ref}: "${quote}"`,
        );
      }
    }

    const toolTrace = opts.toolTrace ?? [];
    if (toolTrace.length > 0) {
      const files = auditTargetFiles(toolTrace);
      const specRead = files.some((file) => /(?:^|\/)e2e\//.test(file) || /(?:^|\/)work\/mapping\//.test(file));
      const triageRead = files.some((file) => /(?:^|\/)work\/triage\.json$/.test(file) || /(?:^|\/)work\/evidence\//.test(file));
      if (audit.checks_performed.specs_checked > 0 && !specRead) {
        warnings.push(`checks_performed.specs_checked is ${audit.checks_performed.specs_checked} but the tool trace shows no spec or mapping read`);
      }
      if (audit.checks_performed.findings_checked > 0 && !triageRead) {
        warnings.push(`checks_performed.findings_checked is ${audit.checks_performed.findings_checked} but the tool trace shows no triage or evidence read`);
      }
    }
  }

  return errors.length ? fail(errors, warnings) : ok(warnings);
}

// ------------------------------------------------------------------ 7. Verify-Gate (Hard Stamp)

export type VerifyStamp = {
  version: 2;
  verifiedAt: string;
  trackerIntact: boolean;
  artifactHashes: Record<string, string>;
};

export function runVerifyGate(meta: WorkspaceMeta): { ok: boolean; errors: string[]; stamp?: VerifyStamp } {
  const errors: string[] = [];
  let trackerIntact = true;

  // 1. Verify tracker files inside workspace were never modified by any agent
  for (const [rel, expectedSha] of Object.entries(meta.trackerHashes)) {
    const abs = path.join(meta.workspaceDir, rel);
    if (!fs.existsSync(abs)) {
      trackerIntact = false;
      errors.push(`tracker file missing: ${rel}`);
      continue;
    }
    const actualSha = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
    if (actualSha !== expectedSha) {
      trackerIntact = false;
      errors.push(`tracker file modified by an agent: ${rel}`);
    }
  }
  for (const [rel, expectedSha] of Object.entries(meta.protectedFileHashes ?? {})) {
    const abs = path.join(meta.workspaceDir, rel);
    if (!fs.existsSync(abs)) {
      errors.push(`protected file missing: ${rel}`);
      continue;
    }
    const actualSha = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
    if (actualSha !== expectedSha) errors.push(`protected file modified by an agent: ${rel}`);
  }

  // 2. Hash every work artifact: structured JSON outputs and rendered reports
  const artifactHashes: Record<string, string> = {};
  const workDir = path.join(meta.workspaceDir, 'work');
  const walkJson = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walkJson(p);
      else if (e.isFile() && (e.name.endsWith('.json') || e.name.endsWith('.md'))) {
        artifactHashes[path.relative(meta.workspaceDir, p)] = crypto
          .createHash('sha256')
          .update(fs.readFileSync(p))
          .digest('hex');
      }
    }
  };
  walkJson(workDir);

  if (errors.length) return { ok: false, errors };

  const stamp: VerifyStamp = {
    version: 2,
    verifiedAt: new Date().toISOString(),
    trackerIntact,
    artifactHashes,
  };
  fs.writeFileSync(path.join(meta.controlDir, 'verify-stamp.json'), JSON.stringify(stamp, null, 2) + '\n');
  return { ok: true, errors: [], stamp };
}
