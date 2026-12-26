// Live auditor evaluation on planted defects.
//
// The deterministic harness (`eval.ts`) owns the scoring; this module is the
// only piece that reaches a model. It wraps the OpenCode adapter with the
// auditor's own prompt and reports the arm's cash accounting honestly:
//   - `primary` runs the manifest auditor (opencode-go/gpt-6-luna,
//     subscription): cash cost is USD 0, the API-equivalent cost is recorded
//     beside it and never counted against the cash cap;
//   - `exploratory-paid` runs anthropic/claude-sonnet-5-5 as an api-capped arm
//     with its own USD 2.5 cap and reports the billed cash cost.
//
// The workspace is the synthetic finished run built in an empty folder outside
// the repository. The harness copies it per shard/run; each copy gets a sibling
// `${copyDir}.control` so the jail's controlDir deny rule never overlaps the
// workspace itself. A live arm needs `--approved-external-provider`; the
// default is a $0 plan.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { ROOT } from '../../../control/lib.ts';
import { OpenCodeAdapter } from '../../adapters/opencode.ts';
import { DEFAULT_OPENCODE_TIMEOUT_SECONDS, loadRolesManifest, type RoleSpec, type RolesManifest } from '../../roles.ts';
import { buildAuditorPrompt } from '../../prompts.ts';
import { readJsonFile, writeRegularFile } from '../../orchestrator/safe-fs.ts';
import { EMPTY_USAGE, type AdapterResult, type JobRequest } from '../../adapters/types.ts';
import type { AuditOutput } from '../../schemas.ts';
import { DEFAULT_EXPLORATORY_PAID_AUDIT_USD_CAP } from '../judge.ts';
import { ensureRealOutputDir, pathResolvesInside } from '../calibrate.ts';
import {
  DEFAULT_AUDIT_EVAL_SHARDS,
  type AuditEvalShard,
} from './defects.ts';
import { createAuditEvalWorkspace, loadAuditDefects } from './missing-stimulus.ts';
import {
  DEFAULT_AUDIT_EVAL_RUNS,
  DEFAULT_AUDIT_EVAL_USD_CAP,
  evaluateAuditorOnPlantedDefects,
  type AuditEvalReport,
  type AuditorRunner,
  type AuditorRunBudget,
} from './eval.ts';

export { DEFAULT_EXPLORATORY_PAID_AUDIT_USD_CAP };
export const EXPLORATORY_PAID_AUDITOR_MODEL = 'anthropic/claude-sonnet-5-5';

export type AuditEvalArm = 'primary' | 'exploratory-paid';

export type OpenCodeAuditorRunRecord = {
  arm: AuditEvalArm;
  shard: AuditEvalShard;
  run_index: number;
  model: string;
  billing: RoleSpec['billing'];
  /** Counted against the arm's cash cap. */
  cash_usd: number;
  /** What the subscription arm would have cost at API prices; never counted as cash. */
  api_equivalent_usd: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  turns: number;
  duration_ms: number;
  /** Why the call produced no usable audit; absent when it did. Its spend is still recorded. */
  error?: string;
};

export type OpenCodeAuditorRunner = AuditorRunner & {
  readonly arm: AuditEvalArm;
  readonly role: RoleSpec;
  readonly usdCap: number;
  readonly records: OpenCodeAuditorRunRecord[];
};

export type OpenCodeAuditorRunnerOptions = {
  arm: AuditEvalArm;
  /** Injected in tests so the run is $0 and never starts the OpenCode CLI. */
  adapter?: { run(req: JobRequest): Promise<AdapterResult> };
  manifest?: RolesManifest;
  usdCap?: number;
  timeoutMs?: number;
  onRun?: (record: OpenCodeAuditorRunRecord) => void;
};

function exploratoryPaidRole(base: RoleSpec): RoleSpec {
  return {
    ...base,
    provider: 'opencode',
    model: EXPLORATORY_PAID_AUDITOR_MODEL,
    model_family: 'anthropic',
    billing: 'api-capped',
    usd_cap: DEFAULT_EXPLORATORY_PAID_AUDIT_USD_CAP,
  };
}

/** The engine's triage-shard expectation: findings plus drafts, read without following a link. */
function countTriageFindings(workspaceDir: string): number {
  const parsed = readJsonFile<{ findings?: unknown; drafts?: unknown }>(workspaceDir, 'work/triage.json');
  return (Array.isArray(parsed?.findings) ? parsed.findings.length : 0) + (Array.isArray(parsed?.drafts) ? parsed.drafts.length : 0);
}

/**
 * Build the live auditor runner. Cash accounting is the only difference
 * between the arms; scoring, copies and caps stay in the shared harness.
 */
export function createOpenCodeAuditorRunner(
  options: OpenCodeAuditorRunnerOptions,
): OpenCodeAuditorRunner {
  const manifest = options.manifest ?? loadRolesManifest();
  const baseRole = manifest.roles['auditor'];
  if (!baseRole) throw new Error('the roles manifest has no auditor role');
  const role = options.arm === 'exploratory-paid' ? exploratoryPaidRole(baseRole) : baseRole;
  const usdCap =
    options.usdCap ??
    (options.arm === 'exploratory-paid' ? DEFAULT_EXPLORATORY_PAID_AUDIT_USD_CAP : DEFAULT_AUDIT_EVAL_USD_CAP);
  if (!Number.isFinite(usdCap) || usdCap <= 0) throw new Error('usdCap must be a positive finite number');
  const adapter = options.adapter ?? new OpenCodeAdapter();
  const records: OpenCodeAuditorRunRecord[] = [];
  const timeoutMs = options.timeoutMs ?? (role.timeout_seconds ?? DEFAULT_OPENCODE_TIMEOUT_SECONDS) * 1000;

  const run = async (
    workspaceDir: string,
    shard: AuditEvalShard,
    runIndex: number,
    budget: AuditorRunBudget,
  ): Promise<{ output: AuditOutput; costUsd: number }> => {
    if (!Number.isFinite(budget.remainingUsd) || budget.remainingUsd <= 0) {
      throw new Error(
        `auditor arm ${options.arm} has no cash budget left for shard ${shard} run ${runIndex}`,
      );
    }
    const outputPath = `work/audit/${shard}.json`;
    const controlDir = `${path.resolve(workspaceDir)}.control`;
    const request: JobRequest = {
      jobId: `audit-eval:${shard}:run-${runIndex}`,
      role,
      area: shard,
      attempt: 1,
      workspaceDir,
      controlDir,
      outputPath,
      prompt: buildAuditorPrompt(role, outputPath, [], shard),
      contextFiles: [],
      provider: role.provider,
      model: role.model,
      ...(role.options === undefined ? {} : { options: role.options }),
      timeoutMs,
      gateContext: {
        scope: shard === 'triage' ? 'triage' : 'area',
        area: shard,
        expected_findings: shard === 'triage' ? countTriageFindings(workspaceDir) : 0,
      },
    };
    const result = await adapter.run(request);
    // A failed, timed-out or unparsable call can still be billed: record its
    // spend before deciding whether the output is usable, so the cash is never lost.
    const usage = { ...EMPTY_USAGE(), ...(result?.usage ?? {}) };
    const costUsd = Number.isFinite(usage.costUsd) && usage.costUsd > 0 ? usage.costUsd : 0;
    const cashUsd = options.arm === 'exploratory-paid' ? costUsd : 0;
    let error: string | undefined;
    if (!result || result.status !== 'ok' || result.parsed === undefined) {
      error = `auditor arm ${options.arm} ${shard} run ${runIndex} failed: ${result?.error ?? `adapter status ${result?.status ?? 'none'}`}`;
    } else if (!result.parsed || typeof result.parsed !== 'object' || Array.isArray(result.parsed)) {
      error = `auditor arm ${options.arm} ${shard} run ${runIndex} returned no audit object`;
    }
    const record: OpenCodeAuditorRunRecord = {
      arm: options.arm,
      shard,
      run_index: runIndex,
      model: role.model,
      billing: role.billing,
      cash_usd: cashUsd,
      api_equivalent_usd: costUsd,
      input_tokens: usage.inputTokens,
      output_tokens: usage.outputTokens,
      cache_read_tokens: usage.cacheReadTokens,
      cache_creation_tokens: usage.cacheCreationTokens,
      turns: usage.turns,
      duration_ms: usage.durationMs,
      ...(error === undefined ? {} : { error }),
    };
    records.push(record);
    options.onRun?.(record);
    if (error !== undefined) throw new Error(error);
    return { output: result.parsed as AuditOutput, costUsd: cashUsd };
  };

  // A function with named properties: the harness only needs the function.
  return Object.assign(run, {
    arm: options.arm,
    role,
    usdCap,
    records,
  });
}

// ------------------------------------------------------------------ paths

const REPO_ROOT = path.resolve(ROOT);

/** Inside the repository lexically or through a symlinked ancestor (see `pathResolvesInside`). */
export function pathInsideRepository(target: string): boolean {
  return pathResolvesInside(target, REPO_ROOT);
}

function assertOutsideRepository(target: string, label: string): string {
  const resolved = path.resolve(target);
  if (pathInsideRepository(resolved)) {
    throw new Error(`${label} must be outside the repository so no synthetic run file is ever committed (${resolved})`);
  }
  return resolved;
}

function isEmptyDirectory(dir: string): boolean {
  return fs.readdirSync(dir).length === 0;
}

/** Build the synthetic workspace once, in an empty folder, and never delete a non-empty one. */
export function prepareSyntheticAuditWorkspace(workDir: string, options: { includeMissingStimulus?: boolean } = {}): string {
  const resolved = assertOutsideRepository(workDir, '--work-dir');
  let stat: fs.Stats | null = null;
  try {
    stat = fs.lstatSync(resolved);
  } catch {
    stat = null;
  }
  if (stat !== null) {
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`--work-dir must be a real directory or not exist yet: ${resolved}`);
    }
    if (!isEmptyDirectory(resolved)) {
      throw new Error(`--work-dir must be empty; refusing to write into an existing run (${resolved})`);
    }
  }
  return createAuditEvalWorkspace(resolved, options);
}

// ------------------------------------------------------------------ spend log

const roundUsd = (value: number): number => Math.round(value * 1_000_000) / 1_000_000;

export type AuditEvalSpendSummary = {
  arm: AuditEvalArm;
  model: string;
  billing: RoleSpec['billing'];
  usd_cap: number;
  /** Every billed call, including failed or invalid ones the harness never counted. */
  cash_spent_usd: number;
  nominal_api_equivalent_usd: number;
  calls: number;
  failed_calls: number;
  completed: boolean;
  error: string | null;
  records: OpenCodeAuditorRunRecord[];
};

export function summarizeAuditEvalSpend(runner: OpenCodeAuditorRunner, error: unknown): AuditEvalSpendSummary {
  return {
    arm: runner.arm,
    model: runner.role.model,
    billing: runner.role.billing,
    usd_cap: runner.usdCap,
    cash_spent_usd: roundUsd(runner.records.reduce((sum, record) => sum + record.cash_usd, 0)),
    nominal_api_equivalent_usd: roundUsd(runner.records.reduce((sum, record) => sum + record.api_equivalent_usd, 0)),
    calls: runner.records.length,
    failed_calls: runner.records.filter((record) => record.error !== undefined).length,
    completed: error === null || error === undefined,
    error: error === null || error === undefined ? null : error instanceof Error ? error.message : String(error),
    records: [...runner.records],
  };
}

export const AUDIT_EVAL_SPEND_FILE = 'audit-eval-spend.json';

/**
 * Run the harness and always persist the spend log beside the report, even
 * when a call fails, times out or returns invalid output and the harness
 * throws: billed cash on a failed call must never be lost. The original
 * error is rethrown; a failed spend write is reported on stderr, never hidden.
 */
export async function runAuditEvalWithSpendLog(options: {
  workspaceDir: string;
  outDir: string;
  runs: number;
  runner: OpenCodeAuditorRunner;
  /** Adds the opt-in missing-stimulus defects; the workspace must be built with the same option. */
  includeMissingStimulus?: boolean;
  onProgress?: (message: string) => void;
}): Promise<{ report: AuditEvalReport; spend: AuditEvalSpendSummary }> {
  let failure: unknown = null;
  try {
    const report = await evaluateAuditorOnPlantedDefects({
      workspaceDir: options.workspaceDir,
      shards: DEFAULT_AUDIT_EVAL_SHARDS,
      defects: loadAuditDefects(options),
      runs: options.runs,
      usdCap: options.runner.usdCap,
      auditorRunner: options.runner,
      outDir: options.outDir,
      ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
    });
    return { report, spend: summarizeAuditEvalSpend(options.runner, null) };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const spend = summarizeAuditEvalSpend(options.runner, failure);
    try {
      const outDir = ensureRealOutputDir(options.outDir);
      writeRegularFile(outDir, AUDIT_EVAL_SPEND_FILE, `${JSON.stringify(spend, null, 2)}\n`);
    } catch (writeError) {
      console.error(
        `[audit-eval] could not write ${AUDIT_EVAL_SPEND_FILE}: ${writeError instanceof Error ? writeError.message : String(writeError)}; spend: ${JSON.stringify(spend)}`,
      );
    }
  }
}

// ------------------------------------------------------------------ CLI

export type AuditEvalCliOptions = {
  arm: AuditEvalArm;
  workDir?: string;
  outDir?: string;
  runs: number;
  dryRun: boolean;
  approvedExternalProvider: boolean;
  /** Present only when asked for: the default set stays the frozen twelve. */
  includeMissingStimulus?: true;
};

export function parseAuditEvalArgs(args: string[]): AuditEvalCliOptions {
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      arm: { type: 'string' },
      'work-dir': { type: 'string' },
      'out-dir': { type: 'string' },
      runs: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      'include-missing-stimulus': { type: 'boolean', default: false },
      'approved-external-provider': { type: 'boolean', default: false },
    },
  });
  const arm = values.arm ?? 'primary';
  if (arm !== 'primary' && arm !== 'exploratory-paid') {
    throw new Error('--arm must be primary or exploratory-paid');
  }
  if (values.runs !== undefined && !/^[1-9][0-9]*$/.test(values.runs)) {
    throw new Error('--runs must be a positive integer');
  }
  return {
    arm,
    workDir: values['work-dir'],
    outDir: values['out-dir'],
    runs: values.runs === undefined ? DEFAULT_AUDIT_EVAL_RUNS : Number(values.runs),
    dryRun: values['dry-run'] === true,
    approvedExternalProvider: values['approved-external-provider'] === true,
    ...(values['include-missing-stimulus'] === true ? { includeMissingStimulus: true as const } : {}),
  };
}

async function main(): Promise<void> {
  const cli = parseAuditEvalArgs(process.argv.slice(2));
  const manifest = loadRolesManifest();
  const baseRole = manifest.roles['auditor'];
  const role = cli.arm === 'exploratory-paid' ? exploratoryPaidRole(baseRole) : baseRole;
  const usdCap = cli.arm === 'exploratory-paid' ? DEFAULT_EXPLORATORY_PAID_AUDIT_USD_CAP : DEFAULT_AUDIT_EVAL_USD_CAP;
  if (cli.dryRun) {
    console.log(
      JSON.stringify(
        {
          dry_run: true,
          arm: cli.arm,
          model: role.model,
          family: role.model_family,
          billing: role.billing,
          usd_cap: usdCap,
          shards: DEFAULT_AUDIT_EVAL_SHARDS,
          runs: cli.runs,
          planted_defects: loadAuditDefects(cli).length,
          planned_calls: DEFAULT_AUDIT_EVAL_SHARDS.length * cli.runs,
          note: 'no model call is made; a live arm waits for --approved-external-provider',
        },
        null,
        2,
      ),
    );
    return;
  }
  if (!cli.workDir || !cli.outDir) {
    throw new Error('usage: run-live.ts --arm primary|exploratory-paid --work-dir <dir> --out-dir <dir> [--runs 3] [--include-missing-stimulus] [--dry-run] [--approved-external-provider]');
  }
  const outDir = assertOutsideRepository(cli.outDir, '--out-dir');
  if (!cli.approvedExternalProvider) {
    throw new Error('refusing a live auditor evaluation without --approved-external-provider (owner approval #178/#179)');
  }
  const workspaceDir = prepareSyntheticAuditWorkspace(cli.workDir, cli);
  const runner = createOpenCodeAuditorRunner({ arm: cli.arm, manifest, usdCap });
  const { report, spend } = await runAuditEvalWithSpendLog({
    workspaceDir,
    outDir,
    runs: cli.runs,
    runner,
    ...(cli.includeMissingStimulus ? { includeMissingStimulus: true } : {}),
    onProgress: (message) => console.error(`[audit-eval] ${message}`),
  });
  const nominalApiEquivalentUsd = spend.nominal_api_equivalent_usd;
  console.log(
    JSON.stringify(
      {
        arm: cli.arm,
        model: role.model,
        billing: role.billing,
        usd_cap: usdCap,
        cash_spent_usd: report.spent_usd,
        nominal_api_equivalent_usd: nominalApiEquivalentUsd,
        completed_runs: report.completed_runs,
        requested_runs: report.requested_runs,
        meets_min_runs: report.meets_min_runs,
        paused_budget: report.paused_budget,
        over_cap: report.over_cap,
        recall: report.recall,
        precision: report.precision,
        test_retest: report.test_retest,
        out: path.join(outDir, 'audit-eval.json'),
        spend_log: path.join(outDir, AUDIT_EVAL_SPEND_FILE),
      },
      null,
      2,
    ),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
