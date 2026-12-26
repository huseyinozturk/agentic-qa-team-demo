// Bench-only: why did the seeded-bug kill rate differ between runs?
//
// Reads finished TokenMart workspaces and their kill matrices and answers two
// questions without a model and without a live stack:
//   1. Is the matrix itself sound? (`auditKills`: valid / invalid / undetermined)
//   2. Where was each missed bug lost? (`missFunnel`: one stage per bug and run)
//
// Input: the workspace (work/, results/, e2e/web/), kill-matrix.json,
// stack-status.json, run-ledger.jsonl and the public bugs/registry.yaml. It
// never opens a scenario's expected file or an answer key, and writes only to
// --out-dir. The report holds ids, stages, codes and counts: no path, no error
// text, no case title and no pattern of variance-probes.ts.
//
// Each miss is also compared with the per-area reports of the cross-family
// auditor (work/audit/): did it point at a case, item or spec of that bug, only
// at something else in the area, or at nothing? That shows whether a missed bug
// could have been caught by listening to the auditor. A pointer is no proof that
// the auditor named the defect itself.
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadRegistry, type RegistryEntry } from '../../control/registry.ts';
import { parseSpecHeader } from '../../runner/src/webflows.ts';
import { PROTECTED_WEB_HARNESS_FILES } from '../adapters/sandbox.ts';
import { escapeRegExp } from '../orchestrator/cue-packs.ts';
import { analyzeSpecFile, appNetworkRewrites, relativeImportCandidates, extractRelativeModuleSpecifiersAst } from '../orchestrator/mapping-ast.ts';
import { listDirectories, listRegularFiles, plainObjects as objects, readJsonFile, readJsonLines, readRegularFile, resolveRegularFile } from '../orchestrator/safe-fs.ts';
import type { AtomicRule, TestCase } from '../schemas.ts';
import { parseAuditTarget } from '../orchestrator/gates.ts';
import { cell, isInside, prepareOutDir, toJson, writeOutput } from './clearledger/outputs.ts';
import { allowedPath, assertRunName, refuseLinksInside, refuseProtectedName } from './held-out-guard.ts';
import type { KillMatrixReport } from './kill-matrix.ts';
import { BUG_PROBES, type BugProbe } from './variance-probes.ts';

export const FUNNEL_STAGES = [
  'no_rule',
  'no_case_or_clarification',
  'not_automated',
  'flaky_excluded',
  'ran_no_kill',
  'undetermined',
] as const;
export type FunnelStage = (typeof FUNNEL_STAGES)[number];

/** What the artifacts show about the lost candidates. Codes only: a report never explains a bug. */
export type MissCause =
  | 'blocked_by_clarification'
  | 'page_backend_unreachable'
  | 'masked_by_earlier_check'
  | 'persistent_clean_failure'
  | 'intermittent_clean_failure'
  | 'bug_switch_not_delivered'
  | 'unstimulated_check'
  | 'passed_with_bug_on'
  | 'none';

export type CandidateState = 'blocked' | 'not_automated' | 'excluded' | 'stable';

/**
 * `direct`: a disagreement targets a case, item or spec of the bug.
 * `area-only`: the auditor flagged something else in an area of the bug.
 * `none`: the area was audited and nothing there was flagged. For a bug without
 *   a rule or a case, every area that has cases was audited.
 * `no-audit`: no audit report covers the bug, or the probe table does not know the bug.
 */
export type AuditorStatus = 'direct' | 'area-only' | 'none' | 'no-audit';

/** Ids and codes only. An id is unique within its area's report. */
export type AuditorPointer = { area: string; id: string; category: string; severity: string };

export type MissRow = {
  run: string;
  bug_id: string;
  surface: string;
  stage: FunnelStage;
  /** Codes of the candidates that got furthest, most frequent first. */
  causes: MissCause[];
  rules: number;
  candidates: Record<CandidateState, number>;
  /** The candidates that got furthest. */
  case_ids: string[];
  auditor_status: AuditorStatus;
  auditor_direct_ids: AuditorPointer[];
};

export type KillAudit = {
  verdict: 'valid' | 'invalid' | 'undetermined';
  reasons: string[];
  credited: number;
  supported: number;
  total: number;
  /** Credited bugs with no killer left once the suspect cases are set aside. */
  unsupported_bugs: string[];
  /** Credited bugs none of whose killers belongs to the bug by the probe table. */
  untargeted_bugs: string[];
  suspects: Array<{
    case_id: string;
    credited_bugs: number;
    /** Failed in the pipeline's own execution, before the matrix, with every integration mode off. */
    failed_before_matrix: boolean;
    /** Credited bugs that were provably off then: another killer of theirs passed in that execution. */
    bugs_proven_off: number;
    clean_passes: number;
  }>;
  /** How many cases are credited with 1, 2, 3 ... bugs. */
  breadth: Record<string, number>;
};

export type BundleEvidence = {
  stack_ports: number[];
  /** Loopback ports that no service of the stack uses, and how many specs and pipeline records name them. */
  foreign_ports: Array<{ port: number; specs: number; records: number }>;
  specs: number;
  /** Specs that send the page's requests to another address than the page asked for. */
  rewriting_specs: number;
  /** Stable page cases by whether the page could read the bug switches, and the web kills they earned. */
  page_cases: Record<'switch_delivered' | 'switch_not_delivered', { stable: number; excluded: number; web_kills: number }>;
};

export type RunDiagnosis = {
  run: string;
  /** `startedAt` of results/runs.jsonl is the start of a whole execution, not of one case. */
  timeline: { first_execution_started: string | null; last_execution_started: string | null; ledger_entry: string | null; matrix_finished: string | null };
  cases: { total: number; stable: number; excluded: number; persistent_exclusions: number };
  killed: Record<string, { killed: number; total: number }>;
  audit: KillAudit;
  bundle: BundleEvidence;
  /** Agent transcripts in which seeded bug ids are readable: job and number of ids. */
  catalog_exposure: Array<{ job: string; bug_ids: number }>;
  misses: MissRow[];
};

export type FunnelReport = {
  bench_only: true;
  generated_at: string;
  runs: RunDiagnosis[];
  totals: {
    killed: number;
    possible: number;
    misses: number;
    by_stage: Record<FunnelStage, Record<string, number>>;
    by_cause: Record<string, number>;
    /** Misses by auditor status; the four add up to `misses`. */
    auditor_flagged_direct: number;
    auditor_flagged_area: number;
    auditor_missed: number;
    auditor_missing: number;
  };
  bundle: {
    /** Foreign ports found in every diagnosed run. */
    ports_in_every_run: number[];
    same_stack_processes: boolean | null;
    verdict: 'stale_in_every_run' | 'stale_in_some_runs' | 'clean' | 'undetermined';
    /** The artifacts of a run never say which build wrote the bundle. */
    origin: 'undetermined';
  };
  /** How many credited kills the probe table can explain, of those whose bug it holds. A low share would mean the table is wrong, not the runs. */
  probe_check: { kills_checked: number; kills_with_targeted_killer: number };
};

export type RunInput = {
  run: string;
  workspaceDir: string;
  matrix: KillMatrixReport;
  stackStatus?: StackStatus | null;
  ledgerDate?: string | null;
  /** Control folder with the archived attempts; optional. */
  controlDir?: string;
};

type StackStatus = { ports?: Record<string, number>; pids?: Record<string, number> };

/** From this many credited bugs on, one case is a suspect: December 2026 had 197 killers with at most 3 bugs and one with 11. */
export const SUSPECT_BREADTH = 4;

// The API's own path segments. A rewrite that lists several of them forwards
// only what it lists; anything else the page asks for is lost.
const API_SEGMENTS = ['products', 'categories', 'cart', 'checkout', 'orders', 'otp', 'webhooks'];
const SWITCH_SEGMENT = /\bflags\b/;

type SpecFacts = {
  caseId: string;
  drivesPage: boolean;
  rewrites: boolean;
  /** The rewrite names the paths it forwards and the bug switches are not among them. */
  dropsSwitch: boolean;
  unstimulated: boolean;
  ports: Set<number>;
};

type CaseEntry = { testCase: TestCase; /** The rules this case says it covers. */ rules: AtomicRule[]; area?: string };

type AuditEntry = AuditorPointer & { /** The case a typed target belongs to; null for a shared helper or an unreadable target. */ caseId: string | null };

type Workspace = {
  rules: AtomicRule[];
  ruleAreas: Map<AtomicRule, string>;
  /** Disagreements by audited area; an area without a readable report is absent. */
  audits: Map<string, AuditEntry[]>;
  /** Every area with a readable case file. */
  caseAreas: Set<string>;
  cases: Map<string, CaseEntry>;
  specs: Map<string, SpecFacts>;
  records: Array<{ caseId: string; ok: boolean; startedAt: string; modesOff: boolean }>;
  /** Loopback ports named by each pipeline record: run errors, evidence packets, automation and triage output. */
  recordPorts: Array<Set<number>>;
};

const loopbackPorts = (text: string): Set<number> =>
  new Set([...text.matchAll(/(?:127\.0\.0\.1|localhost):(\d{2,5})\b/g)].map((m) => Number(m[1])));

const parse = (name: string, text: string): ts.SourceFile => ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

/** A rewrite's whole neighbourhood: its `route`/`addInitScript` call or function, and the constants that code names. */
function rewriteScope(node: ts.Node, sf: ts.SourceFile): string {
  let scope: ts.Node = node;
  for (let current: ts.Node | undefined = node; current && !ts.isSourceFile(current); current = current.parent) {
    if (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression) && ['route', 'addInitScript'].includes(current.expression.name.text)) {
      scope = current;
      break;
    }
  }
  const names = new Set<string>();
  const collect = (n: ts.Node): void => {
    if (ts.isIdentifier(n)) names.add(n.text);
    ts.forEachChild(n, collect);
  };
  collect(scope);
  const texts = [scope.getText(sf)];
  const declarations = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && names.has(n.name.text) && !ts.isFunctionLike(n.initializer)) {
      texts.push(n.initializer.getText(sf));
    }
    ts.forEachChild(n, declarations);
  };
  declarations(sf);
  return texts.join('\n');
}

function dropsSwitch(scope: string): boolean {
  const listed = API_SEGMENTS.filter((segment) => new RegExp(`\\b${segment}\\b`).test(scope));
  return listed.length >= 3 && !SWITCH_SEGMENT.test(scope);
}

function specFacts(workspaceDir: string, abs: string): SpecFacts | null {
  const text = fs.readFileSync(abs, 'utf8');
  const { caseId } = parseSpecHeader(text);
  if (!caseId) return null;
  // The spec and the agent's own helpers, in any folder below e2e/web; the
  // protected harness (support.ts and the configuration) is owner code.
  const webDir = path.join(workspaceDir, 'e2e', 'web');
  const harness = new Set<string>(PROTECTED_WEB_HARNESS_FILES.map((file) => path.join(workspaceDir, file)));
  const isHelper = (file: string): boolean =>
    isInside(webDir, file) && resolveRegularFile(workspaceDir, path.relative(workspaceDir, file)) !== null;
  const sources = new Map<string, string>([[abs, text]]);
  const queue = [abs];
  while (queue.length > 0) {
    const from = queue.shift()!;
    for (const specifier of extractRelativeModuleSpecifiersAst(sources.get(from)!, from)) {
      const helper = relativeImportCandidates(from, specifier).find(isHelper);
      if (!helper || sources.has(helper) || harness.has(helper)) continue;
      sources.set(helper, fs.readFileSync(helper, 'utf8'));
      queue.push(helper);
    }
  }
  let rewrites = false;
  let drops = false;
  const ports = new Set<number>();
  for (const [file, source] of sources) {
    for (const port of loopbackPorts(source)) ports.add(port);
    const sf = parse(file, source);
    for (const { node } of appNetworkRewrites(sf)) {
      rewrites = true;
      if (dropsSwitch(rewriteScope(node, sf))) drops = true;
    }
  }
  let unstimulated = false;
  try {
    unstimulated = analyzeSpecFile(abs, workspaceDir, [], caseId).findings.some((f) => f.rule === 'unstimulated-reread');
  } catch {
    // A spec the analyzer cannot read has no such finding; its stage still stands.
  }
  return { caseId, drivesPage: /async\s*\(\s*\{[^}]*\b(?:page|browser|context)\b/.test(text), rewrites, dropsSwitch: drops, unstimulated, ports };
}

/** Two specs of one case count as one: the matrix runs and judges the case, not the file. */
const mergeFacts = (a: SpecFacts, b: SpecFacts): SpecFacts => ({
  caseId: a.caseId,
  drivesPage: a.drivesPage || b.drivesPage,
  rewrites: a.rewrites || b.rewrites,
  dropsSwitch: a.dropsSwitch || b.dropsSwitch,
  unstimulated: a.unstimulated || b.unstimulated,
  ports: new Set([...a.ports, ...b.ports]),
});

const AREA_RE = /^[a-z0-9][a-z0-9-]*$/;
const AUDIT_CATEGORIES = new Set(['source-fidelity', 'spec-fidelity', 'triage-consistency', 'coverage-gap']);
const AUDIT_SEVERITIES = new Set(['high', 'medium', 'low']);

/** The per-area audit reports. The triage shard judges findings of a run, not the specs, so it is left out. */
function readAudits(workspaceDir: string, caseOfSpec: ReadonlyMap<string, string>): Map<string, AuditEntry[]> {
  const audits = new Map<string, AuditEntry[]>();
  // The auditor writes these values, so they are quoted only when they are known codes.
  const code = (value: unknown, known: ReadonlySet<string>): string => (typeof value === 'string' && known.has(value) ? value : 'unknown');
  for (const { name } of listRegularFiles(workspaceDir, 'work/audit', '.json')) {
    const area = name.replace(/\.json$/, '');
    if (area === 'triage' || !AREA_RE.test(area)) continue;
    const report = readJsonFile<{ disagreements?: unknown }>(workspaceDir, `work/audit/${name}`);
    if (!Array.isArray(report?.disagreements)) continue;
    audits.set(area, objects<Record<string, unknown>>(report.disagreements).map((d, i) => {
      const target = typeof d.target_ref === 'string' ? parseAuditTarget(d.target_ref) : null;
      return {
        area,
        id: typeof d.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,23}$/.test(d.id) ? d.id : `#${i + 1}`,
        category: code(d.category, AUDIT_CATEGORIES),
        severity: code(d.severity, AUDIT_SEVERITIES),
        caseId: target?.kind === 'case' || target?.kind === 'item' ? target.caseId
          : target?.kind === 'spec' ? caseOfSpec.get(target.file) ?? null
          : null,
      };
    }));
  }
  return audits;
}

function auditorOf(caseIds: ReadonlySet<string>, areas: ReadonlySet<string>, { audits, caseAreas }: Workspace): Pick<MissRow, 'auditor_status' | 'auditor_direct_ids'> {
  const direct = [...audits.values()].flat().filter((entry) => entry.caseId !== null && caseIds.has(entry.caseId));
  const audited = [...areas].filter((area) => audits.has(area));
  // A bug without a rule or a case has no area, so any area's auditor could
  // have reported the gap: only with all of them in did the auditor miss it.
  const covered = areas.size > 0 ? audited.length > 0 : audits.size > 0 && [...caseAreas].every((area) => audits.has(area));
  return {
    auditor_status: direct.length > 0 ? 'direct'
      : !covered ? 'no-audit'
      : audited.some((area) => audits.get(area)!.length > 0) ? 'area-only'
      : 'none',
    auditor_direct_ids: direct.map(({ area, id, category, severity }) => ({ area, id, category, severity })),
  };
}

function readWorkspace(workspaceDir: string): Workspace {
  const rules: AtomicRule[] = [];
  const ruleAreas = new Map<AtomicRule, string>();
  const cases = new Map<string, CaseEntry>();
  const caseAreas = new Set<string>();
  for (const { name } of listRegularFiles(workspaceDir, 'work/cases', '.json')) {
    const area = readJsonFile<{ area?: unknown; rules?: unknown; cases?: unknown }>(workspaceDir, `work/cases/${name}`);
    if (!area || !Array.isArray(area.rules) || !Array.isArray(area.cases)) continue;
    const areaRules = objects<AtomicRule>(area.rules);
    const areaName = typeof area.area === 'string' && AREA_RE.test(area.area) ? area.area : name.replace(/\.json$/, '');
    caseAreas.add(areaName);
    rules.push(...areaRules);
    for (const rule of areaRules) ruleAreas.set(rule, areaName);
    // A rule id is unique within its area only.
    const byId = new Map(areaRules.map((rule) => [rule.rule_id, rule]));
    for (const raw of objects<TestCase>(area.cases)) {
      if (typeof raw.id !== 'string') continue;
      const testCase: TestCase = {
        ...raw,
        covers_rules: Array.isArray(raw.covers_rules) ? raw.covers_rules : [],
        steps: objects<TestCase['steps'][number]>(raw.steps).map((step) => ({ ...step, items: objects(step.items) })),
      };
      cases.set(testCase.id, { testCase, rules: testCase.covers_rules.flatMap((id) => byId.get(id) ?? []), area: areaName });
    }
  }
  const specs = new Map<string, SpecFacts>();
  const caseOfSpec = new Map<string, string>();
  for (const { abs } of listRegularFiles(workspaceDir, 'e2e/web', '.spec.ts')) {
    const facts = specFacts(workspaceDir, abs);
    if (!facts) continue;
    caseOfSpec.set(path.relative(workspaceDir, abs).split(path.sep).join('/'), facts.caseId);
    const known = specs.get(facts.caseId);
    specs.set(facts.caseId, known ? mergeFacts(known, facts) : facts);
  }
  const recordPorts = ['work/automation', 'work/evidence', 'work'].flatMap((dir) =>
    listRegularFiles(workspaceDir, dir, '.json').map(({ name }) => loopbackPorts(readRegularFile(workspaceDir, `${dir}/${name}`) ?? '')));
  const records = readJsonLines(workspaceDir, 'results/runs.jsonl').flatMap((r) => {
    if (typeof r.error === 'string') recordPorts.push(loopbackPorts(r.error));
    if (typeof r.caseId !== 'string' || typeof r.ok !== 'boolean') return [];
    const modes = r.integrationModes && typeof r.integrationModes === 'object' ? Object.values(r.integrationModes) : [];
    return [{
      caseId: r.caseId,
      ok: r.ok,
      startedAt: typeof r.startedAt === 'string' ? r.startedAt : '',
      modesOff: modes.length > 0 && modes.every((mode) => mode === 'none'),
    }];
  });
  return { rules, ruleAreas, audits: readAudits(workspaceDir, caseOfSpec), caseAreas, cases, specs, records, recordPorts };
}

const matchesAll = (patterns: readonly RegExp[], text: string): boolean => patterns.every((pattern) => pattern.test(text));

const caseText = (c: TestCase): string =>
  [c.title, ...c.steps.flatMap((s) => [s.action, s.expected, ...s.items.map((item) => item.text)])].filter(Boolean).join('\n');

const isRuleOf = (probe: BugProbe, rule: AtomicRule): boolean => matchesAll(probe.rule, `${rule.condition}\n${rule.expected}`);

/** A case that could show the bug: it covers a rule of the bug, and its text names the situation. */
function isCandidate(probe: BugProbe, { testCase, rules }: CaseEntry): boolean {
  return (!probe.ui || testCase.type !== 'api') && rules.some((rule) => isRuleOf(probe, rule)) && matchesAll(probe.case, caseText(testCase));
}

/** Weaker than a candidate, for judging a kill: any tie between the case and the bug is enough. */
function isRelated(probe: BugProbe, { testCase, rules }: CaseEntry): boolean {
  return rules.some((rule) => isRuleOf(probe, rule)) || matchesAll(probe.case, caseText(testCase));
}

/** Whether the first failing check comes before every check that belongs to the bug. */
function maskedByEarlierCheck(probe: BugProbe, c: TestCase, firstErrorLine: string | null | undefined): boolean {
  const failed = new RegExp(`\\b${escapeRegExp(c.id)}\\.\\d+\\.[a-z]+\\b`).exec(firstErrorLine ?? '')?.[0];
  if (!failed) return false;
  const items = c.steps.flatMap((s) => s.items.map((item) => ({ id: item.id, relevant: matchesAll(probe.case, `${c.title}\n${item.text}`) })));
  const failedAt = items.findIndex((item) => item.id === failed);
  const firstRelevant = items.findIndex((item) => item.relevant);
  return failedAt >= 0 && firstRelevant > failedAt;
}

function candidateState(caseId: string, entry: CaseEntry, matrix: KillMatrixReport, stable: ReadonlySet<string>): CandidateState {
  if (entry.testCase.status === 'blocked') return 'blocked';
  if (stable.has(caseId)) return 'stable';
  return matrix.flaky_excluded.includes(caseId) ? 'excluded' : 'not_automated';
}

type Reach = { foreign: boolean };

/** The page reads its bug switches from the API address in its bundle, unless the spec forwards that request too. */
const switchDelivered = (spec: SpecFacts, reach: Reach): boolean => (reach.foreign ? spec.rewrites && !spec.dropsSwitch : !spec.dropsSwitch);

function candidateCause(state: CandidateState, probe: BugProbe, c: TestCase, spec: SpecFacts | undefined, matrix: KillMatrixReport, reach: Reach): MissCause {
  if (state === 'blocked') return 'blocked_by_clarification';
  if (state === 'not_automated') return 'none';
  if (state === 'excluded') {
    const clean = matrix.clean_failures[c.id];
    if (spec?.drivesPage && reach.foreign && !spec.rewrites) return 'page_backend_unreachable';
    if (maskedByEarlierCheck(probe, c, clean?.first_error_line)) return 'masked_by_earlier_check';
    return clean && clean.pass_count === 0 ? 'persistent_clean_failure' : 'intermittent_clean_failure';
  }
  if (probe.ui && spec?.drivesPage && !switchDelivered(spec, reach)) return 'bug_switch_not_delivered';
  return spec?.unstimulated ? 'unstimulated_check' : 'passed_with_bug_on';
}

function missFunnel(run: string, matrix: KillMatrixReport, ws: Workspace, reach: Reach, probes: Readonly<Record<string, BugProbe>>): MissRow[] {
  const stable = new Set(matrix.stable_cases);
  return matrix.rows.filter((row) => row.killed_by.length === 0).map((row): MissRow => {
    const probe = probes[row.bug_id];
    const counts: Record<CandidateState, number> = { blocked: 0, not_automated: 0, excluded: 0, stable: 0 };
    const base = { run, bug_id: row.bug_id, surface: row.surface, candidates: counts };
    if (!probe || ws.cases.size === 0) {
      return { ...base, stage: 'undetermined', causes: [], rules: 0, case_ids: [], auditor_status: 'no-audit', auditor_direct_ids: [] };
    }
    const bugRules = ws.rules.filter((rule) => isRuleOf(probe, rule));
    const rules = bugRules.length;
    const candidates = [...ws.cases].filter(([, entry]) => isCandidate(probe, entry)).map(([id, entry]) => ({ id, entry, state: candidateState(id, entry, matrix, stable) }));
    for (const candidate of candidates) counts[candidate.state] += 1;
    // The furthest any candidate got names the stage: one that ran to the end
    // and passed says more than ten that were excluded.
    const furthest = (['stable', 'excluded', 'not_automated', 'blocked'] as const).find((state) => counts[state] > 0);
    const stage: FunnelStage =
      furthest === 'stable' ? 'ran_no_kill'
      : furthest === 'excluded' ? 'flaky_excluded'
      : furthest === 'not_automated' ? 'not_automated'
      : furthest === 'blocked' || rules > 0 ? 'no_case_or_clarification'
      : 'no_rule';
    const reached = candidates.filter((candidate) => candidate.state === furthest);
    const byCause = new Map<MissCause, number>();
    for (const { id, entry, state } of reached) {
      const cause = candidateCause(state, probe, entry.testCase, ws.specs.get(id), matrix, reach);
      if (cause !== 'none') byCause.set(cause, (byCause.get(cause) ?? 0) + 1);
    }
    return {
      ...base,
      stage,
      causes: [...byCause].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([cause]) => cause),
      rules,
      case_ids: reached.map(({ id }) => id).sort(),
      ...auditorOf(
        new Set(candidates.map(({ id }) => id)),
        new Set([...bugRules.map((rule) => ws.ruleAreas.get(rule)), ...candidates.map(({ entry }) => entry.area)].filter((area) => area !== undefined)),
        ws,
      ),
    };
  });
}

/**
 * Are the kills caused by the bugs? The matrix counts any failure of a case
 * that passed its clean runs, so one intermittent case can be credited with
 * bugs it never touches.
 *
 * `invalid`: a credited bug rests only on suspect cases, and the suspect also
 * failed when no fault was switched on. `undetermined`: the same doubt without
 * that proof, or records are missing. `valid`: every credited bug has a killer
 * that is not a suspect and belongs to the bug.
 */
export function auditKills(matrix: KillMatrixReport, ws: Pick<Workspace, 'cases' | 'records'>, probes: Readonly<Record<string, BugProbe>> = BUG_PROBES): KillAudit {
  const bugsByCase = new Map<string, string[]>();
  for (const row of matrix.rows) for (const id of row.killed_by) bugsByCase.set(id, [...(bugsByCase.get(id) ?? []), row.bug_id]);
  const breadth: Record<string, number> = {};
  for (const bugs of bugsByCase.values()) breadth[bugs.length] = (breadth[bugs.length] ?? 0) + 1;
  const firstRecord = new Map<string, Workspace['records'][number]>();
  for (const record of ws.records) if (!firstRecord.has(record.caseId)) firstRecord.set(record.caseId, record);
  const killersOf = new Map(matrix.rows.map((row) => [row.bug_id, row.killed_by]));

  const suspects = [...bugsByCase].filter(([, bugs]) => bugs.length >= SUSPECT_BREADTH).map(([caseId, bugs]) => {
    const record = firstRecord.get(caseId);
    return {
      case_id: caseId,
      credited_bugs: bugs.length,
      failed_before_matrix: record !== undefined && !record.ok && record.modesOff,
      bugs_proven_off: bugs.filter((bug) => (killersOf.get(bug) ?? []).some((other) => {
        const otherRecord = firstRecord.get(other);
        return other !== caseId && otherRecord?.ok === true && otherRecord.modesOff;
      })).length,
      clean_passes: matrix.clean_failures[caseId]?.pass_count ?? matrix.repeat_clean,
    };
  }).sort((a, b) => b.credited_bugs - a.credited_bugs || a.case_id.localeCompare(b.case_id));

  const suspectIds = new Set(suspects.map((s) => s.case_id));
  const provenIds = new Set(suspects.filter((s) => s.failed_before_matrix && s.bugs_proven_off > 0).map((s) => s.case_id));
  const credited = matrix.rows.filter((row) => row.killed_by.length > 0);
  const unsupported = credited.filter((row) => row.killed_by.every((id) => suspectIds.has(id)));
  const untargeted = credited.filter((row) => {
    const probe = probes[row.bug_id];
    if (!probe) return false;
    return !row.killed_by.some((id) => {
      const entry = ws.cases.get(id);
      return entry !== undefined && isRelated(probe, entry);
    });
  });

  const reasons: string[] = [];
  for (const s of suspects) {
    reasons.push(`${s.case_id} is credited with ${s.credited_bugs} of ${matrix.total_bugs} bugs; ` +
      (s.failed_before_matrix
        ? `it also failed before the matrix with every integration mode off, when ${s.bugs_proven_off} of those bugs were provably off`
        : 'no run without a fault shows it failing'));
  }
  if (unsupported.length > 0) reasons.push(`${unsupported.length} credited bug(s) have no other killer`);
  if (untargeted.length > 0) reasons.push(`${untargeted.length} credited bug(s) have no killer that belongs to the bug`);
  if (ws.records.length === 0) reasons.push('results/runs.jsonl is missing, so no failure without a bug can be shown');

  const invalid = unsupported.some((row) => row.killed_by.every((id) => provenIds.has(id)));
  const doubtful = unsupported.length > 0 || untargeted.length > 0 || ws.records.length === 0 || ws.cases.size === 0;
  if (reasons.length === 0) reasons.push('every credited bug has a killer that belongs to it and no case is credited with an unusual number of bugs');
  return {
    verdict: invalid ? 'invalid' : doubtful ? 'undetermined' : 'valid',
    reasons,
    credited: credited.length,
    supported: credited.length - unsupported.length,
    total: matrix.total_bugs,
    unsupported_bugs: unsupported.map((row) => row.bug_id),
    untargeted_bugs: untargeted.map((row) => row.bug_id),
    suspects,
    breadth,
  };
}

function bundleEvidence(matrix: KillMatrixReport, ws: Workspace, suspect: ReadonlySet<string>, status: StackStatus | null | undefined): BundleEvidence {
  const stackPorts = Object.values(status?.ports ?? {}).filter((port) => Number.isInteger(port)).sort((a, b) => a - b);
  const foreign = new Map<number, { specs: number; records: number }>();
  const count = (port: number, where: 'specs' | 'records'): void => {
    if (stackPorts.length === 0 || stackPorts.includes(port)) return;
    const entry = foreign.get(port) ?? { specs: 0, records: 0 };
    entry[where] += 1;
    foreign.set(port, entry);
  };
  for (const spec of ws.specs.values()) for (const port of spec.ports) count(port, 'specs');
  for (const ports of ws.recordPorts) for (const port of ports) count(port, 'records');
  const pageCases: BundleEvidence['page_cases'] = {
    switch_delivered: { stable: 0, excluded: 0, web_kills: 0 },
    switch_not_delivered: { stable: 0, excluded: 0, web_kills: 0 },
  };
  const reach = { foreign: foreign.size > 0 };
  const webRows = matrix.rows.filter((row) => row.surface === 'web');
  for (const spec of ws.specs.values()) {
    if (!spec.drivesPage) continue;
    const stable = matrix.stable_cases.includes(spec.caseId);
    if (!stable && !matrix.flaky_excluded.includes(spec.caseId)) continue;
    const group = pageCases[switchDelivered(spec, reach) ? 'switch_delivered' : 'switch_not_delivered'];
    group[stable ? 'stable' : 'excluded'] += 1;
    if (!suspect.has(spec.caseId)) group.web_kills += webRows.filter((row) => row.killed_by.includes(spec.caseId)).length;
  }
  return {
    stack_ports: stackPorts,
    foreign_ports: [...foreign].map(([port, n]) => ({ port, ...n })).sort((a, b) => a.port - b.port),
    specs: ws.specs.size,
    rewriting_specs: [...ws.specs.values()].filter((spec) => spec.rewrites).length,
    page_cases: pageCases,
  };
}

function catalogExposure(controlDir: string | undefined, matrix: KillMatrixReport): RunDiagnosis['catalog_exposure'] {
  if (!controlDir || !fs.existsSync(controlDir)) return [];
  const ids = matrix.rows.map((row) => row.bug_id);
  return listDirectories(controlDir, 'attempts').flatMap(({ name: job }) => {
    const seen = new Set<string>();
    for (const { name: attempt } of listDirectories(controlDir, `attempts/${job}`)) {
      const text = readRegularFile(controlDir, `attempts/${job}/${attempt}/raw-output.txt`) ?? '';
      for (const id of ids) if (text.includes(id)) seen.add(id);
    }
    return seen.size > 0 ? [{ job: job.replaceAll('__', ':'), bug_ids: seen.size }] : [];
  });
}

export function diagnoseRun(input: RunInput, probes: Readonly<Record<string, BugProbe>> = BUG_PROBES): RunDiagnosis {
  const { matrix } = input;
  assertRunName(input.run);
  const workspaceDir = allowedPath(input.workspaceDir, `the workspace of run ${input.run}`);
  refuseLinksInside(workspaceDir, ['work', 'e2e', 'results'], `the workspace of run ${input.run}`);
  if (input.controlDir) {
    allowedPath(input.controlDir, `the control folder of run ${input.run}`);
    // A copy or a renamed folder still says which scenario it was made for.
    const scenario = readJsonFile<{ scenario?: unknown }>(input.controlDir, 'meta.json')?.scenario;
    if (typeof scenario === 'string') refuseProtectedName(scenario, `the scenario of run ${input.run}`);
  }
  const ws = readWorkspace(workspaceDir);
  const audit = auditKills(matrix, ws, probes);
  const bundle = bundleEvidence(matrix, ws, new Set(audit.suspects.map((s) => s.case_id)), input.stackStatus);
  const times = ws.records.map((record) => record.startedAt).filter(Boolean).sort();
  const killed: RunDiagnosis['killed'] = {};
  for (const row of matrix.rows) {
    const surface = (killed[row.surface] ??= { killed: 0, total: 0 });
    surface.total += 1;
    if (row.killed_by.length > 0) surface.killed += 1;
  }
  return {
    run: input.run,
    timeline: {
      first_execution_started: times[0] ?? null,
      last_execution_started: times.at(-1) ?? null,
      ledger_entry: input.ledgerDate ?? null,
      matrix_finished: matrix.generated_at ?? null,
    },
    cases: {
      total: matrix.total_cases,
      stable: matrix.stable_cases.length,
      excluded: matrix.flaky_excluded.length,
      persistent_exclusions: matrix.flaky_excluded.filter((id) => matrix.clean_failures[id]?.pass_count === 0).length,
    },
    killed,
    audit,
    bundle,
    catalog_exposure: catalogExposure(input.controlDir, matrix),
    misses: missFunnel(input.run, matrix, ws, { foreign: bundle.foreign_ports.length > 0 }, probes),
  };
}

export function diagnoseSeries(inputs: readonly RunInput[], opts: { registry?: RegistryEntry[]; probes?: Readonly<Record<string, BugProbe>>; now?: Date } = {}): FunnelReport {
  if (inputs.length === 0) throw new Error('no run to diagnose');
  const registry = opts.registry ?? loadRegistry();
  const known = new Set(registry.filter((entry) => entry.kind === 'bug').map((entry) => entry.id));
  for (const { run, matrix } of inputs) {
    const unknown = matrix.rows.map((row) => row.bug_id).filter((id) => !known.has(id));
    if (unknown.length > 0) throw new Error(`run ${run}: the kill matrix names bug(s) the registry does not know: ${unknown.join(', ')}`);
  }
  const probes = opts.probes ?? BUG_PROBES;
  const runs = inputs.map((input) => diagnoseRun(input, probes));
  const byStage = Object.fromEntries(FUNNEL_STAGES.map((stage) => [stage, {}])) as FunnelReport['totals']['by_stage'];
  const byCause: Record<string, number> = {};
  const misses = runs.flatMap((run) => run.misses);
  for (const miss of misses) {
    byStage[miss.stage][miss.surface] = (byStage[miss.stage][miss.surface] ?? 0) + 1;
    const cause = miss.causes[0] ?? 'none';
    byCause[cause] = (byCause[cause] ?? 0) + 1;
  }
  const withStatus = (status: AuditorStatus): number => misses.filter((miss) => miss.auditor_status === status).length;
  const foreignSets = runs.map((run) => new Set(run.bundle.foreign_ports.map((p) => p.port)));
  const everywhere = [...foreignSets[0]].filter((port) => foreignSets.every((set) => set.has(port)));
  const pids = inputs.map((input) => (input.stackStatus?.pids ? JSON.stringify(input.stackStatus.pids) : null));
  const portsKnown = inputs.every((input) => input.stackStatus?.ports);
  const credited = runs.reduce((sum, run) => sum + run.audit.credited, 0);
  // A bug without a probe says nothing about the table, so its kills are not checked.
  const probed = inputs.flatMap(({ matrix }) => matrix.rows).filter((row) => row.killed_by.length > 0 && Boolean(probes[row.bug_id])).length;
  return {
    bench_only: true,
    generated_at: (opts.now ?? new Date()).toISOString(),
    runs,
    totals: {
      killed: credited,
      possible: runs.reduce((sum, run) => sum + run.audit.total, 0),
      misses: misses.length,
      by_stage: byStage,
      by_cause: byCause,
      auditor_flagged_direct: withStatus('direct'),
      auditor_flagged_area: withStatus('area-only'),
      auditor_missed: withStatus('none'),
      auditor_missing: withStatus('no-audit'),
    },
    bundle: {
      ports_in_every_run: everywhere,
      same_stack_processes: pids.every((value) => value !== null) ? new Set(pids).size === 1 : null,
      verdict: !portsKnown ? 'undetermined'
        : everywhere.length > 0 ? 'stale_in_every_run'
        : foreignSets.some((set) => set.size > 0) ? 'stale_in_some_runs'
        : 'clean',
      origin: 'undetermined',
    },
    probe_check: {
      kills_checked: probed,
      kills_with_targeted_killer: probed - runs.reduce((sum, run) => sum + run.audit.untargeted_bugs.length, 0),
    },
  };
}

export function funnelMarkdown(report: FunnelReport): string {
  const row = (...cells: Array<string | number>): string => `| ${cells.map((value) => cell(String(value))).join(' | ')} |`;
  const score = (run: RunDiagnosis, surface: string): string => (run.killed[surface] ? `${run.killed[surface].killed}/${run.killed[surface].total}` : '-');
  const surfaces = [...new Set(report.runs.flatMap((run) => Object.keys(run.killed)))].sort();
  return [
    '# Kill-rate variance diagnosis (bench-only)',
    '',
    `Generated: ${report.generated_at}`,
    '',
    '## Runs',
    '',
    row('Run', 'Killed', ...surfaces.map((s) => s.toUpperCase()), 'Supported kills', 'Matrix verdict', 'Cases (stable / excluded)', 'Matrix finished'),
    `| ${Array(6 + surfaces.length).fill('---').join(' | ')} |`,
    ...report.runs.map((run) => row(
      run.run, `${run.audit.credited}/${run.audit.total}`, ...surfaces.map((s) => score(run, s)),
      `${run.audit.supported}/${run.audit.total}`, run.audit.verdict,
      `${run.cases.total} (${run.cases.stable} / ${run.cases.excluded})`, run.timeline.matrix_finished ?? '-')),
    '',
    '## Matrix audit',
    '',
    'The verdict covers the credited kills only. A valid matrix can still miss bugs for a reason outside the team, such as a stale web bundle (below).',
    '',
    ...report.runs.map((run) => `- **${run.run}: ${run.audit.verdict}.** ${run.audit.reasons.join('; ')}.${run.audit.unsupported_bugs.length ? ` Unsupported: ${run.audit.unsupported_bugs.join(', ')}.` : ''}`),
    '',
    '## Web bundle',
    '',
    `Verdict: ${report.bundle.verdict}; foreign port(s) in every run: ${report.bundle.ports_in_every_run.join(', ') || 'none'}; same stack processes in every run: ${report.bundle.same_stack_processes ?? 'unknown'}; origin of the port: ${report.bundle.origin}.`,
    '',
    row('Run', 'Foreign ports (specs / records)', 'Specs that rewrite page requests', 'Page cases with bug switches: stable / excluded / web kills', 'Page cases without: stable / excluded / web kills'),
    '| --- | --- | --- | --- | --- |',
    ...report.runs.map(({ run, bundle: b }) => {
      const group = (g: { stable: number; excluded: number; web_kills: number }): string => `${g.stable} / ${g.excluded} / ${g.web_kills}`;
      return row(run, b.foreign_ports.map((p) => `${p.port} (${p.specs} / ${p.records})`).join(', ') || 'none',
        `${b.rewriting_specs} of ${b.specs}`, group(b.page_cases.switch_delivered), group(b.page_cases.switch_not_delivered));
    }),
    '',
    '## Where each missed bug was lost',
    '',
    row('Run', 'Bug', 'Stage', 'Cause', 'Rules', 'Cases: blocked / not automated / excluded / stable', 'Furthest cases'),
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...report.runs.flatMap((run) => run.misses).map((m) => row(m.run, m.bug_id, m.stage, m.causes.join(', ') || '-', m.rules,
      `${m.candidates.blocked} / ${m.candidates.not_automated} / ${m.candidates.excluded} / ${m.candidates.stable}`, m.case_ids.join(', ') || '-')),
    '',
    '## Did the auditor point at it?',
    '',
    'Direct: a disagreement targets a case, item or spec of the missed bug. It does not prove that the auditor named the defect. Ids only; the reason stands in the audit report of the run.',
    '',
    row('Run', 'Bug', 'Auditor', 'Direct disagreements: area/id (category, severity)'),
    '| --- | --- | --- | --- |',
    ...report.runs.flatMap((run) => run.misses).map((m) => row(m.run, m.bug_id, m.auditor_status,
      m.auditor_direct_ids.map((d) => `${d.area}/${d.id} (${d.category}, ${d.severity})`).join('; ') || '-')),
    '',
    `Of ${report.totals.misses} missed bug(s): direct ${report.totals.auditor_flagged_direct}, same area only ${report.totals.auditor_flagged_area}, not flagged ${report.totals.auditor_missed}, no audit ${report.totals.auditor_missing}.`,
    '',
    '## Totals',
    '',
    `Killed ${report.totals.killed} of ${report.totals.possible}; missed ${report.totals.misses}.`,
    '',
    row('Stage', ...surfaces.map((s) => s.toUpperCase()), 'All'),
    `| ${Array(2 + surfaces.length).fill('---').join(' | ')} |`,
    ...FUNNEL_STAGES.map((stage) => {
      const counts = surfaces.map((s) => report.totals.by_stage[stage][s] ?? 0);
      return row(stage, ...counts, counts.reduce((a, b) => a + b, 0));
    }),
    '',
    `First cause of each miss: ${Object.entries(report.totals.by_cause).sort((a, b) => b[1] - a[1]).map(([cause, n]) => `${cause} ${n}`).join(', ') || 'none'}.`,
    '',
    `Probe check: ${report.probe_check.kills_with_targeted_killer} of ${report.probe_check.kills_checked} credited kills of bugs in the probe table have a killer that the probe table assigns to the bug.`,
    '',
    '## Seeded bug ids readable in agent transcripts',
    '',
    ...(report.runs.some((run) => run.catalog_exposure.length > 0)
      ? report.runs.flatMap((run) => run.catalog_exposure.map((e) => `- ${run.run}, ${e.job}: ${e.bug_ids} id(s)`))
      : ['None.']),
    '',
  ].join('\n');
}

function readMatrix(file: string): KillMatrixReport {
  const matrix = JSON.parse(fs.readFileSync(allowedPath(file, 'the kill matrix'), 'utf8')) as KillMatrixReport & { status?: string };
  if (matrix.status === 'invalid') throw new Error('the kill matrix is marked invalid by an infrastructure failure');
  if (!Array.isArray(matrix.rows) || !Array.isArray(matrix.stable_cases) || !Array.isArray(matrix.flaky_excluded) || typeof matrix.clean_failures !== 'object') {
    throw new Error('the kill matrix has an unknown structure');
  }
  return matrix;
}

/** A series folder: `<root>/<run>/`, `<root>/<run>.control/`, `<root>/measured/<run>/` and `<root>/run-ledger.jsonl`. */
export function loadSeries(series: string, runs: readonly string[]): RunInput[] {
  const root = allowedPath(series, '--series');
  runs.forEach(assertRunName);
  const ledger = new Map(readJsonLines(root, 'run-ledger.jsonl').map((entry) => [entry.run_id, entry]));
  return runs.map((run) => {
    const { date, scenario } = ledger.get(run) ?? {};
    if (typeof scenario === 'string') refuseProtectedName(scenario, `the scenario of run ${run}`);
    allowedPath(path.join(root, 'measured', run, 'stack-status.json'), 'the stack status');
    return {
      run,
      workspaceDir: path.join(root, run),
      matrix: readMatrix(path.join(root, 'measured', run, 'kill-matrix.json')),
      stackStatus: readJsonFile<StackStatus>(root, `measured/${run}/stack-status.json`),
      ledgerDate: typeof date === 'string' ? date : null,
      controlDir: path.join(root, `${run}.control`),
    };
  });
}

const USAGE = 'usage: variance-funnel.ts --series <dir> --runs <a,b,...> --out-dir <dir>\n' +
  '   or: variance-funnel.ts --workspace <dir> --kill-matrix <file> [--stack-status <file>] [--run <name>] --out-dir <dir>';

function main(): void {
  const { values } = parseArgs({
    strict: true,
    allowPositionals: false,
    options: {
      series: { type: 'string' },
      runs: { type: 'string' },
      workspace: { type: 'string' },
      'kill-matrix': { type: 'string' },
      'stack-status': { type: 'string' },
      run: { type: 'string', default: 'run' },
      'out-dir': { type: 'string' },
    },
  });
  if (!values['out-dir']) throw new Error(USAGE);
  allowedPath(values['out-dir'], '--out-dir');
  let inputs: RunInput[];
  const refused: Array<[string, string]> = [];
  if (values.series && values.runs) {
    inputs = loadSeries(path.resolve(values.series), values.runs.split(',').map((run) => run.trim()).filter(Boolean));
    refused.push(['series folder', path.resolve(values.series)]);
  } else if (values.workspace && values['kill-matrix']) {
    assertRunName(values.run);
    const workspaceDir = allowedPath(values.workspace, '--workspace');
    const controlDir = `${workspaceDir}.control`;
    const stackStatus = values['stack-status'] ? allowedPath(values['stack-status'], '--stack-status') : null;
    inputs = [{
      run: values.run,
      workspaceDir,
      matrix: readMatrix(values['kill-matrix']),
      stackStatus: stackStatus ? JSON.parse(fs.readFileSync(stackStatus, 'utf8')) as StackStatus : null,
      controlDir,
    }];
    refused.push(['workspace', workspaceDir], ['control folder', controlDir]);
  } else {
    throw new Error(USAGE);
  }
  const report = diagnoseSeries(inputs);
  const outDir = prepareOutDir(values['out-dir'], ['variance-funnel.json', 'variance-funnel.md'], refused);
  writeOutput(outDir, 'variance-funnel.json', toJson(report));
  writeOutput(outDir, 'variance-funnel.md', funnelMarkdown(report));
  console.log(funnelMarkdown(report));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
