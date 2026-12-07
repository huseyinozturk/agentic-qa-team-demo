// Deterministic mechanical gates. No model can override a failing gate.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  validateWatchOutput,
  validateStrategyOutput,
  validateAreaCasesOutput,
  validateTestabilityOutput,
  validateAutomationAreaOutput,
  validateTriageOutput,
  validateAuditOutput,
  type WatchOutput,
  type StrategyOutput,
  type StrategyGroup,
  type AreaCasesOutput,
  type StatementPart,
  type TestCase,
  type AutomationAreaOutput,
  type TriageOutput,
  type AuditOutput,
} from '../schemas.ts';
import type { StatementEntry, WorkspaceMeta } from './workspace.ts';
import { checkAndBuildAreaMapping, collectCaseItems, writeMappingFiles } from './mapping.ts';
import { assertNoWorkspaceSymlinkEscape } from '../adapters/sandbox.ts';
import { lintSpecFile } from '../broker/tools.ts';

export type GateResult = { ok: boolean; errors: string[]; warnings?: string[] };

const ok = (warnings?: string[]): GateResult => ({ ok: true, errors: [], warnings });
const fail = (errors: string[], warnings?: string[]): GateResult => ({ ok: false, errors, warnings });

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

export function checkStrategyGate(
  raw: unknown,
  inventory: StatementEntry[],
  tickets: TrackerTicket[],
  activeSprints: string[],
): GateResult {
  const schema = validateStrategyOutput(raw);
  if (!schema.ok) return fail(schema.errors);
  const strat = raw as StrategyOutput;
  const errors: string[] = [];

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
    // Owner's hard rule 2: every group whose inputs include an API § section gets "api".
    const hasApiInput = g.inputs.some((inp) => /^API §\d+\.\d+$/.test(inp));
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
    const inScopeStatus = IN_SCOPE_STATUSES.has(t.status);
    if (!inActiveSprint && !inScopeStatus) continue;
    if (t.status === 'done' || t.type === 'chore' || t.type === 'task') continue;

    const mentionedByKey = coveredInputs.has(t.key) || excludedInputs.has(t.key);
    const mentionedByAc = [...coveredInputs].some((x) => x.startsWith(`${t.key} AC`));
    if (!mentionedByKey && !mentionedByAc) {
      errors.push(`in-scope ticket ${t.key} (${t.status}) is neither in a strategy group nor in excluded`);
    }
  }

  return errors.length ? fail(errors) : ok();
}

// ------------------------------------------------------------------ 3. Area Cases Gate

export type AreaCasesV2Summary = {
  schema_version: 1 | 2;
  statements_decomposed: number;
  testable_parts: number;
  informational_parts: number;
  needs_clarification_parts: number;
  literal_expectations: number;
  derived_expectations: number;
};

export function summarizeAreaCasesV2(out: AreaCasesOutput): AreaCasesV2Summary {
  const schema_version = out.schema_version === 2 ? 2 : 1;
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
  opts: { requireV2?: boolean } = {},
): GateResult {
  const schema = validateAreaCasesOutput(raw);
  if (!schema.ok) return fail(schema.errors);
  const out = raw as AreaCasesOutput;
  const errors: string[] = [];
  if (opts.requireV2 && out.schema_version !== 2) {
    errors.push('schema_version must be 2 for new analyst output');
  }

  const validStmtIds = new Set(inventory.map((s) => s.id));
  const expandInputs = (inputs: string[]): string[] =>
    inputs.flatMap((input) =>
      /^TM-\d+$/.test(input)
        ? inventory.filter((entry) => entry.id.startsWith(`${input} AC`)).map((entry) => entry.id)
        : [input],
    );
  const clarIds = new Set(out.clarifications.map((c) => `Clarification ${c.id}`));
  const isValidSource = (src: string): boolean => {
    if (validStmtIds.has(src)) return true;
    if (clarIds.has(src)) return true;
    if (allTicketKeys.has(src)) return true;
    return false;
  };

  if (out.schema_version === 2) {
    const stmtById = new Map(inventory.map((s) => [s.id, s]));
    const ruleById = new Map(out.rules.map((r) => [r.rule_id, r]));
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

    for (const clarification of out.clarifications) {
      if (clarification.kind === 'gap' && !referencedGapClarifications.has(clarification.id)) {
        errors.push(`gap clarification ${clarification.id} is not referenced by any needs_clarification statement part`);
      }
    }

    for (const g of areaGroups) {
      for (const inp of out.schema_version === 2 ? expandInputs(g.inputs) : g.inputs) {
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
        if (!isValidSource(it.source)) {
          errors.push(`case ${c.id} item ${it.id} cites unknown source: ${it.source}`);
        }
      }
    }
  }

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
    for (const inp of out.schema_version === 2 ? expandInputs(g.inputs) : g.inputs) {
      const decomposition = out.schema_version === 2 ? out.statement_parts?.find((d) => d.statement_id === inp) : undefined;
      const requiresRule =
        out.schema_version !== 2 ||
        (decomposition?.parts.some((part) => part.kind === 'testable') ?? false);
      if (validStmtIds.has(inp) && requiresRule && !ruleSources.has(inp)) {
        errors.push(`group "${g.id}" input "${inp}" has no atomic rule in area "${out.area}"`);
      }
    }
    if (g.test_types.includes('api')) {
      const apiCases = out.cases.filter((c) => c.group === g.id && c.type === 'api');
      const apiInputs = g.inputs.filter((x) => /^API §\d+\.\d+$/.test(x));
      const requiredApiInputs =
        out.schema_version === 2
          ? apiInputs.filter((inp) => {
              const decomposition = out.statement_parts?.find((d) => d.statement_id === inp);
              return !decomposition || decomposition.parts.some((part) => part.kind === 'testable');
            })
          : apiInputs;
      // v2 waives the API case only when nothing in the group is testable
      // (every statement input is informational or a gap).
      const hasTestableGroupInput =
        out.schema_version !== 2 ||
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

  return errors.length ? fail(errors) : ok();
}

// ------------------------------------------------------------------ 4. Deterministic TestID Diff

export type MissingTestIdRef = {
  test_id: string;
  cases: string[];
  routes?: string[];
};

const KNOWN_BARE_APP_ROUTE_RE =
  /^\/(?:signin|cart|checkout|product\/[A-Za-z0-9_-]+|order\/[A-Za-z0-9_-]+)(?:\?[A-Za-z0-9_=&.-]+)?$/;
const VALID_APP_ROUTE_RE = /^\/([A-Za-z0-9_?=&.-][A-Za-z0-9/_?=&.-]*)?$/;

export function extractAppRoutes(value: string): string[] {
  const routes = new Set<string>();
  const re = /(?:^|[\s("'`])(#?\/[A-Za-z0-9_?=&.-][A-Za-z0-9/_?=&.-]*|#\/)/g;
  for (const match of value.matchAll(re)) {
    const raw = match[1].replace(/[.,;:!?]+$/, '');
    if (raw.startsWith('//') || /^(?:https?:)?\/\//i.test(raw)) continue;
    const isHash = raw.startsWith('#');
    const route = isHash ? raw.slice(1) : raw;
    if (!VALID_APP_ROUTE_RE.test(route) || /^\/(?:otp|admin|api|orders)(?:\/|$)/.test(route)) continue;
    if (!isHash) {
      if (!KNOWN_BARE_APP_ROUTE_RE.test(route)) continue;
      // Ignore HTTP verb + API path references such as "POST /checkout" or "GET /cart".
      const prefix = value.slice(Math.max(0, (match.index ?? 0) - 12), (match.index ?? 0) + 1);
      if (/\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s*$/i.test(prefix)) continue;
    }
    routes.add(route === '' ? '/' : route);
  }
  return [...routes].sort();
}

export function extractCaseAppRoutes(c: TestCase): string[] {
  const routes = new Set<string>();
  const values = [c.title];
  for (const s of c.steps) {
    values.push(s.action, s.expected ?? '');
    if (s.route) {
      const cleaned = s.route.trim().replace(/^#/, '');
      if (VALID_APP_ROUTE_RE.test(cleaned) && !/^\/(?:otp|admin|api|orders)(?:\/|$)/.test(cleaned)) {
        routes.add(cleaned === '' ? '/' : cleaned);
      }
    }
  }
  for (const r of extractAppRoutes(values.join('\n'))) routes.add(r);
  return [...routes].sort();
}

export function collectMissingTestIds(
  allCases: TestCase[],
  appTestIds: { static: string[]; dynamic: string[] },
): MissingTestIdRef[] {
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
          for (const route of extractCaseAppRoutes(c)) entry.routes.add(route);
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

export function checkTestabilityGate(raw: unknown, missingIds: MissingTestIdRef[]): GateResult {
  const schema = validateTestabilityOutput(raw);
  if (!schema.ok) return fail(schema.errors);
  const out = raw as { decisions: Array<{ test_id: string }> };
  const errors: string[] = [];
  const decided = new Set(out.decisions.map((d) => d.test_id));
  for (const m of missingIds) {
    if (!decided.has(m.test_id)) errors.push(`missing testability decision for test_id: ${m.test_id}`);
  }
  return errors.length ? fail(errors) : ok();
}

// ------------------------------------------------------------------ 5. Automation Area Gate

const EXCUSE_RE = /\b(budget|too many cases|time limit|ran out of|out of turns|partial|skip(?:ped)? for now)\b/i;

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

export function checkAutomationAreaGate(
  raw: unknown,
  expectedCases: TestCase[],
  workspaceDir: string,
  allAreaCases?: TestCase[],
): GateResult {
  const schema = validateAutomationAreaOutput(raw);
  if (!schema.ok) return fail(schema.errors);
  const out = raw as AutomationAreaOutput;
  const errors: string[] = [];

  const byCase = new Map(out.specs.map((s) => [s.case_id, s]));
  // Spec paths the loop below already rejected; linting them again would only
  // repeat the same problem in other words.
  const rejectedSpecPaths = new Set<string>();
  const seenSpecPaths = new Map<string, string>();
  for (const entry of out.specs) {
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
    const lint = lintSpecFile(workspaceDir, entry.spec_path, allAreaCases ?? expectedCases, expectedIds);
    for (const problem of lint.problems) {
      if (problem.rule === 'mapping') continue;
      if (problem.message.startsWith('AST ') && mappedSpecPaths.has(entry.spec_path)) continue;
      errors.push(`${entry.spec_path}:${problem.line} ${problem.rule}: ${problem.message}`);
    }
  }

  if (errors.length === 0 && mapping.rows.length > 0) {
    writeMappingFiles(
      workspaceDir,
      `work/mapping/${out.kind}-${out.area}.json`,
      mapping.rows,
      `work/mapping/${out.kind}-${out.area}.md`,
    );
  }

  return errors.length ? fail(errors) : ok();
}

// ------------------------------------------------------------------ 6. Triage & Audit Gates

export function checkTriageGate(
  raw: unknown,
  failingCaseIds: string[],
  workspaceDir: string,
): GateResult {
  const schema = validateTriageOutput(raw);
  if (!schema.ok) return fail(schema.errors);
  const out = raw as TriageOutput;
  const errors: string[] = [];

  const triaged = new Set(out.findings.map((f) => f.case_id));
  for (const id of failingCaseIds) {
    if (!triaged.has(id)) errors.push(`failing case ${id} missing from triage findings`);
  }
  for (const f of out.findings) {
    for (const ref of f.evidence_refs) {
      if (ref.startsWith('work/') || ref.startsWith('results/') || ref.startsWith('inputs/')) {
        if (!fs.existsSync(path.join(workspaceDir, ref))) {
          errors.push(`finding ${f.case_id} references non-existent evidence file: ${ref}`);
        }
      }
    }
  }
  for (const d of out.drafts) {
    for (const ref of d.evidence_refs) {
      if (ref.startsWith('work/') || ref.startsWith('results/') || ref.startsWith('inputs/')) {
        if (!fs.existsSync(path.join(workspaceDir, ref))) {
          errors.push(`draft ${d.id} references non-existent evidence file: ${ref}`);
        }
      }
    }
  }
  return errors.length ? fail(errors) : ok();
}

export function checkAuditGate(
  raw: unknown,
  opts: { scope?: 'area' | 'triage' | 'all'; expectedFindings?: number } = {},
): GateResult {
  const schema = validateAuditOutput(raw);
  if (!schema.ok) return fail(schema.errors);
  const audit = raw as AuditOutput;
  const errors: string[] = [];
  if (opts.scope === 'triage') {
    if ((opts.expectedFindings ?? 0) > 0 && audit.checks_performed.findings_checked === 0) {
      errors.push('triage auditor checked zero findings/drafts');
    }
  } else if (audit.checks_performed.cases_checked === 0 && audit.checks_performed.specs_checked === 0) {
    errors.push('auditor checked zero cases and zero specs');
  }
  return errors.length ? fail(errors) : ok();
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

  // 2. Hash all structured outputs under work/
  const artifactHashes: Record<string, string> = {};
  const workDir = path.join(meta.workspaceDir, 'work');
  const walkJson = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walkJson(p);
      else if (e.name.endsWith('.json')) {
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
