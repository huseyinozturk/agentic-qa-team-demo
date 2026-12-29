// Atomic checkpoint/resume state stored in `<workspace>.control/state.json`.
// Every completed area or stage survives rate limits and restarts.
import fs from 'node:fs';
import path from 'node:path';
import type { AdapterUsage } from '../adapters/types.ts';
import type { BillingMode, EffectiveBudget, ProviderId } from '../roles.ts';
import type { SuiteMode } from './suite-selection.ts';
import type { ResetPolicy } from './test-data.ts';
import type { PreflightResult } from './preflight.ts';

export type JobStatus =
  | 'pending'
  | 'running'
  | 'done'
  | 'skipped'
  | 'paused_rate_limit'
  | 'paused_budget'
  | 'pending_external'
  | 'failed';

export type JobRecord = {
  jobId: string;
  role: string;
  area?: string;
  status: JobStatus;
  attempts: number;
  provider: ProviderId;
  model: string;
  outputPath: string;
  externalRequestPath?: string;
  usage: AdapterUsage;
  gateErrors: string[];
  lastError?: string;
  startedAt?: string;
  finishedAt?: string;
  inputHash?: string;
  executionId?: string;
  /** How many times a finished job reopened because its inputs or execution changed. */
  reopenCount?: number;
  /** Why the last reopen happened, for the run report. */
  lastReopenReason?: string;
  /** Retries spent before the last reopen reset `attempts`, for the run report. */
  priorRetries?: number;
  /** Warnings the gate returned on the job's latest attempt (pass or fail), for the run report. */
  gateWarnings?: string[];
  /** Set once the gate has sent warnings back to the writer: a job gets one such round per input. */
  warningRoundUsed?: boolean;
  /** 1 when the round rejected an output without any error: that attempt does not count against `max_retries`. */
  warningAttempts?: number;
  /** 1 when an answer was empty or no JSON, or the model timed out before its first turn, and the job asked once more: that attempt does not count against `max_retries`. */
  emptyAttempts?: number;
  /** Why a job was skipped (e.g. surface-out-of-scope for Stage 4 testability). */
  skipReason?: string;
  /** SHA-256 of every workspace source file the job read when it last completed. */
  sourceHashes?: Record<string, string>;
  /** Workspace-relative paths (files or directories) hashed into `sourceHashes`. */
  sourceContextFiles?: string[];
  /** SHA-256 of `outputPath` when the job last completed, for skipped-stage tamper checks. */
  outputHash?: string;
  /** Final audit job whose output is the area's first rework audit, taken over because nothing changed after it. */
  promotedFrom?: string;
  /** Analyst jobs: SHA-256 of every owner answer the area's rules and cases cite, as the Analyst read it. */
  ownerAnswerHashes?: Record<string, string>;
  /**
   * This record stands for the named jobs, and `usage` repeats what they spent: an
   * area of Stage 5 in packets, or Stage 7 in shards. Whoever adds up usage has to
   * leave it out (`spendingJobs`).
   */
  aggregates?: string[];
  /**
   * Stage 7 shard: SHA-256 of the executions its own cases last ran in. It stands in for
   * `executionId`, which an approved repair of any one case replaces for the whole run.
   */
  shardExecutionKey?: string;
  /** Stage 5 in packets: the application build on which the specs of the area were checked. */
  appBuildHash?: string;
};

/** One grounded disagreement the automation writer may act on: exactly what its prompt shows, plus the case it names. */
export type AuditReworkDisagreement = {
  id: string;
  severity: 'high' | 'medium';
  category: 'spec-fidelity' | 'coverage-gap';
  target_ref: string;
  reason: string;
  suggested_fix: string;
  case_id: string;
};

/** What happened to the specs of one flagged case in one rework round. */
export type AuditReworkSpecRecord = {
  case_id: string;
  spec_path: string;
  status: 'accepted' | 'rolled-back' | 'unchanged';
  /** Why a spec was rolled back or left as it was. */
  reasons: string[];
  /** New sibling specs accepted for the case. */
  added_specs?: string[];
  /** Assertions the case has more than before. */
  added_assertions?: number;
};

export type AuditReworkUnit = { kind: 'api' | 'web'; specs: AuditReworkSpecRecord[] };

export type AuditReworkRound = {
  round: number;
  /** Every disagreement of the round's audit; only `actionable` ones went to the writer. */
  disagreements: number;
  actionable: AuditReworkDisagreement[];
  /** High or medium spec disagreements that no writer may act on, with the reason. */
  set_aside: Array<{ id: string; target_ref: string; reason: string }>;
  units: AuditReworkUnit[];
  settled: boolean;
};

export type AuditReworkArea = {
  /** Fingerprint of the analyst and automation jobs this rework belongs to; new specs start a new cycle. */
  cycle: string;
  rounds: AuditReworkRound[];
  /** Why no further round runs. */
  stopped?: string;
  /** How the final audit of the area came about. */
  final_audit?: 'fresh' | 'promoted';
  /** A writer job whose edits are not judged yet; `snapshot` (in the control folder) undoes them. */
  pending?: { round: number; kind: 'api' | 'web'; job_id: string; snapshot: string };
};

/** The bounded audit rework before the final audit (audit-rework.ts). */
export type AuditReworkState = {
  max_rounds: number;
  clean_repeats: number;
  areas: Record<string, AuditReworkArea>;
};

const AUDIT_REWORK_JOB_RE = /^(?:auditor|automation-api|automation-web)-rework-r\d+:/;

/** A job of the rework stage; its output is never the run's audit or an area's automation output. */
export const isAuditReworkJob = (jobId: string): boolean => AUDIT_REWORK_JOB_RE.test(jobId);

export type PipelineStage =
  | 'init'
  | 'watch_and_strategy'
  | 'awaiting_strategy_decision'
  | 'analysis'
  | 'testability'
  | 'automation'
  | 'execution'
  | 'triage'
  | 'repair'
  | 'audit'
  | 'verify'
  | 'awaiting_findings_decision'
  | 'completed';

export type RunState = {
  version: 2;
  stage: PipelineStage;
  pausedReason?: string | null;
  effectiveBudget?: EffectiveBudget;
  /**
   * Effective per-role model assignments when a target profile overrides
   * `models`, recorded so the run report can show provider/model/family/billing
   * even when the profile was passed programmatically rather than written to
   * controlDir.
   */
  modelAssignments?: Record<
    string,
    {
      provider: string;
      model: string;
      model_family: string;
      billing: BillingMode;
      usd_cap?: number;
    }
  >;
  /** Validated `models.policy.waiver_reason` when the auditor family invariant was waived. */
  auditorWaiver?: string;
  jobs: Record<string, JobRecord>;
  /** The target pre-flight of the latest run (absent when pre-flight is disabled). */
  preflight?: PreflightResult;
  /** Pre-flight capacity summary for Stage 5 packet runs (context window, packet caps, concurrency, timeouts). */
  stage5Capacity?: string;
  executionSummary?: {
    total: number;
    passed: number;
    failed: number;
    failingCases: string[];
    /** The newest execution: a full suite run, or the single-case rerun after an approved repair. */
    executionId: string;
    specHash: string;
    flagsHash: string;
    /** Explicit application build identifier when supplied by CI/CLI. */
    appBuild?: string;
    /** SHA-256 fingerprint of the application build inputs; required to match for checkpoint reuse. */
    appBuildHash?: string;
    /** Live flags read for this execution; offline ranges compare against them. */
    liveFlags?: unknown;
    /** Pre-flight status of the run that wrote this summary, with the bundle and API it checked. */
    preflight?: PreflightResult['status'];
    bundle_hash?: string | null;
    api_url?: string | null;
    /** Suite selection mode used for this execution. */
    suiteMode?: SuiteMode;
    /** Selected case ids for a subset suite (null means the full regression suite). */
    selectedCases?: string[] | null;
    /** Flows expanded for a merge run. */
    selectedFlows?: string[];
    /** SHA-256 of the canonical suite selection; required to match for checkpoint reuse. */
    suiteSelectionHash?: string;
    /** True for a release-candidate hard gate: pending decisions always block. */
    hardGate?: boolean;
    /** True for a merge run with no linked ticket or flow (smoke suite flagged). */
    missingTicketLink?: boolean;
    /** Test data reset policy used for this execution. */
    resetPolicy?: ResetPolicy;
    /** SHA-256 of the canonical test data reset plan; required to match for checkpoint reuse. */
    resetPlanHash?: string;
    /** Cases left out of the execution because their spec never passed its checks; absent when there are none. */
    unverifiedCases?: string[];
    /** Result of every case in its latest execution. */
    caseOutcomes?: Record<string, 'passed' | 'failed'>;
    /** Execution that produced each case's current result and evidence packet. */
    caseExecutions?: Record<string, string>;
    ranAt: string;
  };
  /**
   * Unverified cases whose drafts never came as far as their check, with the reason (Stage 5
   * in packets); absent when there are none. It stands next to the summary and not in it,
   * because it also holds when every case is unverified and no suite ran (`execution_id` null).
   */
  notReached?: { execution_id: string | null; cases: Array<{ case_id: string; check_not_reached: string }> };
  /**
   * Repair proposals checked in this workspace run, keyed by case id. A case
   * gets one proposal per run; a later failure of the same case is a finding.
   */
  repairProposals?: Record<string, { patch_id: string; area: string; execution_id: string; decision: string }>;
  /** Audit rework of the current specs; absent when the profile does not enable it. */
  auditRework?: AuditReworkState;
  /**
   * How Stage 7 explains the failures of this suite execution: in one job or in one per area
   * (triage-shards.ts). The first Stage 7 sets it, and a resume or an approved repair keeps it,
   * so that draft ids in the inbox stay the same. Only a new execution of the suite clears it.
   */
  triage_mode?: 'single' | 'sharded';
  /** SHA-256 of merged `work/audit.json` recorded when Stage 8 completed, for skipped-audit verification. */
  auditOutputHash?: string;
  verifyStampPath?: string;
  updatedAt: string;
};

const statePath = (controlDir: string) => path.join(controlDir, 'state.json');

export function loadRunState(controlDir: string): RunState {
  const p = statePath(controlDir);
  if (!fs.existsSync(p)) {
    const initial: RunState = {
      version: 2,
      stage: 'init',
      pausedReason: null,
      jobs: {},
      updatedAt: new Date().toISOString(),
    };
    saveRunState(controlDir, initial);
    return initial;
  }
  return JSON.parse(fs.readFileSync(p, 'utf8')) as RunState;
}

export function saveRunState(controlDir: string, state: RunState): void {
  fs.mkdirSync(controlDir, { recursive: true });
  state.updatedAt = new Date().toISOString();
  const tmp = `${statePath(controlDir)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  fs.renameSync(tmp, statePath(controlDir));
}

/** The jobs whose usage was spent by themselves. A roll-up only repeats what others spent. */
export const spendingJobs = (state: Pick<RunState, 'jobs'>): JobRecord[] => Object.values(state.jobs).filter((job) => job.aggregates === undefined);

/**
 * A job that ran: not skipped, or skipped in this execution after running in
 * an earlier one (its usage stays on the record). A conditional job skipped
 * from the start has no usage and is not a cost row.
 */
export function jobHasRun(job: JobRecord): boolean {
  if (job.status !== 'skipped') return true;
  const u = job.usage;
  return u.costUsd > 0 || u.inputTokens > 0 || u.outputTokens > 0 || u.cacheReadTokens > 0 ||
    u.cacheCreationTokens > 0 || u.turns > 0 || u.durationMs > 0;
}

export function summarizeCosts(state: RunState): {
  totalUsd: number;
  totalDurationMs: number;
  totalTurns: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  byRole: Record<
    string,
    {
      jobs: number;
      attempts: number;
      costUsd: number;
      durationMs: number;
      turns: number;
      providers: string[];
      models: string[];
    }
  >;
} {
  const byRole: Record<
    string,
    {
      jobs: number;
      attempts: number;
      costUsd: number;
      durationMs: number;
      turns: number;
      providers: Set<string>;
      models: Set<string>;
    }
  > = {};

  let totalUsd = 0;
  let totalDurationMs = 0;
  let totalTurns = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;

  for (const j of spendingJobs(state)) {
    if (!jobHasRun(j)) continue;
    totalUsd += j.usage.costUsd;
    totalDurationMs += j.usage.durationMs;
    totalTurns += j.usage.turns;
    totalInputTokens += j.usage.inputTokens;
    totalOutputTokens += j.usage.outputTokens;
    totalCacheReadTokens += j.usage.cacheReadTokens;

    const bucket =
      byRole[j.role] ??
      (byRole[j.role] = {
        jobs: 0,
        attempts: 0,
        costUsd: 0,
        durationMs: 0,
        turns: 0,
        providers: new Set(),
        models: new Set(),
      });
    bucket.jobs += 1;
    bucket.attempts += j.attempts;
    bucket.costUsd += j.usage.costUsd;
    bucket.durationMs += j.usage.durationMs;
    bucket.turns += j.usage.turns;
    bucket.providers.add(j.provider);
    bucket.models.add(j.model);
  }

  return {
    totalUsd: Number(totalUsd.toFixed(4)),
    totalDurationMs,
    totalTurns,
    totalInputTokens,
    totalOutputTokens,
    totalCacheReadTokens,
    byRole: Object.fromEntries(
      Object.entries(byRole).map(([k, v]) => [
        k,
        {
          jobs: v.jobs,
          attempts: v.attempts,
          costUsd: Number(v.costUsd.toFixed(4)),
          durationMs: v.durationMs,
          turns: v.turns,
          providers: [...v.providers],
          models: [...v.models],
        },
      ]),
    ),
  };
}
