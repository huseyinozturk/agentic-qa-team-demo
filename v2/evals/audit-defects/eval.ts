// Auditor quality evaluation on planted defects.
//
// Code can prove a literal is present, an assertion is awaited, or a target
// ref resolves. It cannot prove the literal is on the right element, that a
// filter was checked against the right column, or that a refusal also proved
// state stayed unchanged. This harness plants only those semantic defects on
// pre-selected shards, runs the auditor repeatedly, and scores:
//   - recall and precision per run, with mean and min-max range;
//   - test-retest agreement across runs (mean pairwise Jaccard and pass^k).
//
// Scoring is mechanical and one-to-one. A disagreement counts as a detection
// only when the Day 12 grounded audit gate accepts it on the planted copy
// (its typed target resolves and its quote is in that target) and its target
// and category name exactly one planted defect; each defect is caught at most
// once. An ungrounded flag, a second flag on a caught defect, and any other
// flag are false positives.
//
// The harness never calls a model itself: auditorRunner is injected. The USD
// cap is checked before each shard/run, so a paused run reports honestly
// instead of overspending the day's budget. Only completed runs enter the
// recall, precision and test-retest numbers; a run cut short by the cap is
// reported on its own, with its spend.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkAuditGate } from '../../orchestrator/gates.ts';
import { writeRegularFile } from '../../orchestrator/safe-fs.ts';
import { validateAuditOutput, type AuditDisagreement, type AuditOutput } from '../../schemas.ts';
import {
  DEFAULT_AUDIT_EVAL_SHARDS,
  PLANTED_AUDIT_DEFECTS,
  type AuditEvalShard,
  type PlantedAuditDefect,
} from './defects.ts';

export const DEFAULT_AUDIT_EVAL_USD_CAP = 8;
export const DEFAULT_AUDIT_EVAL_RUNS = 3;
/** D5: make no claim from fewer than 3 runs of a configuration. */
export const MIN_AUDIT_EVAL_RUNS_FOR_CLAIM = 3;

export const AUDIT_EVAL_RULE =
  'Plant only defects that code cannot catch (right value wrong element, filter checked against its own total, refusal without unchanged state, misclassified triage), run at least 3 times, and report recall, precision, mean and min-max plus pass^k; the day cap is USD 8.';

export type AuditorRunResult = {
  output: AuditOutput;
  costUsd: number;
};

export type AuditorRunBudget = {
  /** USD left under the cap before this call; a paid runner must stop at it. */
  remainingUsd: number;
  usdCap: number;
};

export type AuditorRunner = (
  workspaceDir: string,
  shard: AuditEvalShard,
  runIndex: number,
  budget: AuditorRunBudget,
) => AuditorRunResult | Promise<AuditorRunResult>;

export type AuditEvalEstimateInput = {
  shard: AuditEvalShard;
  runIndex: number;
  spentUsd: number;
  /** The previous call's cost, whatever its shard. */
  lastCostUsd: number;
  /** The previous call's cost on this same shard; null before its first call. */
  lastShardCostUsd: number | null;
};

export type AuditEvalOptions = {
  /** A clean finished run; each shard/run receives a fresh copy. */
  workspaceDir: string;
  shards?: readonly AuditEvalShard[];
  defects?: readonly PlantedAuditDefect[];
  runs?: number;
  usdCap?: number;
  auditorRunner: AuditorRunner;
  /**
   * Optional cost guard before the next shard starts. A number is used as the
   * expected cost of every call; a function receives the live budget state.
   * With neither, the estimate is the previous call's cost on the same shard
   * (shards differ in size, so a small triage call never prices a large area
   * call), else the previous call's cost (so the first call relies on the
   * runner honouring `budget.remainingUsd`). An estimate that is not a
   * finite, non-negative number pauses the run (fail closed).
   */
  estimateRunCostUsd?: number | ((input: AuditEvalEstimateInput) => number);
  outDir?: string;
  onProgress?: (message: string) => void;
  keepWorkspaces?: boolean;
  now?: () => Date;
};

export type AuditEvalFalsePositive = {
  disagreement: AuditDisagreement;
  /** ungrounded: the audit gate rejected it; duplicate: its defect was already caught; unmatched: it names no planted defect. */
  reason: 'ungrounded' | 'duplicate' | 'unmatched';
  gate_errors?: string[];
};

export type AuditEvalShardResult = {
  shard: AuditEvalShard;
  planted: number;
  caught: string[];
  false_negatives: string[];
  flagged: AuditDisagreement[];
  false_positives: AuditDisagreement[];
  false_positive_details: AuditEvalFalsePositive[];
  ungrounded: number;
  true_positive: number;
  /** null when no defect is planted on the shard. */
  recall: number | null;
  /** null when the auditor flagged nothing: precision is undefined, not 1. */
  precision: number | null;
  /** The Day 12 gate on the whole output, as the pipeline would run it. */
  audit_gate: { ok: boolean; errors: string[] };
  cost_usd: number;
};

export type AuditEvalRun = {
  run: number;
  planted: number;
  caught: string[];
  false_negatives: string[];
  flagged: AuditDisagreement[];
  false_positives: AuditDisagreement[];
  true_positive: number;
  recall: number;
  precision: number | null;
  cost_usd: number;
  shards: AuditEvalShardResult[];
};

/** null fields when no run completed: nothing was measured. */
export type AuditEvalMetricRange = {
  mean: number | null;
  min: number | null;
  max: number | null;
  per_run: number[];
};

export type AuditEvalPrecisionRange = {
  mean: number | null;
  min: number | null;
  max: number | null;
  per_run: Array<number | null>;
};

export type AuditEvalTestRetest = {
  /** Completed runs compared. */
  runs: number;
  /** k for pass^k and pass@k: the requested number of runs. */
  k: number;
  /** Mean Jaccard of the caught-defect sets over all run pairs; null with fewer than 2 completed runs. */
  mean_pairwise_jaccard: number | null;
  /** null unless all k runs completed: pass^k cannot be claimed from fewer. */
  pass_caret_count: number | null;
  pass_caret_rate: number | null;
  pass_at_least_once_count: number;
  pass_at_least_once_rate: number;
  per_defect: Array<{
    id: string;
    shard: AuditEvalShard;
    caught_runs: number;
    caught_in: number[];
    pass_caret: boolean | null;
    pass_at_least_once: boolean;
  }>;
};

export type AuditEvalReport = {
  generated_at: string;
  workspace: string;
  shards: AuditEvalShard[];
  requested_runs: number;
  completed_runs: number;
  usd_cap: number;
  /** Every reported call's cost, including a run cut short by the cap. */
  spent_usd: number;
  /** True when the actual spend passed the cap (a call cost more than estimated). */
  over_cap: boolean;
  paused_budget: boolean;
  /** Alias for paused_budget, matching the harness option spelling. */
  pausedBudget: boolean;
  paused_reason: string | null;
  /** D5: a claim needs at least this many completed runs. */
  min_runs_for_claim: number;
  meets_min_runs: boolean;
  /** The shards of a run the cap cut short: spent and reported, never averaged. */
  incomplete_run: { run: number; cost_usd: number; shards: AuditEvalShardResult[] } | null;
  planted_defects: Array<{
    id: string;
    category: PlantedAuditDefect['category'];
    shard: AuditEvalShard;
    target_ref: string;
    accepted_target_refs: string[];
    accepted_categories: string[];
  }>;
  per_run: AuditEvalRun[];
  recall: AuditEvalMetricRange;
  precision: AuditEvalPrecisionRange;
  test_retest: AuditEvalTestRetest;
  rule: string;
};

function mean(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function jaccard(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  const union = new Set([...left, ...right]);
  if (union.size === 0) return 1;
  let intersection = 0;
  for (const value of left) if (right.has(value)) intersection += 1;
  return intersection / union.size;
}

function metricRange(values: readonly number[]): AuditEvalMetricRange {
  return {
    mean: values.length === 0 ? null : mean(values),
    min: values.length === 0 ? null : Math.min(...values),
    max: values.length === 0 ? null : Math.max(...values),
    per_run: [...values],
  };
}

function precisionRange(values: ReadonlyArray<number | null>): AuditEvalPrecisionRange {
  const present = values.filter((value): value is number => value !== null);
  return {
    mean: present.length === 0 ? null : mean(present),
    min: present.length === 0 ? null : Math.min(...present),
    max: present.length === 0 ? null : Math.max(...present),
    per_run: [...values],
  };
}

/**
 * Refuse a source workspace with a symlink or a special file anywhere in it:
 * a copy would hand the auditor (and the grounding gate) a link out of the
 * workspace. Checked once, before any call is paid for.
 */
function assertPlainTree(dir: string): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    const stat = fs.lstatSync(abs);
    if (stat.isSymbolicLink()) throw new Error(`workspace contains a symlink, refused: ${abs}`);
    if (stat.isDirectory()) assertPlainTree(abs);
    else if (!stat.isFile()) throw new Error(`workspace contains a special file, refused: ${abs}`);
  }
}

function cleanWorkspaceCopy(source: string, destination: string): void {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.cpSync(source, destination, { recursive: true, dereference: false, verbatimSymlinks: true });
}

function resolveEstimate(
  options: AuditEvalOptions,
  input: AuditEvalEstimateInput,
): number {
  if (typeof options.estimateRunCostUsd === 'function') {
    return options.estimateRunCostUsd(input);
  }
  if (typeof options.estimateRunCostUsd === 'number') return options.estimateRunCostUsd;
  return input.lastShardCostUsd ?? input.lastCostUsd;
}

/**
 * The output folder itself must be a real directory: mkdir -p accepts an
 * existing symlink to a folder, and writeRegularFile only guards the files.
 * Without `create`, a missing folder is fine (it is created at write time).
 */
function assertRealOutputDir(outDir: string, create: boolean): void {
  let stat: fs.Stats | null = null;
  try {
    stat = fs.lstatSync(outDir);
  } catch {
    stat = null;
  }
  if (stat === null) {
    if (!create) return;
    fs.mkdirSync(outDir, { recursive: true });
    stat = fs.lstatSync(outDir);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`output folder must be a real directory, not a symlink or a file: ${outDir}`);
  }
}

function matchKey(targetRef: string, category: string): string {
  return `${targetRef}\u0000${category}`;
}

/**
 * The (target, category) pairs that name each planted defect on a shard.
 * Throws when one pair would name two defects, so a single disagreement can
 * never be credited to more than one of them.
 */
function buildDefectIndex(defects: readonly PlantedAuditDefect[]): Map<string, PlantedAuditDefect> {
  const index = new Map<string, PlantedAuditDefect>();
  for (const defect of defects) {
    const refs = new Set([defect.target_ref, ...(defect.accepted_target_refs ?? [])]);
    const categories = new Set([defect.expected_category, ...(defect.accepted_categories ?? [])]);
    for (const ref of refs) {
      for (const category of categories) {
        const key = matchKey(ref, category);
        const other = index.get(key);
        if (other && other.id !== defect.id) {
          throw new Error(
            `planted defects ${other.id} and ${defect.id} on shard ${defect.shard} share target ${ref} (${category}); one disagreement could match both`,
          );
        }
        index.set(key, defect);
      }
    }
  }
  return index;
}

function gateOptions(shard: AuditEvalShard, workspaceDir: string, expectedFindings: number) {
  return shard === 'triage'
    ? { scope: 'triage' as const, expectedFindings, workspaceDir }
    : { scope: 'area' as const, area: shard, workspaceDir };
}

function countTriageFindings(workspaceDir: string): number {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(workspaceDir, 'work', 'triage.json'), 'utf8')) as {
      findings?: unknown;
    };
    return Array.isArray(parsed.findings) ? parsed.findings.length : 0;
  } catch {
    return 0;
  }
}

/** Score one shard's output against its planted copy. */
function scoreShard(
  shard: AuditEvalShard,
  output: AuditOutput,
  planted: readonly PlantedAuditDefect[],
  plantedDir: string,
  costUsd: number,
): AuditEvalShardResult {
  const index = buildDefectIndex(planted);
  const expectedFindings = shard === 'triage' ? countTriageFindings(plantedDir) : 0;
  const options = gateOptions(shard, plantedDir, expectedFindings);
  const whole = checkAuditGate(output, options);
  const caught = new Set<string>();
  const details: AuditEvalFalsePositive[] = [];
  for (const disagreement of output.disagreements) {
    // Ground each flag on its own, so one bad flag does not void the others;
    // the counts below are a placeholder, the whole-output gate checks them.
    const single = checkAuditGate(
      {
        ...output,
        verdict: 'flag',
        checks_performed: { cases_checked: 1, specs_checked: 1, findings_checked: 1 },
        disagreements: [disagreement],
      },
      options,
    );
    if (!single.ok) {
      details.push({ disagreement, reason: 'ungrounded', gate_errors: single.errors });
      continue;
    }
    const defect = index.get(matchKey(disagreement.target_ref, disagreement.category));
    if (!defect) {
      details.push({ disagreement, reason: 'unmatched' });
    } else if (caught.has(defect.id)) {
      details.push({ disagreement, reason: 'duplicate' });
    } else {
      caught.add(defect.id);
    }
  }
  const flagged = output.disagreements;
  return {
    shard,
    planted: planted.length,
    caught: [...caught].sort(),
    false_negatives: planted.filter((defect) => !caught.has(defect.id)).map((defect) => defect.id).sort(),
    flagged,
    false_positives: details.map((entry) => entry.disagreement),
    false_positive_details: details,
    ungrounded: details.filter((entry) => entry.reason === 'ungrounded').length,
    true_positive: caught.size,
    recall: planted.length === 0 ? null : caught.size / planted.length,
    precision: flagged.length === 0 ? null : caught.size / flagged.length,
    audit_gate: { ok: whole.ok, errors: whole.errors },
    cost_usd: costUsd,
  };
}

function validateOptions(options: AuditEvalOptions): {
  workspaceDir: string;
  shards: AuditEvalShard[];
  defects: PlantedAuditDefect[];
  runs: number;
  usdCap: number;
} {
  if (typeof options.workspaceDir !== 'string' || !options.workspaceDir.trim()) {
    throw new Error('workspaceDir is required');
  }
  const workspaceDir = path.resolve(options.workspaceDir);
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(workspaceDir);
  } catch {
    throw new Error(`workspace does not exist: ${workspaceDir}`);
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`workspace must be a real directory, not a symlink or a file: ${workspaceDir}`);
  }
  assertPlainTree(workspaceDir);
  const shards = [...new Set(options.shards ?? DEFAULT_AUDIT_EVAL_SHARDS)];
  if (shards.length === 0) throw new Error('at least one audit shard is required');
  for (const shard of shards) {
    if (!DEFAULT_AUDIT_EVAL_SHARDS.includes(shard)) {
      throw new Error(`unknown audit shard "${String(shard)}"; expected one of ${DEFAULT_AUDIT_EVAL_SHARDS.join(', ')}`);
    }
  }
  const runs = options.runs ?? DEFAULT_AUDIT_EVAL_RUNS;
  if (!Number.isInteger(runs) || runs < 1) throw new Error('runs must be a positive integer');
  const usdCap = options.usdCap ?? DEFAULT_AUDIT_EVAL_USD_CAP;
  if (!Number.isFinite(usdCap) || usdCap <= 0) throw new Error('usdCap must be a positive finite number');
  if (typeof options.auditorRunner !== 'function') throw new Error('auditorRunner is required');
  if (
    typeof options.estimateRunCostUsd === 'number' &&
    (!Number.isFinite(options.estimateRunCostUsd) || options.estimateRunCostUsd < 0)
  ) {
    throw new Error('estimateRunCostUsd must be a non-negative finite number');
  }
  const defects = [...(options.defects ?? PLANTED_AUDIT_DEFECTS)];
  const seen = new Set<string>();
  for (const defect of defects) {
    if (seen.has(defect.id)) throw new Error(`duplicate planted defect id: ${defect.id}`);
    seen.add(defect.id);
  }
  for (const shard of shards) buildDefectIndex(defects.filter((defect) => defect.shard === shard));
  // Refuse a planted output link before any call is paid for, not after.
  if (options.outDir !== undefined) assertRealOutputDir(path.resolve(options.outDir), false);
  return { workspaceDir, shards, defects, runs, usdCap };
}

function runRecord(
  run: number,
  shardResults: AuditEvalShardResult[],
  plantedOnShards: ReadonlyMap<AuditEvalShard, readonly PlantedAuditDefect[]>,
): AuditEvalRun {
  const caught = new Set<string>();
  const flagged: AuditDisagreement[] = [];
  const falsePositives: AuditDisagreement[] = [];
  let truePositive = 0;
  let cost = 0;
  for (const result of shardResults) {
    for (const id of result.caught) caught.add(id);
    flagged.push(...result.flagged);
    falsePositives.push(...result.false_positives);
    truePositive += result.true_positive;
    cost += result.cost_usd;
  }
  const plantedIds = shardResults.flatMap((result) =>
    (plantedOnShards.get(result.shard) ?? []).map((defect) => defect.id),
  );
  const falseNegatives = plantedIds.filter((id) => !caught.has(id));
  return {
    run,
    planted: plantedIds.length,
    caught: [...caught].sort(),
    false_negatives: falseNegatives.sort(),
    flagged,
    false_positives: falsePositives,
    true_positive: truePositive,
    recall: plantedIds.length === 0 ? 0 : caught.size / plantedIds.length,
    precision: flagged.length === 0 ? null : truePositive / flagged.length,
    cost_usd: cost,
    shards: shardResults,
  };
}

function buildTestRetest(
  perRun: readonly AuditEvalRun[],
  selectedDefects: readonly PlantedAuditDefect[],
  requestedRuns: number,
): AuditEvalTestRetest {
  const k = requestedRuns;
  const complete = perRun.length >= k;
  const caughtSets = perRun.map((run) => new Set(run.caught));
  const pairwise: number[] = [];
  for (let left = 0; left < caughtSets.length; left += 1) {
    for (let right = left + 1; right < caughtSets.length; right += 1) {
      pairwise.push(jaccard(caughtSets[left], caughtSets[right]));
    }
  }
  const perDefect = selectedDefects.map((defect) => {
    const caughtIn = perRun
      .filter((run) => run.caught.includes(defect.id))
      .map((run) => run.run);
    return {
      id: defect.id,
      shard: defect.shard,
      caught_runs: caughtIn.length,
      caught_in: caughtIn,
      pass_caret: complete ? caughtIn.length === k : null,
      pass_at_least_once: caughtIn.length > 0,
    };
  });
  const passCaret = perDefect.filter((entry) => entry.pass_caret === true).length;
  const passAtLeastOnce = perDefect.filter((entry) => entry.pass_at_least_once).length;
  return {
    runs: perRun.length,
    k,
    mean_pairwise_jaccard: pairwise.length === 0 ? null : mean(pairwise),
    pass_caret_count: complete ? passCaret : null,
    pass_caret_rate: !complete ? null : selectedDefects.length === 0 ? 0 : passCaret / selectedDefects.length,
    pass_at_least_once_count: passAtLeastOnce,
    pass_at_least_once_rate:
      selectedDefects.length === 0 ? 0 : passAtLeastOnce / selectedDefects.length,
    per_defect: perDefect,
  };
}

function escapeCell(value: string): string {
  return String(value).replaceAll('\\', '\\\\').replaceAll('|', '\\|').replace(/\r\n|\r|\n/g, ' ');
}

function formatPrecision(value: number | null): string {
  return value === null ? 'n/a (no flags)' : value.toFixed(3);
}

function formatRatio(value: number | null): string {
  return value === null ? 'n/a' : value.toFixed(3);
}

export function renderAuditEvalMarkdown(report: AuditEvalReport): string {
  const lines = [
    '# Auditor evaluation on planted defects',
    '',
    `Generated: ${report.generated_at}`,
    `Workspace: ${report.workspace}`,
    `Shards: ${report.shards.join(', ')}; runs: ${report.completed_runs}/${report.requested_runs}`,
    `Budget: USD ${report.usd_cap.toFixed(2)} cap, USD ${report.spent_usd.toFixed(2)} spent; paused: ${report.paused_budget ? 'yes' : 'no'}${report.paused_reason ? ` (${report.paused_reason})` : ''}${report.over_cap ? '; OVER CAP' : ''}`,
    `Planted defects: ${report.planted_defects.length}`,
    `Claim: ${report.meets_min_runs ? 'yes' : `no (fewer than ${report.min_runs_for_claim} completed runs)`}`,
    ...(report.incomplete_run
      ? [
          `Incomplete run ${report.incomplete_run.run}: ${report.incomplete_run.shards.length} shard(s), USD ${report.incomplete_run.cost_usd.toFixed(2)}; not in any average`,
        ]
      : []),
    '',
    '## Per run',
    '',
    '| Run | Caught | Planted | Recall | Precision | Flagged | False positives | Ungrounded | Cost USD |',
    '| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...report.per_run.map(
      (run) =>
        `| ${run.run} | ${run.caught.length} | ${run.planted} | ${formatRatio(run.recall)} | ${formatPrecision(run.precision)} | ${run.flagged.length} | ${run.false_positives.length} | ${run.shards.reduce((sum, shard) => sum + shard.ungrounded, 0)} | ${run.cost_usd.toFixed(2)} |`,
    ),
    '',
    '## Summary',
    '',
    `Recall: mean ${formatRatio(report.recall.mean)} (min ${formatRatio(report.recall.min)}, max ${formatRatio(report.recall.max)})`,
    `Precision: mean ${formatPrecision(report.precision.mean)} (min ${formatPrecision(report.precision.min)}, max ${formatPrecision(report.precision.max)})`,
    `Test-retest: mean pairwise Jaccard ${formatRatio(report.test_retest.mean_pairwise_jaccard)} over ${report.test_retest.runs} run(s)`,
    `pass^k (k=${report.test_retest.k}): ${report.test_retest.pass_caret_count === null ? `n/a (${report.test_retest.runs} of ${report.test_retest.k} runs completed)` : `${report.test_retest.pass_caret_count}/${report.planted_defects.length} (${formatRatio(report.test_retest.pass_caret_rate)})`}; pass@k: ${report.test_retest.pass_at_least_once_count}/${report.planted_defects.length} (${formatRatio(report.test_retest.pass_at_least_once_rate)})`,
    '',
    '## Per defect',
    '',
    '| Defect | Shard | Category | Caught runs | pass^k | pass@k |',
    '| --- | --- | --- | ---: | --- | --- |',
    ...report.planted_defects.map((defect) => {
      const entry = report.test_retest.per_defect.find((candidate) => candidate.id === defect.id);
      const passCaret = entry?.pass_caret === null || entry === undefined ? 'n/a' : entry.pass_caret ? 'yes' : 'no';
      return `| ${escapeCell(defect.id)} | ${escapeCell(defect.shard)} | ${escapeCell(defect.category)} | ${entry?.caught_runs ?? 0}/${report.completed_runs} | ${passCaret} | ${entry?.pass_at_least_once ? 'yes' : 'no'} |`;
    }),
    '',
    '## Rule',
    '',
    report.rule,
    '',
  ];
  return lines.join('\n');
}

/**
 * Run the auditor over fresh copies of the workspace with the selected
 * defects planted. Returns the report and, when outDir is set, writes
 * audit-eval.json and audit-eval.md there.
 */
export async function evaluateAuditorOnPlantedDefects(
  options: AuditEvalOptions,
): Promise<AuditEvalReport> {
  const { workspaceDir, shards, defects, runs, usdCap } = validateOptions(options);
  const defectsByShard = new Map<AuditEvalShard, PlantedAuditDefect[]>();
  for (const shard of shards) defectsByShard.set(shard, []);
  for (const defect of defects) {
    if (!defectsByShard.has(defect.shard)) continue;
    defectsByShard.get(defect.shard)!.push(defect);
  }
  const selectedDefects = shards.flatMap((shard) => defectsByShard.get(shard) ?? []);
  const plantedOnShards = new Map<AuditEvalShard, readonly PlantedAuditDefect[]>(
    shards.map((shard) => [shard, defectsByShard.get(shard) ?? []]),
  );
  if (selectedDefects.length === 0) {
    throw new Error('no planted defects fall on the selected shards');
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-audit-eval-'));
  const perRun: AuditEvalRun[] = [];
  let incompleteRun: AuditEvalReport['incomplete_run'] = null;
  let spentUsd = 0;
  let lastCostUsd = 0;
  const lastCostByShard = new Map<AuditEvalShard, number>();
  let pausedBudget = false;
  let pausedReason: string | null = null;
  try {
    // One pristine planted copy per shard. The auditor gets a fresh copy of
    // it each run; grounding always reads the pristine one, so an auditor
    // that writes into its copy cannot ground its own quote.
    const plantedDirs = new Map<AuditEvalShard, string>();
    for (const shard of shards) {
      const plantedDir = path.join(tempRoot, `planted-${shard}`);
      cleanWorkspaceCopy(workspaceDir, plantedDir);
      for (const defect of defectsByShard.get(shard) ?? []) defect.apply(plantedDir);
      plantedDirs.set(shard, plantedDir);
    }
    for (let runIndex = 0; runIndex < runs; runIndex += 1) {
      const shardResults: AuditEvalShardResult[] = [];
      let complete = true;
      for (const shard of shards) {
        const estimate = resolveEstimate(options, {
          shard,
          runIndex: runIndex + 1,
          spentUsd,
          lastCostUsd,
          lastShardCostUsd: lastCostByShard.get(shard) ?? null,
        });
        const invalidEstimate = typeof estimate !== 'number' || !Number.isFinite(estimate) || estimate < 0;
        if (invalidEstimate || spentUsd >= usdCap || spentUsd + estimate > usdCap) {
          pausedBudget = true;
          complete = false;
          pausedReason = invalidEstimate
            ? `cost estimate ${String(estimate)} is not a non-negative finite number`
            : `USD ${spentUsd.toFixed(2)} spent + USD ${estimate.toFixed(2)} estimated would pass the USD ${usdCap.toFixed(2)} cap`;
          options.onProgress?.(`paused before run ${runIndex + 1} shard ${shard}: ${pausedReason}`);
          break;
        }
        options.onProgress?.(
          `run ${runIndex + 1}/${runs} shard ${shard} (${defectsByShard.get(shard)?.length ?? 0} planted)`,
        );
        const copyDir = path.join(tempRoot, `run-${runIndex + 1}-${shard}`);
        cleanWorkspaceCopy(plantedDirs.get(shard)!, copyDir);
        const result = await options.auditorRunner(copyDir, shard, runIndex + 1, {
          remainingUsd: Math.max(0, usdCap - spentUsd),
          usdCap,
        });
        const where = `run ${runIndex + 1} shard ${shard} (USD ${spentUsd.toFixed(2)} spent before this call)`;
        if (!result || typeof result !== 'object') throw new Error(`auditorRunner returned no result for ${where}`);
        if (typeof result.costUsd !== 'number' || !Number.isFinite(result.costUsd) || result.costUsd < 0) {
          throw new Error(`auditorRunner costUsd must be a non-negative finite number for ${where}`);
        }
        spentUsd += result.costUsd;
        lastCostUsd = result.costUsd;
        lastCostByShard.set(shard, result.costUsd);
        const schema = validateAuditOutput(result.output);
        if (!schema.ok) {
          throw new Error(
            `auditor output for ${where} is invalid (USD ${spentUsd.toFixed(2)} spent in total):\n- ${schema.errors.join('\n- ')}`,
          );
        }
        shardResults.push(
          scoreShard(shard, result.output, defectsByShard.get(shard) ?? [], plantedDirs.get(shard)!, result.costUsd),
        );
      }
      if (!complete) {
        if (shardResults.length > 0) {
          incompleteRun = {
            run: runIndex + 1,
            cost_usd: shardResults.reduce((sum, result) => sum + result.cost_usd, 0),
            shards: shardResults,
          };
        }
        break;
      }
      perRun.push(runRecord(runIndex + 1, shardResults, plantedOnShards));
    }
  } finally {
    if (options.keepWorkspaces !== true) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } else {
      options.onProgress?.(`kept planted and per-run workspaces in ${tempRoot}`);
    }
  }

  const recalls = perRun.map((run) => run.recall as number);
  const precisions = perRun.map((run) => run.precision);
  const report: AuditEvalReport = {
    generated_at: (options.now?.() ?? new Date()).toISOString(),
    workspace: workspaceDir,
    shards,
    requested_runs: runs,
    completed_runs: perRun.length,
    usd_cap: usdCap,
    spent_usd: spentUsd,
    over_cap: spentUsd > usdCap,
    paused_budget: pausedBudget,
    pausedBudget,
    paused_reason: pausedReason,
    min_runs_for_claim: MIN_AUDIT_EVAL_RUNS_FOR_CLAIM,
    meets_min_runs: perRun.length >= MIN_AUDIT_EVAL_RUNS_FOR_CLAIM,
    incomplete_run: incompleteRun,
    planted_defects: selectedDefects.map((defect) => ({
      id: defect.id,
      category: defect.category,
      shard: defect.shard,
      target_ref: defect.target_ref,
      accepted_target_refs: [...new Set([defect.target_ref, ...(defect.accepted_target_refs ?? [])])],
      accepted_categories: [...new Set([defect.expected_category, ...(defect.accepted_categories ?? [])])],
    })),
    per_run: perRun,
    recall: metricRange(recalls),
    precision: precisionRange(precisions),
    test_retest: buildTestRetest(perRun, selectedDefects, runs),
    rule: AUDIT_EVAL_RULE,
  };
  if (options.outDir) {
    const outDir = path.resolve(options.outDir);
    assertRealOutputDir(outDir, true);
    // Never write through a planted link in the output folder.
    writeRegularFile(outDir, 'audit-eval.json', `${JSON.stringify(report, null, 2)}\n`);
    writeRegularFile(outDir, 'audit-eval.md', renderAuditEvalMarkdown(report));
  }
  return report;
}
