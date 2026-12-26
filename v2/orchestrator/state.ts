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
  /** Why a job was skipped (e.g. surface-out-of-scope for Stage 4 testability). */
  skipReason?: string;
  /** SHA-256 of every workspace source file the job read when it last completed. */
  sourceHashes?: Record<string, string>;
  /** Workspace-relative paths (files or directories) hashed into `sourceHashes`. */
  sourceContextFiles?: string[];
  /** SHA-256 of `outputPath` when the job last completed, for skipped-stage tamper checks. */
  outputHash?: string;
  /** Analyst jobs: SHA-256 of every owner answer the area's rules and cases cite, as the Analyst read it. */
  ownerAnswerHashes?: Record<string, string>;
};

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
    /** Result of every case in its latest execution. */
    caseOutcomes?: Record<string, 'passed' | 'failed'>;
    /** Execution that produced each case's current result and evidence packet. */
    caseExecutions?: Record<string, string>;
    ranAt: string;
  };
  /**
   * Repair proposals checked in this workspace run, keyed by case id. A case
   * gets one proposal per run; a later failure of the same case is a finding.
   */
  repairProposals?: Record<string, { patch_id: string; area: string; execution_id: string; decision: string }>;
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

  for (const j of Object.values(state.jobs)) {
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
