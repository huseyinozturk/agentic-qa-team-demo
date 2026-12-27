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
//
// Under a semantic-first profile a well-formed pending `testid-request` is
// testability debt: it blocks under no policy and never excuses a failing test,
// the same answer spec publication gives. A malformed one, and every one under
// a testid-only, missing or unreadable profile, still waits for a person.
//
// A release-candidate hard gate always enforces the effective policy `all`,
// even when the caller passed `smoke-only`: the gate holds when the caller
// requested it (`opts.hardGate`, the CLI's `--suite release`) or when the
// execution summary records it (`executionSummary.hardGate === true`).
//
// Open onboarding questions (v2/onboarding-questions.ts) are not inbox
// decisions. Without the hard gate they never change the code, so thin
// documents do not stop a green run; the resolution only lists them. Under the
// hard gate one open question exits 2: it takes the place of a blocking
// decision in the precedence above and does not depend on `smoke-only`. A queue
// that cannot be read exits 3 there: no owner answer can settle it, so it is an
// infrastructure problem and, as above, wins over a waiting decision.
//
// An `unverified` case (docs/adr/stage5-packet-decomposition.md) is a test that
// never passed its own checks. Stage 6 leaves it out, so nothing else in a run
// would show it. Under every policy, with or without the hard gate, and also
// for a run limited to earlier stages, a result that would be 0 is then 1
// (`unverified_cases`). Every other result keeps its code and names the cases.
// An automation manifest that cannot be read, or that breaks its schema, may hide
// one: whatever else a run says, it is then 3 (`automation_manifests_unreadable`).
// That wins over known unverified cases and over a waiting decision, because no
// answer of the owner can settle it.
import fs from 'node:fs';
import path from 'node:path';
import type { EngineOutcome } from './orchestrator/engine.ts';
import { inspectOnboardingQuestions } from './onboarding-questions.ts';
import { controlDirFor } from './orchestrator/workspace.ts';
import { pendingTestIdRequestIsDebt, storedLocatorPolicy } from './orchestrator/locator-policy.ts';
import { listRegularFiles, readJsonFile } from './orchestrator/safe-fs.ts';
import { expectedPipelineStageFor, stageIndex } from './orchestrator/stages.ts';
import { inspectUnverifiedCases } from './orchestrator/stage5/unverified.ts';
import {
  getItemSources,
  validateAreaCasesOutput,
  validateAutomationManifest,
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
  /** Present when owner answers are missing: ids of the open onboarding questions, or why they cannot be read. */
  onboarding?: { open: string[]; problem?: string };
  /** Present when a case is unverified, or when a manifest that could hold one cannot be read. Such a run is never green. */
  unverified?: { cases: string[]; problem?: string };
};

export type PendingDecisionInspection = {
  effectivePolicy: DecisionBlockingPolicy;
  hardGate: boolean;
  intact: boolean;
  inbox: DecisionInbox | null;
  pendingItems: DecisionItem[];
  blockingItems: DecisionItem[];
  nonBlockingItems: DecisionItem[];
  strategyRejected: boolean;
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

/**
 * Walk every path segment below `root` without following symlinks.
 * Returns `'missing'` only when `root` or a segment genuinely does not exist
 * (ENOENT) and every existing ancestor is a real non-symlink directory. Any
 * symlink, non-directory intermediate segment, or other stat error returns
 * `'error'`.
 */
function checkPathSegments(root: string, relative: string): 'exists' | 'missing' | 'error' {
  const resolvedRoot = path.resolve(root);
  try {
    const rootStat = fs.lstatSync(resolvedRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return 'error';
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'error';
  }
  const parts = relative.split(/[\\/]+/).filter(Boolean);
  let cur = resolvedRoot;
  for (let i = 0; i < parts.length; i += 1) {
    cur = path.join(cur, parts[i]);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'error';
    }
    if (st.isSymbolicLink()) return 'error';
    if (i < parts.length - 1 && !st.isDirectory()) return 'error';
  }
  return 'exists';
}

type Loaded<T> = { value: T | null; intact: boolean };

/**
 * One JSON file below `root`. Only a true ENOENT is `{ value: null, intact: true }`;
 * any other stat error, symlink (on any segment), unreadable file, bad JSON or
 * schema error is `{ value: null, intact: false }`.
 */
function loadJson<T>(root: string, relative: string, validate: (value: unknown) => boolean): Loaded<T> {
  const status = checkPathSegments(root, relative);
  if (status === 'missing') return { value: null, intact: true };
  if (status === 'error') return { value: null, intact: false };
  const value = readJsonFile<unknown>(root, relative);
  if (value === null || !validate(value)) return { value: null, intact: false };
  return { value: value as T, intact: true };
}

/**
 * Every `*.json` file directly in `relativeDir`. The set is intact only when
 * each `*.json` entry is a regular, valid file: a symlinked directory (including
 * any intermediate segment) or file, a stat error other than ENOENT, a corrupt
 * file or one that fails `validate` marks the whole set not intact.
 */
function loadJsonDir<T>(root: string, relativeDir: string, validate: (value: unknown) => boolean): { values: T[]; intact: boolean } {
  const status = checkPathSegments(root, relativeDir);
  if (status === 'missing') return { values: [], intact: true };
  if (status === 'error') return { values: [], intact: false };
  const abs = path.join(path.resolve(root), relativeDir);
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
 * A true absence is `{ inbox: null, intact: true }`; a symlink in any path
 * segment, an unreadable file, corrupt JSON or a schema error is
 * `{ inbox: null, intact: false }`.
 */
function readDecisionInboxState(workspaceDir: string): { inbox: DecisionInbox | null; intact: boolean } {
  const controlDir = controlDirFor(workspaceDir);
  try {
    const stat = fs.lstatSync(controlDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return { inbox: null, intact: false };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { inbox: null, intact: true };
    return { inbox: null, intact: false };
  }
  const status = statEntry(path.join(controlDir, 'decisions.json'));
  if (status === 'missing') return { inbox: null, intact: true };
  if (status === 'error') return { inbox: null, intact: false };
  const parsed = readJsonFile<unknown>(controlDir, 'decisions.json');
  if (parsed === null || !validateDecisionInbox(parsed).ok) return { inbox: null, intact: false };
  return { inbox: parsed as DecisionInbox, intact: true };
}

/**
 * Read `<controlDir>/decisions.json` without creating it as a side effect.
 * Returns null when the inbox is missing, a symlink, unreadable or invalid.
 */
function readDecisionItems(workspaceDir: string): DecisionItem[] | null {
  return readDecisionInboxState(workspaceDir).inbox?.items ?? null;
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
    (value) => validateAutomationManifest(value).ok,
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
          ...(step.items ?? []).flatMap((item) => getItemSources(item)),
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
      // An accepted audit rework can give a case more specs than its first one.
      for (const specPath of [entry.spec_path, ...(Array.isArray(entry.extra_spec_paths) ? entry.extra_spec_paths : [])]) {
        if (typeof specPath !== 'string' || specPath.trim() === '') continue;
        const key = normalizeSpecPath(specPath);
        if (key === null) continue;
        const specCases = meta.specCases.get(key) ?? [];
        if (!specCases.includes(entry.case_id)) specCases.push(entry.case_id);
        meta.specCases.set(key, specCases);
      }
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

/** Pending test id requests that are advice for the application team, not a question for the owner. */
function testabilityDebtItems(workspaceDir: string, pending: DecisionItem[]): Set<DecisionItem> {
  const requests = pending.filter((item) => item.stage === 'findings' && item.kind === 'testid-request');
  if (requests.length === 0) return new Set();
  const policy = storedLocatorPolicy(controlDirFor(workspaceDir));
  return new Set(requests.filter((item) => pendingTestIdRequestIsDebt(policy, item.payload)));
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
 * Inspect pending decisions in a workspace under the blocking policy without
 * creating `decisions.json` or any other file. This is the pure, fail-closed
 * sibling of `resolvePipelineExitCode`: a corrupt, symlinked or unreadable
 * inbox or workspace metadata is reported (`intact: false`) and can never make
 * a pending item look non-blocking. `stage: 'strategy'` limits the inspection
 * to strategy-stage pending items so stale findings from an earlier execution
 * cannot block a strategy approval; `stage: 'findings'` includes pending
 * strategy items because an unapproved strategy always blocks.
 */
export function inspectPendingDecisions(
  workspaceDir: string,
  opts: { policy?: DecisionBlockingPolicy; hardGate?: boolean; stage?: 'strategy' | 'findings' } = {},
): PendingDecisionInspection {
  const inboxState = readDecisionInboxState(workspaceDir);
  const hardGate = opts.hardGate === true;
  const requestedPolicy = opts.policy ?? 'all';
  const effectivePolicy: DecisionBlockingPolicy = hardGate ? 'all' : requestedPolicy;
  const inbox = inboxState.inbox;
  const allItems = inbox?.items ?? [];
  const strategyRejected = allItems.some((item) => item.stage === 'strategy' && item.status === 'rejected');
  const stage = opts.stage;
  const pendingItems = allItems.filter((item) => {
    if (item.status !== 'pending') return false;
    if (stage === undefined) return true;
    if (stage === 'strategy') return item.stage === 'strategy';
    return item.stage === 'findings' || item.stage === 'strategy';
  });

  // Check that workspaceDir itself (if present) is a real directory, not a symlink.
  let workspaceRootIntact = true;
  try {
    const wsStat = fs.lstatSync(path.resolve(workspaceDir));
    if (wsStat.isSymbolicLink() || !wsStat.isDirectory()) workspaceRootIntact = false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') workspaceRootIntact = false;
  }

  // Reading smoke metadata is pure; a corrupt or symlinked strategy, case,
  // automation or triage file makes `intact` false even under policy `all`.
  const meta = collectSmokeMetadata(workspaceDir, allItems);

  // The control directory's workspace metadata is inspected fail-closed too:
  // a symlinked, unreadable or corrupt meta.json/state.json is not trusted.
  let controlMetaIntact = true;
  const controlDir = controlDirFor(workspaceDir);
  const controlStatus = statEntry(controlDir);
  if (controlStatus === 'exists') {
    try {
      const controlStat = fs.lstatSync(controlDir);
      if (controlStat.isSymbolicLink() || !controlStat.isDirectory()) controlMetaIntact = false;
    } catch {
      controlMetaIntact = false;
    }
    if (controlMetaIntact) {
      for (const name of ['meta.json', 'state.json']) {
        const status = statEntry(path.join(controlDir, name));
        if (status === 'missing') continue;
        if (status === 'error') {
          controlMetaIntact = false;
          break;
        }
        const parsed = readJsonFile<unknown>(controlDir, name);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          controlMetaIntact = false;
          break;
        }
      }
    }
  } else if (controlStatus === 'error') {
    controlMetaIntact = false;
  }
  const intact = workspaceRootIntact && inboxState.intact && controlMetaIntact && meta.intact;

  const blockingItems: DecisionItem[] = [];
  const nonBlockingItems: DecisionItem[] = [];
  const debt = testabilityDebtItems(workspaceDir, pendingItems);
  // Fail closed: without trustworthy metadata every other pending item blocks.
  const everyItemBlocks = effectivePolicy === 'all' || !meta.intact || !meta.hasCaseMetadata;
  for (const item of pendingItems) {
    if (debt.has(item) || (!everyItemBlocks && classifyItem(item, meta).tie === 'non-smoke')) nonBlockingItems.push(item);
    else blockingItems.push(item);
  }

  return {
    effectivePolicy,
    hardGate,
    intact,
    inbox,
    pendingItems,
    blockingItems,
    nonBlockingItems,
    strategyRejected,
  };
}

/**
 * Resolve the CLI exit code for a pipeline outcome under the given
 * decision-blocking policy. `smoke-only` makes a findings decision block only
 * when it is tied to a smoke case/area/source or cannot be resolved; strategy
 * approval always blocks because it precedes smoke execution. A failing test
 * that a non-blocking actionable pending decision still covers does not fail
 * the run; any other failing test does. A hard gate also waits for every open
 * onboarding question (2) and refuses a queue that cannot be read (3). No policy
 * makes a run with an unverified case green.
 */
export function resolvePipelineExitCode(
  outcome: EngineOutcome,
  opts: { workspaceDir?: string; policy?: DecisionBlockingPolicy; hardGate?: boolean } = {},
): ExitCodeResolution {
  return holdUnverified(resolveWithOnboarding(outcome, opts), outcome, opts.workspaceDir);
}

/** The last word on a result: whatever decided it, 0 needs every case to be verified, failed or openly not automated, and manifests that say so. */
function holdUnverified(resolved: ExitCodeResolution, outcome: EngineOutcome, workspaceDir: string | undefined): ExitCodeResolution {
  const found = workspaceDir ? inspectUnverifiedCases(workspaceDir) : { cases: [], problems: [] };
  // The execution recorded what it left out: that still holds when the manifests are gone.
  const recorded: unknown = outcome.state?.executionSummary?.unverifiedCases;
  const cases = [...new Set([...found.cases.map((entry) => entry.case_id), ...stringList(recorded)])].sort();
  if (cases.length === 0 && found.problems.length === 0) return resolved;
  const unverified = { cases, ...(found.problems.length === 0 ? {} : { problem: found.problems.join('; ') }) };
  // A run that is 3 already keeps the reason that stopped it.
  if (found.problems.length > 0 && resolved.code !== EXIT_CODES.INFRA_OR_PAUSED) {
    return { ...resolved, code: EXIT_CODES.INFRA_OR_PAUSED, reason: 'automation_manifests_unreadable', unverified };
  }
  return cases.length > 0 && resolved.code === EXIT_CODES.GREEN
    ? { ...resolved, code: EXIT_CODES.FAILURE, reason: 'unverified_cases', unverified }
    : { ...resolved, unverified };
}

function resolveWithOnboarding(
  outcome: EngineOutcome,
  opts: { workspaceDir?: string; policy?: DecisionBlockingPolicy; hardGate?: boolean },
): ExitCodeResolution {
  const hardGate = opts.hardGate === true || outcome.state?.executionSummary?.hardGate === true;
  const resolved = resolveOutcome(outcome, opts, hardGate);
  // Without a workspace nothing proves that no question is open, so a hard gate holds.
  if (!opts.workspaceDir && !hardGate) return resolved;
  const { open, problem } = opts.workspaceDir
    ? inspectOnboardingQuestions(opts.workspaceDir)
    : { open: [], problem: 'the onboarding question queue cannot be read without a workspace' };
  if (open.length === 0 && problem === undefined) return resolved;
  const onboarding = { open: open.map((question) => question.id), ...(problem === undefined ? {} : { problem }) };
  // A run that failed, paused or contradicts itself has no release to hold back yet.
  const finished = outcome.status !== 'failed' && resolved.code !== EXIT_CODES.INFRA_OR_PAUSED;
  if (!hardGate || !finished) return { ...resolved, onboarding };
  if (problem !== undefined) {
    return { ...resolved, code: EXIT_CODES.INFRA_OR_PAUSED, reason: 'onboarding_questions_unreadable', onboarding };
  }
  if (resolved.code === EXIT_CODES.AWAITING_DECISION) return { ...resolved, onboarding };
  return { ...resolved, code: EXIT_CODES.AWAITING_DECISION, reason: 'onboarding_questions_open', onboarding };
}

function resolveOutcome(
  outcome: EngineOutcome,
  opts: { workspaceDir?: string; policy?: DecisionBlockingPolicy },
  hardGate: boolean,
): ExitCodeResolution {
  const requestedPolicy = opts.policy ?? 'all';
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

  const allPending = findingItems.filter((item) => item.status === 'pending');
  const debt = testabilityDebtItems(workspaceDir!, allPending);
  const debtIds = [...debt].map((item) => item.id);
  const pending = allPending.filter((item) => !debt.has(item));
  const failing = failingCaseIds(outcome);

  if (pending.length === 0) {
    if (failing.failed) return resolution(EXIT_CODES.FAILURE, 'failing_tests', policy, [], debtIds);
    return resolution(EXIT_CODES.GREEN, debt.size > 0 ? 'non_blocking_decisions_only' : 'all_decisions_resolved', policy, [], debtIds);
  }

  const pendingIds = pending.map((item) => item.id);
  if (policy === 'all') {
    return resolution(EXIT_CODES.AWAITING_DECISION, 'awaiting_decision', policy, pendingIds, debtIds);
  }

  // policy === 'smoke-only'
  const meta = collectSmokeMetadata(workspaceDir!, items);
  if (!meta.intact) {
    return resolution(EXIT_CODES.AWAITING_DECISION, 'awaiting_smoke_decision_unreadable_metadata', policy, pendingIds, debtIds);
  }
  if (!meta.hasCaseMetadata) {
    return resolution(EXIT_CODES.AWAITING_DECISION, 'awaiting_smoke_decision_unknown_cases', policy, pendingIds, debtIds);
  }

  const blocking: string[] = [];
  const nonBlocking: string[] = [...debtIds];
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
