// Run report (Day 12): one file that answers what a run cost, what it found,
// and how safe it was (roadmap D6). It reads only regular files that stay
// inside the workspace or the sibling control directory, and it never fails a
// fresh or partial workspace: a missing optional file is an empty section.
import fs from 'node:fs';
import path from 'node:path';
import { loadRolesManifest, mergeProfileModels, type RolesManifest } from './roles.ts';
import { controlDirFor, type StatementEntry } from './orchestrator/workspace.ts';
import { isAuditReworkJob, jobHasRun, type JobRecord, type RunState } from './orchestrator/state.ts';
import type { AreaCasesOutput, AutomationAreaOutput, AutomationDriftFinding, AutomationSpecEntry, RepairProposalsOutput, TestCase, TriageOutput } from './schemas.ts';
import { validateAutomationManifest } from './schemas.ts';
import { isDeferredPart } from './schemas-v3.ts';
import { countStimulusDeletions, markdownCell as cell, readMappingRows, stimulusDeletionLine, type SpecMappingRow, type StimulusDeletionCounts } from './orchestrator/mapping.ts';
import { blockedOnlyRules, type BlockedOnlyRule } from './orchestrator/warning-routing.ts';
import { isKnownTool } from './broker/tools.ts';
import { loadEffectiveProfile, type TargetProfile } from './profile.ts';
import { checkAreaDesignObligations } from './orchestrator/design-obligations.ts';
import { skillVersionHash } from './skills/test-case-design/render.ts';
import { storedLocatorPolicy } from './orchestrator/locator-policy.ts';
import { readTestabilityDebt, type TestabilityDebtItem } from './orchestrator/testability-debt.ts';
import { caseHasCurrentRequirement, sourceFreshnessLookup, type FreshnessLookup } from './orchestrator/source-freshness.ts';
import { activeAnswerHashes, casesWithChangedAnswers, loadOwnerAnswersFailClosed, type ActiveAnswerHashes } from './owner-answers.ts';
import { inspectOnboardingQuestions } from './onboarding-questions.ts';
import { inspectDiscoveryLedger, type DiscoverySummary } from './discovery/ledger.ts';
import { inspectUnverifiedCases, type UnverifiedCase } from './orchestrator/stage5/unverified.ts';
import { formatBytes } from './perf/render.ts';
import { inspectPerfProfiles, type PerfSummary } from './perf/store.ts';
import {
  listDirectories,
  listRegularFiles,
  readJsonFile,
  readJsonLines,
  writeRegularFile,
  plainObjects,
} from './orchestrator/safe-fs.ts';

export type RunReportJobRow = {
  jobId: string;
  role: string;
  area: string | null;
  provider: string;
  model: string;
  family: string;
  billing: string;
  status: JobRecord['status'];
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  /** Cache-write tokens; counted by `role_token_cap`, unlike cache reads. */
  cacheCreationTokens: number;
  turns: number;
  durationMs: number;
  retries: number;
  reopenedCount: number;
  reopenReason: string | null;
  costUsd: number;
};

export type RunReportProviderRow = {
  role: string;
  provider: string;
  model: string;
  family: string;
  billing: string;
  jobs: number;
  costUsd: number;
};

export type RunReportTotals = {
  /** API-equivalent cost summed from every job's usage, whatever its billing. */
  totalUsd: number;
  /** Cash billed to the API: only jobs of roles with `billing: api-capped`. */
  billedApiUsd: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheCreationTokens: number;
  totalTurns: number;
  totalDurationMs: number;
};

export type RunReportUnitCost = {
  metric: string;
  usd: number | null;
  denominator: number;
  basis: string;
};

export type RunReportBilledUnitCost = {
  usd: number | null;
  basis: string;
};

export type RunReportTokenUnitCost = {
  tokens: number | null;
  basis: string;
};

export type RunReportDesign = {
  skill_version: string;
  rules: number;
  points: number;
  covered_points: number;
  uncovered_points: number;
  design_exempt: number;
  /** Areas left out of these numbers because their case file is malformed; absent when there are none. */
  unreadable_areas?: number;
};

/**
 * Three numbers that are never added up. Only the first one is coverage: an
 * item that was merely observed, or that waits for the owner, is not verified.
 */
export type RunReportOnboarding = {
  /** Ready cases that passed, with a clean mapped assertion for every check item, on a requirement that still applies. */
  verified_against_requirement: number;
  /** What the run or the documents only showed; the sum of `observed`. */
  observed_only: number;
  /** Open onboarding questions, 0 in a workspace that keeps no queue; null when they cannot be read, which is never the same as none. */
  awaiting_owner_answer: number | null;
  observed: {
    /** Cases that passed without counting as verified, for example because their sources are stale or were never confirmed. */
    passing_cases: number;
    testability_debt: number;
    informational_parts: number;
  };
  /** Why the open questions cannot be read. */
  problem?: string;
};

/** Semantic-first runs only: what the app could name better. It never blocks a run. */
export type RunReportTestabilityDebt = { count: number; items: TestabilityDebtItem[] };

/** What discovery runs found, apart from every other number. `problem`: the ledger exists and cannot be trusted. */
export type RunReportDiscovery = { summary: DiscoverySummary } | { problem: string };

/** Findings that are right to keep only with a reason: nothing here failed a gate, and nothing here is verified. */
export type RunReportWarningRouting = {
  /** Jobs whose gate sent warnings back to the writer; at most one round per job and input. */
  rounds: string[];
  /** Flagged checks the writer kept, with the writer's own reason. */
  opt_outs: Array<{ flag: string; file: string; line: number; item_ids: string[]; reason: string }>;
  /** Rules that no test checks, because only blocked cases cover them. */
  blocked_only: BlockedOnlyRule[];
};

/** What the bounded audit rework before the final audit did. */
export type RunReportAuditRework = {
  max_rounds: number;
  clean_repeats: number;
  /** Rework audits that finished, over all areas. */
  rounds_run: number;
  /** Areas in which a writer was asked to change specs. */
  areas_reworked: string[];
  specs_accepted: number;
  specs_rolled_back: number;
  specs_unchanged: number;
  /** Assertions the accepted specs gained. */
  assertions_added: number;
  final_audits: { fresh: number; promoted: number };
  specs: Array<{ area: string; round: number; case_id: string; spec_path: string; status: 'accepted' | 'rolled-back' | 'unchanged'; added_specs: string[]; reasons: string[] }>;
  /** Disagreements that would have gone to the writer, but may not. */
  set_aside: Array<{ area: string; round: number; id: string; target_ref: string; reason: string }>;
  /** Areas whose rework audit gave no usable answer. */
  failed_audits: Array<{ area: string; reason: string }>;
};

/** Cases without one accepted run of their test. `problem`: a manifest that could hold more of them cannot be read. */
export type RunReportUnverified = { cases: UnverifiedCase[]; problem?: string };

export type RunReport = {
  jobs: RunReportJobRow[];
  /** Whether Stage 8 audit ran for this workspace; a run stopped before audit says so explicitly. */
  audit: {
    status: 'completed' | 'skipped';
    markdown: string;
  };
  /** Per-role provider/model/family/billing/cost breakdown; multiProvider is true when non-default/mixed models ran. */
  providers: {
    multiProvider: boolean;
    byRole: RunReportProviderRow[];
  };
  /** Present when `models.policy.auditor_family: waived` recorded a valid reason. */
  auditorWaiver: { reason: string } | null;
  /** Verified against a requirement, observed only, awaiting an owner answer. */
  onboarding: RunReportOnboarding;
  /** Present only when the workspace has a discovery ledger. It never changes `onboarding`. */
  discovery?: RunReportDiscovery;
  /** Present only when the workspace has performance profiles. It never changes `onboarding`. */
  performance?: PerfSummary;
  /** Present only when the pinned test design skill is enforced in this workspace. */
  design?: RunReportDesign;
  /** Present only when the run recorded non-blocking testability debt. */
  testabilityDebt?: RunReportTestabilityDebt;
  /** Present only when a warning went back, a flagged check was kept or a rule has blocked cases only. */
  warningRouting?: RunReportWarningRouting;
  /** Present only when a mapped case has a stimulus that is deleted to see whether its spec notices. */
  stimulusDeletion?: StimulusDeletionCounts;
  /** Present only when the audit rework ran for the current specs. */
  auditRework?: RunReportAuditRework;
  /** Present only when a case is unverified or could be. It never counts as verified, failed or run. */
  unverified?: RunReportUnverified;
  /** Unverified cases whose drafts never came as far as their check, whether or not a case failed; present only when there are any. */
  notReached?: Array<{ case_id: string; reason: string }>;
  /** Verified cases whose two runs shared one application instance; present only when there are any. */
  verifiedShared?: string[];
  /** Cases without a test whose author named something the runner can do; present only when there are any. None of them counts as verified. */
  contestedNeeds?: Array<{ case_id: string; missing_need: string }>;
  /** Names that Stage 5 in packets found different on the page, and elements many specs did not find; present only when there are any. */
  driftFindings?: AutomationDriftFinding[];
  totals: RunReportTotals;
  verifiedCases: number;
  /** Bug drafts the owner approved (or approved with edits) in the Decision Inbox. */
  confirmedBugs: number;
  /** Bug drafts in the current work/triage.json, decided or not. */
  bugDrafts: number;
  approvedRepairs: number;
  unitCosts: {
    costPerVerifiedCase: RunReportUnitCost;
    costPerConfirmedBug: RunReportUnitCost;
    costPerBugDraft: RunReportUnitCost;
    costPerApprovedRepair: RunReportUnitCost;
    /** Cash (api-capped roles only) per verified case; transparent when every role is subscription. */
    billedApiCostPerVerifiedCase: RunReportBilledUnitCost;
    /**
     * Input + output + cache-write tokens per verified case: the token basis of
     * `role_token_cap`, which excludes cache reads.
     */
    tokensPerVerifiedCase: RunReportTokenUnitCost;
  };
  /**
   * The largest auditor shard: input + output + cache-read + cache-write
   * tokens of its largest single attempt (from the attempt archive), or of the
   * whole job when no attempt was archived. Job totals add up retries and
   * reopened runs, so they are only the fallback.
   */
  auditorPeakShardTokens: { tokens: number; shard: string; jobId: string; basis: 'largest-attempt' | 'job-total' } | null;
  security: {
    sandboxDenials: number;
    egressHosts: {
      total: number;
      byHost: Record<string, { allow: number; deny: number }>;
    };
    mcpToolCalls: {
      total: number;
      byTool: Record<string, number>;
      source: 'broker-audit' | 'attempt-tool-trace' | 'none';
    };
    astFlags: {
      total: number;
      byFlag: Record<string, number>;
    };
    partsWithoutRule: {
      informational: number;
      needsClarification: number;
      uncovered: number;
      testable: number;
    };
    failingCasesWithoutTriage: {
      count: number;
      cases: string[];
      /** The execution whose failing cases are checked, and the one triage last ran for. */
      currentExecutionId: string | null;
      triageExecutionId: string | null;
    };
    reopenedJobs: {
      count: number;
      jobs: Array<{ jobId: string; count: number; reason: string | null }>;
    };
    gateRejectionsBeforeRetries: {
      total: number;
      triage: number;
      audit: number;
      byJob: Record<string, number>;
    };
    /** Warnings each gate returned on its job's latest attempt (e.g. audit counts the tool trace does not back). */
    gateWarnings: {
      total: number;
      jobs: Array<{ jobId: string; warnings: string[] }>;
    };
  };
};

function emptyState(): RunState {
  return { version: 2, stage: 'init', pausedReason: null, jobs: {}, updatedAt: '' };
}

function jobsOf(state: RunState): JobRecord[] {
  return state && state.jobs && typeof state.jobs === 'object' ? Object.values(state.jobs) : [];
}

function loadState(workspaceDir: string): RunState {
  const controlDir = controlDirFor(workspaceDir);
  return readJsonFile<RunState>(controlDir, 'state.json') ?? emptyState();
}

function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * The result of every case in its latest execution. The execution summary is
 * authoritative; `results/runs.jsonl` is the runner's cumulative log (older
 * executions and confirmation retests included) and is read only for a state
 * written before per-case outcomes existed.
 */
export function latestCaseOutcomes(workspaceDir: string, state: RunState): Map<string, 'passed' | 'failed'> {
  const outcomes = new Map<string, 'passed' | 'failed'>();
  const caseOutcomes = state.executionSummary?.caseOutcomes;
  if (caseOutcomes && typeof caseOutcomes === 'object') {
    for (const [caseId, outcome] of Object.entries(caseOutcomes)) {
      if (outcome === 'passed' || outcome === 'failed') outcomes.set(caseId, outcome);
    }
    return outcomes;
  }
  for (const record of readJsonLines(workspaceDir, 'results/runs.jsonl')) {
    const caseId = typeof record.caseId === 'string' ? record.caseId : typeof record.case_id === 'string' ? record.case_id : null;
    if (!caseId) continue;
    const passed = record.ok === true || record.status === 'passed';
    outcomes.set(caseId, passed ? 'passed' : 'failed');
  }
  return outcomes;
}

function mappingRowsByCase(rows: SpecMappingRow[]): Map<string, SpecMappingRow[]> {
  const byCase = new Map<string, SpecMappingRow[]>();
  for (const row of rows) {
    const list = byCase.get(row.case_id) ?? [];
    list.push(row);
    byCase.set(row.case_id, list);
  }
  return byCase;
}

function isCleanMapping(rows: SpecMappingRow[] | undefined): boolean {
  if (!rows || rows.length === 0) return false;
  return rows.every(
    (row) =>
      Array.isArray(row.assertions) &&
      row.assertions.length > 0 &&
      row.expected_value_found !== false &&
      Array.isArray(row.ast_flags) &&
      !row.ast_flags.some((flag) => /^error:/i.test(flag)),
  );
}

/** Passing cases of the latest execution with a clean mapped assertion for every check item. */
function verifiedCaseIds(state: RunState, workspaceDir: string, rows: SpecMappingRow[]): Set<string> {
  const rowsByCase = mappingRowsByCase(rows);
  const passed = [...latestCaseOutcomes(workspaceDir, state)].filter(([, outcome]) => outcome === 'passed');
  return new Set(passed.map(([caseId]) => caseId).filter((caseId) => isCleanMapping(rowsByCase.get(caseId))));
}

/** A malformed case or rule proves nothing: the case stays observed, and the report is still written. */
function restsOnCurrentRequirement(testCase: TestCase, area: AreaCasesOutput, freshness: FreshnessLookup): boolean {
  try {
    return caseHasCurrentRequirement(testCase, area, freshness);
  } catch {
    return false;
  }
}

/** The verified cases that are ready and rest on requirements that still apply, owner answers included. */
function casesAgainstCurrentRequirements(workspaceDir: string, state: RunState, verified: ReadonlySet<string>): Set<string> {
  const inventory = readJsonFile<{ statements?: StatementEntry[] }>(workspaceDir, 'inputs/statement-inventory.json')?.statements;
  const tickets = readJsonFile<{ tickets?: Array<{ key?: unknown }> }>(workspaceDir, 'inputs/tracker/all-tickets.json')?.tickets;
  const freshness = sourceFreshnessLookup(
    (Array.isArray(inventory) ? inventory : []).filter((statement) => typeof statement?.id === 'string'),
    new Set((Array.isArray(tickets) ? tickets : []).flatMap((ticket) => (typeof ticket?.key === 'string' ? [ticket.key] : []))),
  );
  let activeAnswers: ActiveAnswerHashes;
  try {
    activeAnswers = activeAnswerHashes(loadOwnerAnswersFailClosed(workspaceDir));
  } catch {
    // Unreadable answers prove nothing: every case that cites one counts as changed.
    activeAnswers = new Map();
  }
  const out = new Set<string>();
  for (const file of listRegularFiles(workspaceDir, 'work/cases', '.json')) {
    const area = readJsonFile<AreaCasesOutput>(workspaceDir, `work/cases/${file.name}`);
    if (!area || !Array.isArray(area.cases) || !Array.isArray(area.rules)) continue;
    // A case that covers a dropped rule names one the area does not hold, so it is not verified.
    const readable = { ...area, rules: area.rules.filter((rule) => typeof rule?.rule_id === 'string') };
    const changed = casesWithChangedAnswers(area, state.jobs?.[`analyst:${area.area}`]?.ownerAnswerHashes, activeAnswers);
    for (const testCase of area.cases) {
      if (testCase?.status !== 'ready' || !verified.has(testCase.id) || changed.has(testCase.id)) continue;
      if (restsOnCurrentRequirement(testCase, readable, freshness)) out.add(testCase.id);
    }
  }
  return out;
}

/**
 * The three onboarding counts. Verified and observed cases are a partition of
 * the cases that passed: a case enters the observed count exactly when it is
 * not verified. Debt items and informational parts are no cases at all, so
 * neither can ever raise the verified count.
 */
export function onboardingSummary(workspaceDir: string): RunReportOnboarding {
  const state = loadState(workspaceDir);
  const verified = casesAgainstCurrentRequirements(workspaceDir, state, verifiedCaseIds(state, workspaceDir, readMappingRows(workspaceDir)));
  const passed = [...latestCaseOutcomes(workspaceDir, state)].filter(([, outcome]) => outcome === 'passed').map(([caseId]) => caseId);
  const observed = {
    passing_cases: passed.filter((caseId) => !verified.has(caseId)).length,
    testability_debt: testabilityDebt(workspaceDir, state)?.count ?? 0,
    informational_parts: partsWithoutRule(workspaceDir).informational,
  };
  // The same reading the release exit code uses, so the two never disagree.
  const { open, problem } = inspectOnboardingQuestions(workspaceDir);
  return {
    verified_against_requirement: verified.size,
    observed_only: observed.passing_cases + observed.testability_debt + observed.informational_parts,
    awaiting_owner_answer: problem === undefined ? open.length : null,
    observed,
    ...(problem === undefined ? {} : { problem }),
  };
}

function bugDraftCount(workspaceDir: string): number {
  const triage = readJsonFile<TriageOutput>(workspaceDir, 'work/triage.json');
  const drafts = Array.isArray(triage?.drafts) ? triage.drafts : [];
  return drafts.filter((draft) => draft && draft.kind === 'bug').length;
}

function confirmedBugCount(workspaceDir: string): number {
  // The engine raises each triage draft as `dec-draft-<id>` with the draft's
  // kind; the owner's approval (as is, or edited) is what confirms a bug.
  const decisions = readJsonFile<{ items?: Array<{ id?: unknown; kind?: unknown; status?: unknown }> }>(
    controlDirFor(workspaceDir),
    'decisions.json',
  );
  const confirmed = new Set<string>();
  for (const item of Array.isArray(decisions?.items) ? decisions.items : []) {
    if (!item || item.kind !== 'bug' || typeof item.id !== 'string') continue;
    if (item.status === 'approved' || item.status === 'edited') confirmed.add(item.id);
  }
  return confirmed.size;
}

function approvedRepairCount(state: RunState, workspaceDir: string): number {
  // One patch id is one repair, whichever record (proposal file, inbox item
  // or run state) says it was approved.
  const patchIds = new Set<string>();
  for (const file of listRegularFiles(workspaceDir, 'work/repair-proposals', '.json')) {
    const parsed = readJsonFile<RepairProposalsOutput>(workspaceDir, `work/repair-proposals/${file.name}`);
    for (const patch of Array.isArray(parsed?.patches) ? parsed.patches : []) {
      if (patch && patch.decision === 'approved' && typeof patch.patch_id === 'string' && patch.patch_id) patchIds.add(patch.patch_id);
    }
  }
  const decisions = readJsonFile<{ items?: Array<{ kind?: string; status?: string; payload?: { patch_id?: string; decision?: string } }> }>(
    controlDirFor(workspaceDir),
    'decisions.json',
  );
  for (const item of Array.isArray(decisions?.items) ? decisions.items : []) {
    if (!item || item.kind !== 'repair-proposal') continue;
    const approved = item.status === 'approved' || item.payload?.decision === 'approved';
    if (approved && typeof item.payload?.patch_id === 'string' && item.payload.patch_id) patchIds.add(item.payload.patch_id);
  }
  const proposals = state.repairProposals && typeof state.repairProposals === 'object'
    ? Object.values(state.repairProposals)
    : [];
  for (const proposal of proposals) {
    if (proposal && proposal.decision === 'approved' && typeof proposal.patch_id === 'string') patchIds.add(proposal.patch_id);
  }
  return patchIds.size;
}

function unitCost(metric: string, totalUsd: number, denominator: number, basis: string): RunReportUnitCost {
  return {
    metric,
    usd: denominator > 0 ? Number((totalUsd / denominator).toFixed(4)) : null,
    denominator,
    basis,
  };
}

type AttemptEntry = { jobId: string; meta: Record<string, unknown> | null; relDir: string };

function attemptEntries(controlDir: string): AttemptEntry[] {
  const out: AttemptEntry[] = [];
  for (const jobDir of listDirectories(controlDir, 'attempts')) {
    for (const attemptDir of listDirectories(controlDir, `attempts/${jobDir.name}`)) {
      const relDir = `attempts/${jobDir.name}/${attemptDir.name}`;
      const meta = readJsonFile<Record<string, unknown>>(controlDir, `${relDir}/meta.json`);
      // The archive names its folder with a file-safe job id; meta keeps the real one.
      const jobId = typeof meta?.jobId === 'string' && meta.jobId ? meta.jobId : jobDir.name;
      out.push({ jobId, meta, relDir });
    }
  }
  return out;
}

function usageTokens(value: unknown): number {
  if (!value || typeof value !== 'object') return 0;
  const usage = value as Record<string, unknown>;
  return asNumber(usage.inputTokens) + asNumber(usage.outputTokens) + asNumber(usage.cacheReadTokens) + asNumber(usage.cacheCreationTokens);
}

/** An area shard of the auditor, in the final audit or in a rework audit. */
const AUDITOR_SHARD_RE = /^auditor(?:-rework-r\d+)?:/;

function auditorPeak(state: RunState, attempts: AttemptEntry[]): RunReport['auditorPeakShardTokens'] {
  const largestAttempt = new Map<string, number>();
  for (const entry of attempts) {
    if (!AUDITOR_SHARD_RE.test(entry.jobId) || !entry.meta || !entry.meta.usage) continue;
    largestAttempt.set(entry.jobId, Math.max(largestAttempt.get(entry.jobId) ?? 0, usageTokens(entry.meta.usage)));
  }
  let best: NonNullable<RunReport['auditorPeakShardTokens']> | null = null;
  for (const job of jobsOf(state)) {
    if (typeof job.jobId !== 'string' || !AUDITOR_SHARD_RE.test(job.jobId)) continue;
    if (!job.usage || !jobHasRun(job)) continue;
    const fromAttempt = largestAttempt.get(job.jobId);
    const tokens = fromAttempt ?? usageTokens(job.usage);
    // A shard that never spent a token did not run; it is not a peak.
    if (tokens <= 0) continue;
    if (!best || tokens > best.tokens) {
      best = {
        tokens,
        shard: job.area ?? job.jobId.replace(AUDITOR_SHARD_RE, ''),
        jobId: job.jobId,
        basis: fromAttempt !== undefined ? 'largest-attempt' : 'job-total',
      };
    }
  }
  return best;
}

function sandboxDenials(controlDir: string, attempts: AttemptEntry[]): number {
  let total = 0;
  for (const entry of attempts) {
    const denials = readJsonFile<unknown[]>(controlDir, `${entry.relDir}/denials.json`);
    if (Array.isArray(denials)) total += denials.length;
  }
  return total;
}

function egressSummary(controlDir: string): RunReport['security']['egressHosts'] {
  const byHost: Record<string, { allow: number; deny: number }> = {};
  let total = 0;
  for (const entry of readJsonLines(controlDir, 'egress.jsonl')) {
    const host = typeof entry.host === 'string' && entry.host ? entry.host : '<unknown>';
    const allowed = entry.allowed === true || entry.decision === 'allow';
    const bucket = byHost[host] ?? { allow: 0, deny: 0 };
    if (allowed) bucket.allow += 1;
    else bucket.deny += 1;
    byHost[host] = bucket;
    total += 1;
  }
  return { total, byHost };
}

// OpenCode names a broker tool `<mcp server>_<tool>` (`qa-bench_source_get`);
// the broker's own log uses the bare tool name.
const MCP_SERVER_PREFIX = /^qa-bench_/;

function mcpToolSummary(controlDir: string, attempts: AttemptEntry[]): RunReport['security']['mcpToolCalls'] {
  const byTool: Record<string, number> = {};
  let total = 0;
  for (const entry of readJsonLines(controlDir, 'broker-audit.jsonl')) {
    if (typeof entry.tool !== 'string' || !entry.tool) continue;
    byTool[entry.tool] = (byTool[entry.tool] ?? 0) + 1;
    total += 1;
  }
  if (total > 0) return { total, byTool, source: 'broker-audit' };
  // Older runs archived broker calls only in the per-attempt tool traces. Count
  // the broker's own tool names there, never `read`, so both sources never mix.
  for (const entry of attempts) {
    const trace = readJsonFile<Array<{ tool?: unknown }>>(controlDir, `${entry.relDir}/tool-trace.json`);
    for (const call of Array.isArray(trace) ? trace : []) {
      if (!call || typeof call.tool !== 'string') continue;
      const tool = call.tool.replace(MCP_SERVER_PREFIX, '');
      if (!isKnownTool(tool)) continue;
      byTool[tool] = (byTool[tool] ?? 0) + 1;
      total += 1;
    }
  }
  return { total, byTool, source: total > 0 ? 'attempt-tool-trace' : 'none' };
}

/**
 * The kind of an AST flag, without its line and message. Mapping rows write
 * `error:tautology@9 assertion cannot fail`; repair proposals write
 * `flag:soft-assertion:12: message` and `error:analysis: message`. All three
 * collapse to `<severity>:<rule>`.
 */
function flagKind(flag: string): string {
  const match = /^([a-z]+:[^@:\s]+)/i.exec(flag);
  return match ? match[1] : flag;
}

function astFlagSummary(workspaceDir: string, rows: SpecMappingRow[]): RunReport['security']['astFlags'] {
  const byFlag: Record<string, number> = {};
  const seen = new Set<string>();
  const add = (scope: string, flag: string): void => {
    // A finding of a whole spec (no item id) is copied onto every row of that
    // spec; it is one finding, counted once.
    const key = `${scope}\u0000${flag}`;
    if (seen.has(key)) return;
    seen.add(key);
    const kind = flagKind(flag);
    byFlag[kind] = (byFlag[kind] ?? 0) + 1;
  };
  for (const row of rows) {
    if (!Array.isArray(row.ast_flags)) continue;
    for (const flag of row.ast_flags) {
      if (typeof flag === 'string') add(`spec:${row.spec_path ?? row.case_id}`, flag);
    }
  }
  for (const file of listRegularFiles(workspaceDir, 'work/repair-proposals', '.json')) {
    const parsed = readJsonFile<RepairProposalsOutput>(workspaceDir, `work/repair-proposals/${file.name}`);
    for (const patch of Array.isArray(parsed?.patches) ? parsed.patches : []) {
      const flags = patch?.verification?.mapping?.ast_flags;
      if (!Array.isArray(flags)) continue;
      for (const flag of flags) {
        if (typeof flag === 'string') add(`repair:${patch.patch_id}`, flag);
      }
    }
  }
  return { total: seen.size, byFlag };
}

function partsWithoutRule(workspaceDir: string): RunReport['security']['partsWithoutRule'] {
  const out = { informational: 0, needsClarification: 0, uncovered: 0, testable: 0 };
  for (const file of listRegularFiles(workspaceDir, 'work/cases', '.json')) {
    const area = readJsonFile<AreaCasesOutput>(workspaceDir, `work/cases/${file.name}`);
    if (!area || !Array.isArray(area.statement_parts)) continue;
    const ruleIds = new Set((Array.isArray(area.rules) ? area.rules : []).map((rule) => rule?.rule_id));
    for (const decomposition of area.statement_parts) {
      if (!decomposition || !Array.isArray(decomposition.parts)) continue;
      for (const part of decomposition.parts) {
        if (!part) continue;
        // A deferred part is a requirement whose rule no promoted case has brought yet.
        if (part.kind === 'informational' && !isDeferredPart(part)) out.informational += 1;
        else if (part.kind === 'needs_clarification') out.needsClarification += 1;
        else {
          out.testable += 1;
          const ids = Array.isArray(part.rule_ids) ? part.rule_ids : [];
          if (ids.length === 0 || ids.some((id) => !ruleIds.has(id))) out.uncovered += 1;
        }
      }
    }
  }
  return out;
}

function testabilityDebt(workspaceDir: string, state: RunState): RunReportTestabilityDebt | undefined {
  // A corrupt effective profile is reported by the pipeline.
  if (storedLocatorPolicy(controlDirFor(workspaceDir)).missingTestId !== 'testability-debt') return undefined;
  const items = readTestabilityDebt(workspaceDir, state.executionSummary?.executionId);
  return items.length > 0 ? { count: items.length, items } : undefined;
}

function designSummary(workspaceDir: string): RunReportDesign | undefined {
  const areas: AreaCasesOutput[] = [];
  for (const file of listRegularFiles(workspaceDir, 'work/cases', '.json')) {
    const area = readJsonFile<AreaCasesOutput>(workspaceDir, `work/cases/${file.name}`);
    if (area && typeof area === 'object') areas.push(area);
  }
  let profile: TargetProfile | undefined;
  try {
    profile = loadEffectiveProfile(controlDirFor(workspaceDir)) ?? undefined;
  } catch {
    profile = undefined;
  }
  const v3Areas = areas.filter((area) => area.schema_version === 3);
  if (profile?.test_design.enforce !== true && v3Areas.length === 0) return undefined;
  const inventory = readJsonFile<{ statements?: Array<{ id?: unknown; text?: unknown }> }>(
    workspaceDir,
    'inputs/statement-inventory.json',
  );
  const statements = (Array.isArray(inventory?.statements) ? inventory.statements : [])
    .filter(
      (statement): statement is { id: string; text: string } =>
        typeof statement?.id === 'string' && typeof statement.text === 'string',
    )
    .map((statement) => ({ id: statement.id, text: statement.text }));
  const summary: RunReportDesign = {
    skill_version: skillVersionHash(),
    rules: 0,
    points: 0,
    covered_points: 0,
    uncovered_points: 0,
    design_exempt: 0,
  };
  for (const area of v3Areas) {
    let result: ReturnType<typeof checkAreaDesignObligations>;
    try {
      result = checkAreaDesignObligations(area, profile, statements);
    } catch {
      // Case files are checked before a run writes its report; one damaged later must not stop the report.
      summary.unreadable_areas = (summary.unreadable_areas ?? 0) + 1;
      continue;
    }
    summary.rules += result.summary.rules;
    summary.points += result.summary.points;
    summary.covered_points += result.summary.covered_points;
    summary.uncovered_points += result.summary.uncovered_points;
    summary.design_exempt += result.summary.design_exempt;
  }
  return summary;
}

function canonicalEvidenceRef(workspaceDir: string, ref: string): string | null {
  let clean = ref.replaceAll('\\', '/').replace(/#.*$/, '');
  const line = /:(\d+(?:-\d+)?)$/.exec(clean);
  if (line) clean = clean.slice(0, line.index);
  if (!clean || path.isAbsolute(clean) || clean.split('/').includes('..')) return null;
  const abs = path.resolve(workspaceDir, clean);
  const root = path.resolve(workspaceDir);
  if (!abs.startsWith(`${root}${path.sep}`)) return null;
  return path.relative(root, abs).replaceAll(path.sep, '/');
}

function failingCasesWithoutSameExecutionTriage(
  workspaceDir: string,
  state: RunState,
): RunReport['security']['failingCasesWithoutTriage'] {
  const summary = state.executionSummary;
  const currentExecutionId = typeof summary?.executionId === 'string' ? summary.executionId : null;
  const triageJob = state.jobs?.['triage-drafter'];
  const triageExecutionId = typeof triageJob?.executionId === 'string' ? triageJob.executionId : null;
  const failing = Array.isArray(summary?.failingCases) ? [...summary.failingCases] : [];
  if (failing.length === 0) return { count: 0, cases: [], currentExecutionId, triageExecutionId };
  // A packet is rewritten for every execution, so a stale work/triage.json
  // still cites a current packet. Triage counts only when its own job finished
  // for the newest execution (D7): a resumed run with a reopened or older
  // triage has no finding for this execution yet.
  const triageCurrent = triageJob?.status === 'done' && currentExecutionId !== null && triageExecutionId === currentExecutionId;
  const triage = triageCurrent ? readJsonFile<TriageOutput>(workspaceDir, 'work/triage.json') : null;
  const findings = Array.isArray(triage?.findings) ? triage.findings : [];
  const missing: string[] = [];
  for (const caseId of failing) {
    const expectedExecution = summary?.caseExecutions?.[caseId] ?? currentExecutionId;
    const finding = findings.find((candidate) => candidate && candidate.case_id === caseId);
    const packetRel = `work/evidence/${caseId}.json`;
    const citesPacket = Array.isArray(finding?.evidence_refs)
      && finding.evidence_refs.some((ref) => typeof ref === 'string' && canonicalEvidenceRef(workspaceDir, ref) === packetRel);
    const packet = readJsonFile<{ execution_id?: unknown }>(workspaceDir, packetRel);
    const sameExecution = packet?.execution_id !== undefined && packet.execution_id === expectedExecution;
    if (!finding || !citesPacket || !sameExecution) missing.push(caseId);
  }
  return { count: missing.length, cases: missing, currentExecutionId, triageExecutionId };
}

function reopenedJobs(state: RunState): RunReport['security']['reopenedJobs'] {
  const jobs = jobsOf(state)
    .filter((job) => typeof job.jobId === 'string' && (job.reopenCount ?? 0) > 0)
    .sort((a, b) => a.jobId.localeCompare(b.jobId))
    .map((job) => ({ jobId: job.jobId, count: job.reopenCount ?? 0, reason: job.lastReopenReason ?? null }));
  return { count: jobs.length, jobs };
}

function gateRejections(attempts: AttemptEntry[]): RunReport['security']['gateRejectionsBeforeRetries'] {
  const byJob: Record<string, number> = {};
  let triage = 0;
  let audit = 0;
  for (const entry of attempts) {
    // Only a gate's own rejection counts: adapter errors, rate limits and
    // budget pauses are archived with other outcomes.
    if (entry.meta?.outcome !== 'gate_rejected') continue;
    const role = typeof entry.meta?.role === 'string' ? entry.meta.role : null;
    if (role !== 'triage-drafter' && role !== 'auditor') continue;
    const jobId = entry.jobId;
    byJob[jobId] = (byJob[jobId] ?? 0) + 1;
    if (role === 'triage-drafter') triage += 1;
    else audit += 1;
  }
  return { total: triage + audit, triage, audit, byJob };
}

function gateWarnings(state: RunState): RunReport['security']['gateWarnings'] {
  const jobs = jobsOf(state)
    .filter((job) => typeof job.jobId === 'string' && Array.isArray(job.gateWarnings) && job.gateWarnings.length > 0)
    .sort((a, b) => a.jobId.localeCompare(b.jobId))
    .map((job) => ({ jobId: job.jobId, warnings: (job.gateWarnings ?? []).filter((w): w is string => typeof w === 'string') }));
  return { total: jobs.reduce((sum, job) => sum + job.warnings.length, 0), jobs };
}

type KeptWarning = NonNullable<SpecMappingRow['opt_outs']>[number];

/** The kept warnings of a mapping row, which an agent can have written: an entry of another shape is left out. */
const keptWarnings = (row: SpecMappingRow): KeptWarning[] =>
  plainObjects<KeptWarning>(row.opt_outs).filter((kept) =>
    [kept.flag, kept.file, kept.reason].every((value) => typeof value === 'string') && Number.isInteger(kept.line));

function warningRouting(workspaceDir: string, state: RunState, rows: SpecMappingRow[]): RunReportWarningRouting | undefined {
  const optOuts = new Map<string, RunReportWarningRouting['opt_outs'][number]>();
  for (const row of rows) {
    for (const kept of keptWarnings(row)) {
      const key = [kept.flag, kept.file, kept.line, kept.reason].join('\u0000');
      const known = optOuts.get(key);
      if (known) known.item_ids.push(row.item_id);
      else optOuts.set(key, { flag: kept.flag, file: kept.file, line: kept.line, item_ids: [row.item_id], reason: kept.reason });
    }
  }
  const out: RunReportWarningRouting = {
    rounds: jobsOf(state).filter((job) => job.warningRoundUsed === true).map((job) => job.jobId).sort(),
    opt_outs: [...optOuts.values()].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line),
    blocked_only: blockedOnlyRulesOf(workspaceDir),
  };
  return out.rounds.length + out.opt_outs.length + out.blocked_only.length > 0 ? out : undefined;
}

/** The blocked-only rules of every saved area, shared with work/prd-analysis.md. */
export function blockedOnlyRulesOf(workspaceDir: string): BlockedOnlyRule[] {
  return listRegularFiles(workspaceDir, 'work/cases', '.json').flatMap((file) => {
    const area = readJsonFile<AreaCasesOutput>(workspaceDir, `work/cases/${file.name}`);
    return area && typeof area === 'object' ? blockedOnlyRules({ ...area, area: typeof area.area === 'string' && area.area ? area.area : file.name.replace(/\.json$/, '') }) : [];
  });
}

/** One Markdown table of rules that no test checks, shared with work/prd-analysis.md. */
export function blockedOnlyLines(rules: readonly BlockedOnlyRule[]): string[] {
  return [
    `${rules.length} rule(s) are **untested**: only blocked cases cover them, so no test ran for them. Coverage counts still list them as covered.`,
    '',
    '| Area | Rule | Blocked cases | Waiting for | Acknowledged by the analyst |',
    '| --- | --- | --- | --- | --- |',
    ...rules.map((rule) => `| ${cell(rule.area)} | ${cell(rule.rule_id)} | ${cell(rule.blocked_cases.join(', '))} | ${cell(
      rule.clarifications.map((cl) => `${cl.id} "${cl.title}"`).join(', ') || '-')} | ${cell(rule.acknowledged ? `yes: ${rule.reason}` : `**no**${rule.refused ? ` (${rule.refused})` : ''}`)} |`),
    '',
  ];
}

/** Read from the saved state, so every field may have any shape: what is not as expected is left out, never thrown on. */
function auditReworkSummary(state: RunState): RunReportAuditRework | undefined {
  const saved: unknown = state.auditRework;
  const object = (value: unknown): Record<string, unknown> => plainObjects<Record<string, unknown>>([value])[0] ?? {};
  const text = (value: unknown): string => (typeof value === 'string' ? value : '');
  const texts = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []);
  const areas = Object.entries(object(object(saved).areas)).sort(([a], [b]) => a.localeCompare(b));
  if (areas.length === 0) return undefined;
  const out: RunReportAuditRework = {
    max_rounds: asNumber(object(saved).max_rounds), clean_repeats: asNumber(object(saved).clean_repeats),
    rounds_run: 0, areas_reworked: [], specs_accepted: 0, specs_rolled_back: 0, specs_unchanged: 0, assertions_added: 0,
    final_audits: { fresh: 0, promoted: 0 }, specs: [], set_aside: [], failed_audits: [],
  };
  for (const [area, value] of areas) {
    const record = object(value);
    const rounds = plainObjects<Record<string, unknown>>(record.rounds);
    out.rounds_run += rounds.length;
    if (record.final_audit === 'fresh' || record.final_audit === 'promoted') out.final_audits[record.final_audit] += 1;
    if (rounds.some((round) => plainObjects(round.units).length > 0)) out.areas_reworked.push(area);
    if (text(record.stopped).startsWith('the rework audit failed')) out.failed_audits.push({ area, reason: text(record.stopped) });
    for (const round of rounds) {
      const number = asNumber(round.round);
      for (const entry of plainObjects<Record<string, unknown>>(round.set_aside)) {
        out.set_aside.push({ area, round: number, id: text(entry.id), target_ref: text(entry.target_ref), reason: text(entry.reason) });
      }
      for (const spec of plainObjects<Record<string, unknown>>(round.units).flatMap((unit) => plainObjects<Record<string, unknown>>(unit.specs))) {
        const { status } = spec;
        if (status !== 'accepted' && status !== 'rolled-back' && status !== 'unchanged') continue;
        if (status === 'accepted') out.assertions_added += asNumber(spec.added_assertions);
        out[status === 'accepted' ? 'specs_accepted' : status === 'unchanged' ? 'specs_unchanged' : 'specs_rolled_back'] += 1;
        out.specs.push({ area, round: number, case_id: text(spec.case_id), spec_path: text(spec.spec_path), status, added_specs: texts(spec.added_specs), reasons: texts(spec.reasons) });
      }
    }
  }
  return out;
}

function auditReworkLines(rework: RunReportAuditRework): string[] {
  return [
    '## Audit rework',
    '',
    `Before the final audit, a first audit may send weak specs back to the writer (at most ${plural(rework.max_rounds, 'round', 'rounds')} per area). The writer may only add. A changed spec stays only if it keeps every assertion, passes the static gates and passes ${plural(rework.clean_repeats, 'clean run', 'clean runs')} in a row; otherwise the old file is put back.`,
    '',
    '| Count | Value |',
    '| --- | --- |',
    `| Rework audits run | ${rework.rounds_run} |`,
    `| Areas reworked | ${rework.areas_reworked.length}${rework.areas_reworked.length > 0 ? `: ${cell(rework.areas_reworked.join(', '))}` : ''} |`,
    `| Specs accepted | ${rework.specs_accepted} (assertions added: ${rework.assertions_added}) |`,
    `| Specs rolled back | ${rework.specs_rolled_back} |`,
    `| Specs left unchanged | ${rework.specs_unchanged} |`,
    `| Fresh final audits | ${rework.final_audits.fresh} |`,
    `| First audits kept as final (nothing to rework, same files) | ${rework.final_audits.promoted} |`,
    '',
    ...(rework.specs.length > 0
      ? [
          '| Area | Round | Case | Spec | Result | Why |',
          '| --- | --- | --- | --- | --- | --- |',
          ...rework.specs.map((spec) => `| ${cell(spec.area)} | ${spec.round} | ${cell(spec.case_id)} | ${cell([spec.spec_path, ...spec.added_specs.map((file) => `new: ${file}`)].join(', '))} | ${spec.status} | ${cell(spec.reasons.join('; ') || '-')} |`),
          '',
        ]
      : []),
    ...(rework.set_aside.length > 0
      ? [
          'Not sent to the writer:',
          '',
          '| Area | Round | Disagreement | Target | Why |',
          '| --- | --- | --- | --- | --- |',
          ...rework.set_aside.map((entry) => `| ${cell(entry.area)} | ${entry.round} | ${cell(entry.id)} | ${cell(entry.target_ref)} | ${cell(entry.reason)} |`),
          '',
        ]
      : []),
    ...rework.failed_audits.flatMap((entry) => [`Area ${cell(entry.area)} had no rework: ${cell(entry.reason)}.`, '']),
  ];
}

function warningRoutingLines(routing: RunReportWarningRouting): string[] {
  return [
    '## Untested rules and kept warnings',
    '',
    `Jobs whose gate sent warnings back to the writer (at most once): ${cell(routing.rounds.join(', ')) || 'none'}.`,
    '',
    ...(routing.blocked_only.length > 0 ? ['### Rules covered only by blocked cases', '', ...blockedOnlyLines(routing.blocked_only)] : []),
    ...(routing.opt_outs.length > 0
      ? [
          '### Flagged checks the writer kept',
          '',
          'The reason is the writer\'s own claim. The auditor sees it in `work/mapping/`.',
          '',
          '| Flag | Place | Items | Reason |',
          '| --- | --- | --- | --- |',
          ...routing.opt_outs.map((kept) => `| ${cell(kept.flag)} | ${cell(`${kept.file}:${kept.line}`)} | ${cell(kept.item_ids.join(', '))} | ${cell(kept.reason)} |`),
          '',
        ]
      : []),
  ];
}

function jobRows(state: RunState, manifest: RolesManifest): RunReportJobRow[] {
  const rows: RunReportJobRow[] = [];
  for (const job of jobsOf(state)) {
    if (typeof job.jobId !== 'string' || !job.jobId) continue;
    if (!job.usage) continue;
    if (!jobHasRun(job)) continue;
    // The packets and draft fixes of an area have rows of their own; its roll-up would count them twice.
    if (job.aggregates !== undefined) continue;
    const usage = job.usage ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, turns: 0, durationMs: 0, costUsd: 0 };
    const assignment = state.modelAssignments?.[job.role];
    const roleSpec = manifest.roles[job.role];
    // A job that ran on the role's fallback reports the fallback's family.
    const ranOnFallback =
      roleSpec?.fallback !== undefined &&
      job.provider === roleSpec.fallback.provider &&
      job.model === roleSpec.fallback.model &&
      !(job.provider === roleSpec.provider && job.model === roleSpec.model);
    const family = ranOnFallback
      ? roleSpec.fallback?.model_family ?? ''
      : roleSpec?.model_family ?? assignment?.model_family ?? '';
    rows.push({
      jobId: job.jobId,
      role: job.role,
      area: job.area ?? null,
      provider: job.provider,
      model: job.model,
      family,
      billing: manifest.roles[job.role]?.billing ?? assignment?.billing ?? 'subscription',
      status: job.status,
      inputTokens: asNumber(usage.inputTokens),
      outputTokens: asNumber(usage.outputTokens),
      cacheReadTokens: asNumber(usage.cacheReadTokens),
      cacheCreationTokens: asNumber(usage.cacheCreationTokens),
      turns: asNumber(usage.turns),
      durationMs: asNumber(usage.durationMs),
      // Retries of earlier cycles survive a reopen, which resets `attempts`.
      retries: asNumber(job.priorRetries) + Math.max(0, asNumber(job.attempts) - 1),
      reopenedCount: asNumber(job.reopenCount),
      reopenReason: job.lastReopenReason ?? null,
      costUsd: Number(asNumber(usage.costUsd).toFixed(6)),
    });
  }
  return rows.sort((a, b) => a.jobId.localeCompare(b.jobId));
}

export const AUDIT_SKIPPED_MARKDOWN = 'Audit: skipped (stopped before audit — outputs are unaudited)';

function unverifiedSummary(workspaceDir: string): RunReportUnverified | undefined {
  const { cases, problems } = inspectUnverifiedCases(workspaceDir);
  if (cases.length === 0 && problems.length === 0) return undefined;
  return { cases, ...(problems.length === 0 ? {} : { problem: problems.join('; ') }) };
}

/** The cases the last execution stage found without a reached check. One that was verified since then is no news any more. */
function notReachedCases(state: RunState, unverified: RunReportUnverified | undefined): Array<{ case_id: string; reason: string }> {
  const known = new Set(unverified?.cases.map((entry) => entry.case_id));
  return plainObjects<{ case_id: unknown; check_not_reached: unknown }>(state.notReached?.cases).flatMap(({ case_id: id, check_not_reached: reason }) =>
    typeof id === 'string' && typeof reason === 'string' && (known.has(id) || unverified?.problem !== undefined) ? [{ case_id: id, reason }] : []);
}

/** Cases the orchestrator accepted on a shared application only, by its own mark in the automation manifests. */
function sharedVerifiedCases(workspaceDir: string): string[] {
  const manifests = listRegularFiles(workspaceDir, 'work/automation', '.json')
    .map((file) => readJsonFile<{ specs?: unknown }>(workspaceDir, `work/automation/${file.name}`));
  return [...new Set(manifests.flatMap((manifest) => plainObjects<AutomationSpecEntry>(manifest?.specs))
    .flatMap((entry) => (entry.state === 'verified' && entry.verification_mode === 'shared-repeat' && typeof entry.case_id === 'string' ? [entry.case_id] : [])))].sort();
}

/** Cases that have no test although the runner can do what their author said was missing, by the mark of the orchestrator. */
function contestedNeeds(workspaceDir: string): Array<{ case_id: string; missing_need: string }> {
  return automationManifests(workspaceDir).flatMap(({ specs }) => specs)
    .flatMap(({ case_id, missing_need: need, missing_need_contested: isContested }) => (isContested === true ? [{ case_id, missing_need: need ?? '' }] : []))
    .sort((a, b) => (a.case_id < b.case_id ? -1 : 1));
}

/** All manifests that hold to their schema; the others are already a problem of their own. */
const automationManifests = (workspaceDir: string): AutomationAreaOutput[] => listRegularFiles(workspaceDir, 'work/automation', '.json')
  .map((file) => readJsonFile<AutomationAreaOutput>(workspaceDir, `work/automation/${file.name}`))
  .filter((manifest): manifest is AutomationAreaOutput => manifest !== null && validateAutomationManifest(manifest).ok);

/** The drift findings of all manifests that hold to their schema; the others are already a problem of their own. */
const driftFindings = (workspaceDir: string): AutomationDriftFinding[] => automationManifests(workspaceDir).flatMap((manifest) => manifest.drift_findings ?? []);

export function buildRunReport(
  workspaceDir: string,
  opts: { rolesManifest?: RolesManifest; audit?: 'completed' | 'skipped' } = {},
): RunReport {
  const state = loadState(workspaceDir);
  const controlDir = controlDirFor(workspaceDir);
  let manifest = opts.rolesManifest ?? loadRolesManifest();
  if (!opts.rolesManifest) {
    try {
      const effectiveProfile = loadEffectiveProfile(controlDir);
      if (effectiveProfile) {
        const merged = mergeProfileModels(manifest, effectiveProfile);
        if (merged.ok) manifest = merged.manifest;
      }
    } catch {
      // A corrupt effective profile is reported by the pipeline, not the report.
    }
    if (state.modelAssignments) {
      manifest = structuredClone(manifest);
      for (const [roleId, assignment] of Object.entries(state.modelAssignments)) {
        const role = manifest.roles[roleId];
        if (!role) continue;
        role.provider = assignment.provider;
        role.model = assignment.model;
        role.model_family = assignment.model_family;
        role.billing = assignment.billing;
        role.usd_cap = assignment.usd_cap;
      }
    }
  }
  let waiverReason: string | undefined =
    typeof state.auditorWaiver === 'string' && state.auditorWaiver.trim() ? state.auditorWaiver : undefined;
  if (!waiverReason && !opts.rolesManifest) {
    try {
      const effectiveProfile = loadEffectiveProfile(controlDir);
      const policy = effectiveProfile?.models?.policy;
      if (policy?.auditor_family === 'waived' && typeof policy.waiver_reason === 'string' && policy.waiver_reason.trim()) {
        waiverReason = policy.waiver_reason;
      }
    } catch {
      // ignore unreadable effective profile
    }
  }
  const jobs = jobRows(state, manifest);
  const attempts = attemptEntries(controlDir);
  const mappingRows = readMappingRows(workspaceDir);
  const distinctModelPairs = new Set(jobs.map((job) => `${job.provider}\u0000${job.model}`));
  const multiProvider =
    distinctModelPairs.size > 1 ||
    jobs.some((job) => job.provider !== 'opencode' && job.provider !== 'fake' && job.provider !== '');
  const providerRows = new Map<string, RunReportProviderRow>();
  for (const job of jobs) {
    const key = [job.role, job.provider, job.model, job.family, job.billing].join('\u0000');
    const existing = providerRows.get(key);
    if (existing) {
      existing.jobs += 1;
      existing.costUsd = Number((existing.costUsd + job.costUsd).toFixed(6));
    } else {
      providerRows.set(key, {
        role: job.role,
        provider: job.provider,
        model: job.model,
        family: job.family,
        billing: job.billing,
        jobs: 1,
        costUsd: job.costUsd,
      });
    }
  }
  const byRole = [...providerRows.values()].sort(
    (a, b) => a.role.localeCompare(b.role) || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model),
  );

  const totals: RunReportTotals = {
    totalUsd: Number(jobs.reduce((sum, job) => sum + job.costUsd, 0).toFixed(4)),
    billedApiUsd: Number(
      jobs
        .filter((job) => job.billing === 'api-capped')
        .reduce((sum, job) => sum + job.costUsd, 0)
        .toFixed(4),
    ),
    totalInputTokens: jobs.reduce((sum, job) => sum + job.inputTokens, 0),
    totalOutputTokens: jobs.reduce((sum, job) => sum + job.outputTokens, 0),
    totalCacheReadTokens: jobs.reduce((sum, job) => sum + job.cacheReadTokens, 0),
    totalCacheCreationTokens: jobs.reduce((sum, job) => sum + job.cacheCreationTokens, 0),
    totalTurns: jobs.reduce((sum, job) => sum + job.turns, 0),
    totalDurationMs: jobs.reduce((sum, job) => sum + job.durationMs, 0),
  };

  // Token volume per verified case uses the engine's role_token_cap basis:
  // input + output + cache-write tokens. Cache reads are reported separately.
  const capBasisTokens = totals.totalInputTokens + totals.totalOutputTokens + totals.totalCacheCreationTokens;

  const verifiedCases = verifiedCaseIds(state, workspaceDir, mappingRows).size;
  const confirmedBugs = confirmedBugCount(workspaceDir);
  const bugDrafts = bugDraftCount(workspaceDir);
  const approvedRepairs = approvedRepairCount(state, workspaceDir);
  const design = designSummary(workspaceDir);
  const debt = testabilityDebt(workspaceDir, state);
  const routing = warningRouting(workspaceDir, state, mappingRows);
  const stimulusDeletion = countStimulusDeletions(mappingRows);
  const discovery = inspectDiscoveryLedger(workspaceDir);
  const performance = inspectPerfProfiles(workspaceDir);
  const auditRework = auditReworkSummary(state);
  const unverified = unverifiedSummary(workspaceDir);
  const notReached = notReachedCases(state, unverified);
  const drift = driftFindings(workspaceDir);
  const verifiedShared = sharedVerifiedCases(workspaceDir);
  const contested = contestedNeeds(workspaceDir);
  const auditCompleted =
    opts.audit === undefined
      ? Boolean(
          state.auditOutputHash ||
            Object.values(state.jobs ?? {}).some(
              (job) => job.role === 'auditor' && !isAuditReworkJob(job.jobId) && (job.status === 'done' || job.status === 'skipped'),
            ),
        )
      : opts.audit === 'completed';
  const audit = auditCompleted
    ? { status: 'completed' as const, markdown: 'Audit: completed' }
    : { status: 'skipped' as const, markdown: AUDIT_SKIPPED_MARKDOWN };

  return {
    jobs,
    audit,
    providers: { multiProvider, byRole },
    auditorWaiver: waiverReason === undefined ? null : { reason: waiverReason },
    onboarding: onboardingSummary(workspaceDir),
    ...(discovery === undefined ? {} : { discovery }),
    ...(performance === undefined ? {} : { performance }),
    ...(design === undefined ? {} : { design }),
    ...(debt === undefined ? {} : { testabilityDebt: debt }),
    ...(routing === undefined ? {} : { warningRouting: routing }),
    ...(stimulusDeletion === undefined ? {} : { stimulusDeletion }),
    ...(auditRework === undefined ? {} : { auditRework }),
    ...(unverified === undefined ? {} : { unverified }),
    ...(notReached.length === 0 ? {} : { notReached }),
    ...(verifiedShared.length === 0 ? {} : { verifiedShared }),
    ...(contested.length === 0 ? {} : { contestedNeeds: contested }),
    ...(drift.length === 0 ? {} : { driftFindings: drift }),
    totals,
    verifiedCases,
    confirmedBugs,
    bugDrafts,
    approvedRepairs,
    unitCosts: {
      costPerVerifiedCase: unitCost(
        'cost-per-verified-case',
        totals.totalUsd,
        verifiedCases,
        'passing case in the latest execution with a mapped assertion for every check item and no AST error flag',
      ),
      costPerConfirmedBug: unitCost(
        'cost-per-confirmed-bug',
        totals.totalUsd,
        confirmedBugs,
        'bug drafts the owner approved (as is or edited) in the Decision Inbox',
      ),
      costPerBugDraft: unitCost(
        'cost-per-bug-draft',
        totals.totalUsd,
        bugDrafts,
        'bug drafts in the current work/triage.json, before the owner decides',
      ),
      costPerApprovedRepair: unitCost(
        'cost-per-approved-repair',
        totals.totalUsd,
        approvedRepairs,
        'repair proposals with decision "approved" in work/repair-proposals or decisions.json',
      ),
      billedApiCostPerVerifiedCase: {
        usd:
          verifiedCases > 0
            ? Number((totals.billedApiUsd / verifiedCases).toFixed(4))
            : null,
        basis:
          'billed API cost (jobs of api-capped roles only) per passing case in the latest execution with a mapped assertion for every check item and no AST error flag',
      },
      tokensPerVerifiedCase: {
        tokens: verifiedCases > 0 ? Math.round(capBasisTokens / verifiedCases) : null,
        basis:
          'input + output + cache-write tokens of every job (cache-read tokens excluded, as in role_token_cap) per passing case in the latest execution with a mapped assertion for every check item and no AST error flag',
      },
    },
    auditorPeakShardTokens: auditorPeak(state, attempts),
    security: {
      sandboxDenials: sandboxDenials(controlDir, attempts),
      egressHosts: egressSummary(controlDir),
      mcpToolCalls: mcpToolSummary(controlDir, attempts),
      astFlags: astFlagSummary(workspaceDir, mappingRows),
      partsWithoutRule: partsWithoutRule(workspaceDir),
      failingCasesWithoutTriage: failingCasesWithoutSameExecutionTriage(workspaceDir, state),
      reopenedJobs: reopenedJobs(state),
      gateRejectionsBeforeRetries: gateRejections(attempts),
      gateWarnings: gateWarnings(state),
    },
  };
}

function usd(value: number | null): string {
  return value === null ? 'n/a' : `$${value.toFixed(4)}`;
}

function countBreakdown(values: Record<string, number>): string {
  const entries = Object.entries(values).sort(([a], [b]) => a.localeCompare(b));
  return entries.length === 0 ? '(none)' : entries.map(([key, count]) => `${key}: ${count}`).join('; ');
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** The rows of the three counts, shared with the PRD analysis. */
export function onboardingCountRows(onboarding: RunReportOnboarding): Array<{ label: string; count: string; meaning: string }> {
  const { observed } = onboarding;
  return [
    {
      label: 'Verified against a requirement',
      count: String(onboarding.verified_against_requirement),
      meaning: 'ready cases that passed on a current requirement, with an assertion for every check item; the only count that is coverage',
    },
    {
      label: 'Observed only',
      count: String(onboarding.observed_only),
      meaning: `${plural(observed.passing_cases, 'passing case', 'passing cases')} without a confirmed current, fully checked requirement, ${plural(observed.testability_debt, 'testability debt item', 'testability debt items')}, ${plural(observed.informational_parts, 'informational document part', 'informational document parts')}; not coverage`,
    },
    {
      label: 'Awaiting owner answer',
      count: onboarding.awaiting_owner_answer === null ? 'unknown' : String(onboarding.awaiting_owner_answer),
      meaning:
        onboarding.problem === undefined
          ? 'open questions about missing requirements; not coverage'
          : `the open questions cannot be read: ${onboarding.problem}`,
    },
  ];
}

/** Numbers only: what the application showed stays in the ledger, outside the workspace. */
function discoveryLines(discovery: RunReportDiscovery): string[] {
  const title = ['## Discovery (observed only, not coverage)', ''];
  if ('problem' in discovery) return [...title, `The discovery ledger cannot be read, so nothing is known about it: ${cell(discovery.problem)}`, ''];
  const { summary } = discovery;
  return [
    ...title,
    'What the application has, compared with the documents. No item counts as verified; one becomes a requirement only as an owner answer.',
    '',
    '| Items | Value |',
    '| --- | --- |',
    `| Total | ${summary.items} |`,
    `| In the documents and the application | ${summary.by_classification.in_docs_and_app} |`,
    `| Only in the application | ${summary.by_classification.only_in_app} |`,
    `| In conflict | ${summary.by_classification.conflict} |`,
    `| Stale (not found any more) | ${summary.by_status.stale} |`,
    `| Approved as an owner answer | ${summary.by_status.approved} |`,
    `| Dismissed | ${summary.by_status.dismissed} |`,
    `| Undocumented or in conflict, waiting for a person | ${summary.awaiting_decision} |`,
    '',
  ];
}

/** Numbers only, like the discovery section: routes and paths of the application stay in the control folder. */
function perfLines(perf: PerfSummary): string[] {
  const lines = [
    '## Performance profiles (observed only, not coverage)',
    '',
    'What single journeys did on the network. Advice for a person: no profile counts as verified, and none changes a result of this run.',
    '',
  ];
  if (perf.journeys.length > 0) {
    lines.push('| Journey | Mode | Actor | Calls | Transferred | Findings |', '| --- | --- | --- | --- | --- | --- |');
    for (const row of perf.journeys) {
      const findings = Object.entries(row.findings).map(([kind, count]) => `${kind}: ${count}`).join(', ') || 'none';
      lines.push(`| ${cell(row.journey)} | ${cell(row.mode)} | ${cell(row.actor)} | ${row.requests} | ${formatBytes(row.transfer_bytes)} | ${findings} |`);
    }
    lines.push('');
  }
  if (perf.unreadable.length > 0) lines.push(`These saved profiles cannot be read, so nothing is known about them: ${perf.unreadable.map(cell).join(', ')}`, '');
  return lines;
}

/** A person must meet these before any count: a run with one of them is not green, whatever else it shows. */
function unverifiedLines({ cases, problem }: RunReportUnverified): string[] {
  return [
    `## Unverified cases: ${cases.length} (not a pass)`,
    '',
    'The test of each case never passed its own checks. Stage 6 leaves it out, no count below includes it as verified, and the run does not end with exit code 0 under any policy.',
    '',
    ...(cases.length === 0 ? [] : [
      '| Case | Area | Kind | Draft | Reason |',
      '| --- | --- | --- | --- | --- |',
      ...cases.map((entry) => `| ${cell(entry.case_id)} | ${cell(entry.area)} | ${cell(entry.kind)} | ${cell(entry.spec_path ?? '(none)')} | ${cell(entry.reason)} |`),
      '',
    ]),
    ...(problem === undefined ? [] : [`An automation manifest cannot be read, so there may be more: ${cell(problem)}`, '']),
  ];
}

export function renderRunReportMarkdown(report: RunReport): string {
  const lines: string[] = ['# Run report', ''];
  lines.push(report.audit.markdown);
  lines.push('');
  if (report.unverified) lines.push(...unverifiedLines(report.unverified));
  if (report.notReached) {
    lines.push(
      `## Checks that no draft reached: ${report.notReached.length}`,
      '',
      'Each of these unverified cases failed before its first check of an outcome. The reason can be the draft or a broken setup of the application, so a person should look at it even when no other case failed.',
      '',
      '| Case | Why its check was not reached |',
      '| --- | --- |',
      ...report.notReached.map((entry) => `| ${cell(entry.case_id)} | ${cell(entry.reason)} |`),
      '',
    );
  }
  if (report.verifiedShared) {
    lines.push(
      '## Verified on a shared application',
      '',
      `${plural(report.verifiedShared.length, 'case was', 'cases were')} accepted after two runs on a shared application (\`verified-shared\`): ${cell(report.verifiedShared.join(', '))}. That proves less than a run on a fresh instance, because data of others can hide or cause a result.`,
      '',
    );
  }
  if (report.contestedNeeds) {
    lines.push(
      `## Cases without a test for a contested reason: ${report.contestedNeeds.length}`,
      '',
      'The author of these tests named a missing capability that the runner has. Nobody can prove that the author is wrong, so the case has no test, and it counts like a failure.',
      '',
      '| Case | What the author says is missing (untrusted) |',
      '| --- | --- |',
      ...report.contestedNeeds.map((entry) => `| ${cell(entry.case_id)} | ${cell(entry.missing_need)} |`),
      '',
    );
  }
  if (report.driftFindings) {
    lines.push(
      `## Differences between the design and the pages: ${report.driftFindings.length}`,
      '',
      'Stage 5 saw them while it prepared or checked the tests. No expected value changed because of them. Whether the page or the document is right is a decision for a person.',
      '',
      '| Page | Actor | Element | Designed | Observed (untrusted) | Cases |',
      '| --- | --- | --- | --- | --- | --- |',
      ...report.driftFindings.map((entry) => `| ${[entry.route, entry.actor, entry.role, entry.designed, entry.observed, entry.case_ids.join(', ')].map(cell).join(' | ')} |`),
      '',
    );
  }
  lines.push('## Onboarding coverage summary', '', '| Count | Value | What it means |', '| --- | --- | --- |');
  for (const row of onboardingCountRows(report.onboarding)) lines.push(`| ${row.label} | ${row.count} | ${cell(row.meaning)} |`);
  lines.push('');
  if (report.discovery) lines.push(...discoveryLines(report.discovery));
  if (report.performance) lines.push(...perfLines(report.performance));
  lines.push('## Totals');
  lines.push('');
  lines.push('| Metric | Value |');
  lines.push('| --- | --- |');
  lines.push(`| Total cost (USD, api-equivalent) | ${usd(report.totals.totalUsd)} |`);
  lines.push(`| Billed API cost (USD, api-capped) | ${usd(report.totals.billedApiUsd)} |`);
  lines.push(`| Input tokens | ${report.totals.totalInputTokens} |`);
  lines.push(`| Output tokens | ${report.totals.totalOutputTokens} |`);
  lines.push(`| Cache-read tokens | ${report.totals.totalCacheReadTokens} |`);
  lines.push(`| Cache-write tokens | ${report.totals.totalCacheCreationTokens} |`);
  lines.push(`| Turns | ${report.totals.totalTurns} |`);
  lines.push(`| Duration (ms) | ${report.totals.totalDurationMs} |`);
  lines.push('');

  lines.push('## Per-job cost and usage');
  lines.push('');
  lines.push(
    '| Job | Role | Area | Provider | Model | Family | Billing | Status | Input | Output | Cache read | Cache write | Turns | Duration ms | Retries | Reopened | Cost USD |',
  );
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  if (report.jobs.length === 0) {
    lines.push('| _(none)_ | | | | | | | | | | | | | | | | |');
  }
  for (const job of report.jobs) {
    lines.push(
      `| ${cell(job.jobId)} | ${cell(job.role)} | ${cell(job.area ?? '-')} | ${cell(job.provider)} | ${cell(job.model)} | ${cell(job.family)} | ${cell(job.billing)} | ${cell(job.status)} | ${job.inputTokens} | ${job.outputTokens} | ${job.cacheReadTokens} | ${job.cacheCreationTokens} | ${job.turns} | ${job.durationMs} | ${job.retries} | ${job.reopenedCount} | ${job.costUsd.toFixed(4)} |`,
    );
  }
  lines.push('');

  if (report.providers.multiProvider) {
    lines.push('## Per-role provider and cost breakdown');
    lines.push('');
    lines.push('| Role | Provider | Model | Family | Billing | Jobs | Cost USD |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- |');
    if (report.providers.byRole.length === 0) {
      lines.push('| _(none)_ | | | | | | |');
    }
    for (const row of report.providers.byRole) {
      lines.push(
        `| ${cell(row.role)} | ${cell(row.provider)} | ${cell(row.model)} | ${cell(row.family)} | ${cell(row.billing)} | ${row.jobs} | ${row.costUsd.toFixed(4)} |`,
      );
    }
    lines.push('');
  }

  lines.push('## Unit costs (D6)');
  lines.push('');
  lines.push('| Metric | USD per unit | Denominator | Basis |');
  lines.push('| --- | --- | --- | --- |');
  for (const metric of [
    report.unitCosts.costPerVerifiedCase,
    report.unitCosts.costPerConfirmedBug,
    report.unitCosts.costPerBugDraft,
    report.unitCosts.costPerApprovedRepair,
  ]) {
    lines.push(`| ${cell(metric.metric)} | ${usd(metric.usd)} | ${metric.denominator} | ${cell(metric.basis)} |`);
  }
  lines.push('');
  const billedPerCase = report.unitCosts.billedApiCostPerVerifiedCase;
  lines.push(
    `**Billed API cost per verified case:** ${
      billedPerCase.usd === null ? 'n/a (no verified case)' : usd(billedPerCase.usd)
    } — ${cell(billedPerCase.basis)}.`,
  );
  const tokensPerCase = report.unitCosts.tokensPerVerifiedCase;
  lines.push(
    `**Tokens per verified case:** ${
      tokensPerCase.tokens === null ? 'n/a (no verified case)' : tokensPerCase.tokens
    } — ${cell(tokensPerCase.basis)}.`,
  );
  lines.push('');

  lines.push('## Auditor per-shard token peak');
  lines.push('');
  if (report.auditorPeakShardTokens) {
    const peak = report.auditorPeakShardTokens;
    lines.push(
      `Peak shard **${cell(peak.shard)}** (${cell(peak.jobId)}) used ${peak.tokens} tokens (input + output + cache read + cache write) ${
        peak.basis === 'largest-attempt' ? 'in its largest single attempt' : 'over the whole job (no attempt archive)'
      }.`,
    );
  } else {
    lines.push('n/a (no auditor shard ran).');
  }
  lines.push('');

  const security = report.security;
  lines.push('## Security and gates');
  lines.push('');
  lines.push('| Line | Value |');
  lines.push('| --- | --- |');
  lines.push(`| Sandbox denials | ${security.sandboxDenials} |`);
  lines.push(
    `| Egress hosts | ${security.egressHosts.total} request(s); ${cell(
      Object.entries(security.egressHosts.byHost)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([host, counts]) => `${host} (allow ${counts.allow}, deny ${counts.deny})`)
        .join('; ') || '(none)',
    )} |`,
  );
  lines.push(
    `| MCP tool calls | ${security.mcpToolCalls.total}; ${cell(countBreakdown(security.mcpToolCalls.byTool))} (source: ${security.mcpToolCalls.source}) |`,
  );
  lines.push(
    `| AST flags | ${security.astFlags.total}; ${cell(countBreakdown(security.astFlags.byFlag))} |`,
  );
  lines.push(
    `| Parts without a rule | informational ${security.partsWithoutRule.informational}, needs clarification ${security.partsWithoutRule.needsClarification}, uncovered testable ${security.partsWithoutRule.uncovered} (testable parts: ${security.partsWithoutRule.testable}) |`,
  );
  const withoutTriage = security.failingCasesWithoutTriage;
  const staleTriage = withoutTriage.count > 0 && withoutTriage.currentExecutionId !== withoutTriage.triageExecutionId
    ? ` (triage last ran for ${withoutTriage.triageExecutionId ?? 'no execution'}; current execution ${withoutTriage.currentExecutionId ?? 'none'})`
    : '';
  lines.push(
    `| Failing cases without same-execution triage | ${withoutTriage.count}${withoutTriage.cases.length ? `: ${cell(withoutTriage.cases.join(', '))}` : ''}${cell(staleTriage)} |`,
  );
  lines.push(
    `| Reopened jobs | ${security.reopenedJobs.count}${security.reopenedJobs.jobs.length ? `: ${cell(security.reopenedJobs.jobs.map((job) => `${job.jobId} x${job.count}${job.reason ? ` (${job.reason})` : ''}`).join(', '))}` : ''} |`,
  );
  lines.push(
    `| Triage and audit gate rejections (each led to a retry or a failed job) | ${security.gateRejectionsBeforeRetries.total} (triage ${security.gateRejectionsBeforeRetries.triage}, audit ${security.gateRejectionsBeforeRetries.audit}); ${cell(countBreakdown(security.gateRejectionsBeforeRetries.byJob))} |`,
  );
  lines.push(
    `| Gate warnings (latest attempt of each job) | ${security.gateWarnings.total}; ${cell(
      security.gateWarnings.jobs.map((job) => `${job.jobId} x${job.warnings.length}: ${job.warnings.join(' / ')}`).join('; ') || '(none)',
    )} |`,
  );
  if (report.design) {
    lines.push(`| Design skill_version | ${cell(report.design.skill_version)} |`);
    lines.push(
      `| Design coverage | rules ${report.design.rules}; obligation points ${report.design.covered_points}/${report.design.points} covered (${report.design.uncovered_points} uncovered); design_exempt ${report.design.design_exempt}${report.design.unreadable_areas ? `; ${report.design.unreadable_areas} area(s) with a malformed case file not counted` : ''} |`,
    );
  }
  if (report.auditorWaiver) {
    lines.push(`| Auditor family waiver | ${cell(report.auditorWaiver.reason)} |`);
  }
  lines.push('');
  if (report.warningRouting) lines.push(...warningRoutingLines(report.warningRouting));
  if (report.stimulusDeletion) {
    lines.push('## Stimulus deletion', '', `${stimulusDeletionLine(report.stimulusDeletion)}. A sensitive spec fails without the event it tests. Inconclusive and not run prove nothing; the reason is in \`work/mapping/\`.`, '');
  }
  if (report.auditRework) lines.push(...auditReworkLines(report.auditRework));
  if (report.testabilityDebt) lines.push('## Testability debt (not blocking)', '', ...testabilityDebtLines(report.testabilityDebt));
  return lines.join('\n');
}

/** The body of the testability debt section, shared with the exported bundle. */
export function testabilityDebtLines(debt: RunReportTestabilityDebt): string[] {
  return [
    `${debt.count} suggestion(s) for the application team. The run result and spec publication do not depend on them.`,
    '',
    '| Kind | Cases | Observed in this run | Suggestion |',
    '| --- | --- | --- | --- |',
    ...debt.items.map((item) => `| ${cell(item.kind)} | ${cell(item.case_ids.join(', '))} | ${cell(item.evidence)} | ${cell(item.suggestion)} |`),
    '',
  ];
}

export function writeRunReport(
  workspaceDir: string,
  outPath?: string,
  opts: { audit?: 'completed' | 'skipped' } = {},
): { report: RunReport; outPath: string } {
  const report = buildRunReport(workspaceDir, opts);
  const markdown = renderRunReportMarkdown(report);
  const target = outPath
    ? path.resolve(outPath)
    : path.join(path.resolve(workspaceDir), 'work', 'run-report.md');
  if (!outPath) {
    writeRegularFile(workspaceDir, 'work/run-report.md', markdown);
  } else {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, markdown);
  }
  return { report, outPath: target };
}
