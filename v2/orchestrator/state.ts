// Atomic checkpoint/resume state stored in `<workspace>.control/state.json`.
// Every completed area or stage survives rate limits and restarts.
import fs from 'node:fs';
import path from 'node:path';
import type { AdapterUsage } from '../adapters/types.ts';
import type { EffectiveBudget, ProviderId } from '../roles.ts';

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
  | 'audit'
  | 'verify'
  | 'awaiting_findings_decision'
  | 'completed';

export type RunState = {
  version: 2;
  stage: PipelineStage;
  pausedReason?: string | null;
  effectiveBudget?: EffectiveBudget;
  jobs: Record<string, JobRecord>;
  executionSummary?: {
    total: number;
    passed: number;
    failed: number;
    failingCases: string[];
    ranAt: string;
  };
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
    if (j.status === 'skipped') continue;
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
