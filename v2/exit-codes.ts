// Exit-code contract for `v2/cli.ts` run/resume and the per-project
// decision-blocking policy (docs/real-world-adoption.md section 1).
//
//   0  green (completed, or only non-blocking decisions remain)
//   1  real failure (pipeline failed or failing tests)
//   2  waiting for a human decision
//   3  infrastructure problem or paused run
//
// Precedence when several apply: a paused run is 3, a blocking pending
// decision is 2, a failing test is 1, otherwise 0. A pipeline/gate failure
// (`status === 'failed'`) exits 1 directly, except a stage-limited run that
// stopped on stale or missing upstream inputs (`staleInputs`), which exits 3.
// A stage-limited run that stops before Stage 9 exits 0, or 1 when it stopped
// at or after Stage 6 with failing tests.
//
// Resolution is pure: it only reads workspace files and never creates the
// decision inbox. It fails closed: a missing, unreadable or invalid inbox,
// strategy, case file, automation output or triage output can never turn a run
// green. Workspace files are read through `safe-fs.ts`, so a symlink is refused.
//
// `smoke-only` lets a pending findings decision through only when every
// reference it carries resolves cleanly to known non-smoke metadata. A smoke
// reference, a strategy decision, or an unresolved reference blocks.
// A release-candidate hard gate always enforces the effective policy `all`,
// even when the caller passed `smoke-only`: the gate holds when the caller
// requested it (`opts.hardGate`, the CLI's `--suite release`) or when the
// execution summary records it (`executionSummary.hardGate === true`).
import fs from 'node:fs';
import path from 'node:path';
import type { EngineOutcome } from './orchestrator/engine.ts';
import { controlDirFor } from './orchestrator/workspace.ts';
import { listRegularFiles, readJsonFile } from './orchestrator/safe-fs.ts';
import { expectedPipelineStageFor, stageIndex } from './orchestrator/stages.ts';
import {
  validateAreaCasesOutput,
  validateAutomationAreaOutput,
  validateDecisionInbox,
  validateStrategyOutput,
  validateTriageOutput,
  type AreaCasesOutput,
  type AutomationAreaOutput,
  type DecisionInbox,
  type DecisionItem,
  type StrategyOutput,
  type TriageOutput,
} from './schemas.ts';

export const EXIT_CODES = {
  GREEN: 0,
  FAILURE: 1,
  AWAITING_DECISION: 2,
  INFRA_OR_PAUSED: 3,
} as const;

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

export type DecisionBlockingPolicy = 'all' | 'smoke-only';

export const DECISION_BLOCKING_POLICIES: readonly DecisionBlockingPolicy[] = ['all', 'smoke-only'];

export function parseDecisionBlockingPolicy(raw: string | undefined): DecisionBlockingPolicy {
  if (raw === undefined) return 'all';
  if (raw === 'all' || raw === 'smoke-only') return raw;
  throw new Error(`invalid --block-on-decision value "${raw}" (allowed: all, smoke-only)`);
}

export type ExitCodeResolution = {
  code: ExitCode;
  reason: string;
  policy: DecisionBlockingPolicy;
  blockingDecisions: string[];
  nonBlockingDecisions: string[];
};

const ITEM_ID_RE = /^[a-z][a-z0-9-]*-\d{3}\.\d+\.[a-z]+$/;

function resolution(
  code: ExitCode,
  reason: string,
  policy: DecisionBlockingPolicy,
  blockingDecisions: string[] = [],
  nonBlockingDecisions: string[] = [],
): ExitCodeResolution {
  return { code, reason, policy, blockingDecisions, nonBlockingDecisions };
}

// ---------------------------------------------------------------- fail-closed reads

function statEntry(abs: string): 'exists' | 'missing' | 'error' {
  try {
    fs.lstatSync(abs);
    return 'exists';
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'error';
  }
}

type Loaded<T> = { value: T | null; intact: boolean };

/**
 * One JSON file below `root`. Only a true ENOENT is `{ value: null, intact: true }`;
 * any other stat error, symlink, unreadable file, bad JSON or schema error is
 * `{ value: null, intact: false }`.
 */
function loadJson<T>(root: string, relative: string, validate: (value: unknown) => boolean): Loaded<T> {
  const status = statEntry(path.join(path.resolve(root), relative));
  if (status === 'missing') return { value: null, intact: true };
  if (status === 'error') return { value: null, intact: false };
  const value = readJsonFile<unknown>(root, relative);
  if (value === null || !validate(value)) return { value: null, intact: false };
  return { value: value as T, intact: true };
}

/**
 * Every `*.json` file directly in `relativeDir`. The set is intact only when
 * each `*.json` entry is a regular, valid file: a symlinked directory or file,
 * a stat error other than ENOENT, a corrupt file or one that fails `validate`
 * marks the whole set not intact.
 */
function loadJsonDir<T>(root: string, relativeDir: string, validate: (value: unknown) => boolean): { values: T[]; intact: boolean } {
  const abs = path.join(path.resolve(root), relativeDir);
  const status = statEntry(abs);
  if (status === 'missing') return { values: [], intact: true };
  if (status === 'error') return { values: [], intact: false };
  let names: string[];
  try {
    if (!fs.lstatSync(abs).isDirectory()) return { values: [], intact: false };
    names = fs.readdirSync(abs).filter((name) => name.endsWith('.json'));
  } catch {
    return { values: [], intact: false };
  }
  const regular = listRegularFiles(root, relativeDir, '.json');
  let intact = regular.length === names.length;
  const values: T[] = [];
  for (const file of regular) {
    const value = readJsonFile<unknown>(root, `${relativeDir}/${file.name}`);
    if (value === null || !validate(value)) {
      intact = false;
      continue;
    }
    values.push(value as T);
  }
  return { values, intact };
}

/**
 * Read `<controlDir>/decisions.json` without creating it as a side effect.
 * Returns null when the inbox is missing, a symlink, unreadable or invalid.
 */
function readDecisionItems(workspaceDir: string): DecisionItem[] | null {
  const parsed = readJsonFile<unknown>(controlDirFor(workspaceDir), 'decisions.json');
  if (parsed === null || !validateDecisionInbox(parsed).ok) return null;
  return (parsed as DecisionInbox).items;
}

// ---------------------------------------------------------------- smoke metadata

/**
 * Normalize a relative spec path so `./e2e/web/x.spec.ts` and
 * `e2e\\web\\x.spec.ts` match. Rejects absolute paths and `..` segments before
 * normalization so traversal refs never resolve cleanly.
 */
function normalizeSpecPath(raw: string): string | null {
  const trimmed = raw.trim().replace(/\\/g, '/');
  if (!trimmed || trimmed.startsWith('/')) return null;
  if (trimmed.split('/').includes('..')) return null;
  const normalized = path.posix.normalize(trimmed);
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    return null;
  }
  return normalized;
}

type SmokeMetadata = {
  /** False when a strategy, case, automation or triage file exists but cannot be trusted. */
  intact: boolean;
  hasCaseMetadata: boolean;
  /** case id -> true when the case is in the smoke suite */
  caseIsSmoke: Map<string, boolean>;
  /** area -> true when the area has at least one smoke case or smoke strategy group */
  areaHasSmoke: Map<string, boolean>;
  smokeSources: Set<string>;
  allSources: Set<string>;
  smokeClarificationIds: Set<string>;
  allClarificationIds: Set<string>;
  /** normalized spec path -> case ids */
  specCases: Map<string, string[]>;
  /** draft id -> draft fields used for classification */
  drafts: Map<string, DraftRefs>;
};

type DraftRefs = { kind: string; failingCases: string[]; clarificationId?: string; violatedSources: string[] };

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

/**
 * Strict list parser for untrusted `decisions.json` payloads: a missing list is
 * `[]` unless `required` is set; a non-array or any non-string/blank element
 * returns `null` so the caller fails closed to `UNRESOLVED`.
 */
function strictStringList(value: unknown, opts: { required?: boolean } = {}): string[] | null {
  if (value === undefined) return opts.required ? null : [];
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim() === '') return null;
    out.push(entry);
  }
  return out;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function addDraft(drafts: Map<string, DraftRefs>, raw: unknown): void {
  const draft = asRecord(raw);
  if (typeof draft.id !== 'string' || !Array.isArray(draft.failing_cases)) return;
  const existing = drafts.get(draft.id);
  const merged: DraftRefs = existing ?? {
    kind: typeof draft.kind === 'string' ? draft.kind : 'bug',
    failingCases: [],
    violatedSources: [],
  };
  for (const caseId of stringList(draft.failing_cases)) if (!merged.failingCases.includes(caseId)) merged.failingCases.push(caseId);
  for (const source of stringList(draft.violated_sources)) if (!merged.violatedSources.includes(source)) merged.violatedSources.push(source);
  if (merged.clarificationId === undefined && typeof draft.clarification_id === 'string') merged.clarificationId = draft.clarification_id;
  drafts.set(draft.id, merged);
}

function collectSmokeMetadata(workspaceDir: string, items: DecisionItem[]): SmokeMetadata {
  const meta: SmokeMetadata = {
    intact: true,
    hasCaseMetadata: false,
    caseIsSmoke: new Map(),
    areaHasSmoke: new Map(),
    smokeSources: new Set(),
    allSources: new Set(),
    smokeClarificationIds: new Set(),
    allClarificationIds: new Set(),
    specCases: new Map(),
    drafts: new Map(),
  };

  const strategy = loadJson<StrategyOutput>(workspaceDir, 'work/strategy.json', (value) => validateStrategyOutput(value).ok);
  const cases = loadJsonDir<AreaCasesOutput>(workspaceDir, 'work/cases', (value) => validateAreaCasesOutput(value).ok);
  const automation = loadJsonDir<AutomationAreaOutput>(
    workspaceDir,
    'work/automation',
    (value) => validateAutomationAreaOutput(value).ok,
  );
  const triage = loadJson<TriageOutput>(workspaceDir, 'work/triage.json', (value) => validateTriageOutput(value).ok);
  meta.intact = strategy.intact && cases.intact && automation.intact && triage.intact;

  // Seed smoke areas and sources from strategy first so an area whose smoke
  // statements are stuck in `needs_clarification` still marks its area and
  // inputs as smoke even before smoke cases exist.
  const strategies: StrategyOutput[] = [];
  if (strategy.value) strategies.push(strategy.value);
  for (const item of items) {
    if (item.stage === 'strategy' && (item.status === 'approved' || item.status === 'edited') && validateStrategyOutput(item.payload).ok) {
      strategies.push(item.payload as StrategyOutput);
    }
  }
  for (const strat of strategies) {
    for (const group of strat.groups) {
      const groupSmoke = group.test_types.includes('smoke');
      meta.areaHasSmoke.set(group.area, (meta.areaHasSmoke.get(group.area) ?? false) || groupSmoke);
      for (const input of group.inputs) {
        meta.allSources.add(input);
        if (groupSmoke) meta.smokeSources.add(input);
      }
    }
  }

  const clarificationBlocks: Array<[string, string[]]> = [];
  const clarificationSources: Array<[string, string[]]> = [];
  for (const area of cases.values) {
    const areaSmoke = (meta.areaHasSmoke.get(area.area) ?? false) || area.cases.some((testCase) => testCase.suite === 'smoke');
    meta.areaHasSmoke.set(area.area, areaSmoke);
    const areaClarificationIds = new Set<string>();
    for (const decomposition of area.statement_parts ?? []) {
      for (const part of decomposition.parts ?? []) {
        if (typeof part.clarification_id === 'string') {
          areaClarificationIds.add(part.clarification_id);
          if (typeof decomposition.statement_id === 'string') {
            clarificationSources.push([part.clarification_id, [decomposition.statement_id]]);
          }
        }
      }
    }
    for (const clarification of area.clarifications ?? []) {
      if (typeof clarification.id !== 'string') continue;
      areaClarificationIds.add(clarification.id);
      clarificationBlocks.push([clarification.id, stringList(clarification.blocks_cases)]);
      const sources = stringList(clarification.sources);
      if (sources.length > 0) clarificationSources.push([clarification.id, sources]);
    }
    for (const cid of areaClarificationIds) {
      meta.allClarificationIds.add(cid);
      // Clarification ids are numbered per area, so an id of a smoke area is
      // treated as smoke wherever it appears: over-blocking, never under.
      if (areaSmoke) meta.smokeClarificationIds.add(cid);
    }
    for (const testCase of area.cases) {
      const smoke = testCase.suite === 'smoke';
      meta.caseIsSmoke.set(testCase.id, (meta.caseIsSmoke.get(testCase.id) ?? false) || smoke);
      for (const match of (testCase.blocked_reason ?? '').matchAll(/\bC\d+\b/g)) {
        meta.allClarificationIds.add(match[0]);
        if (smoke) meta.smokeClarificationIds.add(match[0]);
      }
      for (const step of testCase.steps ?? []) {
        const sources = [
          ...(step.sources ?? []),
          ...(step.items ?? []).map((item) => item.source),
        ].filter((source): source is string => typeof source === 'string');
        for (const source of sources) {
          meta.allSources.add(source);
          if (smoke) meta.smokeSources.add(source);
        }
      }
    }
  }
  meta.hasCaseMetadata = meta.caseIsSmoke.size > 0;

  // A clarification that blocks a smoke case or cites a smoke source is
  // smoke-tied, whichever area declares it.
  for (const [cid, blocks] of clarificationBlocks) {
    if (blocks.some((caseId) => meta.caseIsSmoke.get(caseId) === true)) meta.smokeClarificationIds.add(cid);
  }
  for (const [cid, sources] of clarificationSources) {
    if (sources.some((source) => meta.smokeSources.has(source))) meta.smokeClarificationIds.add(cid);
  }

  for (const output of automation.values) {
    for (const entry of output.specs) {
      if (typeof entry.spec_path !== 'string' || entry.spec_path.trim() === '') continue;
      const key = normalizeSpecPath(entry.spec_path);
      if (key === null) continue;
      const specCases = meta.specCases.get(key) ?? [];
      if (!specCases.includes(entry.case_id)) specCases.push(entry.case_id);
      meta.specCases.set(key, specCases);
    }
  }

  if (triage.value) for (const draft of triage.value.drafts) addDraft(meta.drafts, draft);
  for (const item of items) {
    if (item.kind === 'bug' || item.kind === 'env-note' || item.kind === 'clarification') addDraft(meta.drafts, item.payload);
  }
  return meta;
}

// ---------------------------------------------------------------- classification

type Tie = 'smoke' | 'non-smoke' | 'unresolved';
type Classification = { tie: Tie; coveredCases: string[] };

const SMOKE: Classification = { tie: 'smoke', coveredCases: [] };
const UNRESOLVED: Classification = { tie: 'unresolved', coveredCases: [] };
const NON_SMOKE_UNCOVERED: Classification = { tie: 'non-smoke', coveredCases: [] };

/** Combine resolved references: smoke wins, then unresolved, else non-smoke. */
function combine(parts: Classification[]): Classification {
  if (parts.length === 0) return UNRESOLVED;
  if (parts.some((part) => part.tie === 'smoke')) return SMOKE;
  if (parts.some((part) => part.tie === 'unresolved')) return UNRESOLVED;
  return { tie: 'non-smoke', coveredCases: [...new Set(parts.flatMap((part) => part.coveredCases))] };
}

function classifyCase(meta: SmokeMetadata, caseId: string): Classification {
  const smoke = meta.caseIsSmoke.get(caseId);
  if (smoke === undefined) return UNRESOLVED;
  return smoke ? SMOKE : { tie: 'non-smoke', coveredCases: [caseId] };
}

function classifySpec(meta: SmokeMetadata, rawPath: string): Classification {
  const key = normalizeSpecPath(rawPath);
  if (key === null) return UNRESOLVED;
  const cases = meta.specCases.get(key) ?? [];
  return combine(cases.map((caseId) => classifyCase(meta, caseId)));
}

function classifyDraft(meta: SmokeMetadata, draft: DraftRefs): Classification {
  const parts = draft.failingCases.map((caseId) => classifyCase(meta, caseId));
  if (draft.kind === 'clarification') {
    if (draft.clarificationId !== undefined) {
      if (meta.smokeClarificationIds.has(draft.clarificationId)) parts.push(SMOKE);
      else parts.push(meta.allClarificationIds.has(draft.clarificationId) ? NON_SMOKE_UNCOVERED : UNRESOLVED);
    }
    for (const source of draft.violatedSources) {
      if (meta.smokeSources.has(source)) parts.push(SMOKE);
      else parts.push(meta.allSources.has(source) ? NON_SMOKE_UNCOVERED : UNRESOLVED);
    }
  }
  return combine(parts);
}

/**
 * Classify an auditor target reference. Audit flags never cover a failing test
 * (only a pending failure decision can), so `coveredCases` is always empty.
 */
function classifyAuditTarget(meta: SmokeMetadata, targetRef: unknown): Classification {
  if (typeof targetRef !== 'string') return UNRESOLVED;
  const colon = targetRef.indexOf(':');
  if (colon <= 0) return UNRESOLVED;
  const prefix = targetRef.slice(0, colon);
  const value = targetRef.slice(colon + 1).trim();
  if (!value) return UNRESOLVED;
  let result: Classification;
  switch (prefix) {
    case 'case':
      result = classifyCase(meta, value);
      break;
    case 'item': {
      // item:<case id>.<step>.<letter>
      if (!ITEM_ID_RE.test(value)) return UNRESOLVED;
      result = classifyCase(meta, value.slice(0, value.indexOf('.')));
      break;
    }
    case 'finding': {
      // finding:<case id> or finding:<draft id> (also any draft citing this case)
      const parts: Classification[] = [];
      if (meta.caseIsSmoke.has(value)) parts.push(classifyCase(meta, value));
      const directDraft = meta.drafts.get(value);
      if (directDraft) parts.push(classifyDraft(meta, directDraft));
      for (const draft of meta.drafts.values()) {
        if (draft !== directDraft && draft.failingCases.includes(value)) parts.push(classifyDraft(meta, draft));
      }
      result = combine(parts);
      break;
    }
    case 'draft':
      result = meta.drafts.has(value) ? classifyDraft(meta, meta.drafts.get(value)!) : UNRESOLVED;
      break;
    case 'spec':
      result = classifySpec(meta, value.replace(/:\d+(?:-\d+)?$/, ''));
      break;
    case 'area': {
      const smoke = meta.areaHasSmoke.get(value);
      result = smoke === undefined ? UNRESOLVED : smoke ? SMOKE : NON_SMOKE_UNCOVERED;
      break;
    }
    default:
      return UNRESOLVED;
  }
  return result.tie === 'non-smoke' ? NON_SMOKE_UNCOVERED : result;
}

/** Decide whether a pending findings item is tied to smoke, provably not, or unresolved. */
function classifyItem(item: DecisionItem, meta: SmokeMetadata): Classification {
  const payload = asRecord(item.payload);
  switch (item.kind) {
    case 'strategy':
      return SMOKE;
    case 'repair-proposal': {
      const hasCaseId = typeof payload.case_id === 'string' && payload.case_id.trim() !== '';
      const parts: Classification[] = [hasCaseId ? classifyCase(meta, payload.case_id as string) : UNRESOLVED];
      if (payload.spec_file !== undefined) {
        parts.push(typeof payload.spec_file === 'string' ? classifySpec(meta, payload.spec_file) : UNRESOLVED);
      }
      const combined = combine(parts);
      if (combined.tie !== 'non-smoke') return combined;
      // Only a repair proposal still waiting for owner approval covers its own
      // case; a `stopped-by-checks` proposal cannot be approved and extra cases
      // from `spec_file` are never covered by another case's repair.
      const actionable = payload.decision === undefined || payload.decision === 'waiting-for-owner';
      return { tie: 'non-smoke', coveredCases: actionable && hasCaseId ? [payload.case_id as string] : [] };
    }
    case 'testid-request': {
      const blocksCases = strictStringList(payload.blocks_cases, { required: true });
      if (!blocksCases) return UNRESOLVED;
      return combine(blocksCases.map((caseId) => classifyCase(meta, caseId)));
    }
    case 'bug':
    case 'env-note':
    case 'clarification': {
      const failingCases = strictStringList(payload.failing_cases);
      const violatedSources = strictStringList(payload.violated_sources);
      const invalidClarificationId =
        payload.clarification_id !== undefined &&
        (typeof payload.clarification_id !== 'string' || payload.clarification_id.trim() === '');
      if (!failingCases || !violatedSources || invalidClarificationId) return UNRESOLVED;
      return classifyDraft(meta, {
        kind: item.kind,
        failingCases,
        clarificationId: payload.clarification_id as string | undefined,
        violatedSources,
      });
    }
    case 'audit-flag':
      return classifyAuditTarget(meta, payload.target_ref);
    default:
      return UNRESOLVED;
  }
}

// ---------------------------------------------------------------- resolution

function failingCaseIds(outcome: EngineOutcome): { failed: boolean; cases: string[]; hasUncoveredFailure: boolean } {
  const summary = outcome.state?.executionSummary;
  if (!summary) return { failed: false, cases: [], hasUncoveredFailure: false };

  let hasUncoveredFailure = false;
  const cases = new Set<string>();

  const rawFailed = summary.failed as unknown;
  const validFailedCount = typeof rawFailed === 'number' && Number.isInteger(rawFailed) && rawFailed >= 0;
  if (rawFailed !== undefined && !validFailedCount) hasUncoveredFailure = true;

  const rawFailingCases = summary.failingCases as unknown;
  if (rawFailingCases !== undefined) {
    if (!Array.isArray(rawFailingCases)) {
      hasUncoveredFailure = true;
    } else {
      for (const entry of rawFailingCases) {
        if (typeof entry === 'string' && entry.trim() !== '') cases.add(entry);
        else hasUncoveredFailure = true;
      }
    }
  }

  const rawOutcomes = summary.caseOutcomes as unknown;
  if (rawOutcomes !== undefined) {
    if (!rawOutcomes || typeof rawOutcomes !== 'object' || Array.isArray(rawOutcomes)) {
      hasUncoveredFailure = true;
    } else {
      for (const [caseId, status] of Object.entries(rawOutcomes as Record<string, unknown>)) {
        if (status === 'failed') cases.add(caseId);
        else if (status !== 'passed') hasUncoveredFailure = true;
      }
    }
  }

  const caseList = [...cases];
  if (validFailedCount && (rawFailed as number) > caseList.length) hasUncoveredFailure = true;
  const failed = hasUncoveredFailure || (validFailedCount && (rawFailed as number) > 0) || caseList.length > 0;
  return { failed, cases: caseList, hasUncoveredFailure };
}

/**
 * Resolve the CLI exit code for a pipeline outcome under the given
 * decision-blocking policy. `smoke-only` makes a findings decision block only
 * when it is tied to a smoke case/area/source or cannot be resolved; strategy
 * approval always blocks because it precedes smoke execution. A failing test
 * that a non-blocking actionable pending decision still covers does not fail
 * the run; any other failing test does.
 */
export function resolvePipelineExitCode(
  outcome: EngineOutcome,
  opts: { workspaceDir?: string; policy?: DecisionBlockingPolicy; hardGate?: boolean } = {},
): ExitCodeResolution {
  const requestedPolicy = opts.policy ?? 'all';
  const hardGate = opts.hardGate === true || outcome.state?.executionSummary?.hardGate === true;
  const policy: DecisionBlockingPolicy = hardGate ? 'all' : requestedPolicy;
  const workspaceDir = opts.workspaceDir;

  if (outcome.status === 'failed') {
    if (Array.isArray(outcome.staleInputs) && outcome.staleInputs.length > 0) {
      return resolution(EXIT_CODES.INFRA_OR_PAUSED, 'stale_inputs', policy);
    }
    return resolution(EXIT_CODES.FAILURE, 'pipeline_failed', policy);
  }

  if (
    outcome.status === 'paused_rate_limit' ||
    outcome.status === 'paused_budget' ||
    outcome.status === 'pending_external'
  ) {
    return resolution(EXIT_CODES.INFRA_OR_PAUSED, outcome.status, policy);
  }

  if (outcome.status === 'completed') {
    if (outcome.stageRange?.stoppedEarly) {
      if (outcome.stage !== expectedPipelineStageFor(outcome.stageRange.to)) {
        return resolution(EXIT_CODES.INFRA_OR_PAUSED, 'inconsistent_stage', policy);
      }
      if (stageIndex(outcome.stageRange.to) >= stageIndex('execution') && failingCaseIds(outcome).failed) {
        return resolution(EXIT_CODES.FAILURE, 'failing_tests', policy);
      }
      return resolution(EXIT_CODES.GREEN, 'stage_range_completed', policy);
    }
    if (outcome.stage !== 'completed') return resolution(EXIT_CODES.INFRA_OR_PAUSED, 'inconsistent_stage', policy);
    if (failingCaseIds(outcome).failed) return resolution(EXIT_CODES.FAILURE, 'failing_tests', policy);
    return resolution(EXIT_CODES.GREEN, 'completed', policy);
  }

  if (outcome.status !== 'awaiting_decision') {
    // An outcome this contract does not know is never green.
    return resolution(EXIT_CODES.INFRA_OR_PAUSED, 'unknown_status', policy);
  }

  const items = workspaceDir ? readDecisionItems(workspaceDir) : null;

  if (outcome.stage === 'awaiting_strategy_decision') {
    const open = (items ?? [])
      .filter((item) => item.stage === 'strategy' && (item.status === 'pending' || item.status === 'rejected'))
      .map((item) => item.id);
    return resolution(EXIT_CODES.AWAITING_DECISION, 'awaiting_strategy_decision', policy, open.length ? open : ['strategy']);
  }

  // awaiting_findings_decision (or an unexpected stage): without a readable
  // inbox we cannot prove that nothing waits for a person, so fall back
  // conservatively to exit code 2.
  if (!items || outcome.stage !== 'awaiting_findings_decision') {
    return resolution(EXIT_CODES.AWAITING_DECISION, 'awaiting_decision', policy);
  }

  // An unapproved strategy always blocks, even if the stage says findings.
  const openStrategy = items
    .filter((item) => item.stage === 'strategy' && (item.status === 'pending' || item.status === 'rejected'))
    .map((item) => item.id);
  if (openStrategy.length > 0) {
    return resolution(EXIT_CODES.AWAITING_DECISION, 'awaiting_strategy_decision', policy, openStrategy);
  }

  const findingItems = items.filter((item) => item.stage === 'findings');
  if (findingItems.length === 0) {
    // An empty inbox (e.g. initialized by `v2/cli.ts inbox`) cannot prove all
    // findings were resolved when the engine reported awaiting_findings_decision.
    return resolution(EXIT_CODES.AWAITING_DECISION, 'awaiting_decision', policy);
  }

  const pending = findingItems.filter((item) => item.status === 'pending');
  const failing = failingCaseIds(outcome);

  if (pending.length === 0) {
    if (failing.failed) return resolution(EXIT_CODES.FAILURE, 'failing_tests', policy);
    return resolution(EXIT_CODES.GREEN, 'all_decisions_resolved', policy);
  }

  const pendingIds = pending.map((item) => item.id);
  if (policy === 'all') {
    return resolution(EXIT_CODES.AWAITING_DECISION, 'awaiting_decision', policy, pendingIds);
  }

  // policy === 'smoke-only'
  const meta = collectSmokeMetadata(workspaceDir!, items);
  if (!meta.intact) {
    return resolution(EXIT_CODES.AWAITING_DECISION, 'awaiting_smoke_decision_unreadable_metadata', policy, pendingIds);
  }
  if (!meta.hasCaseMetadata) {
    return resolution(EXIT_CODES.AWAITING_DECISION, 'awaiting_smoke_decision_unknown_cases', policy, pendingIds);
  }

  const blocking: string[] = [];
  const nonBlocking: string[] = [];
  const covered = new Set<string>();
  let smokeTied = false;
  for (const item of pending) {
    const classification = classifyItem(item, meta);
    if (classification.tie === 'non-smoke') {
      nonBlocking.push(item.id);
      for (const caseId of classification.coveredCases) covered.add(caseId);
    } else {
      blocking.push(item.id);
      if (classification.tie === 'smoke') smokeTied = true;
    }
  }

  if (blocking.length > 0) {
    return resolution(
      EXIT_CODES.AWAITING_DECISION,
      smokeTied ? 'awaiting_smoke_decision' : 'awaiting_unresolved_decision',
      policy,
      blocking,
      nonBlocking,
    );
  }

  if (failing.cases.some((caseId) => meta.caseIsSmoke.get(caseId) === true)) {
    return resolution(EXIT_CODES.FAILURE, 'smoke_case_failed', policy, [], nonBlocking);
  }
  // Only a known non-smoke failing case that an actionable non-blocking pending
  // decision still covers is waiting rather than failing; any other failure is real.
  if (
    failing.failed &&
    (failing.hasUncoveredFailure || failing.cases.length === 0 || failing.cases.some((caseId) => !covered.has(caseId)))
  ) {
    return resolution(EXIT_CODES.FAILURE, 'failing_tests', policy, [], nonBlocking);
  }

  return resolution(EXIT_CODES.GREEN, 'non_blocking_decisions_only', policy, [], nonBlocking);
}
