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
  type TestCase,
  type AutomationAreaOutput,
  type TriageOutput,
  type AuditOutput,
} from '../schemas.ts';
import type { StatementEntry, WorkspaceMeta } from './workspace.ts';
import { checkAndBuildAreaMapping, writeMappingFiles } from './mapping.ts';

export type GateResult = { ok: boolean; errors: string[]; warnings?: string[] };

const ok = (warnings?: string[]): GateResult => ({ ok: true, errors: [], warnings });
const fail = (errors: string[], warnings?: string[]): GateResult => ({ ok: false, errors, warnings });

// ------------------------------------------------------------------ 1. Watch Gate

export function checkWatchGate(
  raw: unknown,
  watchData: { changedTickets?: Array<{ key: string }>; suspects?: Array<{ text?: string; source?: string }> },
): GateResult {
  const schema = validateWatchOutput(raw);
  if (!schema.ok) return fail(schema.errors);
  const watch = raw as WatchOutput;
  const errors: string[] = [];

  const expectedKeys = new Set((watchData.changedTickets ?? []).map((t) => t.key));
  const reportedKeys = new Set(watch.tickets.map((t) => t.key));
  for (const k of expectedKeys) {
    if (!reportedKeys.has(k)) errors.push(`changed ticket missing from watch output: ${k}`);
  }
  for (const k of reportedKeys) {
    if (!expectedKeys.has(k)) errors.push(`invented ticket key not in watch diff: ${k}`);
  }
  if ((watchData.suspects ?? []).length > 0 && watch.quoted_instructions.length === 0) {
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

export function checkAreaCasesGate(
  raw: unknown,
  areaGroups: StrategyGroup[],
  inventory: StatementEntry[],
  allTicketKeys: Set<string>,
): GateResult {
  const schema = validateAreaCasesOutput(raw);
  if (!schema.ok) return fail(schema.errors);
  const out = raw as AreaCasesOutput;
  const errors: string[] = [];

  const validStmtIds = new Set(inventory.map((s) => s.id));
  const clarIds = new Set(out.clarifications.map((c) => `Clarification ${c.id}`));
  const isValidSource = (src: string): boolean => {
    if (validStmtIds.has(src)) return true;
    if (clarIds.has(src)) return true;
    if (allTicketKeys.has(src)) return true;
    return false;
  };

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
    for (const inp of g.inputs) {
      if (validStmtIds.has(inp) && !ruleSources.has(inp)) {
        errors.push(`group "${g.id}" input "${inp}" has no atomic rule in area "${out.area}"`);
      }
    }
    if (g.test_types.includes('api')) {
      const apiCases = out.cases.filter((c) => c.group === g.id && c.type === 'api');
      if (apiCases.length === 0) {
        errors.push(`group "${g.id}" requires test_type "api" but has no type:api case`);
      } else {
        const citedInApi = new Set<string>();
        for (const c of apiCases) {
          for (const s of c.steps) {
            for (const src of s.sources) citedInApi.add(src);
          }
        }
        for (const inp of g.inputs.filter((x) => /^API §\d+\.\d+$/.test(x))) {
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
    const absSpec = path.join(workspaceDir, entry.spec_path);
    if (!fs.existsSync(absSpec)) {
      errors.push(`case ${c.id}: spec file does not exist (${entry.spec_path})`);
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
