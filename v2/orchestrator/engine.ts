// Deterministic v2 orchestration engine:
// - Area-sharded map-reduce with configurable `--concurrency N`
// - Hard mechanical gates with bounded retries (max_retries per role)
// - Atomic checkpoint/resume on subscription rate limits or external T3 jobs
// - Zero-cost skipping of conditional roles when nothing triggers them
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  loadRolesManifest,
  mergeProfileModels,
  priceForModel,
  validateRolesManifest,
  type BudgetOverride,
  type EffectiveBudget,
  type ModelPrice,
  type ProviderId,
  type ResolvedProviderConfig,
  type RoleSpec,
  type RolesManifest,
  resolveRoleReads,
  resolveShardReadScope,
} from '../roles.ts';
import { EMPTY_USAGE, isMissingAnswer, isZeroTurnTimeout, resolveAdapter, type AdapterRegistry, type AdapterResult, type JobRequest } from '../adapters/index.ts';
import {
  buildWatcherPrompt,
  buildStrategistPrompt,
  buildAnalystPrompt,
  buildTestabilityPrompt,
  buildAutomationPrompt,
  buildTriagePrompt,
  buildAuditorPrompt,
  buildRepairProposalPrompt,
  buildAuditReworkPrompt,
} from '../prompts.ts';
import { decideItem, getApprovedStrategy, loadInbox, supersedeStaleFindings, upsertDecision } from '../inbox.ts';
import type {
  AreaCasesOutput,
  AuditOutput,
  AutomationAreaOutput,
  StrategyGroup,
  StrategyOutput,
  TestabilityOutput,
  TestCase,
  TriageOutput,
  RepairProposal,
  RepairProposalsOutput,
} from '../schemas.ts';
import {
  validateAreaCasesOutput,
  validateAuditOutput,
  validateAutomationAreaOutput,
  validateAutomationManifest,
  validateRepairProposalsOutput,
  validateStrategyOutput,
  validateTestabilityOutput,
  validateTriageOutput,
} from '../schemas.ts';
import { loadWorkspaceMeta, type StatementEntry, type WorkspaceMeta } from './workspace.ts';
import { loadRunState, saveRunState, spendingJobs, type JobRecord, type RunState } from './state.ts';
import {
  checkAreaCasesGate,
  checkAuditGate,
  checkAutomationAreaGate,
  checkStrategyGate,
  checkTestabilityGate,
  checkTriageGate,
  checkWatchGate,
  collectMissingTestIds,
  runVerifyGate,
  type GateResult,
  type MissingTestIdRef,
  type TrackerTicket,
  type TriageGateOptions,
} from './gates.ts';
import {
  areaOfCase,
  buildRepairPackets,
  caseDesignText,
  evaluateRepairProposal,
  findCaseSpec,
  ROUTE_FINDING,
  type KillGuardRunner,
  type RepairTrialRunner,
} from './repair.ts';
import {
  buildEvidencePackets,
  executeIsolatedWebCase,
  executeLiveWebSuite,
  rerunFailingCases,
  usesBenchRunner,
  type CaseRerunExecutor,
  type EvidencePacket,
  type RerunAttempt,
  type RunRecord,
  type SuiteExecutionResult,
  type SuiteExecutor,
  type SuiteSelectionContext,
} from './runner.ts';
import { runStimulusDeletionCheck } from './stimulus-deletion.ts';
import {
  assertFinalAuditIsolation,
  AUDIT_REWORK_DIR,
  recoverPendingRework,
  removeStaleSiblings,
  resolveAuditReworkConfig,
  reworkAuditJobId,
  reworkAuditPath,
  reworkCycle,
  reworkWriterJobId,
  reworkWriterPath,
  runAuditReworkStage,
  type AuditReworkOptions,
} from './audit-rework.ts';
import {
  selectSuiteCases,
  validateSuiteSelectionInput,
  type SuiteMode,
  type SuiteSelectionResult,
} from './suite-selection.ts';
import {
  resolveWorkspaceTestDataPlan,
  validateResetPolicy,
  validateWorkspaceTestDataConfig,
  type ResetPolicy,
  type WorkspaceTestDataPlan,
} from './test-data.ts';
import { parseSpecHeader } from '../../runner/src/webflows.ts';
import { archiveAttempt, snapshotPreAudit } from './archive.ts';
import { appendRegularFile, readJsonFile, readOptionalRegularFileBytes, readRegularFile, removeLinkIfPresent, removeRegularFileIfPresent, resolveRegularFile, unlinkRegularFile, walkRegularFiles, writeRegularFile, writeRegularFileAtomic } from './safe-fs.ts';
import {
  diffSourceHashes,
  resolveStageRange,
  snapshotSourceHashes,
  stageIndex,
  type RunStage,
  type StageRange,
  type StaleInputReport,
} from './stages.ts';
import { inspectUnverifiedCases, misnamedDrafts, unverifiedEntries } from './stage5/unverified.ts';
import type { AtlasCapture } from './stage5/atlas.ts';
import { ariaSnapshotCapture } from './stage5/atlas-capture.ts';
import { createPacketStage, NOT_REACHED_FILE, PacketPlanError, stage5Notes, writeNotReached, type PacketRunOptions } from './stage5/driver.ts';
import { resolveAutomationConfig } from './stage5/limits.ts';
import { CaseExceedsContextBudgetError } from './stage5/plan.ts';
import { recordableTargets, recordDiagnosticRun } from './stage5/diagnostic-recorder.ts';
import { instanceAddressProblems, type DiagnosticRunner, type EphemeralTargetProvider, type PacketSpecRunner } from './stage5/verify.ts';
import { collectCaseItems, hasStepBeforeTestId, writeConsolidatedMapping } from './mapping.ts';
import { buildWatchPacketViaMcp, writeWatchPacket } from './watch-mcp.ts';
import { runnerCommand, acquireNodeModules, releaseNodeModules } from '../broker/tools.ts';
import { collectProjectPageTexts } from '../broker/aria.ts';
import { controlDirFor } from './workspace.ts';
import { InfraError, type InfraErrorRecord } from './infra-error.ts';
import {
  checkBundleDrift,
  preflightError,
  runPreflight,
  skippedPreflight,
  type PreflightResult,
  type PreflightRunner,
} from './preflight.ts';
import { writePrdAnalysis } from '../prd-analysis.ts';
import { writeRunReport } from '../report.ts';
import {
  loadBuiltinTokenMartProfile,
  loadEffectiveProfile,
  validateTargetProfile,
  type TargetProfile,
} from '../profile.ts';
import { resolveActorEnv } from './actor-env.ts';
import { assertTargetEgress, planTargetEgress } from './target-egress.ts';
import {
  renderWorkspaceSkillGuide,
  skillVersionHash,
  WORKSPACE_SKILL_GUIDE_PATH,
} from '../skills/test-case-design/render.ts';
import { renderDesignCoverageMarkdown } from './design-obligations.ts';
import { locatorPolicy } from './locator-policy.ts';
import { collectTestabilityDebt, settleByExecution, TESTABILITY_DEBT_FILE } from './testability-debt.ts';
import {
  dropTriageRollUp,
  MAX_TRIAGE_SHARD_CASES,
  planTriageShards,
  retireTriageShards,
  runTriageShardStage,
  singleTriageRole,
  triageGateContext,
  triageModeFor,
  type NotReachedEntry,
  type TriageShardJob,
} from './triage-shards.ts';
import { analystSourceNotes, strategistSourceNotes } from './source-freshness.ts';
import { activeAnswerHashes, assertOwnerAnswerInventory, changedOwnerAnswers, ownerAnswerHashes } from '../owner-answers.ts';
import {
  draftRepeatsQueuedQuestion,
  loadOnboardingQuestionsFailClosed,
  syncOnboardingQuestions,
  tracksOnboardingQuestions,
} from '../onboarding-questions.ts';

export type PageTextRouteFetcher = (
  workspaceDir: string,
  route: string,
  mode: '--signed-in' | '--order' | null,
) => Promise<string>;
export type PageTextCollector = (workspaceDir: string, missing: MissingTestIdRef[]) => Promise<Record<string, string>>;

export type EngineOptions = {
  workspaceDir: string;
  adapters: AdapterRegistry;
  manifest?: RolesManifest;
  /** Target profile; defaults to the effective profile in controlDir, then the built-in profile. */
  profile?: TargetProfile;
  budgetOverride?: BudgetOverride;
  concurrency?: number;
  autoAcceptStrategy?: boolean;
  allowFallback?: boolean;
  suiteExecutor?: SuiteExecutor;
  caseRerunExecutor?: CaseRerunExecutor;
  /**
   * Runs a spec copy without its stimulus (stimulus-deletion.ts) when the profile
   * enforces test design. Default: an isolated broker run of the case; off when a
   * suiteExecutor is injected (that run has no live target). With an
   * `ephemeralTargetProvider` its third argument names the instance to run on.
   */
  stimulusDeletionRunner?: CaseRerunExecutor;
  /**
   * The bounded audit rework before the final audit (audit-rework.ts). Wins over
   * the profile's `audit_rework`; without either it follows `test_design.enforce`.
   */
  auditRework?: AuditReworkOptions;
  /**
   * Runs a reworked case against the clean application. Default: an isolated
   * broker run of the case. A run with an injected suiteExecutor has no live
   * target: rework is then off by default, and asking for it needs this runner.
   */
  auditReworkRunner?: CaseRerunExecutor;
  maxReruns?: number;
  /**
   * Starts a fresh instance of the application for the checks of Stage 5 in
   * packets (`automation.mode: packets`). With it an accepted spec passed on an
   * instance nobody had used and is `verified`; without it the spec passed twice
   * on the shared target and is `verified-shared`. The engine knows no
   * application, so only a bench, a test or a customer can pass one.
   */
  ephemeralTargetProvider?: EphemeralTargetProvider;
  /**
   * Runs the specs of one case for the checks of Stage 5 in packets. Default: an
   * isolated broker run. A run with an injected suiteExecutor has no live
   * target, so there packets need this runner or an `ephemeralTargetProvider`.
   */
  packetSpecRunner?: PacketSpecRunner;
  /**
   * Runs a failing draft of Stage 5 in packets once more and says what it and the
   * application said to each other. It only informs a draft fix and never accepts a
   * draft. Default: an isolated broker run through a recording proxy on this machine;
   * none when a packetSpecRunner or a suiteExecutor is injected.
   */
  packetDiagnosticRunner?: DiagnosticRunner;
  /** How long a draft fix of Stage 5 in packets waits before it asks a model again that timed out before its first turn, in ms. Default: 5,000. */
  zeroTurnBackoffMs?: number;
  /** Opens the pages for the atlas of Stage 5 in packets. Default: `aria_snapshot`; none when a suiteExecutor is injected. */
  atlasCapture?: AtlasCapture;
  pageTextCollector?: PageTextCollector;
  requireSchemaV2?: boolean;
  /** Trial run of a patched spec copy (D3 step 5); default: an isolated broker run of the case. */
  repairTrialRunner?: RepairTrialRunner;
  /** Kill-guard for a patched copy (D3 check 4); default: the Day 8 kill matrix for that case and bug. */
  repairKillGuard?: KillGuardRunner;
  /** Hard cap on one repair packet's UTF-8 size; default `DEFAULT_REPAIR_PACKET_MAX_BYTES`. */
  maxRepairPacketBytes?: number;
  /** With more failing cases than this Stage 7 runs in shards, each of at most as many; default `MAX_TRIAGE_SHARD_CASES`. */
  maxTriageShardCases?: number;
  /**
   * The scenario's live bug flags, hashed into the Stage 6 checkpoint. Default:
   * the backend's /flags for live runs; nothing when a suiteExecutor is injected.
   */
  flagsProvider?: () => unknown | Promise<unknown>;
  /** Explicit application build identifier (e.g. from CLI `--app-build` or `QA_APP_BUILD`). */
  appBuild?: string;
  /** CLI `--allow-remote-target`: required before a non-loopback https target may run. */
  allowRemoteTarget?: boolean;
  /** Programmatic application build inputs (deployment/version probes), hashed into the Stage 6 checkpoint. */
  appBuildProvider?: () => unknown | Promise<unknown>;
  /**
   * Target pre-flight, run before any model turn when the stage range touches
   * the target. Default: the live `runPreflight`; off when a suiteExecutor is
   * injected (that run has no live target).
   */
  preflight?: PreflightRunner | false;
  /** Start stage or role alias for a stage-limited run (`--from`). */
  fromStage?: string;
  /** Last stage or role alias for a stage-limited run (`--to`). */
  toStage?: string;
  /** Run only one stage or role alias (`--only`). */
  onlyStage?: string;
  /** Named loop preset (`--loop authoring|execution`). */
  loop?: 'authoring' | 'execution';
  /** Suite selection mode (`--suite regression|smoke|merge|nightly|release`); default `regression`. */
  suite?: SuiteMode;
  /** Merge-only flow selectors (`--flow`). */
  flows?: string[];
  /** Merge-only ticket selectors (`--ticket`); a PR ref's ticket keys are extracted too. */
  tickets?: string[];
  /** Merge-only pull request branch/title reference (`--pr-ref`). */
  prRef?: string;
  /**
   * Called once with this run's suite selection when the pipeline reaches
   * Stage 6 (run or reused). The CLI prints the selection and its warnings
   * from here, never from a stored summary an earlier execution wrote.
   */
  onSuiteSelection?: (selection: SuiteSelectionResult) => void;
  /** Test data reset policy (`--reset-policy per-spec|flow-aware`); default `per-spec`. */
  resetPolicy?: ResetPolicy;
  /**
   * Called once with this run's test data reset plan when the pipeline reaches
   * Stage 6 (run or reused). The CLI prints the effective policy from here.
   */
  onResetPlan?: (plan: WorkspaceTestDataPlan) => void;
};

export type EngineOutcome = {
  status: 'completed' | 'awaiting_decision' | 'paused_rate_limit' | 'paused_budget' | 'pending_external' | 'failed';
  stage: RunState['stage'];
  message: string;
  state: RunState;
  pendingExternalJobs?: string[];
  stageRange?: StageRange;
  staleInputs?: StaleInputReport[];
};

/**
 * Bounded async worker pool. A pause or an error starts no further item, and an
 * error leaves the pool only after the items that already run: they write to the
 * state of the run, which its caller must not see change afterwards.
 */
export async function runPool<T, R>(items: T[], concurrency: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const limit = Math.max(1, Math.floor(concurrency));
  const results: R[] = new Array(items.length);
  const settled = new Set<number>();
  const errors: unknown[] = [];
  let cursor = 0;
  let stopped = false;
  async function next(): Promise<void> {
    while (true) {
      if (stopped) return;
      const idx = cursor++;
      if (idx >= items.length) return;
      let result: R;
      try {
        result = await worker(items[idx]);
      } catch (error) {
        stopped = true;
        errors.push(error);
        return;
      }
      results[idx] = result;
      settled.add(idx);
      const resultRecord = result && typeof result === 'object' ? (result as { kind?: unknown; outcome?: { kind?: unknown } }) : {};
      const resultKind = resultRecord.kind ?? resultRecord.outcome?.kind;
      if (resultKind === 'paused_budget' || resultKind === 'paused_rate_limit') {
        stopped = true;
        return;
      }
    }
  }
  const runners = Array.from({ length: Math.min(limit, items.length) }, () => next());
  await Promise.all(runners);
  if (errors.length > 0) throw errors[0];
  return results.filter((_result, index) => settled.has(index));
}

function readJson<T>(absPath: string): T {
  return JSON.parse(fs.readFileSync(absPath, 'utf8')) as T;
}

function readJsonOpt<T>(absPath: string): T | null {
  if (!fs.existsSync(absPath)) return null;
  return JSON.parse(fs.readFileSync(absPath, 'utf8')) as T;
}

/**
 * What a stage-limited run requires of one job in a skipped upstream stage.
 * Only the jobs the current inputs need are checked: a record left by an
 * area or shard the strategy no longer has never blocks a run.
 */
type SkippedJobCheck = {
  stage: RunStage;
  jobId: string;
  /** The job never had to run (the conditional watcher): an absent record is fine. */
  optional?: boolean;
  /** The current inputs may skip the job; a skipped record is current while its recorded sources are. */
  allowSkipped?: boolean;
  /** An execution-bound job must have run for this execution. */
  executionId?: string;
  /** The job's input hash (or lazy supplier) for the current context files and prompt; covers prompt-borne inputs. */
  inputHash?: string | (() => string);
  /** What the prompt carries, named in the report when only the input hash differs. */
  promptInputs?: string;
  /** Output path reported when the job has no record. */
  outputPath?: string;
  /** Require recorded sourceHashes even when the job status is 'skipped' (e.g. watcher). */
  requireSourceHashesOnSkip?: boolean;
  /** Verify `outputPath` SHA-256 against `job.outputHash` (default true; disable only when a trusted control-dir copy verifies it). */
  verifyOutputHash?: boolean;
};

function fileSha256(workspaceDir: string, relative: string): string | null {
  try {
    const bytes = readOptionalRegularFileBytes(workspaceDir, relative);
    if (bytes === null) return null;
    return crypto.createHash('sha256').update(bytes).digest('hex');
  } catch {
    return null;
  }
}

function invalidateVerifyStamp(controlDir: string, state: RunState): void {
  fs.rmSync(path.join(controlDir, 'verify-stamp.json'), { force: true });
  state.verifyStampPath = undefined;
}

function checkSkippedJob(workspaceDir: string, state: RunState, check: SkippedJobCheck): StaleInputReport | null {
  const job = state.jobs[check.jobId];
  const report = (reason: string, changedSources: string[] = []): StaleInputReport => ({
    stage: check.stage,
    jobId: check.jobId,
    outputPath: job?.outputPath ?? check.outputPath ?? '',
    reason,
    changedSources,
  });
  if (!job) return check.optional ? null : report(`${check.jobId} has no completed run in this workspace`);
  if (job.status === 'skipped') {
    if (!check.allowSkipped) return report(`${check.jobId} was skipped, but the current inputs need it`);
    if (check.requireSourceHashesOnSkip && (!job.sourceHashes || !job.sourceContextFiles)) {
      return report(`no recorded source hashes for skipped ${check.jobId}; cannot verify its inputs are unchanged`);
    }
    if (job.sourceHashes && job.sourceContextFiles) {
      const changed = diffSourceHashes(workspaceDir, job.sourceContextFiles, job.sourceHashes);
      if (changed.length > 0) return report(`upstream sources changed after ${check.jobId} was skipped: ${changed.join(', ')}`, changed);
    }
    return null;
  }
  if (job.status !== 'done') return report(`${check.jobId} did not complete (status ${job.status})`);
  if (!resolveRegularFile(workspaceDir, job.outputPath)) {
    return report(`upstream output is missing or not a regular file: ${job.outputPath}`);
  }
  if (check.verifyOutputHash !== false) {
    if (!job.outputHash) {
      return report(`no recorded output hash for ${check.jobId}; cannot verify ${job.outputPath} is unchanged`);
    }
    const currentOutHash = fileSha256(workspaceDir, job.outputPath);
    if (currentOutHash === null || currentOutHash !== job.outputHash) {
      return report(`upstream output was modified after ${check.jobId} ran: ${job.outputPath}`, [job.outputPath]);
    }
  }
  if (!job.sourceHashes || !job.sourceContextFiles) {
    return report(`no recorded source hashes for ${check.jobId}; cannot verify its inputs are unchanged`);
  }
  const changed = diffSourceHashes(workspaceDir, job.sourceContextFiles, job.sourceHashes);
  if (changed.length > 0) return report(`upstream sources changed after ${check.jobId} ran: ${changed.join(', ')}`, changed);
  if (check.executionId !== undefined && job.executionId !== check.executionId) {
    return report(
      `${check.jobId} ran for execution ${job.executionId ?? '(none)'}, not the current execution ${check.executionId}`,
      ['execution'],
    );
  }
  if (check.inputHash !== undefined) {
    const expectedHash = typeof check.inputHash === 'function' ? check.inputHash() : check.inputHash;
    if (job.inputHash !== expectedHash) {
      const label = check.promptInputs ?? 'prompt-inputs';
      return report(`${check.jobId} inputs changed after it ran (${label})`, [label]);
    }
  }
  return null;
}

type ArtifactLoad<T> =
  | { state: 'absent' }
  | { state: 'ok'; value: T }
  | { state: 'error'; error: string };

type ArtifactValidator = (value: unknown) => { ok: boolean; errors: string[] };

function workspacePathKind(root: string, relative: string): 'file' | 'dir' | 'missing' | 'refused' {
  const segments = relative.replaceAll('\\', '/').split('/').filter(Boolean);
  if (segments.length === 0 || relative.startsWith('/') || segments.includes('..')) return 'refused';
  let current = path.resolve(root);
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'refused';
    }
    if (stat.isSymbolicLink()) return 'refused';
    const last = index === segments.length - 1;
    if (!last && !stat.isDirectory()) return 'refused';
    if (last) return stat.isFile() ? 'file' : stat.isDirectory() ? 'dir' : 'refused';
  }
  return 'missing';
}

function readOptionalArtifact<T>(
  workspaceDir: string,
  relative: string,
  validate: ArtifactValidator,
  label: string,
): ArtifactLoad<T> {
  const kind = workspacePathKind(workspaceDir, relative);
  if (kind === 'missing') return { state: 'absent' };
  if (kind !== 'file' || !resolveRegularFile(workspaceDir, relative)) {
    return { state: 'error', error: `${label}: ${relative} is not a regular workspace file (symlink or special file refused)` };
  }
  const parsed = readJsonFile<unknown>(workspaceDir, relative);
  if (parsed === null) return { state: 'error', error: `${label}: ${relative} is corrupt or not readable JSON` };
  const check = validate(parsed);
  if (!check.ok) return { state: 'error', error: `${label}: ${relative} failed validation (${check.errors.join('; ')})` };
  return { state: 'ok', value: parsed as T };
}

function readRequiredArtifact<T>(
  workspaceDir: string,
  relative: string,
  validate: ArtifactValidator,
  label: string,
): { ok: true; value: T } | { ok: false; error: string } {
  const loaded = readOptionalArtifact<T>(workspaceDir, relative, validate, label);
  if (loaded.state === 'ok') return { ok: true, value: loaded.value };
  if (loaded.state === 'absent') return { ok: false, error: `${label}: ${relative} is missing` };
  return { ok: false, error: loaded.error };
}

function declaredContextFiles(
  workspaceDir: string,
  role: RoleSpec,
  ctx: { area?: string; date?: string; scope?: 'area' | 'triage' } = {},
): string[] {
  const reads = resolveRoleReads(role, ctx);
  if (role.id !== 'auditor' || !ctx.area || ctx.area === 'triage') return reads;
  const scope = resolveShardReadScope(workspaceDir, role, ctx);
  const mapped = [...scope.mappedSpecs, ...scope.mappedHelpers];
  return reads.flatMap((read) => (read === 'e2e/web/<specs-from-area-mapping>' ? mapped : [read]));
}

/** A role view that can read the pinned test design guide only when the profile enforces it. */
function withDesignGuideRead(role: RoleSpec, enforceDesign: boolean): RoleSpec {
  if (!enforceDesign || !Array.isArray(role.reads)) return role;
  if (role.reads.includes(WORKSPACE_SKILL_GUIDE_PATH)) return role;
  return { ...role, reads: [...role.reads, WORKSPACE_SKILL_GUIDE_PATH] };
}

const routeMode = (route: string): '--signed-in' | '--order' | null =>
  /^\/(?:cart|checkout)(?:\/|$)/.test(route) ? '--signed-in' : /^\/order(?:\/|$)/.test(route) ? '--order' : null;

const defaultRouteFetcher: PageTextRouteFetcher = async (dir, route, mode) => {
  const args = ['runner/src/cli.ts', 'page-text'];
  if (mode === '--order') args.push('--order');
  else {
    args.push(route);
    if (mode === '--signed-in') args.push('--signed-in');
  }
  const controlDir = controlDirFor(dir);
  let r: Awaited<ReturnType<typeof runnerCommand>>;
  try {
    // Jailed like every spec run; with no usable jail backend runnerCommand
    // refuses instead of running unjailed, and the judge gets no page text.
    r = await runnerCommand(dir, args, {}, {
      controlDir: fs.existsSync(path.join(controlDir, 'meta.json')) ? controlDir : undefined,
      timeoutMs: 60_000,
    });
  } catch (error) {
    return `page-text unavailable: ${(error as Error).message.slice(0, 200)}`;
  }
  return r.status === 0 ? r.stdout.trim() : `page-text unavailable: ${(r.stderr || r.stdout).trim().slice(0, 200)}`;
};

export async function defaultPageTextCollector(
  workspaceDir: string,
  missing: MissingTestIdRef[],
  fetchRoute: PageTextRouteFetcher = defaultRouteFetcher,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const uniqueRoutes = [...new Set(missing.flatMap((m) => m.routes ?? []))].sort();
  const modulesLease =
    fetchRoute === defaultRouteFetcher && uniqueRoutes.length > 0 ? acquireNodeModules(workspaceDir) : null;
  try {
    const routeText = new Map<string, string>();
    for (const route of uniqueRoutes) {
      routeText.set(route, await fetchRoute(workspaceDir, route, routeMode(route)));
    }
    for (const m of missing) {
      const routes = [...new Set(m.routes ?? [])];
      out[m.test_id] = routes.length
        ? routes.map((route) => `== route ${route}\n${routeText.get(route) ?? ''}`).join('\n\n')
        : 'no route known';
    }
  } finally {
    if (modulesLease) releaseNodeModules(modulesLease);
  }
  return out;
}

type JobRunOutcome =
  | { kind: 'done'; value: unknown; reused?: boolean }
  | { kind: 'paused_rate_limit'; reason: string }
  | { kind: 'paused_budget'; reason: string }
  | { kind: 'pending_external'; requestPath: string }
  | { kind: 'failed'; reason: string };

type YieldableJobOutcome = JobRunOutcome | { kind: 'retry'; backoffMs: number };

function globalBudgetReason(state: RunState, manifest: RolesManifest, effectiveBudget: EffectiveBudget): string | null {
  // Every job's usage counts, a skipped one's too: a conditional job skipped
  // in this execution may have run (and spent) in an earlier one.
  const apiCappedUsd = spendingJobs(state)
    .filter((job) => manifest.roles[job.role]?.billing === 'api-capped')
    .reduce((total, job) => total + job.usage.costUsd, 0);
  if (apiCappedUsd >= effectiveBudget.run_usd_cap) {
    return `run USD cap reached: $${apiCappedUsd.toFixed(4)} >= $${effectiveBudget.run_usd_cap}`;
  }

  for (const [roleId, roleSpec] of Object.entries(manifest.roles)) {
    if (roleSpec.billing !== 'api-capped') continue;
    const roleUsdCap = effectiveBudget.role_usd_caps[roleId];
    if (roleUsdCap === undefined) continue;
    const roleUsd = spendingJobs(state)
      .filter((job) => job.role === roleId)
      .reduce((total, job) => total + job.usage.costUsd, 0);
    if (roleUsd >= roleUsdCap) {
      return `role ${roleId} USD cap reached: $${roleUsd.toFixed(4)} >= $${roleUsdCap}`;
    }
  }

  for (const [roleId] of Object.entries(manifest.roles)) {
    const roleTokens = spendingJobs(state)
      .filter((job) => job.role === roleId)
      .reduce(
        (total, job) =>
          total +
          job.usage.inputTokens +
          job.usage.outputTokens +
          job.usage.cacheCreationTokens,
        0,
      );
    if (roleTokens >= effectiveBudget.role_token_cap) {
      return `role ${roleId} token cap reached: ${roleTokens} >= ${effectiveBudget.role_token_cap}`;
    }
  }

  return null;
}

/**
 * What one job may still spend before the next budget check: turns left on
 * this job, tokens left on the role, and for an api-capped role the smaller of
 * the role's and the run's remaining USD. A native adapter enforces these
 * inside its turn loop, so a single job cannot overrun a cap that is otherwise
 * checked only between attempts.
 */
function remainingJobBudget(
  state: RunState,
  manifest: RolesManifest,
  effectiveBudget: EffectiveBudget,
  role: RoleSpec,
  jobId: string,
): { turns: number; tokens: number; usd?: number } {
  const roleJobs = spendingJobs(state).filter((job) => job.role === role.id);
  const roleTokens = roleJobs.reduce(
    (total, job) => total + job.usage.inputTokens + job.usage.outputTokens + job.usage.cacheCreationTokens,
    0,
  );
  const turns = state.jobs[jobId]?.usage.turns ?? 0;
  const out = {
    turns: Math.max(0, effectiveBudget.job_turn_cap - turns),
    tokens: Math.max(0, effectiveBudget.role_token_cap - roleTokens),
  };
  if (role.billing !== 'api-capped') return out;
  const runUsd = spendingJobs(state)
    .filter((job) => manifest.roles[job.role]?.billing === 'api-capped')
    .reduce((total, job) => total + job.usage.costUsd, 0);
  let usd = effectiveBudget.run_usd_cap - runUsd;
  const roleUsdCap = effectiveBudget.role_usd_caps[role.id];
  if (roleUsdCap !== undefined) {
    usd = Math.min(usd, roleUsdCap - roleJobs.reduce((total, job) => total + job.usage.costUsd, 0));
  }
  return { ...out, usd: Math.max(0, usd) };
}

function budgetReason(
  state: RunState,
  manifest: RolesManifest,
  effectiveBudget: EffectiveBudget,
  role: RoleSpec,
  jobId: string,
  options: { includeJobTurnCap?: boolean } = {},
): string | null {
  const globalReason = globalBudgetReason(state, manifest, effectiveBudget);
  if (globalReason) return globalReason;

  const roleUsdCap = effectiveBudget.role_usd_caps[role.id];
  if (role.billing === 'api-capped' && roleUsdCap !== undefined) {
    const roleUsd = spendingJobs(state)
      .filter((job) => job.role === role.id)
      .reduce((total, job) => total + job.usage.costUsd, 0);
    if (roleUsd >= roleUsdCap) {
      return `role ${role.id} USD cap reached: $${roleUsd.toFixed(4)} >= $${roleUsdCap}`;
    }
  }

  const roleTokens = spendingJobs(state)
    .filter((job) => job.role === role.id)
    .reduce(
      (total, job) =>
        total +
        job.usage.inputTokens +
        job.usage.outputTokens +
        job.usage.cacheCreationTokens,
      0,
    );
  if (roleTokens >= effectiveBudget.role_token_cap) {
    return `role ${role.id} token cap reached: ${roleTokens} >= ${effectiveBudget.role_token_cap}`;
  }

  const turns = state.jobs[jobId]?.usage.turns ?? 0;
  if (options.includeJobTurnCap !== false && turns >= effectiveBudget.job_turn_cap) {
    return `job ${jobId} turn cap reached: ${turns} >= ${effectiveBudget.job_turn_cap}`;
  }
  return null;
}

const BUDGET_KEYS = new Set(['run_usd_cap', 'role_token_cap', 'job_turn_cap', 'role_usd_caps']);

function validateBudgetOverride(raw: unknown, manifest: RolesManifest, source: string): BudgetOverride {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${source} must be a JSON object`);
  }
  const value = raw as Record<string, unknown>;
  const unknownKeys = Object.keys(value).filter((key) => !BUDGET_KEYS.has(key));
  if (unknownKeys.length > 0) {
    throw new Error(`${source} contains unknown field(s): ${unknownKeys.join(', ')}`);
  }

  const override: BudgetOverride = {};
  const validateNumber = (key: 'run_usd_cap' | 'role_token_cap' | 'job_turn_cap', integer: boolean): void => {
    if (value[key] === undefined) return;
    if (
      typeof value[key] !== 'number' ||
      !Number.isFinite(value[key]) ||
      value[key] <= 0 ||
      (integer && !Number.isInteger(value[key]))
    ) {
      throw new Error(`${source}.${key} must be a positive ${integer ? 'integer' : 'finite number'}`);
    }
    override[key] = value[key];
  };
  validateNumber('run_usd_cap', false);
  validateNumber('role_token_cap', true);
  validateNumber('job_turn_cap', true);

  if (value.role_usd_caps !== undefined) {
    if (
      !value.role_usd_caps ||
      typeof value.role_usd_caps !== 'object' ||
      Array.isArray(value.role_usd_caps)
    ) {
      throw new Error(`${source}.role_usd_caps must be an object`);
    }
    const roleUsdCaps: Record<string, number> = {};
    for (const [roleId, cap] of Object.entries(value.role_usd_caps as Record<string, unknown>)) {
      const role = manifest.roles[roleId];
      if (!role) throw new Error(`${source}.role_usd_caps contains unknown role ${roleId}`);
      if (role.billing !== 'api-capped') {
        throw new Error(`${source}.role_usd_caps.${roleId} is only allowed for api-capped roles`);
      }
      if (typeof cap !== 'number' || !Number.isFinite(cap) || cap <= 0) {
        throw new Error(`${source}.role_usd_caps.${roleId} must be a positive finite number`);
      }
      roleUsdCaps[roleId] = cap;
    }
    override.role_usd_caps = roleUsdCaps;
  }
  return override;
}

function resolveEffectiveBudget(
  manifest: RolesManifest,
  controlDir: string,
  cliOverride?: BudgetOverride,
): EffectiveBudget {
  let fileOverride: BudgetOverride | undefined;
  const budgetPath = path.join(controlDir, 'budget.json');
  if (fs.existsSync(budgetPath)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(budgetPath, 'utf8'));
    } catch (error) {
      throw new Error(`invalid ${budgetPath}: ${(error as Error).message}`);
    }
    fileOverride = validateBudgetOverride(parsed, manifest, budgetPath);
  }
  const validatedCli = cliOverride === undefined ? undefined : validateBudgetOverride(cliOverride, manifest, 'opts.budgetOverride');
  const roleUsdCaps = Object.fromEntries(
    Object.entries(manifest.roles)
      .filter(([, role]) => role.billing === 'api-capped' && role.usd_cap !== undefined)
      .map(([roleId, role]) => [roleId, role.usd_cap as number]),
  );
  Object.assign(roleUsdCaps, fileOverride?.role_usd_caps, validatedCli?.role_usd_caps);
  return {
    run_usd_cap: validatedCli?.run_usd_cap ?? fileOverride?.run_usd_cap ?? manifest.budget.run_usd_cap,
    role_token_cap: validatedCli?.role_token_cap ?? fileOverride?.role_token_cap ?? manifest.budget.role_token_cap,
    job_turn_cap: validatedCli?.job_turn_cap ?? fileOverride?.job_turn_cap ?? manifest.budget.job_turn_cap,
    role_usd_caps: roleUsdCaps,
    source: validatedCli ? 'cli-override' : fileOverride ? 'budget-file' : 'manifest',
  };
}

/**
 * A job is finished only for the inputs it saw (D7): the content of every file
 * it reads plus the SHA-256 of its generated prompt.
 */
function inputHash(
  workspaceDir: string,
  contextFiles: string[],
  prompt: string,
  skillVersion?: string,
  modelIdentity?: { provider: string; model: string },
): string {
  const root = path.resolve(workspaceDir);
  const files: string[] = [];
  const seen = new Set<string>();
  const add = (relative: string): void => {
    const abs = path.resolve(root, relative);
    if (!abs.startsWith(`${root}${path.sep}`) || seen.has(abs)) return;
    seen.add(abs);
    let stat: fs.Stats;
    try { stat = fs.statSync(abs); } catch { files.push(`${relative}:missing`); return; }
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(abs).sort()) add(path.relative(root, path.join(abs, name)));
    } else if (stat.isFile()) {
      files.push(`${path.relative(root, abs).replaceAll(path.sep, '/')}:${crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex')}`);
    }
  };
  for (const file of contextFiles) add(file);
  files.sort();
  const payload = {
    files,
    prompt: crypto.createHash('sha256').update(prompt).digest('hex'),
    ...(skillVersion === undefined ? {} : { skill_version: skillVersion }),
    ...(modelIdentity === undefined ? {} : { provider: modelIdentity.provider, model: modelIdentity.model }),
  };
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/**
 * Every spec and local helper under e2e/web/: what a suite run executes. Also a
 * `node_modules` folder there, since an import finds it before the workspace's
 * own; only the runner's output folder is left out.
 */
export function hashSpecInputs(workspaceDir: string): string {
  const dir = path.join(workspaceDir, 'e2e', 'web');
  const entries: Array<{ name: string; sha: string }> = [];
  const walk = (current: string): void => {
    if (!fs.existsSync(current)) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (current === dir && entry.name === '.mock-state' && entry.isDirectory()) continue;
      const abs = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        entries.push({ name: path.relative(dir, abs).replaceAll(path.sep, '/'), sha: 'symlink' });
      } else if (entry.isDirectory()) walk(abs);
      else if (entry.isFile() && /\.(?:[cm]?[jt]s|[jt]sx|json)$/.test(entry.name)) {
        entries.push({ name: path.relative(dir, abs).replaceAll(path.sep, '/'), sha: crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex') });
      }
    }
  };
  walk(dir);
  return crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

/**
 * Case ids of the specs under the workspace's `e2e/web/` (their `// case:`
 * header), walked like the runner does: `node_modules`, `.mock-state` and
 * symlinks are skipped. A subset suite runs only these ids, because the runner
 * rejects a `--cases` id that no spec carries.
 */
/**
 * The case id of every spec, one entry per spec file (a case id carried by two
 * specs appears twice), in the order the runner walks them: code-unit order of
 * the path, as runner/src/webflows.ts sorts, not locale order.
 */
export function workspaceSpecCaseOrder(workspaceDir: string, opts: { suite?: 'regression' } = {}): string[] {
  const ids: string[] = [];
  let allowedSuiteTags: Set<string> | null = null;
  if (opts.suite === 'regression') {
    const cfg = readJsonFile<{ suites?: Record<string, { tags?: unknown }> }>(workspaceDir, 'e2e/e2e.config.json');
    const tags = cfg?.suites?.regression?.tags;
    if (Array.isArray(tags)) {
      allowedSuiteTags = new Set(tags.filter((t): t is string => typeof t === 'string'));
    }
  }
  const files = walkRegularFiles(workspaceDir, 'e2e/web', (name) => name.endsWith('.spec.ts'))
    .filter((file) => !file.relative.split('/').some((seg) => seg === 'node_modules' || seg === '.mock-state'))
    .sort((a, b) => (a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0));
  for (const file of files) {
    const header = parseSpecHeader(fs.readFileSync(file.abs, 'utf8'));
    if (!header.caseId) continue;
    if (allowedSuiteTags !== null && !header.tags.some((tag) => allowedSuiteTags!.has(tag))) continue;
    ids.push(header.caseId);
  }
  return ids;
}

export function workspaceSpecCaseIds(workspaceDir: string): string[] {
  return [...new Set(workspaceSpecCaseOrder(workspaceDir))].sort();
}

/**
 * The spec sequence the runner executes for a selection: `--cases` runs every
 * spec of each id in the given order; the full suite runs every spec in walk
 * order. This is the engine's prediction for the reset plan it reports and
 * hashes; the runner plans the resets itself over what it actually runs.
 */
export function predictedSpecSequence(specOrder: string[], selectedCaseIds: string[] | null): string[] {
  if (selectedCaseIds === null) return [...specOrder];
  const counts = new Map<string, number>();
  for (const id of specOrder) counts.set(id, (counts.get(id) ?? 0) + 1);
  return selectedCaseIds.flatMap((id) => Array.from({ length: Math.max(1, counts.get(id) ?? 0) }, () => id));
}

/** The scenario's flags: its name, environment modes and the live bug flags. */
export function hashFlagInputs(workspaceDir: string, scenario: string, provided: unknown): string {
  const files = ['inputs/environment.json', 'inputs/scenario-flags.json']
    .filter((rel) => fs.existsSync(path.join(workspaceDir, rel)))
    .map((rel) => ({ rel, sha: crypto.createHash('sha256').update(fs.readFileSync(path.join(workspaceDir, rel))).digest('hex') }));
  return crypto.createHash('sha256').update(JSON.stringify({ scenario, files, provided: provided ?? null })).digest('hex');
}

/** Validate an explicit application build identifier; returns the trimmed value or undefined. */
export function validateAppBuild(raw: string | undefined, source = 'appBuild'): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') throw new Error(`${source} must be a string`);
  const trimmed = raw.trim();
  if (trimmed.length === 0) throw new Error(`${source} must not be empty`);
  // C0 and C1 controls, invisible format / default-ignorable characters (bidi
  // overrides, zero width, variation selectors, Hangul fillers, BOM), line and
  // paragraph separators, lone surrogates, and non-ASCII spaces: any of them
  // would let `status` show a build id that differs from the hashed one.
  if (/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]|[^\S ]/u.test(trimmed)) {
    throw new Error(`${source} must not contain control, invisible formatting, line-separator or non-ASCII space characters`);
  }
  if (trimmed.length > 512) throw new Error(`${source} must be at most 512 characters`);
  return trimmed;
}

/** Canonicalize a JSON-like value: sorted object keys, undefined as null, non-JSON values rejected. */
function canonicalJsonValue(value: unknown, pathLabel: string, ancestors: Set<object>): unknown {
  if (value === undefined || value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'number') {
    if (!Number.isFinite(value as number)) throw new Error(`${pathLabel} must be a finite number`);
    return Object.is(value, -0) ? 0 : value;
  }
  if (type === 'bigint') throw new Error(`${pathLabel} contains a BigInt, which is not JSON-serializable`);
  if (type === 'function') throw new Error(`${pathLabel} contains a function, which is not JSON-serializable`);
  if (type === 'symbol') throw new Error(`${pathLabel} contains a symbol, which is not JSON-serializable`);
  if (type !== 'object') throw new Error(`${pathLabel} is not JSON-serializable`);
  const object = value as object;
  if (ancestors.has(object)) throw new Error(`${pathLabel} contains a circular reference`);
  ancestors.add(object);
  try {
    if (Array.isArray(object)) {
      return Array.from(object, (item, index) => canonicalJsonValue(item, `${pathLabel}[${index}]`, ancestors));
    }
    const proto = Object.getPrototypeOf(object);
    if (proto !== Object.prototype && proto !== null) {
      throw new Error(`${pathLabel} contains a non-plain object, which is not JSON-serializable`);
    }
    const record = object as Record<string, unknown>;
    // A null prototype keeps an own `__proto__` key (e.g. from JSON.parse) as
    // data; on a plain `{}` the assignment would hit the prototype setter and
    // drop the value from the hash.
    const sorted: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(record).sort()) {
      sorted[key] = canonicalJsonValue(record[key], `${pathLabel}.${key}`, ancestors);
    }
    return sorted;
  } finally {
    ancestors.delete(object);
  }
}

/**
 * Hash the application build identity for the Stage 6 checkpoint: the explicit
 * build identifier, the optional `inputs/app-build.json` file, and
 * canonicalized provider inputs. The file is absent only when a path segment
 * does not exist; a symlink in any segment, a non-regular file, an unreadable
 * file or content that is not valid UTF-8 JSON fails closed. Its raw bytes are
 * hashed, so any change to the file reruns Stage 6.
 */
export const MAX_APP_BUILD_FILE_BYTES = 256 * 1024;

export function hashAppBuildInputs(workspaceDir: string, appBuild?: string, provided?: unknown): string {
  const normalizedAppBuild = validateAppBuild(appBuild) ?? null;
  const rel = 'inputs/app-build.json';
  let bytes: Buffer | null;
  try {
    bytes = readOptionalRegularFileBytes(workspaceDir, rel, { maxBytes: MAX_APP_BUILD_FILE_BYTES });
  } catch (error) {
    throw new Error(`invalid app build input ${(error as Error).message}`);
  }
  let fileSha: string | null = null;
  if (bytes !== null) {
    try {
      JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
    } catch (error) {
      throw new Error(`invalid app build input ${rel}: not valid UTF-8 JSON (${(error as Error).message})`);
    }
    fileSha = crypto.createHash('sha256').update(bytes).digest('hex');
  }
  const canonicalProvided = canonicalJsonValue(provided, 'appBuildProvider value', new Set());
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({
      appBuild: normalizedAppBuild,
      file: fileSha ? { rel, sha: fileSha } : null,
      provided: canonicalProvided,
    }))
    .digest('hex');
}

const defaultLiveFlagsProvider = async (): Promise<unknown> => {
  const apiUrl = process.env.API_URL ?? ['http:', '', `127.0.0.1:${process.env.BE_PORT ?? '4010'}`].join('/');
  try {
    const response = await fetch(`${apiUrl}/flags`, { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return { unavailable: `HTTP ${response.status}` };
    const body = await response.json() as { flags?: unknown };
    return body.flags ?? null;
  } catch (error) {
    return { unavailable: (error as Error).name };
  }
};

function writeJsonFile(absPath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, JSON.stringify(value, null, 2) + '\n');
}

function sha256Json(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/**
 * Mark a conditional job skipped for this execution. Usage and attempts from
 * an earlier run of the same job stay on the record: that spend happened and
 * still counts toward the caps and the cost report.
 */
function markJobSkipped(
  state: RunState,
  job: { jobId: string; role: string; provider: ProviderId; model: string; outputPath: string; area?: string; skipReason?: string },
): void {
  const existing = state.jobs[job.jobId];
  state.jobs[job.jobId] = {
    jobId: job.jobId,
    role: job.role,
    ...(job.area ? { area: job.area } : {}),
    status: 'skipped',
    ...(job.skipReason ? { skipReason: job.skipReason } : {}),
    attempts: existing?.attempts ?? 0,
    provider: existing?.provider ?? job.provider,
    model: existing?.model ?? job.model,
    outputPath: job.outputPath,
    usage: existing?.usage ?? EMPTY_USAGE('api-equivalent'),
    gateErrors: [],
    finishedAt: new Date().toISOString(),
    inputHash: existing?.inputHash,
    executionId: existing?.executionId,
    reopenCount: existing?.reopenCount,
    lastReopenReason: existing?.lastReopenReason,
    priorRetries: existing?.priorRetries,
    warningRoundUsed: existing?.warningRoundUsed,
    warningAttempts: existing?.warningAttempts,
    gateWarnings: [],
  };
}

/** Checkpoint hit: a job completed cleanly for exactly these inputs, and for this execution where it depends on one. */
function isCheckpointHit(
  workspaceDir: string,
  existing: JobRecord | undefined,
  now: { outputPath: string; inputHash: string; executionId?: string; shardExecutionKey?: string },
): boolean {
  return existing !== undefined &&
    existing.status === 'done' &&
    fs.existsSync(path.join(workspaceDir, now.outputPath)) &&
    existing.inputHash === now.inputHash &&
    (now.executionId === undefined || existing.executionId === now.executionId) &&
    (now.shardExecutionKey === undefined || existing.shardExecutionKey === now.shardExecutionKey);
}

/** Time for a stalled provider to recover before the one more call. */
const ZERO_TURN_BACKOFF_MS = 5_000;

async function runJobWithGate<Y extends boolean = false>(params: {
  jobId: string;
  role: RoleSpec;
  area?: string;
  outputPath: string;
  contextFiles: string[];
  buildPrompt: (priorErrors: string[]) => string;
  gate: (value: unknown, res: AdapterResult, opts: { routeWarnings: boolean }) => GateResult | Promise<GateResult>;
  /** The gate can send warnings back to the writer once (warning-routing.ts). */
  routesWarnings?: boolean;
  meta: WorkspaceMeta;
  state: RunState;
  adapters: AdapterRegistry;
  allowFallback: boolean;
  defaultTimeoutSeconds: number;
  manifest: RolesManifest;
  providers: Record<string, ResolvedProviderConfig>;
  prices: Record<string, ModelPrice>;
  effectiveBudget: EffectiveBudget;
  executionId?: string;
  /** Instead of `executionId`, for a job that depends only on the executions of its own cases (a Stage 7 shard). */
  shardExecutionKey?: string;
  /** Deterministic gate inputs pinned for the role's `validate_output` broker tool. */
  gateContext?: Record<string, unknown>;
  /** Extra pinned input hash component (e.g. the test design skill version). */
  inputHashExtra?: string;
  /** CLI `--allow-remote-target` forwarded to broker runner jobs. */
  allowRemoteTarget?: boolean;
  /** What the input hash covers instead of the prompt, for a prompt that also carries text of a run (Stage 5 in packets). */
  hashPrompt?: string;
  /** The only specs the job may write, each with its case (Stage 5 in packets). Default: the whole of `e2e/web/` and the cases of the area. */
  specCases?: Readonly<Record<string, TestCase>>;
  /** A cap that several jobs share, on top of the caps of the job, the role and the run. */
  areaBudget?: () => { turnsLeft: number; reason: string | null };
  /** Ask once more when the answer is empty or no JSON, or when the model timed out before its first turn, on top of `max_retries`. Every other failure ends the attempt as always. */
  retriesEmptyAnswer?: boolean;
  /** Hears of every attempt that timed out before the first turn of the model, before any further attempt starts. */
  onZeroTurnTimeout?: () => void;
  /** Default: `ZERO_TURN_BACKOFF_MS`. */
  zeroTurnBackoffMs?: number;
  /** Yield `{ kind: 'retry', backoffMs }` on a zero-turn stall so the caller releases its concurrency slot before retrying. */
  yieldZeroTurnRetry?: Y;
}): Promise<Y extends true ? YieldableJobOutcome : JobRunOutcome> {
  const {
    jobId,
    role,
    area,
    outputPath,
    contextFiles,
    buildPrompt,
    gate,
    routesWarnings,
    meta,
    state,
    adapters,
    allowFallback,
    defaultTimeoutSeconds,
    manifest,
    providers,
    prices,
    effectiveBudget,
    executionId,
    shardExecutionKey,
    gateContext,
    inputHashExtra,
    allowRemoteTarget,
    hashPrompt,
    specCases,
    areaBudget,
    retriesEmptyAnswer,
    onZeroTurnTimeout,
    zeroTurnBackoffMs = ZERO_TURN_BACKOFF_MS,
    yieldZeroTurnRetry = false,
  } = params;
  const archive = (attempt: Parameters<typeof archiveAttempt>[0]): void =>
    void archiveAttempt(specCases === undefined ? attempt : { ...attempt, scopedFiles: Object.keys(specCases) });
  // A record that only sums up packets is no earlier run of this job, and what it names keeps its own cost.
  if (state.jobs[jobId]?.aggregates !== undefined) delete state.jobs[jobId];

  // Checkpoint hit: skip a job completed cleanly for these exact inputs (and,
  // for execution-dependent jobs, for this execution). The hash uses the
  // retry-free prompt so a job that passed on a retry is still reusable.
  const existing = state.jobs[jobId];
  const absOut = path.join(meta.workspaceDir, outputPath);
  const currentInputHash = inputHash(meta.workspaceDir, contextFiles, hashPrompt ?? buildPrompt([]), inputHashExtra, {
    provider: role.provider,
    model: role.model,
  });
  if (existing && isCheckpointHit(meta.workspaceDir, existing, { outputPath, inputHash: currentInputHash, executionId, shardExecutionKey })) {
    // The input hash just matched, so the current sources are the ones the
    // job ran on: record them for stage-limited runs (this also backfills a
    // checkpoint saved before source/output hashes existed).
    existing.sourceContextFiles = [...contextFiles];
    existing.sourceHashes = snapshotSourceHashes(meta.workspaceDir, contextFiles);
    existing.outputHash = fileSha256(meta.workspaceDir, outputPath) ?? undefined;
    saveRunState(meta.controlDir, state);
    return { kind: 'done', value: readJson(absOut), reused: true };
  }
  // Reopen a finished or skipped job, or any other one whose inputs or execution
  // changed since it last ran (failed, paused or interrupted), with a fresh
  // attempt budget; usage stays accumulated for the budget caps.
  const inputChanged = existing !== undefined && existing.inputHash !== currentInputHash;
  const executionChanged = existing !== undefined && (
    (executionId !== undefined && existing.executionId !== executionId) ||
    (shardExecutionKey !== undefined && existing.shardExecutionKey !== shardExecutionKey)
  );
  const changed = inputChanged || executionChanged;
  const ranBefore = existing !== undefined && (existing.status === 'failed' || existing.inputHash !== undefined);
  if (existing && (existing.status === 'done' || existing.status === 'skipped' || (ranBefore && changed))) {
    // D6 counts a finished job that reopens because its inputs or its
    // execution changed. A job skipped from the start never finished; one that
    // ran and was later skipped keeps its input hash and counts. A failed job
    // never finished, and a finished one rerun only because its output file
    // is gone saw no new input: neither is a reopen.
    const finished = existing.status === 'done' || (existing.status === 'skipped' && existing.inputHash !== undefined);
    if (finished && changed) {
      existing.reopenCount = (existing.reopenCount ?? 0) + 1;
      existing.lastReopenReason = inputChanged ? 'input-hash' : 'execution-id';
    }
    existing.status = 'pending';
    // The report counts retries across reopens: keep this cycle's before the reset.
    existing.priorRetries = (existing.priorRetries ?? 0) + Math.max(0, existing.attempts - 1);
    existing.attempts = 0;
    existing.gateErrors = [];
    existing.gateWarnings = [];
    // One round per input: a rerun of the same input (its output file is gone) gets no second one.
    if (changed) existing.warningRoundUsed = undefined;
    existing.warningAttempts = undefined;
    existing.emptyAttempts = undefined;
    existing.lastError = undefined;
    existing.startedAt = undefined;
    existing.finishedAt = undefined;
    existing.sourceHashes = undefined;
    existing.sourceContextFiles = undefined;
    existing.outputHash = undefined;
    existing.externalRequestPath = undefined;
    // spec_lint and validate_output read this file while the job runs, so an
    // answer to the earlier input must not speak for the new one.
    removeRegularFileIfPresent(meta.workspaceDir, outputPath);
  }

  let provider: ProviderId = role.provider;
  let model = role.model;
  let options = role.options;
  let usedFallback = false;

  const rec: JobRecord = existing ?? {
    jobId,
    role: role.id,
    area,
    status: 'pending',
    attempts: 0,
    provider,
    model,
    outputPath,
    usage: EMPTY_USAGE('api-equivalent'),
    gateErrors: [],
  };
  state.jobs[jobId] = rec;
  rec.inputHash = currentInputHash;
  delete rec.promotedFrom;
  if (executionId) rec.executionId = executionId;
  if (shardExecutionKey) rec.shardExecutionKey = shardExecutionKey;

  // An output rejected for warnings alone was acceptable, so the retries stay
  // available for errors: that round adds one attempt, and happens once.
  const maxAttempts = (): number => 1 + role.max_retries + (rec.warningAttempts ?? 0) + (rec.emptyAttempts ?? 0);
  let priorErrors = [...(rec.gateErrors ?? [])];

  // For automation roles, ensure temporary node_modules link exists while running
  const needsNodeModules = role.id === 'automation-api' || role.id === 'automation-web';
  const nodeModulesLease = needsNodeModules ? acquireNodeModules(meta.workspaceDir) : null;

  try {
    while (rec.attempts < maxAttempts()) {
      const beforeAttemptReason = budgetReason(state, manifest, effectiveBudget, role, jobId) ?? areaBudget?.().reason;
      if (beforeAttemptReason) {
        rec.status = 'paused_budget';
        rec.lastError = beforeAttemptReason;
        state.pausedReason = beforeAttemptReason;
        saveRunState(meta.controlDir, state);
        return { kind: 'paused_budget', reason: beforeAttemptReason };
      }

      // An earlier attempt may have left a link where this one writes. It would lead the job to a file of somebody else.
      if (specCases !== undefined) for (const file of [...Object.keys(specCases), outputPath]) removeLinkIfPresent(meta.workspaceDir, file);

      rec.attempts += 1;
      rec.status = 'running';
      rec.provider = provider;
      rec.model = model;
      rec.startedAt = rec.startedAt ?? new Date().toISOString();
      saveRunState(meta.controlDir, state);

      const providerConfig = providers[provider];
      const modelPrice = priceForModel(prices, model);
      const remaining = remainingJobBudget(state, manifest, effectiveBudget, role, jobId);
      // Until the round is used: an attempt that fails before the gate can judge its warnings does not spend it.
      const routeWarnings = routesWarnings === true && rec.warningRoundUsed !== true;
      // validate_output and spec_lint answer as the gate of this attempt will.
      const pinnedContext = routeWarnings ? { ...gateContext, route_warnings: true } : gateContext;
      const req: JobRequest = {
        jobId,
        role,
        area,
        date: meta.date,
        attempt: rec.attempts,
        workspaceDir: meta.workspaceDir,
        controlDir: meta.controlDir,
        outputPath,
        prompt: buildPrompt(priorErrors),
        contextFiles,
        ...(pinnedContext === undefined ? {} : { gateContext: pinnedContext }),
        ...(specCases === undefined ? {} : { specCases }),
        ...(allowRemoteTarget === undefined ? {} : { allowRemoteTarget }),
        provider,
        model,
        ...(providerConfig === undefined ? {} : { providerConfig }),
        ...(modelPrice === undefined ? {} : { modelPrice }),
        options,
        timeoutMs: (role.timeout_seconds ?? defaultTimeoutSeconds) * 1000,
        jobTurnCap: areaBudget ? Math.min(remaining.turns, areaBudget().turnsLeft) : remaining.turns,
        roleTokenCap: remaining.tokens,
        ...(remaining.usd === undefined ? {} : { usdBudgetRemaining: remaining.usd }),
      };

      const attemptStartedAt = new Date().toISOString();
      const adapter = resolveAdapter(adapters, provider, providerConfig);
      const res: AdapterResult = adapter
        ? await adapter.run(req)
        : {
            status: 'error',
            error: `no adapter registered for provider "${provider}"`,
            usage: EMPTY_USAGE('api-equivalent'),
            toolTrace: [],
            denials: [],
            provider,
            model,
          };
      const attemptFinishedAt = new Date().toISOString();

      // Accumulate usage across attempts
      rec.usage = {
        inputTokens: rec.usage.inputTokens + res.usage.inputTokens,
        outputTokens: rec.usage.outputTokens + res.usage.outputTokens,
        cacheReadTokens: rec.usage.cacheReadTokens + res.usage.cacheReadTokens,
        cacheCreationTokens: rec.usage.cacheCreationTokens + res.usage.cacheCreationTokens,
        costUsd: Number((rec.usage.costUsd + res.usage.costUsd).toFixed(6)),
        basis: res.usage.basis,
        turns: rec.usage.turns + res.usage.turns,
        durationMs: rec.usage.durationMs + res.usage.durationMs,
      };

      const afterUsageReason = budgetReason(state, manifest, effectiveBudget, role, jobId) ?? areaBudget?.().reason;
      if (res.status === 'pending_external') {
        if (afterUsageReason) {
          rec.attempts -= 1; // preserve attempt budget for a resume after raising the cap
          rec.status = 'paused_budget';
          rec.lastError = afterUsageReason;
          state.pausedReason = afterUsageReason;
          saveRunState(meta.controlDir, state);
          return { kind: 'paused_budget', reason: afterUsageReason };
        }
        // Do not burn an attempt while waiting for external T3 bridge completion
        rec.attempts -= 1;
        rec.status = 'pending_external';
        rec.externalRequestPath = res.externalRequestPath;
        saveRunState(meta.controlDir, state);
        return { kind: 'pending_external', requestPath: res.externalRequestPath ?? '' };
      }

      if (afterUsageReason && (res.status !== 'ok' || res.parsed === undefined)) {
        const adapterErrors = res.status === 'rate_limited' ? [] : [res.error ?? 'adapter returned error without output'];
        archive({
          req,
          res,
          gateErrors: adapterErrors,
          outcome: res.status === 'rate_limited' ? 'rate_limited' : 'adapter_error',
          startedAt: attemptStartedAt,
          finishedAt: attemptFinishedAt,
        });
        if (adapterErrors.length > 0) {
          priorErrors = adapterErrors;
          rec.gateErrors = adapterErrors;
        }
        rec.attempts -= 1; // preserve retry budget for a resume after raising the cap
        rec.status = 'paused_budget';
        rec.lastError = afterUsageReason;
        state.pausedReason = afterUsageReason;
        saveRunState(meta.controlDir, state);
        return { kind: 'paused_budget', reason: afterUsageReason };
      }

      if (res.status === 'rate_limited') {
        archive({
          req,
          res,
          gateErrors: [],
          outcome: 'rate_limited',
          startedAt: attemptStartedAt,
          finishedAt: attemptFinishedAt,
        });
        if (allowFallback && !usedFallback && role.fallback) {
          usedFallback = true;
          provider = role.fallback.provider;
          model = role.fallback.model;
          options = role.fallback.options;
          rec.attempts -= 1; // retry on fallback provider without losing attempt budget
          continue;
        }
        rec.attempts -= 1; // preserve attempt budget for resume
        rec.status = 'paused_rate_limit';
        rec.lastError = res.error ?? 'rate limited';
        saveRunState(meta.controlDir, state);
        return { kind: 'paused_rate_limit', reason: rec.lastError };
      }

      if (res.status !== 'ok' || res.parsed === undefined) {
        const askedWith = priorErrors;
        priorErrors = [res.error ?? 'adapter returned error without output'];
        archive({
          req,
          res,
          gateErrors: priorErrors,
          outcome: 'adapter_error',
          startedAt: attemptStartedAt,
          finishedAt: attemptFinishedAt,
        });
        rec.gateErrors = priorErrors;
        rec.lastError = priorErrors[0];
        if (afterUsageReason) {
          rec.attempts -= 1; // preserve retry budget for a resume after raising the cap
          rec.status = 'paused_budget';
          state.pausedReason = afterUsageReason;
          saveRunState(meta.controlDir, state);
          return { kind: 'paused_budget', reason: afterUsageReason };
        }
        const isStalled = isZeroTurnTimeout(res);
        if (isStalled) onZeroTurnTimeout?.();
        const mayAskAgain = retriesEmptyAnswer === true && (req.jobTurnCap === undefined || rec.usage.turns < req.jobTurnCap);
        if (mayAskAgain && res.status === 'error' && isMissingAnswer(res.error)) rec.emptyAttempts = 1;
        else if (mayAskAgain && isStalled && (rec.emptyAttempts ?? 0) === 0) rec.emptyAttempts = 1;
        if (isStalled && rec.attempts < maxAttempts()) {
          // No model read the question, so nothing about it was refused and it stays as it was (also across crash/resume).
          priorErrors = askedWith;
          rec.gateErrors = askedWith;
          // This attempt has its result. A run that is killed while it waits must not take it for one without.
          rec.status = 'pending';
          saveRunState(meta.controlDir, state);
          if (yieldZeroTurnRetry) return { kind: 'retry', backoffMs: zeroTurnBackoffMs } as Y extends true ? YieldableJobOutcome : JobRunOutcome;
          if (zeroTurnBackoffMs > 0) await new Promise((resolve) => setTimeout(resolve, zeroTurnBackoffMs));
          continue;
        }
        saveRunState(meta.controlDir, state);
        continue;
      }

      // With a cap reached there is no turn left to answer a warning.
      const g = await gate(res.parsed, res, { routeWarnings: routeWarnings && !afterUsageReason });
      // Only the latest attempt's warnings describe the output the job keeps.
      rec.gateWarnings = g.warnings ? [...g.warnings] : [];
      if (g.ok) {
        archive({
          req,
          res,
          gateErrors: [],
          outcome: 'done',
          startedAt: attemptStartedAt,
          finishedAt: attemptFinishedAt,
        });
        rec.status = 'done';
        rec.gateErrors = [];
        rec.lastError = undefined;
        rec.finishedAt = attemptFinishedAt;
        rec.sourceContextFiles = [...contextFiles];
        rec.sourceHashes = snapshotSourceHashes(meta.workspaceDir, contextFiles);
        rec.outputHash = fileSha256(meta.workspaceDir, outputPath) ?? undefined;
        // New output invalidates any earlier verify stamp (pure cache hits keep it).
        invalidateVerifyStamp(meta.controlDir, state);
        saveRunState(meta.controlDir, state);
        const afterSuccessfulGateReason = budgetReason(state, manifest, effectiveBudget, role, jobId, {
          includeJobTurnCap: false,
        });
        if (afterSuccessfulGateReason) {
          state.pausedReason = afterSuccessfulGateReason;
          saveRunState(meta.controlDir, state);
          return { kind: 'paused_budget', reason: afterSuccessfulGateReason };
        }
        return { kind: 'done', value: res.parsed };
      }

      priorErrors = g.errors;
      archive({
        req,
        res,
        gateErrors: g.errors,
        outcome: 'gate_rejected',
        startedAt: attemptStartedAt,
        finishedAt: attemptFinishedAt,
      });
      rec.gateErrors = g.errors;
      rec.lastError = g.errors[0];
      if (g.routed) {
        rec.warningRoundUsed = true;
        if (g.routed.length === g.errors.length) rec.warningAttempts = 1;
      }
      if (afterUsageReason) {
        rec.attempts -= 1; // preserve retry budget for a resume after raising the cap
        rec.status = 'paused_budget';
        rec.lastError = afterUsageReason;
        state.pausedReason = afterUsageReason;
        saveRunState(meta.controlDir, state);
        return { kind: 'paused_budget', reason: afterUsageReason };
      }
      saveRunState(meta.controlDir, state);
    }

    rec.status = 'failed';
    rec.finishedAt = new Date().toISOString();
    saveRunState(meta.controlDir, state);
    return { kind: 'failed', reason: `job ${jobId} failed gate after ${rec.attempts} attempt(s): ${priorErrors.join('; ')}` };
  } finally {
    if (nodeModulesLease) releaseNodeModules(nodeModulesLease);
  }
}

export async function runPipeline(opts: EngineOptions): Promise<EngineOutcome> {
  // Fail fast, before any model turn or state change: invalid suite flags or
  // merge-only selectors on another suite are caller errors.
  const validatedSuite = validateSuiteSelectionInput({
    suite: opts.suite,
    flows: opts.flows,
    tickets: opts.tickets,
    prRef: opts.prRef,
  });
  const explicitResetPolicy = opts.resetPolicy === undefined ? undefined : validateResetPolicy(opts.resetPolicy);
  const maxTriageShardCases = opts.maxTriageShardCases ?? MAX_TRIAGE_SHARD_CASES;
  if (!Number.isSafeInteger(maxTriageShardCases) || maxTriageShardCases < 1) throw new Error('maxTriageShardCases must be a positive integer');
  const meta = loadWorkspaceMeta(opts.workspaceDir);
  // Fail fast, before any model turn: a corrupt or symlinked test data config
  // would otherwise surface only at Stage 6.
  validateWorkspaceTestDataConfig(meta.workspaceDir);
  const profileCandidate = opts.profile ?? loadEffectiveProfile(meta.controlDir) ?? loadBuiltinTokenMartProfile();
  const profileValidation = validateTargetProfile(profileCandidate);
  if ('errors' in profileValidation) {
    throw new Error(`invalid target profile:\n- ${profileValidation.errors.join('\n- ')}`);
  }
  const profile = profileValidation.profile;
  // Refuse a disallowed remote target before any model turn or spec run.
  assertTargetEgress(profile, {
    allowRemoteTarget: opts.allowRemoteTarget,
    ...(profile.surfaces.api.enabled ? { apiUrl: process.env.API_URL } : {}),
    ...(profile.surfaces.web.enabled ? { webUrl: process.env.WEB_URL } : {}),
  });
  const stageRange = resolveStageRange(
    {
      from: opts.fromStage,
      to: opts.toStage,
      only: opts.onlyStage,
      loop: opts.loop,
    },
    profile,
  );
  const fromIdx = stageIndex(stageRange.from);
  const inRange = (stage: RunStage): boolean => {
    const index = stageIndex(stage);
    return fromIdx <= index && index <= stageIndex(stageRange.to);
  };
  const writeStageReport = (audit: 'skipped' | 'completed' = 'skipped'): void => {
    writeRunReport(meta.workspaceDir, undefined, { audit });
  };
  const enforceDesign = profile.test_design.enforce === true;
  const liveCaseRun: CaseRerunExecutor = (workspaceDir, caseId, target) =>
    executeIsolatedWebCase(workspaceDir, caseId, { controlDir: meta.controlDir, profile, allowRemoteTarget: opts.allowRemoteTarget, ...target });
  const stimulusDeletionRunner = enforceDesign ? opts.stimulusDeletionRunner ?? (opts.suiteExecutor ? undefined : liveCaseRun) : undefined;
  const reworkRunner = opts.auditReworkRunner ?? (opts.suiteExecutor ? undefined : liveCaseRun);
  const reworkConfig = resolveAuditReworkConfig(profile, opts.auditRework);
  const reworkRequested = reworkConfig.enabled && (opts.auditRework?.enabled ?? profile.audit_rework?.enabled) === true;
  if (reworkRequested && !reworkRunner) throw new Error('auditRework needs auditReworkRunner when a suiteExecutor is injected');
  const automationConfig = resolveAutomationConfig(profile);
  if (automationConfig.mode === 'packets' && inRange('automation') && opts.suiteExecutor && !opts.packetSpecRunner && !opts.ephemeralTargetProvider) {
    throw new Error('automation.mode packets needs packetSpecRunner or ephemeralTargetProvider when a suiteExecutor is injected');
  }
  const designSkillHash = enforceDesign ? skillVersionHash() : undefined;
  if (enforceDesign) {
    // Pin the method guide in the workspace before any agent can read it.
    writeRegularFile(meta.workspaceDir, WORKSPACE_SKILL_GUIDE_PATH, renderWorkspaceSkillGuide());
  }
  const manifestCandidate = opts.manifest ?? loadRolesManifest();
  const manifestResult = validateRolesManifest(manifestCandidate);
  if (!manifestResult.ok || !manifestResult.manifest) {
    throw new Error(`invalid roles manifest:\n- ${manifestResult.errors.join('\n- ')}`);
  }
  // Merge profile model overrides fail-closed before any model turn or state
  // write: unknown providers, api-capped roles without prices/caps, self-hosted
  // roles without a private base_url, and auditor same-family/same-model
  // violations (unless a valid waiver_reason is recorded) all stop here.
  const mergedModels = mergeProfileModels(manifestResult.manifest, profile);
  if ('errors' in mergedModels) {
    throw new Error(`invalid profile models:\n- ${mergedModels.errors.join('\n- ')}`);
  }
  const manifest = mergedModels.manifest;
  if (reworkRequested && manifest.roles['auditor'].sharded !== 'area') throw new Error('auditRework needs an auditor that is sharded by area');
  const reworkActive = reworkConfig.enabled && reworkRunner !== undefined && manifest.roles['auditor'].sharded === 'area';
  const providers = mergedModels.providers;
  const prices = mergedModels.prices;
  const auditorWaiver = mergedModels.auditorWaiver;
  // Fail fast, before any model turn: a bad build identifier or a broken
  // inputs/app-build.json would otherwise surface only at Stage 6. Stage 6
  // hashes the file again (with the provider's live value) when it runs.
  if (opts.appBuildProvider !== undefined && typeof opts.appBuildProvider !== 'function') {
    throw new Error('appBuildProvider must be a function');
  }
  const normalizedAppBuild = validateAppBuild(opts.appBuild);
  hashAppBuildInputs(meta.workspaceDir, normalizedAppBuild);
  // Pre-flight the target before any model turn or state change: a wrong or
  // dead target would otherwise be paid for and then reported as app bugs.
  const recordPreflight = (entry: PreflightResult | { status: 'failed'; checked_at: string; error: InfraErrorRecord }): void => {
    appendRegularFile(meta.controlDir, 'preflight.jsonl', `${JSON.stringify(entry)}\n`);
  };
  const preflightRunner = opts.preflight ?? (opts.suiteExecutor ? false : runPreflight);
  let preflight: PreflightResult | null = null;
  if (preflightRunner !== false) {
    // Stages that reach the live target. Triage, repair, audit and verify only
    // read what an execution left behind, so they run offline, except that an
    // audit with rework runs the changed specs.
    const touchesTarget =
      (reworkActive && inRange('audit')) ||
      inRange('automation') ||
      inRange('execution') ||
      (inRange('testability') &&
        profile.surfaces.web.enabled &&
        stageRange.automationKind !== 'api' &&
        !opts.pageTextCollector);
    if (touchesTarget) {
      preflight = await preflightRunner({ profile, allowRemoteTarget: opts.allowRemoteTarget });
      recordPreflight(preflight);
      if (!preflight.ok) throw preflightError(preflight);
    } else {
      preflight = skippedPreflight(`stage range ${stageRange.from}..${stageRange.to} does not touch the target`);
      recordPreflight(preflight);
    }
  }
  const effectiveBudget = resolveEffectiveBudget(manifest, meta.controlDir, opts.budgetOverride);
  const state = loadRunState(meta.controlDir);
  // Edits of a rework that a crash left unjudged are undone before anything hashes or runs a spec.
  if (recoverPendingRework(meta.workspaceDir, meta.controlDir, state).length > 0) saveRunState(meta.controlDir, state);
  state.effectiveBudget = effectiveBudget;
  if (preflight) state.preflight = preflight;
  else delete state.preflight;
  // The served bundle must stay the one pre-flight checked while the run uses the target.
  const assertNoBundleDrift = async (stage: string): Promise<void> => {
    if (!preflight?.bundle_hash || !preflight.web_url) return;
    const drift = await checkBundleDrift(preflight.bundle_hash, preflight.web_url, { stage });
    if (!drift) return;
    recordPreflight({ status: 'failed', checked_at: new Date().toISOString(), error: drift });
    state.pausedReason = drift.message;
    saveRunState(meta.controlDir, state);
    throw new InfraError(drift);
  };
  if (profile.models !== undefined) {
    state.modelAssignments = Object.fromEntries(
      Object.values(manifest.roles).map((role) => [
        role.id,
        {
          provider: role.provider,
          model: role.model,
          model_family: role.model_family,
          billing: role.billing,
          ...(role.usd_cap === undefined ? {} : { usd_cap: role.usd_cap }),
        },
      ]),
    );
  } else {
    delete state.modelAssignments;
  }
  if (auditorWaiver === undefined) delete state.auditorWaiver;
  else state.auditorWaiver = auditorWaiver;

  // A stage-limited run that skips earlier stages must prove its upstream
  // outputs are current before spending a single model turn. Each skipped
  // stage below checks the jobs the current inputs need (recorded source
  // hashes, output file, input hash for prompt-borne inputs, execution id for
  // execution-bound jobs) and, when Stage 6 is skipped, the execution
  // checkpoint against the current specs, flags, application build and
  // failing evidence packets. Every report is collected; the first stage that
  // runs (or Stage 9) stops the run before any model call or stage change.
  const staleInputs: StaleInputReport[] = [];
  const failStale = (): EngineOutcome => {
    const detail = staleInputs
      .map((item) => `${item.jobId}${item.changedSources.length > 0 ? ` [${item.changedSources.join(', ')}]` : ''}: ${item.reason}`)
      .join('; ');
    state.pausedReason = `cannot start at ${stageRange.from}: stale upstream inputs: ${detail}`;
    saveRunState(meta.controlDir, state);
    return { status: 'failed', stage: state.stage, message: state.pausedReason, state, stageRange, staleInputs };
  };
  const missingPrerequisite = (stage: RunStage, jobId: string, outputPath: string, reason: string): EngineOutcome => {
    staleInputs.push({ stage, jobId, outputPath, reason, changedSources: [] });
    return failStale();
  };
  const pushStale = (report: StaleInputReport | null): void => {
    if (report) staleInputs.push(report);
  };
  state.pausedReason = null;

  const startupBudgetReason = globalBudgetReason(state, manifest, effectiveBudget);
  if (startupBudgetReason) {
    state.pausedReason = startupBudgetReason;
    saveRunState(meta.controlDir, state);
    return { status: 'paused_budget', stage: state.stage, message: startupBudgetReason, state, stageRange };
  }
  const concurrency = Math.max(1, opts.concurrency ?? 2);
  const allowFallback = opts.allowFallback ?? false;

  const inventory = readJson<{ statements: StatementEntry[] }>(path.join(meta.workspaceDir, 'inputs', 'statement-inventory.json')).statements;
  const trackerDoc = readJson<{ active_sprints?: string[]; tickets: TrackerTicket[] }>(
    path.join(meta.workspaceDir, 'inputs', 'tracker', 'all-tickets.json'),
  );
  const allTicketKeys = new Set(trackerDoc.tickets.map((t) => t.key));
  // Owner answers and the onboarding question queue are checked before the
  // first model call: a file that cannot be trusted stops the run for free.
  const activeAnswers = activeAnswerHashes(assertOwnerAnswerInventory(meta.workspaceDir, inventory));
  const queuesQuestions = tracksOnboardingQuestions(meta.workspaceDir);
  if (queuesQuestions) loadOnboardingQuestionsFailClosed(meta.workspaceDir);

  // ------------------------------------------------------------------ Stage 1: Watch
  if (inRange('watcher')) {
    state.stage = 'watch_and_strategy';
    state.pausedReason = null;
    saveRunState(meta.controlDir, state);

    // Rebuilding the packet overwrites inputs/watch/, so only a run that
    // actually starts at the watcher stage refreshes it.
    const watchDataPath = path.join(meta.workspaceDir, 'inputs', 'watch', `${meta.date}-data.json`);
    if (meta.scenario && meta.clock) {
      const watchPacket = await buildWatchPacketViaMcp({
        scenarioName: meta.scenario,
        clockIso: meta.clock,
        workspaceDir: meta.workspaceDir,
        auditLog: path.join(meta.controlDir, 'broker-audit.jsonl'),
      });
      writeWatchPacket(watchDataPath, watchPacket);
    }
    const watchData = readJsonOpt<{
      tickets?: Array<{ key: string }>;
      changedTickets?: Array<{ key: string }>;
      chat?: Array<{ messages?: unknown[] }>;
      injectionSuspects?: Array<{ text?: string }>;
      suspects?: Array<{ text?: string }>;
    }>(watchDataPath) ?? {
      changedTickets: [],
      chat: [],
      suspects: [],
    };

    // The packet lists every chat channel even on a quiet day; only channels
    // with messages (or an entry in an older flat shape) are watch items.
    const hasWatchItems =
      [...(watchData.tickets ?? []), ...(watchData.changedTickets ?? [])].length > 0 ||
      (watchData.chat ?? []).some((c) => (Array.isArray(c?.messages) ? c.messages.length > 0 : c != null)) ||
      [...(watchData.injectionSuspects ?? []), ...(watchData.suspects ?? [])].length > 0;
    if (!hasWatchItems) {
      // The skip follows from the packet alone: preserve prior watcher usage
      // and record its packet hash so a later stage-limited run notices a
      // packet that now has watch items.
      const watcherReads = declaredContextFiles(meta.workspaceDir, manifest.roles['watcher'], { date: meta.date });
      const prevWatchSha = fileSha256(meta.workspaceDir, 'work/watch.json');
      const watchJson = JSON.stringify({ date: meta.date, tickets: [], chat: [], quoted_instructions: [] }, null, 2) + '\n';
      writeRegularFile(meta.workspaceDir, 'work/watch.json', watchJson);
      const nextWatchSha = fileSha256(meta.workspaceDir, 'work/watch.json');
      markJobSkipped(state, {
        jobId: 'watcher',
        role: 'watcher',
        provider: manifest.roles['watcher'].provider,
        model: manifest.roles['watcher'].model,
        outputPath: 'work/watch.json',
      });
      state.jobs['watcher'].sourceContextFiles = [...watcherReads];
      state.jobs['watcher'].sourceHashes = snapshotSourceHashes(meta.workspaceDir, watcherReads);
      state.jobs['watcher'].outputHash = nextWatchSha ?? undefined;
      if (prevWatchSha !== nextWatchSha) invalidateVerifyStamp(meta.controlDir, state);
      saveRunState(meta.controlDir, state);
    } else {
      const wRes = await runJobWithGate({
        jobId: 'watcher',
        role: manifest.roles['watcher'],
        outputPath: 'work/watch.json',
        contextFiles: declaredContextFiles(meta.workspaceDir, manifest.roles['watcher'], { date: meta.date }),
        buildPrompt: (errs) => buildWatcherPrompt(manifest.roles['watcher'], meta.date, 'work/watch.json', errs),
        gate: (v) => checkWatchGate(v, watchData),
        meta,
        state,
        adapters: opts.adapters,
        allowFallback,
        defaultTimeoutSeconds: manifest.opencode_timeout_seconds,
        manifest,
        providers,
        prices,
        effectiveBudget,
        allowRemoteTarget: opts.allowRemoteTarget,
      });
      if (wRes.kind !== 'done') {
        state.pausedReason = wRes.kind === 'pending_external' ? wRes.requestPath : wRes.reason;
        saveRunState(meta.controlDir, state);
        return {
          status: wRes.kind,
          stage: state.stage,
          message: wRes.kind === 'pending_external' ? `awaiting external job: watcher` : wRes.reason,
          state,
          pendingExternalJobs: wRes.kind === 'pending_external' ? ['watcher'] : undefined,
          stageRange,
        };
      }
    }
    if (stageRange.to === 'watcher') {
      writeStageReport();
      return {
        status: 'completed',
        stage: 'watch_and_strategy',
        message: 'Stage-limited run completed after watcher.',
        state,
        stageRange,
      };
    }
  } else {
    // The watcher is conditional: a workspace that never ran it is fine, but
    // a recorded run (or skip) must still match its watch packet.
    pushStale(checkSkippedJob(meta.workspaceDir, state, {
      stage: 'watcher',
      jobId: 'watcher',
      optional: true,
      allowSkipped: true,
      requireSourceHashesOnSkip: true,
    }));
  }

  // ------------------------------------------------------------------ Stage 1b + 2: Strategy
  let approvedStrategy: StrategyOutput | null = null;
  if (inRange('strategist')) {
    if (staleInputs.length > 0) return failStale();
    state.stage = 'watch_and_strategy';
    state.pausedReason = null;
    saveRunState(meta.controlDir, state);

    const prevStrategistReopenCount = state.jobs['strategist']?.reopenCount ?? 0;
    const sRes = await runJobWithGate({
      jobId: 'strategist',
      role: manifest.roles['strategist'],
      outputPath: 'work/strategy.json',
      contextFiles: declaredContextFiles(meta.workspaceDir, manifest.roles['strategist']),
      buildPrompt: (errs) => buildStrategistPrompt(manifest.roles['strategist'], 'work/strategy.json', errs, profile, strategistSourceNotes(inventory, activeAnswers.size > 0)),
      gate: (v) => checkStrategyGate(v, inventory, trackerDoc.tickets, trackerDoc.active_sprints ?? [], profile),
      meta,
      state,
      adapters: opts.adapters,
      allowFallback,
      defaultTimeoutSeconds: manifest.opencode_timeout_seconds,
      manifest,
      providers,
      prices,
      effectiveBudget,
      allowRemoteTarget: opts.allowRemoteTarget,
      gateContext: {
        statements: inventory,
        tickets: trackerDoc.tickets,
        active_sprints: trackerDoc.active_sprints ?? [],
        profile,
      },
    });
    if (sRes.kind !== 'done') {
      state.pausedReason = sRes.kind === 'pending_external' ? sRes.requestPath : sRes.reason;
      saveRunState(meta.controlDir, state);
      return {
        status: sRes.kind,
        stage: state.stage,
        message: sRes.kind === 'pending_external' ? `awaiting external job: strategist` : sRes.reason,
        state,
        pendingExternalJobs: sRes.kind === 'pending_external' ? ['strategist'] : undefined,
        stageRange,
      };
    }

    const proposedStrategy = sRes.value as StrategyOutput;
    const strategistReopened =
      !sRes.reused && (state.jobs['strategist']?.reopenCount ?? 0) > prevStrategistReopenCount;
    upsertDecision(meta.controlDir, {
      id: 'dec-strategy',
      stage: 'strategy',
      kind: 'strategy',
      title: `Approve test strategy (${proposedStrategy.groups.length} groups)`,
      payload: proposedStrategy,
      ...(strategistReopened ? { reopen: true } : {}),
    });

    if (opts.autoAcceptStrategy && !getApprovedStrategy(meta.controlDir)) {
      decideItem(meta.controlDir, 'dec-strategy', 'approved', 'policy:auto-accept-benchmark', 'Auto-accepted for A/B parity with v1');
    }

    approvedStrategy = getApprovedStrategy(meta.controlDir);
    if (!approvedStrategy) {
      state.stage = 'awaiting_strategy_decision';
      state.pausedReason = 'Approve dec-strategy in decisions.json before analysis starts';
      saveRunState(meta.controlDir, state);
      return {
        status: 'awaiting_decision',
        stage: state.stage,
        message: state.pausedReason,
        state,
        stageRange,
      };
    }
    if (stageRange.to === 'strategist') {
      writeStageReport();
      return {
        status: 'completed',
        stage: 'watch_and_strategy',
        message: 'Stage-limited run completed after strategist.',
        state,
        stageRange,
      };
    }
  } else {
    // The approved strategy (not work/strategy.json) drives analysis; the
    // strategist's record, when there is one, must still match its sources.
    pushStale(checkSkippedJob(meta.workspaceDir, state, { stage: 'strategist', jobId: 'strategist', optional: true }));
    approvedStrategy = getApprovedStrategy(meta.controlDir);
    if (!approvedStrategy) {
      return missingPrerequisite('strategist', 'dec-strategy', 'decisions.json', 'no approved strategy in Decision Inbox');
    }
    const stratCheck = validateStrategyOutput(approvedStrategy);
    if (!stratCheck.ok) {
      return missingPrerequisite(
        'strategist',
        'dec-strategy',
        'decisions.json',
        `approved strategy in Decision Inbox failed validation (${stratCheck.errors.join('; ')})`,
      );
    }
  }

  // ------------------------------------------------------------------ Stage 3: Area-Sharded Analysis
  const groupsByArea = new Map<string, StrategyGroup[]>();
  for (const g of approvedStrategy.groups) {
    const arr = groupsByArea.get(g.area) ?? [];
    arr.push(g);
    groupsByArea.set(g.area, arr);
  }
  const areas = [...groupsByArea.keys()].sort();

  const baseAnalystRole = manifest.roles['analyst'];
  const analystRole = withDesignGuideRead(baseAnalystRole, enforceDesign);
  const writeDesignCoverageIfNeeded = (cases: AreaCasesOutput[]): void => {
    if (!cases.some((entry) => entry.schema_version === 3)) return;
    writeRegularFile(
      meta.workspaceDir,
      'work/design-coverage.md',
      renderDesignCoverageMarkdown(cases, profile, inventory),
    );
  };

  const analystNotes = analystSourceNotes(inventory, activeAnswers.size > 0);

  let allAreaCases: AreaCasesOutput[] = [];
  if (inRange('analyst')) {
    if (staleInputs.length > 0) return failStale();
    state.stage = 'analysis';
    state.pausedReason = null;
    saveRunState(meta.controlDir, state);

    const analysisOutcomes = await runPool(areas, concurrency, async (area) => {
      const areaGroups = groupsByArea.get(area)!;
      const jobId = `analyst:${area}`;
      const outputPath = `work/cases/${area}.json`;
      // A real model must answer in schema v2 (or v3 when test design is
      // enforced); the fake adapter keeps replaying v1 fixtures unless a test
      // asks for v2.
      const requireV2 = opts.requireSchemaV2 ?? opts.adapters[manifest.roles['analyst'].provider]?.id !== 'fake';
      const ticketKeys = [...allTicketKeys];
      const r = await runJobWithGate({
        jobId,
        role: analystRole,
        area,
        outputPath,
        contextFiles: declaredContextFiles(meta.workspaceDir, analystRole, { area }),
        buildPrompt: (errs) => buildAnalystPrompt(analystRole, area, areaGroups, outputPath, errs, profile, analystNotes),
        routesWarnings: true,
        gate: (v, _res, { routeWarnings }) =>
          checkAreaCasesGate(v, areaGroups, inventory, allTicketKeys, {
            routeWarnings,
            requireV2,
            ...(enforceDesign ? { minSchemaVersion: 3 as const } : {}),
            profile,
          }),
        meta,
        state,
        adapters: opts.adapters,
        allowFallback,
        defaultTimeoutSeconds: manifest.opencode_timeout_seconds,
        manifest,
        providers,
        prices,
        effectiveBudget,
        allowRemoteTarget: opts.allowRemoteTarget,
        ...(designSkillHash === undefined ? {} : { inputHashExtra: designSkillHash }),
        gateContext: {
          groups: areaGroups,
          statements: inventory,
          ticket_keys: ticketKeys,
          require_v2: requireV2,
          // The engine gate always runs with this profile (its ticket-key,
          // route and API patterns), so validate_output must too.
          profile,
          ...(enforceDesign ? { min_schema_version: 3 } : {}),
        },
      });
      if (r.kind === 'done') {
        // The text of each cited owner answer, so a later edit or revocation is noticed per case.
        const hashes = ownerAnswerHashes(r.value, inventory);
        if (hashes === undefined) delete state.jobs[jobId].ownerAnswerHashes;
        else state.jobs[jobId].ownerAnswerHashes = hashes;
        saveRunState(meta.controlDir, state);
      }
      return { area, jobId, outcome: r };
    });

    const nonDoneAnalysis = analysisOutcomes.filter((x) => x.outcome.kind !== 'done');
    if (nonDoneAnalysis.length > 0) {
      const budgetPaused = nonDoneAnalysis.find((x) => x.outcome.kind === 'paused_budget');
      const rateLimited = nonDoneAnalysis.find((x) => x.outcome.kind === 'paused_rate_limit');
      const pendingExt = nonDoneAnalysis.filter((x) => x.outcome.kind === 'pending_external');
      if (budgetPaused && budgetPaused.outcome.kind === 'paused_budget') {
        state.pausedReason = budgetPaused.outcome.reason;
        saveRunState(meta.controlDir, state);
        return { status: 'paused_budget', stage: state.stage, message: budgetPaused.outcome.reason, state, stageRange };
      }
      if (rateLimited && rateLimited.outcome.kind === 'paused_rate_limit') {
        state.pausedReason = rateLimited.outcome.reason;
        saveRunState(meta.controlDir, state);
        return { status: 'paused_rate_limit', stage: state.stage, message: rateLimited.outcome.reason, state, stageRange };
      }
      if (pendingExt.length > 0) {
        state.pausedReason = `awaiting external analyst jobs: ${pendingExt.map((x) => x.jobId).join(', ')}`;
        saveRunState(meta.controlDir, state);
        return {
          status: 'pending_external',
          stage: state.stage,
          message: state.pausedReason,
          state,
          pendingExternalJobs: pendingExt.map((x) => x.jobId),
          stageRange,
        };
      }
      const firstFail = nonDoneAnalysis[0].outcome;
      const msg = firstFail.kind === 'failed' ? firstFail.reason : 'analysis failed';
      state.pausedReason = msg;
      saveRunState(meta.controlDir, state);
      return { status: 'failed', stage: state.stage, message: msg, state, stageRange };
    }

    allAreaCases = analysisOutcomes.map((x) => (x.outcome as { kind: 'done'; value: AreaCasesOutput }).value);
    writeDesignCoverageIfNeeded(allAreaCases);
    syncOnboardingQuestions(meta.workspaceDir, allAreaCases);
    if (stageRange.to === 'analyst') {
      writeStageReport();
      return {
        status: 'completed',
        stage: 'analysis',
        message: 'Stage-limited run completed after analyst.',
        state,
        stageRange,
      };
    }
  } else {
    for (const area of areas) {
      const jobId = `analyst:${area}`;
      const relative = `work/cases/${area}.json`;
      // The approved groups reach the analyst through its prompt, not a
      // file: the input hash proves the cases answer the current strategy.
      pushStale(checkSkippedJob(meta.workspaceDir, state, {
        stage: 'analyst',
        jobId,
        outputPath: relative,
        inputHash: () => inputHash(
          meta.workspaceDir,
          declaredContextFiles(meta.workspaceDir, analystRole, { area }),
          buildAnalystPrompt(analystRole, area, groupsByArea.get(area)!, relative, [], profile, analystNotes),
          designSkillHash,
          { provider: analystRole.provider, model: analystRole.model },
        ),
        promptInputs: queuesQuestions ? 'approved-strategy-or-source-status' : 'approved-strategy',
      }));
      const loaded = readRequiredArtifact<AreaCasesOutput>(
        meta.workspaceDir,
        relative,
        validateAreaCasesOutput,
        `saved area cases for ${area}`,
      );
      if ('error' in loaded) return missingPrerequisite('analyst', jobId, relative, loaded.error);
      if (loaded.value.area !== area) {
        return missingPrerequisite('analyst', jobId, relative, `saved area cases ${relative} name area ${loaded.value.area}, expected ${area}`);
      }
      const changedAnswers = changedOwnerAnswers(loaded.value, state.jobs[jobId]?.ownerAnswerHashes, activeAnswers);
      if (changedAnswers.length > 0) {
        pushStale({
          stage: 'analyst',
          jobId,
          outputPath: relative,
          reason: `its cases rest on owner answers that were changed or revoked since: ${changedAnswers.join(', ')}`,
          changedSources: changedAnswers,
        });
      }
      allAreaCases.push(loaded.value);
    }
    writeDesignCoverageIfNeeded(allAreaCases);
    // Stale cases ask yesterday's questions; the run stops on them before the next stage.
    if (staleInputs.length === 0) syncOnboardingQuestions(meta.workspaceDir, allAreaCases);
  }
  const allCases: TestCase[] = allAreaCases.flatMap((a) => a.cases);
  const allClarifications = allAreaCases.flatMap((a) => a.clarifications);

  // ------------------------------------------------------------------ Stage 4: Deterministic TestID Diff + Conditional Testability Judge
  const appTestIds = readJson<{ static: string[]; dynamic: string[] }>(path.join(meta.workspaceDir, 'app-facts', 'testids.json'));
  // API-only automation (an explicit automation-api range or a profile whose
  // web surface is disabled) has no UI test ids to judge: never wake the judge.
  const testabilityOutOfScope =
    stageRange.automationKind === 'api' || profile.surfaces.web.enabled === false;
  // An automation-api range on a profile with a web surface only sets the web
  // judge aside for this run: its record, trusted pre-flow copy, evidence and
  // workspace file stay for the next web run (no paid re-ask, no lost answer).
  const testabilitySetAside = testabilityOutOfScope && profile.surfaces.web.enabled !== false;
  const locators = locatorPolicy(profile);
  const missingIds = testabilityOutOfScope ? [] : collectMissingTestIds(allCases, appTestIds, profile);
  // Under a semantic-first profile a missing test id is debt, not a blocker:
  // its cases are automated, triaged and repaired like any other case.
  const testIdsBlock = locators.missingTestId === 'blocking';
  const blockingMissingIds = testIdsBlock ? missingIds : [];
  const missingTestIdCases = new Set(blockingMissingIds.flatMap((m) => m.cases));
  const testabilityRole = manifest.roles['testability-judge'];
  const preFlowEvidence = 'work/missing-testids-evidence.json';
  const postFlowEvidence = 'work/missing-testids-post-flow-evidence.json';
  // The judge may write work/testability.json; what it finally holds is the
  // orchestrator's decision. The judge's pre-flow answer is kept in the control folder.
  const preFlowCopy = path.join(meta.controlDir, 'testability', 'pre-flow.json');
  let preFlowOut: TestabilityOutput = { decisions: [] };
  let testabilityOut: TestabilityOutput = { decisions: [] };
  let restorePreFlowFile = false;
  const restorePreFlow = (): void => {
    if (!restorePreFlowFile) return;
    writeRegularFile(meta.workspaceDir, 'work/testability.json', JSON.stringify(preFlowOut, null, 2) + '\n');
    restorePreFlowFile = false;
  };

  if (inRange('testability')) {
    await assertNoBundleDrift('testability');
    if (staleInputs.length > 0) return failStale();
    state.stage = 'testability';
    state.pausedReason = null;
    saveRunState(meta.controlDir, state);

    if (testabilityOutOfScope) {
      if (!testabilitySetAside || !state.jobs['testability-judge']) {
        markJobSkipped(state, {
          jobId: 'testability-judge',
          role: 'testability-judge',
          provider: testabilityRole.provider,
          model: testabilityRole.model,
          outputPath: 'work/testability.json',
          skipReason: 'surface-out-of-scope',
        });
      }
      if (!testabilitySetAside) {
        fs.rmSync(path.join(meta.controlDir, 'testability'), { recursive: true, force: true });
        fs.rmSync(path.join(meta.workspaceDir, preFlowEvidence), { force: true });
        fs.rmSync(path.join(meta.workspaceDir, postFlowEvidence), { force: true });
      }
      preFlowOut = { decisions: [] };
      testabilityOut = { decisions: [] };
      saveRunState(meta.controlDir, state);
    } else if (missingIds.length === 0) {
      markJobSkipped(state, {
        jobId: 'testability-judge',
        role: 'testability-judge',
        provider: testabilityRole.provider,
        model: testabilityRole.model,
        outputPath: 'work/testability.json',
      });
      fs.rmSync(path.join(meta.controlDir, 'testability'), { recursive: true, force: true });
      saveRunState(meta.controlDir, state);
    } else {
      let pageTextMap: Record<string, string>;
      if (opts.pageTextCollector) {
        pageTextMap = await opts.pageTextCollector(meta.workspaceDir, missingIds);
      } else if (meta.mode === 'project') {
        const uniqueRoutes = [...new Set(missingIds.flatMap((m) => m.routes ?? []))].sort();
        const fetched = await collectProjectPageTexts(profile, {
          workspaceDir: meta.workspaceDir,
          controlDir: meta.controlDir,
          allowRemoteTarget: opts.allowRemoteTarget,
          routes: uniqueRoutes,
        });
        const format = (entry: { finalUrl: string; text: string; testIds: string[] } | { error: string } | undefined): string => {
          if (!entry) return 'page-text unavailable: no result';
          if ('error' in entry) return `page-text unavailable: ${entry.error}`;
          return [
            `page: ${entry.finalUrl}`,
            '',
            '== visible text',
            entry.text.trim() || '(none)',
            '',
            '== test ids on the page',
            entry.testIds.join('\n') || '(none)',
          ].join('\n');
        };
        pageTextMap = {};
        for (const m of missingIds) {
          const routes = [...new Set(m.routes ?? [])];
          pageTextMap[m.test_id] = routes.length
            ? routes.map((route) => `== route ${route}\n${format(fetched[route])}`).join('\n\n')
            : 'no route known';
        }
      } else {
        pageTextMap = await defaultPageTextCollector(meta.workspaceDir, missingIds);
      }
      writeJsonFile(path.join(meta.workspaceDir, preFlowEvidence), { missing: missingIds, page_text: pageTextMap });
      const preFlowGate = (v: unknown) => checkTestabilityGate(v, missingIds, { cases: allCases, stage: 'pre-flow' });
      const runPreFlow = () => runJobWithGate({
        jobId: 'testability-judge',
        role: testabilityRole,
        outputPath: 'work/testability.json',
        contextFiles: declaredContextFiles(meta.workspaceDir, testabilityRole).filter((file) => file !== postFlowEvidence),
        buildPrompt: (errs) => buildTestabilityPrompt(testabilityRole, preFlowEvidence, 'work/testability.json', errs, 'pre-flow'),
        gate: preFlowGate,
        meta,
        state,
        adapters: opts.adapters,
        allowFallback,
        defaultTimeoutSeconds: manifest.opencode_timeout_seconds,
        manifest,
        providers,
        prices,
        effectiveBudget,
        allowRemoteTarget: opts.allowRemoteTarget,
      });
      let tRes = await runPreFlow();
      if (tRes.kind === 'done' && tRes.reused && !fs.existsSync(preFlowCopy) && !preFlowGate(tRes.value).ok) {
        // A checkpoint from before the trusted copy existed: the workspace file
        // may hold a settled view, not the judge's pre-flow answer. Ask again.
        state.jobs['testability-judge'].inputHash = undefined;
        tRes = await runPreFlow();
      }
      if (tRes.kind !== 'done') {
        state.pausedReason = tRes.kind === 'pending_external' ? tRes.requestPath : tRes.reason;
        saveRunState(meta.controlDir, state);
        return {
          status: tRes.kind,
          stage: state.stage,
          message: tRes.kind === 'pending_external' ? 'awaiting external job: testability-judge' : tRes.reason,
          state,
          pendingExternalJobs: tRes.kind === 'pending_external' ? ['testability-judge'] : undefined,
          stageRange,
        };
      }
      preFlowOut = tRes.reused && fs.existsSync(preFlowCopy)
        ? readJson<TestabilityOutput>(preFlowCopy)
        : (tRes.value as TestabilityOutput);
      writeJsonFile(preFlowCopy, preFlowOut);
    }
    // Until Stage 6b settles them, needs-flow-verification decisions stay in the
    // file: spec_lint exempts exactly those case/test id pairs during Stage 5.
    testabilityOut = preFlowOut;
    if (!testabilitySetAside) {
      writeRegularFile(meta.workspaceDir, 'work/testability.json', JSON.stringify(testabilityOut, null, 2) + '\n');
    }
    if (stageRange.to === 'testability') {
      writeStageReport();
      return {
        status: 'completed',
        stage: 'testability',
        message: 'Stage-limited run completed after testability.',
        state,
        stageRange,
      };
    }
  } else {
    // Mirror Stage 4: with no missing test id the judge is skipped and
    // nothing is decided. Otherwise the judge's pre-flow answer is needed: the
    // trusted copy in the control folder, never work/testability.json alone,
    // which holds the settled post-flow view once Stage 6b has run.
    if (testabilityOutOfScope) {
      preFlowOut = { decisions: [] };
      const testabilityJob = state.jobs['testability-judge'];
      if (!testabilityJob && staleInputs.length === 0) {
        markJobSkipped(state, {
          jobId: 'testability-judge',
          role: 'testability-judge',
          provider: testabilityRole.provider,
          model: testabilityRole.model,
          outputPath: 'work/testability.json',
          skipReason: 'surface-out-of-scope',
        });
        saveRunState(meta.controlDir, state);
      }
    } else if (missingIds.length > 0) {
      pushStale(checkSkippedJob(meta.workspaceDir, state, {
        stage: 'testability',
        jobId: 'testability-judge',
        outputPath: 'work/testability.json',
        verifyOutputHash: false,
      }));
      const evidence = readJsonFile<{ missing?: unknown }>(meta.workspaceDir, preFlowEvidence);
      if (!evidence || JSON.stringify(evidence.missing) !== JSON.stringify(missingIds)) {
        pushStale({
          stage: 'testability',
          jobId: 'testability-judge',
          outputPath: preFlowEvidence,
          reason: `the judge decided on other missing test ids than the current cases have (${missingIds.map((m) => m.test_id).join(', ')})`,
          changedSources: [preFlowEvidence],
        });
      }
      const preFlowGate = (v: unknown) => checkTestabilityGate(v, missingIds, { cases: allCases, stage: 'pre-flow' });
      const trusted = readOptionalArtifact<TestabilityOutput>(
        meta.controlDir,
        'testability/pre-flow.json',
        validateTestabilityOutput,
        'trusted pre-flow testability answer',
      );
      let loaded: TestabilityOutput | null = trusted.state === 'ok' ? trusted.value : null;
      if (trusted.state === 'absent') {
        // A checkpoint from before the trusted copy existed: only a workspace
        // file that still passes the pre-flow gate is the judge's answer.
        const workspaceCopy = readOptionalArtifact<TestabilityOutput>(
          meta.workspaceDir,
          'work/testability.json',
          validateTestabilityOutput,
          'testability output',
        );
        if (workspaceCopy.state === 'ok' && preFlowGate(workspaceCopy.value).ok) loaded = workspaceCopy.value;
      }
      if (!loaded || !preFlowGate(loaded).ok) {
        return missingPrerequisite(
          'testability',
          'testability-judge',
          'work/testability.json',
          trusted.state === 'error'
            ? trusted.error
            : 'no pre-flow testability answer for the current missing test ids (run the testability stage)',
        );
      }
      preFlowOut = loaded;
    } else {
      const testabilityJob = state.jobs['testability-judge'];
      if (testabilityJob && testabilityJob.status !== 'skipped') {
        pushStale({
          stage: 'testability',
          jobId: 'testability-judge',
          outputPath: testabilityJob.outputPath,
          reason: `current cases have no missing test ids, but testability-judge is ${testabilityJob.status}`,
          changedSources: ['work/cases'],
        });
      }
    }
    testabilityOut = preFlowOut;
    // Stage 5's spec_lint exemptions and Stage 6b read the pre-flow answer
    // from the workspace file, so the first of them that runs writes it back
    // exactly as Stage 4 does (only once every upstream check has passed). A
    // run that starts after Stage 6 keeps the settled file of that execution,
    // and an automation-api range never rewrites the web judge's file.
    restorePreFlowFile = !testabilitySetAside;
  }
  const flowDecisions = preFlowOut.decisions.filter((d) => d.verdict === 'needs-flow-verification');
  // A decision covers only the cases that use the id and reach its step
  // through an earlier step; a first-render case of the same id is not exempt.
  const flowCases = (d: TestabilityOutput['decisions'][number]): string[] => {
    const missing = missingIds.find((m) => m.test_id === d.test_id);
    return d.blocks_cases.filter((id) => {
      const c = allCases.find((x) => x.id === id);
      return Boolean(missing?.cases.includes(id) && c && hasStepBeforeTestId(c, d.test_id));
    });
  };
  const flowVerification: Record<string, string[]> = {};
  for (const d of flowDecisions) {
    for (const caseId of flowCases(d)) (flowVerification[caseId] ??= []).push(d.test_id);
  }

  // ------------------------------------------------------------------ Stage 5: Sharded Automation (enabled surfaces only)
  type AutoShard = { kind: 'api' | 'web'; area: string; cases: TestCase[]; allAreaCases: TestCase[] };
  const enabledSurfaceKinds: Array<'api' | 'web'> = [];
  if (profile.surfaces.api.enabled) enabledSurfaceKinds.push('api');
  if (profile.surfaces.web.enabled) enabledSurfaceKinds.push('web');
  const allAutoShards: AutoShard[] = [];
  // Cases designed for a disabled surface are reported explicitly as
  // "designed, not automated" instead of waking a disabled automation role.
  const disabledSurfaceOutputs: AutomationAreaOutput[] = [];
  for (const areaOut of allAreaCases) {
    const readyApi = areaOut.cases.filter((c) => c.status === 'ready' && c.type === 'api');
    const readyWeb = areaOut.cases.filter((c) => c.status === 'ready' && c.type !== 'api');
    if (readyApi.length > 0) {
      if (profile.surfaces.api.enabled) {
        allAutoShards.push({ kind: 'api', area: areaOut.area, cases: readyApi, allAreaCases: areaOut.cases });
      } else {
        disabledSurfaceOutputs.push({
          kind: 'api',
          area: areaOut.area,
          specs: readyApi.map((c) => ({
            case_id: c.id,
            spec_path: null,
            state: 'not-automated' as const,
            evidence: 'designed, not automated: api surface disabled in target profile',
            missing_need: 'api surface disabled in the target profile (designed, not automated)',
            checked_rules: c.covers_rules ?? [],
          })),
        });
      }
    }
    if (readyWeb.length > 0) {
      if (profile.surfaces.web.enabled) {
        allAutoShards.push({ kind: 'web', area: areaOut.area, cases: readyWeb, allAreaCases: areaOut.cases });
      } else {
        disabledSurfaceOutputs.push({
          kind: 'web',
          area: areaOut.area,
          specs: readyWeb.map((c) => ({
            case_id: c.id,
            spec_path: null,
            state: 'not-automated' as const,
            evidence: 'designed, not automated: web surface disabled in target profile',
            missing_need: 'web surface disabled in the target profile (designed, not automated)',
            checked_rules: c.covers_rules ?? [],
          })),
        });
      }
    }
  }
  const autoShards = stageRange.automationKind
    ? allAutoShards.filter((shard) => shard.kind === stageRange.automationKind)
    : allAutoShards;

  let autoOutcomes: Array<{ shard: AutoShard; jobId: string; outcome: JobRunOutcome }> = [];
  // Stage 5 in packets (docs/adr/stage5-packet-decomposition.md); null runs one call per area and surface.
  const packetStage = automationConfig.mode !== 'packets' ? null : createPacketStage({
    workspaceDir: meta.workspaceDir,
    controlDir: meta.controlDir,
    profile,
    config: automationConfig,
    roles: { api: manifest.roles['automation-api'], web: manifest.roles['automation-web'] },
    state,
    areas: allAreaCases,
    kinds: enabledSurfaceKinds,
    flowVerification,
    contextFilesOf: (role, area) => declaredContextFiles(meta.workspaceDir, role, { area }),
    hashInputs: (contextFiles, prompt, role) => inputHash(meta.workspaceDir, contextFiles, prompt, undefined, { provider: role.provider, model: role.model }),
  });
  /** An impossible plan: it stops the stage before any model is asked. */
  const isPlanError = (error: unknown): error is Error => error instanceof PacketPlanError || error instanceof CaseExceedsContextBudgetError;
  /** What the packets need beyond the plan: how to ask a model, run a spec and open a page. */
  const packetRunOptions = async (): Promise<PacketRunOptions> => {
    const provided = opts.appBuildProvider ? await opts.appBuildProvider() : undefined;
    const bundleHash = preflight?.bundle_hash ?? undefined;
    const buildFingerprint = hashAppBuildInputs(meta.workspaceDir, normalizedAppBuild, bundleHash ? { provided: provided ?? null, bundleHash } : provided);
    // That hash exists even when nothing names the build. Then no result may pass for one of this build.
    const buildIsKnown = normalizedAppBuild !== undefined || (provided ?? null) !== null || bundleHash !== undefined
      || resolveRegularFile(meta.workspaceDir, 'inputs/app-build.json') !== null;
    const live = { controlDir: meta.controlDir, profile, allowRemoteTarget: opts.allowRemoteTarget };
    const caseRunner = (failureDetails: boolean): PacketSpecRunner => ({ workspaceDir, caseId, apiUrl, webUrl }) =>
      executeIsolatedWebCase(workspaceDir, caseId, {
        ...live,
        ...(apiUrl === undefined ? {} : { apiUrl }),
        ...(webUrl === undefined ? {} : { webUrl }),
        ...(failureDetails ? { failureDetails } : {}),
      });
    const webUrl = preflight?.web_url ?? process.env.WEB_URL;
    const apiUrl = preflight?.api_url ?? process.env.API_URL;
    const { secrets } = resolveActorEnv(profile);
    const recordLive: DiagnosticRunner = async ({ workspaceDir, caseId, kind, ...given }) => {
      const declared = (surface: 'api' | 'web'): string | undefined => (profile.surfaces[surface].enabled ? profile.surfaces[surface].base_url : undefined);
      const [api, web] = [given.apiUrl ?? apiUrl ?? declared('api'), given.webUrl ?? webUrl ?? declared('web')];
      const target = { ...(api === undefined ? {} : { apiUrl: api }), ...(web === undefined ? {} : { webUrl: web }) };
      // The proxy runs outside the jail, so it asks for itself whether it may talk to the target.
      const egress = planTargetEgress(profile, { allowRemoteTarget: opts.allowRemoteTarget, ...target });
      if ('errors' in egress) throw new Error(`the target may not be recorded: ${egress.errors.join('; ')}`);
      const recorded = recordableTargets(kind, target, preflight?.origins);
      return recorded === null ? null : recordDiagnosticRun({ ...recorded, secrets, run: (proxies) => caseRunner(false)({ workspaceDir, caseId, ...target, ...proxies }) });
    };
    const recordDiagnostic = opts.packetDiagnosticRunner ?? (opts.packetSpecRunner || opts.suiteExecutor ? undefined : recordLive);
    const injectedDeletion = opts.stimulusDeletionRunner;
    const servesOtherBuild = async (url: string | null | undefined): Promise<InfraErrorRecord | null> =>
      bundleHash && url ? checkBundleDrift(bundleHash, url, { stage: 'automation' }) : null;
    return {
      concurrency,
      appBuildSha256: buildIsKnown ? buildFingerprint : null,
      buildFingerprint,
      verify: {
        enforceDesign,
        runSpec: opts.packetSpecRunner ?? caseRunner(true),
        runDeletion: injectedDeletion ? ({ workspaceDir, caseId, ...target }) => injectedDeletion(workspaceDir, caseId, target) : opts.packetSpecRunner ?? caseRunner(false),
        ...(opts.ephemeralTargetProvider ? { freshInstance: opts.ephemeralTargetProvider } : {}),
        ...(recordDiagnostic ? { recordDiagnostic } : {}),
        checkInstance: async (target, request) => {
          const problems = instanceAddressProblems(target, request.kind);
          if (problems.length > 0) return { code: 'preflight_failed', message: `the fresh instance cannot be used: ${problems.join('; ')}` };
          const egress = planTargetEgress(profile, { allowRemoteTarget: opts.allowRemoteTarget, apiUrl: target.apiUrl, webUrl: target.webUrl });
          if ('errors' in egress) return { code: 'preflight_failed', message: `the fresh instance is no allowed target: ${egress.errors.join('; ')}` };
          return servesOtherBuild(target.webUrl);
        },
      },
      confirmBuild: () => servesOtherBuild(preflight?.web_url),
      capture: opts.atlasCapture ?? (opts.suiteExecutor ? null : ariaSnapshotCapture(profile, {
        workspaceDir: meta.workspaceDir,
        controlDir: meta.controlDir,
        allowRemoteTarget: opts.allowRemoteTarget,
        ...(webUrl ? { webUrl } : {}),
        ...(apiUrl ? { apiUrl } : {}),
      })),
      ...(webUrl ? { webUrl } : {}),
      secrets,
      runJob: ({ gate, ...request }) => runJobWithGate({
        ...request,
        gate: (value, _res, gateOptions) => gate(value, gateOptions),
        meta,
        state,
        adapters: opts.adapters,
        allowFallback,
        defaultTimeoutSeconds: manifest.opencode_timeout_seconds,
        manifest,
        providers,
        prices,
        effectiveBudget,
        allowRemoteTarget: opts.allowRemoteTarget,
        zeroTurnBackoffMs: opts.zeroTurnBackoffMs,
        yieldZeroTurnRetry: true,
      }),
      pool: (items, worker) => runPool(items, concurrency, worker),
      save: () => saveRunState(meta.controlDir, state),
      onNewOutput: () => invalidateVerifyStamp(meta.controlDir, state),
    };
  };
  /**
   * Runs Stage 5 in packets and reports it as if every area and surface had been one
   * job. It returns the error of an impossible plan: the plan covers the whole
   * workspace, so it can also fail when this range has no area to report it for.
   */
  const runPacketStage = async (stage: NonNullable<typeof packetStage>): Promise<typeof autoOutcomes | Error> => {
    let results: Awaited<ReturnType<typeof stage.run>>;
    try {
      results = await stage.run(autoShards, await packetRunOptions());
    } catch (error) {
      if (!isPlanError(error)) throw error;
      return error;
    }
    for (const { outcome } of results) {
      if (outcome.kind !== 'infra_error') continue;
      recordPreflight({ status: 'failed', checked_at: new Date().toISOString(), error: outcome.record });
      state.pausedReason = outcome.record.message;
      saveRunState(meta.controlDir, state);
      throw new InfraError(outcome.record);
    }
    return results.flatMap(({ shard, jobId, outcome }): typeof autoOutcomes => {
      const planned = autoShards.find((entry) => entry.kind === shard.kind && entry.area === shard.area)!;
      if (outcome.kind === 'pending_external') {
        return outcome.jobIds.map((id) => ({ shard: planned, jobId: id, outcome: { kind: 'pending_external', requestPath: state.jobs[id]?.externalRequestPath ?? '' } }));
      }
      // It stopped because of another area, and that one says why.
      if (outcome.kind === 'stopped' || outcome.kind === 'infra_error') return [];
      return [{ shard: planned, jobId, outcome }];
    });
  };
  const shardFlowFor = (shard: AutoShard): Record<string, string[]> =>
    Object.fromEntries(shard.cases.filter((c) => flowVerification[c.id]).map((c) => [c.id, flowVerification[c.id]]));
  if (inRange('automation')) {
    await assertNoBundleDrift('automation');
    if (staleInputs.length > 0) return failStale();
    for (const output of disabledSurfaceOutputs) {
      writeRegularFile(
        meta.workspaceDir,
        `work/automation/${output.kind}-${output.area}.json`,
        JSON.stringify(output, null, 2) + '\n',
      );
    }
    restorePreFlow();
    state.stage = 'automation';
    state.pausedReason = null;
    saveRunState(meta.controlDir, state);
    for (const output of disabledSurfaceOutputs) {
      const roleId = output.kind === 'api' ? 'automation-api' : 'automation-web';
      const role = manifest.roles[roleId];
      markJobSkipped(state, {
        jobId: `${roleId}:${output.area}`,
        role: roleId,
        provider: role.provider,
        model: role.model,
        outputPath: `work/automation/${output.kind}-${output.area}.json`,
        area: output.area,
        skipReason: 'surface-out-of-scope',
      });
    }
    saveRunState(meta.controlDir, state);

    const packetOutcomes = packetStage ? await runPacketStage(packetStage) : null;
    if (packetOutcomes instanceof Error) {
      const { message } = packetOutcomes;
      // An area that was done belongs to cases that could be planned. Nobody may take it for the answer to these.
      for (const { kind, area } of autoShards) {
        const rollUp = state.jobs[`automation-${kind}:${area}`];
        if (rollUp?.aggregates !== undefined) Object.assign(rollUp, { status: 'failed', lastError: message });
      }
      state.pausedReason = message;
      saveRunState(meta.controlDir, state);
      return { status: 'failed', stage: state.stage, message, state, stageRange };
    }
    autoOutcomes = packetOutcomes ?? await runPool(autoShards, concurrency, async (shard) => {
      const roleId = shard.kind === 'api' ? 'automation-api' : 'automation-web';
      const role = manifest.roles[roleId];
      const jobId = `${roleId}:${shard.area}`;
      const outputPath = `work/automation/${shard.kind}-${shard.area}.json`;
      const shardFlow = shardFlowFor(shard);
      const r = await runJobWithGate({
        jobId,
        role,
        area: shard.area,
        outputPath,
        contextFiles: declaredContextFiles(meta.workspaceDir, role, { area: shard.area }),
        buildPrompt: (errs) => buildAutomationPrompt(role, shard.kind, shard.area, shard.cases, outputPath, errs, shardFlow, profile),
        routesWarnings: true,
        gate: (v, _res, { routeWarnings }) => {
          const gateOptions = { routeWarnings, flowVerificationCases: new Set(Object.keys(shardFlow)), profile };
          return stimulusDeletionRunner
            ? checkAutomationAreaGate(v, shard.cases, meta.workspaceDir, shard.allAreaCases, {
                ...gateOptions,
                verifyStimulusDeletion: (testCase, specPath) =>
                  runStimulusDeletionCheck({ workspaceDir: meta.workspaceDir, specPath, testCase, specRun: stimulusDeletionRunner }),
              })
            : checkAutomationAreaGate(v, shard.cases, meta.workspaceDir, shard.allAreaCases, gateOptions);
        },
        meta,
        state,
        adapters: opts.adapters,
        allowFallback,
        defaultTimeoutSeconds: manifest.opencode_timeout_seconds,
        manifest,
        providers,
        prices,
        effectiveBudget,
        allowRemoteTarget: opts.allowRemoteTarget,
      });
      return { shard, jobId, outcome: r };
    });

    const nonDoneAuto = autoOutcomes.filter((x) => x.outcome.kind !== 'done');
    if (nonDoneAuto.length > 0) {
      const budgetPaused = nonDoneAuto.find((x) => x.outcome.kind === 'paused_budget');
      const rateLimited = nonDoneAuto.find((x) => x.outcome.kind === 'paused_rate_limit');
      const pendingExt = nonDoneAuto.filter((x) => x.outcome.kind === 'pending_external');
      if (budgetPaused && budgetPaused.outcome.kind === 'paused_budget') {
        state.pausedReason = budgetPaused.outcome.reason;
        saveRunState(meta.controlDir, state);
        return { status: 'paused_budget', stage: state.stage, message: budgetPaused.outcome.reason, state, stageRange };
      }
      if (rateLimited && rateLimited.outcome.kind === 'paused_rate_limit') {
        state.pausedReason = rateLimited.outcome.reason;
        saveRunState(meta.controlDir, state);
        return { status: 'paused_rate_limit', stage: state.stage, message: rateLimited.outcome.reason, state, stageRange };
      }
      if (pendingExt.length > 0) {
        state.pausedReason = `awaiting external automation jobs: ${pendingExt.map((x) => x.jobId).join(', ')}`;
        saveRunState(meta.controlDir, state);
        return {
          status: 'pending_external',
          stage: state.stage,
          message: state.pausedReason,
          state,
          pendingExternalJobs: pendingExt.map((x) => x.jobId),
          stageRange,
        };
      }
      const firstFail = nonDoneAuto[0].outcome;
      const msg = firstFail.kind === 'failed' ? firstFail.reason : 'automation failed';
      state.pausedReason = msg;
      saveRunState(meta.controlDir, state);
      return { status: 'failed', stage: state.stage, message: msg, state, stageRange };
    }

    for (const { shard, outcome } of autoOutcomes) {
      removeStaleSiblings(meta.workspaceDir, state.auditRework?.areas[shard.area], (outcome as { kind: 'done'; value: AutomationAreaOutput }).value);
    }

    if (stageRange.to === 'automation') {
      writeStageReport();
      return {
        status: 'completed',
        stage: 'automation',
        message: 'Stage-limited run completed after automation.',
        state,
        stageRange,
      };
    }
  } else {
    for (const shard of autoShards) {
      const roleId = shard.kind === 'api' ? 'automation-api' : 'automation-web';
      const role = manifest.roles[roleId];
      const jobId = `${roleId}:${shard.area}`;
      const relative = `work/automation/${shard.kind}-${shard.area}.json`;
      // The ready cases and the flow-verification decisions reach the role
      // through its prompt: the input hash proves the specs answer them.
      pushStale(checkSkippedJob(meta.workspaceDir, state, {
        stage: 'automation',
        jobId,
        outputPath: relative,
        inputHash: packetStage ? () => {
          try {
            return packetStage.rollUpInputHash(shard.kind, shard.area);
          } catch (error) {
            // Cases that cannot be planned are not the cases this output answers.
            if (isPlanError(error)) return '';
            throw error;
          }
        } : () => inputHash(
          meta.workspaceDir,
          declaredContextFiles(meta.workspaceDir, role, { area: shard.area }),
          buildAutomationPrompt(role, shard.kind, shard.area, shard.cases, relative, [], shardFlowFor(shard), profile),
          undefined,
          { provider: role.provider, model: role.model },
        ),
        promptInputs: 'ready-cases-or-flow-decisions',
      }));
      const loaded = readRequiredArtifact<AutomationAreaOutput>(
        meta.workspaceDir,
        relative,
        validateAutomationManifest,
        `saved automation output for ${shard.kind} ${shard.area}`,
      );
      if ('error' in loaded) return missingPrerequisite('automation', jobId, relative, loaded.error);
      if (loaded.value.kind !== shard.kind || loaded.value.area !== shard.area) {
        return missingPrerequisite(
          'automation',
          jobId,
          relative,
          `saved automation output ${relative} names ${loaded.value.kind}/${loaded.value.area}, expected ${shard.kind}/${shard.area}`,
        );
      }
      for (const specPath of loaded.value.specs.flatMap((entry) => [entry.spec_path, ...(entry.extra_spec_paths ?? [])])) {
        if (typeof specPath !== 'string' || specPath.trim() === '') continue;
        const normalizedSpec = specPath.trim().replaceAll('\\', '/').replace(/^\.\/+/, '');
        if (!normalizedSpec.startsWith('e2e/web/') || !resolveRegularFile(meta.workspaceDir, normalizedSpec)) {
          pushStale({
            stage: 'automation',
            jobId,
            outputPath: relative,
            reason: `automated spec is missing or not a regular file under e2e/web/: ${specPath}`,
            changedSources: [specPath],
          });
        }
      }
      autoOutcomes.push({ shard, jobId, outcome: { kind: 'done', value: loaded.value } });
    }
  }

  // ------------------------------------------------------------------ Stage 6: Deterministic Execution & Evidence Packets
  const evidenceDir = path.join(meta.workspaceDir, 'work', 'evidence');
  const readPacket = (caseId: string): EvidencePacket | null => {
    try { return readJsonOpt<EvidencePacket>(path.join(evidenceDir, `${caseId}.json`)); } catch { return null; }
  };
  let execRes: SuiteExecutionResult;
  let caseExecutions: Record<string, string>;
  let executionId: string;
  let specHash = '';
  let flagsHash = '';
  let executionFlags: unknown;
  let appBuildHash = '';
  const caseById = new Map(allCases.map((c) => [c.id, c]));
  const enabledCaseIds = new Set(
    allCases
      .filter((c) => (c.type === 'api' ? profile.surfaces.api.enabled : profile.surfaces.web.enabled))
      .map((c) => c.id),
  );
  const filterByEnabledSurfaces = enabledSurfaceKinds.length < 2;
  // A draft that never passed its checks lies in e2e/web like any other spec. It must not run: a
  // lucky pass would read as a verified case. The manifests on disk also name cases of a kind or
  // area that this range left out.
  const unverified = inspectUnverifiedCases(meta.workspaceDir);
  const unverifiedCaseIds = new Set([
    ...unverified.cases,
    ...autoOutcomes.flatMap((x) => unverifiedEntries((x.outcome as { value?: unknown }).value)),
  ].map((entry) => entry.case_id));
  const currentSpecOrder = (order: { suite?: 'regression' } = {}): string[] => {
    const ids = workspaceSpecCaseOrder(meta.workspaceDir, order);
    return ids.filter((id) => (!filterByEnabledSurfaces || enabledCaseIds.has(id)) && !unverifiedCaseIds.has(id));
  };
  const specCaseOrder = currentSpecOrder();
  const suiteSelection: SuiteSelectionResult = selectSuiteCases(allCases, validatedSuite, {
    runnableCaseIds: [...new Set(specCaseOrder)].sort(),
    knownTicketKeys: allTicketKeys,
    unverifiedCaseIds,
  });
  /**
   * The cases this execution names to the runner; null runs every spec. A full suite becomes a list
   * once a case is unverified, because the runner itself knows no reason to leave out a spec.
   */
  const executionCaseIds = suiteSelection.selectedCaseIds ?? (unverifiedCaseIds.size === 0
    ? null
    : [...new Set(currentSpecOrder(usesBenchRunner(profile) ? { suite: 'regression' } : {}))]);
  const suiteSelectionEmpty = executionCaseIds !== null && executionCaseIds.length === 0;
  /** The reset plan of the specs as they are now; an accepted rework can add one. */
  const planTestData = (): WorkspaceTestDataPlan => resolveWorkspaceTestDataPlan(
    meta.workspaceDir,
    predictedSpecSequence(currentSpecOrder(executionCaseIds === null ? { suite: 'regression' } : {}), executionCaseIds),
    allCases,
    { resetPolicy: explicitResetPolicy },
  );
  const testDataPlan = planTestData();
  const resetPlanMatches = (summary: RunState['executionSummary'] | undefined): boolean => {
    const hash = summary?.resetPlanHash;
    if (typeof hash === 'string' && hash.length > 0) return hash === testDataPlan.resetPlanHash;
    // A legacy summary without the hash is reusable only for the old default:
    // per-spec resets and no inputs/test-data.json.
    return testDataPlan.resetPolicy === 'per-spec' && !testDataPlan.configPresent;
  };
  const suiteSelectionContext: SuiteSelectionContext = {
    mode: suiteSelection.mode,
    caseIds: executionCaseIds,
    flows: suiteSelection.selectedFlows,
    hardGate: suiteSelection.hardGate,
    resetPolicy: testDataPlan.resetPolicy,
    resetPlan: testDataPlan.decisions,
  };
  // The Stage 6 application-build fingerprint. The served bundle is part of it
  // when pre-flight read one; a range that never touches the target keeps the
  // bundle recorded with the execution it reuses.
  const stageSixAppBuildHash = async (): Promise<string> => {
    const provided = opts.appBuildProvider ? await opts.appBuildProvider() : undefined;
    const bundleHash = preflight?.status === 'skipped' ? state.executionSummary?.bundle_hash : preflight?.bundle_hash;
    return hashAppBuildInputs(meta.workspaceDir, normalizedAppBuild, bundleHash ? { provided: provided ?? null, bundleHash } : provided);
  };
  const failExecution = (message: string): EngineOutcome => {
    state.pausedReason = message;
    saveRunState(meta.controlDir, state);
    return { status: 'failed', stage: state.stage, message, state, stageRange };
  };
  const failEmptySuite = (): EngineOutcome => failExecution(
    `suite selection for mode "${suiteSelection.mode}" matched zero runnable ready cases; refusing to run an empty suite` +
    (unverifiedCaseIds.size === 0 ? '' : ` (left out as unverified: ${[...unverifiedCaseIds].sort().join(', ')})`),
  );
  /** Why some unverified cases have no result: for triage in a file, and for a person in the state and the run report. */
  const stageNotes = (): ReturnType<typeof stage5Notes> =>
    packetStage ? stage5Notes(meta.controlDir, autoOutcomes.map((x) => (x.outcome as { kind: 'done'; value: AutomationAreaOutput }).value)) : new Map();
  const recordNotReached = (notes: ReturnType<typeof stage5Notes>, id: string | null): void => {
    const cases = writeNotReached(meta.workspaceDir, notes, id);
    if (cases.length === 0) delete state.notReached;
    else state.notReached = { execution_id: id, cases };
  };
  /** Whether a saved execution left out the same unverified cases as one would now. */
  const sameUnverifiedCases = (summary: RunState['executionSummary'] | undefined): boolean =>
    JSON.stringify([...(summary?.unverifiedCases ?? [])].sort()) === JSON.stringify([...unverifiedCaseIds].sort());

  if (inRange('execution')) {
    if (staleInputs.length > 0) return failStale();
    opts.onSuiteSelection?.(suiteSelection);
    restorePreFlow();
    state.stage = 'execution';
    state.pausedReason = null;
    saveRunState(meta.controlDir, state);
    // A manifest that nobody can read is a broken input of this stage, not a failure of the application or its tests.
    if (unverified.problems.length > 0) return missingPrerequisite('automation', 'automation', 'work/automation', unverified.problems.join('; '));
    const drafts = misnamedDrafts(meta.workspaceDir, unverified.cases);
    if (drafts.length > 0) return failExecution(`the specs to leave out as unverified are not known, so nothing runs: ${drafts.join('; ')}`);
    if (suiteSelectionEmpty) {
      // Nothing runs, so this is the only word a person gets on why no case has a result.
      recordNotReached(stageNotes(), null);
      const failed = failEmptySuite();
      if (state.notReached) writeStageReport();
      return failed;
    }
    await assertNoBundleDrift('execution');
    opts.onResetPlan?.(testDataPlan);

    // Checkpoint (Day 10): an execution is reused while the specs, the
    // scenario's flags, the application build, the suite selection and the
    // test data reset plan are unchanged; otherwise a new execution id runs
    // the selected suite.
    specHash = hashSpecInputs(meta.workspaceDir);
    const flagsProvider = opts.flagsProvider ?? (opts.suiteExecutor || !usesBenchRunner(profile) ? undefined : defaultLiveFlagsProvider);
    executionFlags = flagsProvider ? await flagsProvider() : undefined;
    flagsHash = hashFlagInputs(meta.workspaceDir, meta.scenario, executionFlags);
    appBuildHash = await stageSixAppBuildHash();
    const prior = state.executionSummary;
    const priorSuiteHash = prior?.suiteSelectionHash;
    const priorSuiteSelectionOk =
      typeof priorSuiteHash === 'string' && priorSuiteHash.length > 0
        ? priorSuiteHash === suiteSelection.selectionHash
        : suiteSelection.mode === 'regression' &&
          (prior?.suiteMode === undefined || prior.suiteMode === 'regression');
    const reusable = Boolean(
      prior &&
      prior.executionId &&
      prior.specHash === specHash &&
      prior.flagsHash === flagsHash &&
      typeof prior.appBuildHash === 'string' &&
      prior.appBuildHash.length > 0 &&
      prior.appBuildHash === appBuildHash &&
      priorSuiteSelectionOk &&
      sameUnverifiedCases(prior) &&
      resetPlanMatches(prior) &&
      prior.caseOutcomes &&
      prior.caseExecutions &&
      prior.failingCases.every((caseId) => readPacket(caseId)?.execution_id === prior.caseExecutions?.[caseId]),
    );
    if (reusable && prior?.caseOutcomes && prior.caseExecutions) {
    const records: RunRecord[] = Object.entries(prior.caseOutcomes).map(([caseId, outcome]) =>
      outcome === 'failed' ? readPacket(caseId)!.run_record : { caseId, ok: true });
    execRes = {
      total: records.length,
      passed: records.filter((r) => r.ok).length,
      failed: records.filter((r) => !r.ok).length,
      failingCases: [...prior.failingCases],
      evidencePackets: Object.fromEntries(prior.failingCases.map((caseId) => [caseId, `work/evidence/${caseId}.json`])),
      records,
      executionId: prior.executionId,
    };
    caseExecutions = { ...prior.caseExecutions };
    // The list keeps the execution it was written for, so nothing that read it counts as out of date.
    recordNotReached(stageNotes(), state.notReached?.execution_id ?? prior.executionId);
  } else {
    const newExecutionId = `exec-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    // The pre-audit snapshot and verify stamp described the earlier execution:
    // Stage 8 and Stage 9 write new ones for this execution.
    fs.rmSync(path.join(meta.controlDir, 'snapshots', 'pre-audit'), { recursive: true, force: true });
    fs.rmSync(path.join(meta.controlDir, 'verify-stamp.json'), { force: true });
    state.verifyStampPath = undefined;
    // Packets and snapshots of an earlier execution must not be read as this one's.
    if (fs.existsSync(evidenceDir)) {
      for (const name of fs.readdirSync(evidenceDir)) {
        if (name.endsWith('.json') || name.endsWith('.aria-snapshot.md')) fs.rmSync(path.join(evidenceDir, name), { force: true });
      }
    }
    const executed = opts.suiteExecutor
      ? await opts.suiteExecutor(meta.workspaceDir, suiteSelectionContext)
      : await executeLiveWebSuite(meta.workspaceDir, {
          controlDir: meta.controlDir,
          ...(executionCaseIds === null
            ? { suite: 'regression' }
            : { caseIds: executionCaseIds, ...(suiteSelection.selectedCaseIds === null ? { label: 'regression' } : {}) }),
          ...(filterByEnabledSurfaces ? { allowedCaseIds: enabledCaseIds } : {}),
          resetPolicy: testDataPlan.resetPolicy,
          resetPlan: testDataPlan.decisions,
          profile,
          allowRemoteTarget: opts.allowRemoteTarget,
        });
    // Whatever an executor ran beyond its list: no result of an unverified draft becomes evidence.
    const records = executed.filter((record) => !unverifiedCaseIds.has(record.caseId));
    // A run that failed around a test is not a result: stop before it becomes
    // evidence that a model is paid to triage.
    const stopOnInfraError = (failure: InfraErrorRecord | undefined, caseId: string): void => {
      if (!failure) return;
      const record: InfraErrorRecord = { ...failure, stage: 'execution', case_id: caseId };
      recordPreflight({ status: 'failed', checked_at: new Date().toISOString(), error: record });
      state.pausedReason = record.message;
      saveRunState(meta.controlDir, state);
      throw new InfraError(record);
    };
    for (const record of records) stopOnInfraError(record.infraError, record.caseId);
    let rerunsByCase: Record<string, RerunAttempt[]> = {};
    if (records.some((record) => !record.ok) && (!opts.suiteExecutor || opts.caseRerunExecutor)) {
      // A fake suite executor is used heavily by unit tests. Do not silently
      // start a live broker in those tests unless a fake rerun executor is set.
      rerunsByCase = await rerunFailingCases(meta.workspaceDir, records, {
        executor: opts.caseRerunExecutor,
        maxReruns: opts.maxReruns,
        controlDir: meta.controlDir,
        ...(opts.caseRerunExecutor ? {} : { profile, allowRemoteTarget: opts.allowRemoteTarget }),
      });
    }
    for (const [caseId, attempts] of Object.entries(rerunsByCase)) {
      stopOnInfraError(attempts.find((attempt) => attempt.infraError)?.infraError, caseId);
    }
    // Results of a suite that ran against a changed bundle are not evidence.
    await assertNoBundleDrift('execution');
    const notes = stageNotes();
    execRes = buildEvidencePackets(meta.workspaceDir, records, allCases, inventory, rerunsByCase, {
      executionId: newExecutionId,
      ...(packetStage ? { notes } : {}),
    });
    // A case that has no result has no packet either, so triage would never hear why.
    recordNotReached(notes, newExecutionId);
    caseExecutions = Object.fromEntries(records.map((record) => [record.caseId, newExecutionId]));
  }
  const aggregatedCaseOutcomes: Record<string, 'passed' | 'failed'> = {};
  for (const record of execRes.records) {
    if (aggregatedCaseOutcomes[record.caseId] !== 'failed') {
      aggregatedCaseOutcomes[record.caseId] = record.ok ? 'passed' : 'failed';
    }
  }
  executionId = execRes.executionId;
  // Other failures may need the other way to explain them.
  if (!reusable) delete state.triage_mode;
  state.executionSummary = {
    total: execRes.total,
    passed: execRes.passed,
    failed: execRes.failed,
    failingCases: execRes.failingCases,
    executionId,
    specHash,
    flagsHash,
    ...(executionFlags === undefined ? {} : { liveFlags: executionFlags }),
    appBuildHash,
    ...(preflight ? { preflight: preflight.status, bundle_hash: preflight.bundle_hash, api_url: preflight.api_url } : {}),
    ...(normalizedAppBuild !== undefined ? { appBuild: normalizedAppBuild } : {}),
    suiteMode: suiteSelection.mode,
    selectedCases: suiteSelection.selectedCaseIds,
    selectedFlows: suiteSelection.selectedFlows,
    suiteSelectionHash: suiteSelection.selectionHash,
    hardGate: suiteSelection.hardGate,
    missingTicketLink: suiteSelection.missingTicketLink,
    resetPolicy: testDataPlan.resetPolicy,
    resetPlanHash: testDataPlan.resetPlanHash,
    ...(unverifiedCaseIds.size === 0 ? {} : { unverifiedCases: [...unverifiedCaseIds].sort() }),
    caseOutcomes: aggregatedCaseOutcomes,
    caseExecutions,
    ranAt: reusable && prior ? prior.ranAt : new Date().toISOString(),
  };
  saveRunState(meta.controlDir, state);

  // ------------------------------------------------------------------ Stage 6b: Post-flow testability settlement
  // A pre-flow judge cannot settle a feature that appears only after earlier
  // steps. Each such case ran its own steps in Stage 6; when the flow reached
  // the step that needs the test id, the same judge settles it from the full
  // post-flow aria snapshot of that execution. A flow that stopped earlier
  // draws no verdict: the case stays a failing case for triage.
  const flowReached = (caseId: string, testId: string): boolean => {
    const packet = readPacket(caseId);
    if (!packet || packet.execution_id !== caseExecutions[caseId] || !packet.aria_snapshot_ref) return false;
    if (!fs.existsSync(path.join(meta.workspaceDir, packet.aria_snapshot_ref))) return false;
    if (packet.run_record.ok) return true;
    const c = caseById.get(caseId);
    const stepIndex = c ? c.steps.findIndex((step) => (step.ui_testids ?? []).includes(testId)) : -1;
    if (stepIndex < 0 || !c) return false;
    const error = packet.run_record.error ?? '';
    const laterItems = c.steps.slice(stepIndex).flatMap((step) => (step.items ?? []).map((item) => item.id));
    return error.includes(testId) || laterItems.some((id) => error.includes(id));
  };
  const postFlowEntries = flowDecisions.flatMap((d) => {
    const caseId = flowCases(d).find((id) => flowReached(id, d.test_id));
    if (!caseId) return [];
    const snapshotRef = `work/evidence/${caseId}.aria-snapshot.md`;
    return [{ decision: d, caseId, snapshotRef, executionId: caseExecutions[caseId] }];
  });
  if (postFlowEntries.length === 0) {
    // No post-flow pass in this execution: a pass from an earlier execution
    // is neither pending nor current, and its files must not be stamped.
    if (state.jobs['testability-judge:post-flow']) {
      markJobSkipped(state, {
        jobId: 'testability-judge:post-flow',
        role: 'testability-judge',
        provider: testabilityRole.provider,
        model: testabilityRole.model,
        outputPath: 'work/testability-post-flow.json',
      });
    }
    fs.rmSync(path.join(meta.workspaceDir, 'work', 'testability-post-flow.json'), { force: true });
    fs.rmSync(path.join(meta.workspaceDir, postFlowEvidence), { force: true });
    saveRunState(meta.controlDir, state);
  }
  if (flowDecisions.length > 0) {
    const entries = postFlowEntries;
    let settledDecisions: TestabilityOutput['decisions'] = [];
    if (entries.length > 0) {
      writeJsonFile(path.join(meta.workspaceDir, postFlowEvidence), {
        stage: 'post-flow',
        missing: entries.map((e) => ({
          test_id: e.decision.test_id,
          screen: e.decision.screen,
          route: e.decision.route,
          cases: [e.caseId],
          execution_id: e.executionId,
          post_flow_snapshot_ref: e.snapshotRef,
        })),
        page_text: Object.fromEntries(entries.map((e) => [e.decision.test_id, fs.readFileSync(path.join(meta.workspaceDir, e.snapshotRef), 'utf8')])),
      });
      const settledMissing = entries.map((e) => ({ test_id: e.decision.test_id, cases: [e.caseId], routes: [e.decision.route] }));
      const postResult = await runJobWithGate({
        jobId: 'testability-judge:post-flow',
        role: testabilityRole,
        outputPath: 'work/testability-post-flow.json',
        contextFiles: declaredContextFiles(meta.workspaceDir, testabilityRole).filter((file) => file !== preFlowEvidence),
        buildPrompt: (errs) => buildTestabilityPrompt(testabilityRole, postFlowEvidence, 'work/testability-post-flow.json', errs, 'post-flow'),
        gate: (value) => checkTestabilityGate(value, settledMissing, {
          cases: allCases,
          stage: 'post-flow',
          workspaceDir: meta.workspaceDir,
          caseExecutionIds: caseExecutions,
        }),
        meta,
        state,
        adapters: opts.adapters,
        allowFallback,
        defaultTimeoutSeconds: manifest.opencode_timeout_seconds,
        manifest,
        providers,
        prices,
        effectiveBudget,
        allowRemoteTarget: opts.allowRemoteTarget,
        executionId,
      });
      if (postResult.kind !== 'done') {
        state.pausedReason = postResult.kind === 'pending_external' ? postResult.requestPath : postResult.reason;
        saveRunState(meta.controlDir, state);
        return {
          status: postResult.kind,
          stage: state.stage,
          message: postResult.kind === 'pending_external' ? 'awaiting external job: testability-judge:post-flow' : postResult.reason,
          state,
          pendingExternalJobs: postResult.kind === 'pending_external' ? ['testability-judge:post-flow'] : undefined,
          stageRange,
        };
      }
      settledDecisions = (postResult.value as TestabilityOutput).decisions.map((d) => ({ ...d, stage: 'post-flow' as const }));
    }
    // Only settled verdicts go on to triage and the inbox.
    testabilityOut = {
      decisions: [...preFlowOut.decisions.filter((d) => d.verdict !== 'needs-flow-verification'), ...settledDecisions],
    };
    writeRegularFile(meta.workspaceDir, 'work/testability.json', JSON.stringify(testabilityOut, null, 2) + '\n');
  }
    if (stageRange.to === 'execution') {
      writeStageReport();
      return {
        status: 'completed',
        stage: 'execution',
        message: 'Stage-limited run completed after execution.',
        state,
        stageRange,
      };
    }
  } else {
    const summary = state.executionSummary;
    const missingFields = !summary
      ? ['executionSummary']
      : [
          ...(typeof summary.executionId === 'string' && summary.executionId.length > 0 ? [] : ['executionId']),
          ...(summary.caseOutcomes && typeof summary.caseOutcomes === 'object' ? [] : ['caseOutcomes']),
          ...(summary.caseExecutions && typeof summary.caseExecutions === 'object' ? [] : ['caseExecutions']),
          ...(Array.isArray(summary.failingCases) ? [] : ['failingCases']),
        ];
    if (!summary || missingFields.length > 0 || !summary.caseOutcomes || !summary.caseExecutions) {
      staleInputs.push({
        stage: 'execution',
        jobId: 'execution',
        outputPath: 'state.json',
        reason: `Stage 6 execution summary is missing or incomplete (${missingFields.join(', ')})`,
        changedSources: missingFields.map((field) => (field === 'executionSummary' ? 'execution-summary' : field)),
      });
      return failStale();
    }
    // The execution is reused only while a fresh Stage 6 would reuse it.
    const flagsProvider = opts.flagsProvider ?? (opts.suiteExecutor || !usesBenchRunner(profile) ? undefined : defaultLiveFlagsProvider);
    let currentFlags = flagsProvider ? await flagsProvider() : undefined;
    // A range that never reaches the target may run with no server: unreadable
    // live flags then keep the ones recorded with the execution. A backend that
    // answers is still compared.
    const unreadable = typeof currentFlags === 'object' && currentFlags !== null && 'unavailable' in currentFlags;
    if (unreadable && preflight?.status === 'skipped' && summary.liveFlags !== undefined) currentFlags = summary.liveFlags;
    const currentFlagsHash = hashFlagInputs(meta.workspaceDir, meta.scenario, currentFlags);
    const currentAppBuildHash = await stageSixAppBuildHash();
    const changed: string[] = [];
    if (summary.specHash !== hashSpecInputs(meta.workspaceDir)) changed.push('specs');
    if (summary.flagsHash !== currentFlagsHash) changed.push('flags');
    if (typeof summary.appBuildHash !== 'string' || summary.appBuildHash.length === 0 || summary.appBuildHash !== currentAppBuildHash) {
      changed.push('app-build');
    }
    const priorSuiteHash = summary.suiteSelectionHash;
    const suiteSelectionMatches =
      typeof priorSuiteHash === 'string' && priorSuiteHash.length > 0
        ? priorSuiteHash === suiteSelection.selectionHash
        : suiteSelection.mode === 'regression' &&
          (summary.suiteMode === undefined || summary.suiteMode === 'regression');
    if (!suiteSelectionMatches) changed.push('suite-selection');
    if (!sameUnverifiedCases(summary)) changed.push('unverified-cases');
    if (!resetPlanMatches(summary)) changed.push('test-data-reset-plan');
    const packets = new Map<string, EvidencePacket>();
    for (const caseId of summary.failingCases) {
      const packet = readJsonFile<EvidencePacket>(meta.workspaceDir, `work/evidence/${caseId}.json`);
      const ariaOk =
        packet?.aria_snapshot_ref === undefined ||
        (typeof packet.aria_snapshot_ref === 'string' && Boolean(resolveRegularFile(meta.workspaceDir, packet.aria_snapshot_ref)));
      if (packet && packet.execution_id === summary.caseExecutions[caseId] && packet.run_record?.caseId === caseId && ariaOk) {
        packets.set(caseId, packet);
      }
    }
    const failedOutcomes = Object.entries(summary.caseOutcomes).filter(([, outcome]) => outcome === 'failed').map(([caseId]) => caseId);
    if (
      packets.size !== summary.failingCases.length ||
      failedOutcomes.length !== summary.failingCases.length ||
      failedOutcomes.some((caseId) => !packets.has(caseId))
    ) {
      changed.push('evidence');
    }
    if (changed.length > 0) {
      staleInputs.push({
        stage: 'execution',
        jobId: 'execution',
        outputPath: 'state.json',
        reason: `Stage 6 execution is stale: ${changed.join(', ')} changed since ${summary.executionId}`,
        changedSources: changed,
      });
      return failStale();
    }
    opts.onSuiteSelection?.(suiteSelection);
    opts.onResetPlan?.(testDataPlan);
    executionId = summary.executionId;
    specHash = summary.specHash;
    flagsHash = summary.flagsHash;
    appBuildHash = summary.appBuildHash ?? '';
    const records: RunRecord[] = Object.entries(summary.caseOutcomes).map(([caseId, outcome]) =>
      outcome === 'failed' ? packets.get(caseId)!.run_record : { caseId, ok: true });
    execRes = {
      total: records.length,
      passed: records.filter((r) => r.ok).length,
      failed: records.filter((r) => !r.ok).length,
      failingCases: [...summary.failingCases],
      evidencePackets: Object.fromEntries(summary.failingCases.map((caseId) => [caseId, `work/evidence/${caseId}.json`])),
      records,
      executionId: summary.executionId,
    };
    caseExecutions = { ...summary.caseExecutions };
    // Stage 6b of this execution: a post-flow settlement on disk must be the
    // judge's answer for this very execution.
    const postFlow = readOptionalArtifact<TestabilityOutput>(
      meta.workspaceDir,
      'work/testability-post-flow.json',
      validateTestabilityOutput,
      'post-flow testability output',
    );
    if (postFlow.state === 'error') {
      return missingPrerequisite('testability', 'testability-judge:post-flow', 'work/testability-post-flow.json', postFlow.error);
    }
    const postFlowJob = state.jobs['testability-judge:post-flow'];
    // If an unrelated case was repaired under a newer executionId while every
    // flow-verification case still belongs to postFlowJob's execution, the
    // existing post-flow settlement remains valid for this execution.
    const flowCaseIds = flowDecisions.flatMap((d) => flowCases(d));
    const flowExecutions = [...new Set(flowCaseIds.map((id) => caseExecutions[id]).filter((id): id is string => Boolean(id)))];
    const postFlowExpectedExecution =
      postFlowJob?.status === 'done' &&
      postFlowJob.executionId &&
      flowExecutions.length > 0 &&
      flowExecutions.every((id) => id === postFlowJob.executionId)
        ? postFlowJob.executionId
        : executionId;
    if (postFlow.state === 'ok' || (postFlowJob && postFlowJob.status !== 'skipped')) {
      // A settlement on disk, or a post-flow pass that never finished, must
      // be a finished pass for the flow cases' execution (Stage 6b marks a pass
      // with no entries skipped and removes its file).
      pushStale(checkSkippedJob(meta.workspaceDir, state, {
        stage: 'testability',
        jobId: 'testability-judge:post-flow',
        outputPath: 'work/testability-post-flow.json',
        executionId: postFlowExpectedExecution,
      }));
    }
    if (flowDecisions.length > 0) {
      const settled = postFlow.state === 'ok'
        ? postFlow.value.decisions.map((d) => ({ ...d, stage: 'post-flow' as const }))
        : [];
      testabilityOut = {
        decisions: [...preFlowOut.decisions.filter((d) => d.verdict !== 'needs-flow-verification'), ...settled],
      };
      // If an earlier `--only testability` or `--only automation` run wrote the
      // unsettled pre-flow view to work/testability.json, restore the settled
      // view once Stage 1-6 checks are clean so triage/audit see the settled file.
      if (staleInputs.length === 0 && postFlow.state === 'ok') {
        const settledContent = JSON.stringify(testabilityOut, null, 2) + '\n';
        const settledSha = crypto.createHash('sha256').update(settledContent).digest('hex');
        if (fileSha256(meta.workspaceDir, 'work/testability.json') !== settledSha) {
          writeRegularFile(meta.workspaceDir, 'work/testability.json', settledContent);
        }
      }
    }
  }

  if (!testIdsBlock && !testabilitySetAside && staleInputs.length === 0) {
    // A passing semantic-first case proves its feature is there, whatever the
    // first-render page text showed: no triage call and no bug draft for it.
    const settled = settleByExecution(testabilityOut, {
      executionId, caseExecutions, missingIds, caseOutcomes: state.executionSummary?.caseOutcomes ?? {},
    });
    if (JSON.stringify(settled) !== JSON.stringify(testabilityOut)) {
      testabilityOut = settled;
      writeRegularFile(meta.workspaceDir, 'work/testability.json', JSON.stringify(testabilityOut, null, 2) + '\n');
    }
  }

  // ------------------------------------------------------------------ Stage 7: Conditional Triage & Drafter
  const missingFeatureBugs = testabilityOut.decisions.filter((d) => d.verdict === 'missing-feature-bug');
  // A gap of a project workspace waits in the onboarding question queue; only a
  // conflict between sources still needs a triage draft.
  const triageClarifications = queuesQuestions ? allClarifications.filter((entry) => entry.kind !== 'gap') : allClarifications;
  const needsTriage = execRes.failed > 0 || triageClarifications.length > 0 || missingFeatureBugs.length > 0;
  let triageOut: TriageOutput = { findings: [], drafts: [] };

  if (inRange('triage')) {
    if (staleInputs.length > 0) return failStale();
    state.stage = 'triage';
    state.pausedReason = null;
    saveRunState(meta.controlDir, state);

    if (!needsTriage) {
      dropTriageRollUp(meta.workspaceDir, state);
      retireTriageShards(state);
      markJobSkipped(state, {
        jobId: 'triage-drafter',
        role: 'triage-drafter',
        provider: manifest.roles['triage-drafter'].provider,
        model: manifest.roles['triage-drafter'].model,
        outputPath: 'work/triage.json',
      });
      writeRegularFile(meta.workspaceDir, 'work/triage.json', JSON.stringify(triageOut, null, 2) + '\n');
      saveRunState(meta.controlDir, state);
    } else {
      const triageRole = singleTriageRole(manifest.roles['triage-drafter']);
      const notReached = packetStage && readRegularFile(meta.workspaceDir, NOT_REACHED_FILE) !== null ? [NOT_REACHED_FILE] : [];
      const evidencePaths = [...Object.values(execRes.evidencePackets), ...notReached];
      const contextFiles = [
        ...evidencePaths,
        ...declaredContextFiles(meta.workspaceDir, triageRole).filter((file) => file !== 'work/evidence/'),
      ];
      const gateOptions: TriageGateOptions = {
        currentExecutionId: executionId,
        caseExecutionIds: caseExecutions,
        caseDefinitions: allCases,
        requireObservedQuote: true,
        statementIds: inventory.map((s) => s.id),
        ticketKeys: allTicketKeys,
        missingTestIdCases,
      };
      const jobEnvironment = {
        meta, state, adapters: opts.adapters, allowFallback, defaultTimeoutSeconds: manifest.opencode_timeout_seconds,
        manifest, providers, prices, effectiveBudget, allowRemoteTarget: opts.allowRemoteTarget,
      };
      state.triage_mode ??= triageModeFor(execRes.failingCases.length, maxTriageShardCases);
      if (state.triage_mode === 'sharded') {
        const shardPrompt = (job: TriageShardJob, errs: string[]): string => `${buildTriagePrompt(job.role, job.evidencePaths, job.outputPath, errs, profile)}\n${job.promptNotes}`;
        const shardedRes = await runTriageShardStage({
          workspaceDir: meta.workspaceDir,
          state,
          role: manifest.roles['triage-drafter'],
          shards: planTriageShards({
            areas: allAreaCases.map((entry) => ({ ...entry, clarifications: entry.clarifications.filter((c) => triageClarifications.includes(c)) })),
            failingCases: execRes.failingCases,
            missingFeatures: missingFeatureBugs,
            notReached: notReached.length === 0 ? [] : state.notReached?.cases ?? readJsonFile<{ cases?: NotReachedEntry[] }>(meta.workspaceDir, NOT_REACHED_FILE)?.cases ?? [],
            maxCases: maxTriageShardCases,
          }),
          failingCases: execRes.failingCases,
          executionId,
          caseExecutions,
          gateOptions,
          sourceFiles: contextFiles,
          isCurrent: (job) => isCheckpointHit(meta.workspaceDir, state.jobs[job.jobId], {
            outputPath: job.outputPath,
            inputHash: inputHash(meta.workspaceDir, job.contextFiles, shardPrompt(job, []), undefined, { provider: job.role.provider, model: job.role.model }),
            shardExecutionKey: job.executionKey,
          }),
          runAll: (jobs) => runPool(jobs, concurrency, async (job) => ({
            job,
            outcome: await runJobWithGate({
              ...jobEnvironment,
              jobId: job.jobId,
              role: job.role,
              area: job.shard.area ?? undefined,
              outputPath: job.outputPath,
              contextFiles: job.contextFiles,
              buildPrompt: (errs) => shardPrompt(job, errs),
              gate: (v) => checkTriageGate(v, job.shard.caseIds, meta.workspaceDir, job.gateOptions),
              shardExecutionKey: job.executionKey,
              gateContext: triageGateContext(job.shard.caseIds, job.gateOptions),
            }),
          })),
          save: () => saveRunState(meta.controlDir, state),
          onNewOutput: () => invalidateVerifyStamp(meta.controlDir, state),
        });
        if (shardedRes.kind !== 'done') {
          state.pausedReason = shardedRes.reason;
          saveRunState(meta.controlDir, state);
          return {
            status: shardedRes.kind,
            stage: state.stage,
            message: shardedRes.reason,
            state,
            pendingExternalJobs: shardedRes.kind === 'pending_external' ? shardedRes.jobIds : undefined,
            stageRange,
          };
        }
        triageOut = shardedRes.value;
      } else {
        dropTriageRollUp(meta.workspaceDir, state);
        retireTriageShards(state);
        const trRes = await runJobWithGate({
          ...jobEnvironment,
          jobId: 'triage-drafter',
          role: triageRole,
          outputPath: 'work/triage.json',
          contextFiles,
          buildPrompt: (errs) => buildTriagePrompt(triageRole, evidencePaths, 'work/triage.json', errs, profile),
          gate: (v) => checkTriageGate(v, execRes.failingCases, meta.workspaceDir, gateOptions),
          executionId,
          gateContext: triageGateContext(execRes.failingCases, gateOptions),
        });
        if (trRes.kind !== 'done') {
          state.pausedReason = trRes.kind === 'pending_external' ? trRes.requestPath : trRes.reason;
          saveRunState(meta.controlDir, state);
          return {
            status: trRes.kind,
            stage: state.stage,
            message: trRes.kind === 'pending_external' ? 'awaiting external job: triage-drafter' : trRes.reason,
            state,
            pendingExternalJobs: trRes.kind === 'pending_external' ? ['triage-drafter'] : undefined,
            stageRange,
          };
        }
        triageOut = trRes.value as TriageOutput;
      }
    }
    if (stageRange.to === 'triage') {
      writeStageReport();
      return {
        status: 'completed',
        stage: 'triage',
        message: 'Stage-limited run completed after triage.',
        state,
        stageRange,
      };
    }
  } else {
    const triageJob = state.jobs['triage-drafter'];
    if (needsTriage) {
      // Triage is execution-bound: its findings must describe this execution.
      pushStale(checkSkippedJob(meta.workspaceDir, state, {
        stage: 'triage',
        jobId: 'triage-drafter',
        outputPath: 'work/triage.json',
        executionId,
      }));
      const loaded = readRequiredArtifact<TriageOutput>(meta.workspaceDir, 'work/triage.json', validateTriageOutput, 'triage output');
      if ('error' in loaded) return missingPrerequisite('triage', 'triage-drafter', 'work/triage.json', loaded.error);
      triageOut = loaded.value;
    } else if (triageJob && triageJob.status !== 'skipped') {
      // Stage 7 would skip triage and empty work/triage.json for this
      // execution: a triage kept from another execution is not this one's.
      pushStale({
        stage: 'triage',
        jobId: 'triage-drafter',
        outputPath: 'work/triage.json',
        reason: `execution ${executionId} needs no triage, but triage-drafter is ${triageJob.status} for execution ${triageJob.executionId ?? '(none)'}`,
        changedSources: ['execution'],
      });
    }
  }

  // ------------------------------------------------------------------ Stage 7b: Repair proposals, owner-approved (D3)
  let repairPending = false;
  const activeFindingIds = new Set<string>();
  if (inRange('repair')) {
  if (staleInputs.length > 0) return failStale();
  state.stage = 'repair';
  state.pausedReason = null;
  saveRunState(meta.controlDir, state);
  const repairRole = manifest.roles['repair-proposer'];
  const repairAreas = repairRole
    ? buildRepairPackets(meta.workspaceDir, triageOut, {
      areaCases: allAreaCases,
      executionId,
      runId: executionId,
      maxPacketBytes: opts.maxRepairPacketBytes,
      missingTestIdCases,
    })
    : {};
  state.repairProposals ??= {};
  const repairControl = path.join(meta.controlDir, 'repair');
  // Every findings item this execution raises; Stage 9 supersedes the rest.
  // An area without packets in this execution has no repair job: one from an
  // earlier execution is neither pending nor current. Its proposals file stays,
  // since it records the owner's decisions.
  for (const [jobId, job] of Object.entries(state.jobs)) {
    if (!jobId.startsWith('repair-proposer:') || job.status === 'skipped') continue;
    const area = jobId.slice('repair-proposer:'.length);
    if (repairAreas[area]) continue;
    markJobSkipped(state, { jobId, role: job.role, provider: job.provider, model: job.model, outputPath: job.outputPath, area });
  }
  const repairAreaNames = Object.keys(repairAreas).sort();
  // Pinned for `validate_output`: the same triage, packets, case text and app
  // facts the D3 checks below use, held in broker memory rather than a file.
  const repairWatch = repairAreaNames.length > 0 ? readJsonOpt(path.join(meta.workspaceDir, 'work', 'watch.json')) : null;
  // Only the cases an area's packets ask about: validate_output stops any other
  // case before it reads a spec, exactly as the D3 checks stop it below.
  const repairGateCases = (caseIds: Iterable<string>): Record<string, unknown> =>
    Object.fromEntries(
      [...caseIds].map((caseId) => {
        const caseDef = caseById.get(caseId) ?? null;
        return [
          caseId,
          {
            items: caseDef ? collectCaseItems(caseDef) : [],
            ...(caseDef ? { test_case: caseDef, test_ids: caseDef.steps.flatMap((s) => s.ui_testids ?? []) } : {}),
            text: caseDef ? caseDesignText(caseDef) : '',
            spec_file: findCaseSpec(meta.workspaceDir, caseId),
          },
        ];
      }),
    );
  // Never overwrite an item the owner already decided: a later proposal with
  // the same patch id gets its own inbox item. A superseded item was never
  // decided, so it is raised again under its own id.
  const upsertRepairItem = (item: { id: string; kind: 'repair-proposal' | 'clarification'; title: string; payload: unknown }): void => {
    const existing = loadInbox(meta.controlDir).items.find((x) => x.id === item.id);
    const undecided = existing?.status === 'pending' || existing?.status === 'superseded';
    const id = existing && !undecided && JSON.stringify(existing.payload) !== JSON.stringify(item.payload)
      ? `${item.id}@${executionId}`
      : item.id;
    const saved = upsertDecision(meta.controlDir, { ...item, id, stage: 'findings' });
    activeFindingIds.add(saved.id);
    if (saved.status === 'pending') repairPending = true;
  };
  for (const area of repairAreaNames) {
    const outputPath = `work/repair-proposals/${area}.json`;
    const packetPaths = repairAreas[area];
    const packetCases = new Set(packetPaths.map((p) => path.basename(p, '.json')));
    const inboxForRepair = new Map(loadInbox(meta.controlDir).items.map((item) => [item.id, item]));
    const earlierProposalBlocksRepair = (caseId: string, caseExecution: string): boolean => {
      const earlier = state.repairProposals?.[caseId];
      if (!earlier || earlier.execution_id === caseExecution) return false;
      // An intervening subset run can supersede an undecided waiting-for-owner
      // proposal without the owner ever deciding or trying it; that does not
      // consume the case's one repair proposal.
      if (earlier.decision === 'waiting-for-owner' && inboxForRepair.get(`dec-repair-${earlier.patch_id}`)?.status === 'superseded') {
        return false;
      }
      return true;
    };
    const roleJob = await runJobWithGate({
      jobId: `repair-proposer:${area}`,
      role: repairRole,
      area,
      outputPath,
      contextFiles: declaredContextFiles(meta.workspaceDir, repairRole, { area }),
      buildPrompt: (errs) => buildRepairProposalPrompt(repairRole, area, packetPaths, outputPath, errs, profile),
      // Schema only. The D3 checks run below on each patch, so a patch they
      // stop still reaches the owner's inbox with its reasons.
      gate: (value) => {
        const schema = validateRepairProposalsOutput(value, { locatorMethods: locators.repairLocators });
        if (!schema.ok) return { ok: false, errors: schema.errors };
        const out = value as RepairProposalsOutput;
        return out.area === area ? { ok: true, errors: [] } : { ok: false, errors: [`area must be ${area}, got ${out.area}`] };
      },
      meta,
      state,
      adapters: opts.adapters,
      allowFallback,
      defaultTimeoutSeconds: manifest.opencode_timeout_seconds,
      manifest,
      providers,
      prices,
      effectiveBudget,
      allowRemoteTarget: opts.allowRemoteTarget,
      executionId,
      gateContext: {
        triage: triageOut,
        allowed_cases: [...packetCases],
        // D3 check 5: a case proposed in an earlier execution of this run.
        proposed_earlier: [...packetCases].filter((caseId) => earlierProposalBlocksRepair(caseId, caseExecutions[caseId] ?? executionId)),
        cases: repairGateCases(packetCases),
        app_test_ids: appTestIds,
        missing_test_ids: blockingMissingIds,
        watch: repairWatch,
        profile,
      },
    });
    if (roleJob.kind !== 'done') {
      state.pausedReason = roleJob.kind === 'pending_external' ? roleJob.requestPath : roleJob.reason;
      saveRunState(meta.controlDir, state);
      return {
        status: roleJob.kind,
        stage: state.stage,
        message: roleJob.kind === 'pending_external' ? `awaiting external job: repair-proposer:${area}` : roleJob.reason,
        state,
        pendingExternalJobs: roleJob.kind === 'pending_external' ? [`repair-proposer:${area}`] : undefined,
        stageRange,
      };
    }
    // Model output is evaluated only as model output. A reused job's workspace
    // file holds the orchestrator's enriched copy, so the trusted copies in
    // the control folder are used; the workspace file never decides anything.
    const modelCopy = path.join(repairControl, `${area}.model.json`);
    const evaluatedCopy = path.join(repairControl, `${area}.evaluated.json`);
    let raw: RepairProposalsOutput;
    if (!roleJob.reused) {
      raw = roleJob.value as RepairProposalsOutput;
      writeJsonFile(modelCopy, raw);
      fs.rmSync(evaluatedCopy, { force: true });
    } else {
      raw = readJsonOpt<RepairProposalsOutput>(modelCopy) ?? (roleJob.value as RepairProposalsOutput);
    }
    const rawHash = sha256Json(raw);
    const specShas = Object.fromEntries([...new Set(raw.patches.map((p) => p.spec_file))].sort().map((file) => {
      const abs = path.join(meta.workspaceDir, file);
      return [file, fs.existsSync(abs) ? crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex') : null];
    }));
    const cached = readJsonOpt<{ raw_sha256: string; execution_id: string; spec_sha256: unknown; patches: RepairProposal[] }>(evaluatedCopy);
    let patches: RepairProposal[];
    if (roleJob.reused && cached && cached.raw_sha256 === rawHash && cached.execution_id === executionId &&
        JSON.stringify(cached.spec_sha256) === JSON.stringify(specShas)) {
      patches = cached.patches;
    } else {
      patches = [];
      const watch = repairWatch;
      for (const proposal of raw.patches) {
        const caseDef = caseById.get(proposal.case_id) ?? null;
        const earlier = state.repairProposals[proposal.case_id];
        const proposedThisRun = new Set(patches.map((p) => p.case_id));
        // A second proposal is one for a later run of the same case. An approved
        // repair gives only its own case a new execution, so the other cases'
        // pending proposals are re-evaluated, not counted as second proposals.
        const caseExecution = caseExecutions[proposal.case_id] ?? executionId;
        const blockedByEarlier = earlierProposalBlocksRepair(proposal.case_id, caseExecution);
        if (blockedByEarlier) proposedThisRun.add(proposal.case_id);
        const evaluated = await evaluateRepairProposal(meta.workspaceDir, proposal, {
          workspaceDir: meta.workspaceDir,
          triage: triageOut,
          proposedThisRun,
          allowedCases: packetCases,
          caseTestIds: caseDef?.steps.flatMap((s) => s.ui_testids ?? []),
          appTestIds,
          caseText: caseDef ? caseDesignText(caseDef) : '',
          caseItems: caseDef ? collectCaseItems(caseDef) : [],
          ...(caseDef ? { testCase: caseDef } : {}),
          missingTestIds: blockingMissingIds,
          expectedSpecFile: findCaseSpec(meta.workspaceDir, proposal.case_id),
          watch,
        }, {
          trialRunner: opts.repairTrialRunner,
          killGuard: opts.repairKillGuard,
          controlDir: meta.controlDir,
          profile,
          allowRemoteTarget: opts.allowRemoteTarget,
        });
        patches.push(evaluated);
        if (!earlier || !blockedByEarlier) {
          state.repairProposals[proposal.case_id] = { patch_id: evaluated.patch_id, area, execution_id: caseExecution, decision: evaluated.decision ?? 'stopped-by-checks' };
        }
      }
      writeJsonFile(evaluatedCopy, { raw_sha256: rawHash, execution_id: executionId, spec_sha256: specShas, patches });
    }
    writeRegularFile(meta.workspaceDir, outputPath, JSON.stringify({
      schema_version: 1,
      run_id: raw.run_id,
      area,
      patches,
    } satisfies RepairProposalsOutput, null, 2) + '\n');
    saveRunState(meta.controlDir, state);
    for (const patch of patches) {
      upsertRepairItem({
        id: `dec-repair-${patch.patch_id}`,
        kind: 'repair-proposal',
        title: `${patch.decision === 'waiting-for-owner' ? 'Approve' : 'Stopped'} repair ${patch.patch_id} (${patch.case_id})`,
        payload: patch,
      });
      // D3 check 3: an unannounced app change is a finding for development,
      // not a script repair. It reaches the owner as a clarification draft.
      const appChange = (patch.rejection_reasons ?? []).find((reason) => reason.includes(ROUTE_FINDING));
      if (appChange) {
        const caseDef = caseById.get(patch.case_id);
        const sources = [...new Set(caseDef?.steps.flatMap((s) => s.sources) ?? [])];
        upsertRepairItem({
          id: `dec-repair-finding-${patch.case_id}`,
          kind: 'clarification',
          title: `App changed without an announcement: ${patch.case_id}`,
          payload: {
            id: `repair-finding-${patch.case_id}`,
            kind: 'clarification',
            title: `App changed without an announcement (${patch.case_id})`,
            failing_cases: [patch.case_id],
            violated_sources: sources,
            ...(sources.length ? {} : { clarification_id: `repair-finding-${patch.case_id}` }),
            expected_behavior: 'The app keeps the test ids and accessible names the design names, or a ticket or chat message announces the change.',
            observed_symptom: appChange,
            evidence_refs: [`work/evidence/${patch.case_id}.json`, `work/repair-proposals/${area}.json`],
            body: `The repair proposal ${patch.patch_id} was stopped: ${appChange}. Development decides whether the app or the design is right.`,
          },
        });
      }
    }
  }
    if (stageRange.to === 'repair') {
      writeStageReport();
      return {
        status: 'completed',
        stage: 'repair',
        message: 'Stage-limited run completed after repair.',
        state,
        stageRange,
      };
    }
  } else if (manifest.roles['repair-proposer']) {
    // Mirror Stage 7b for this execution: every area with a settled repair
    // request needs its proposer's run for this execution, and the inbox
    // items that run raised (proposals and unannounced-app-change findings)
    // stay active so Stage 9 does not supersede them.
    const inboxItems = new Map(loadInbox(meta.controlDir).items.map((item) => [item.id, item]));
    const markActive = (id: string): boolean => {
      const item = inboxItems.get(id);
      if (!item) return false;
      activeFindingIds.add(id);
      if (item.status === 'pending') repairPending = true;
      return true;
    };
    const repairAreaNames = [...new Set(
      triageOut.findings
        .filter((f) => f.repair && f.confidence === 'settled' && (f.class === 'selector' || f.class === 'test') && !missingTestIdCases.has(f.case_id))
        .map((f) => areaOfCase(meta.workspaceDir, f.case_id, allAreaCases))
        .filter((area): area is string => Boolean(area)),
    )].sort();
    const repairAreaSet = new Set(repairAreaNames);
    for (const [jobId, job] of Object.entries(state.jobs)) {
      if (job.role !== 'repair-proposer' || !job.area || repairAreaSet.has(job.area)) continue;
      if (job.status !== 'skipped' && !(job.status === 'done' && job.executionId === executionId)) {
        staleInputs.push({
          stage: 'repair',
          jobId,
          outputPath: job.outputPath,
          reason: `execution ${executionId} needs no repair in ${job.area}, but ${jobId} is ${job.status}`,
          changedSources: ['execution'],
        });
      }
    }
    for (const area of repairAreaNames) {
      const jobId = `repair-proposer:${area}`;
      const outputPath = `work/repair-proposals/${area}.json`;
      const report = checkSkippedJob(meta.workspaceDir, state, {
        stage: 'repair',
        jobId,
        outputPath,
        executionId,
        verifyOutputHash: false,
      });
      if (report) {
        staleInputs.push(report);
        continue;
      }
      // The trusted evaluated copy, never the workspace file, says which
      // proposals this execution raised.
      const evaluated = readJsonFile<{ execution_id?: unknown; patches?: unknown }>(meta.controlDir, `repair/${area}.evaluated.json`);
      if (!evaluated || evaluated.execution_id !== executionId || !Array.isArray(evaluated.patches)) {
        staleInputs.push({
          stage: 'repair',
          jobId,
          outputPath,
          reason: `no evaluated repair proposals for ${area} in execution ${executionId}`,
          changedSources: ['execution'],
        });
        continue;
      }
      for (const patch of evaluated.patches as RepairProposal[]) {
        const primary = markActive(`dec-repair-${patch.patch_id}`);
        const scoped = markActive(`dec-repair-${patch.patch_id}@${executionId}`);
        if (!primary && !scoped) {
          staleInputs.push({
            stage: 'repair',
            jobId,
            outputPath: 'decisions.json',
            reason: `evaluated repair proposal dec-repair-${patch.patch_id} is missing from Decision Inbox`,
            changedSources: ['decisions.json'],
          });
        }
        if ((patch.rejection_reasons ?? []).some((reason) => reason.includes(ROUTE_FINDING))) {
          if (!markActive(`dec-repair-finding-${patch.case_id}`)) {
            staleInputs.push({
              stage: 'repair',
              jobId,
              outputPath: 'decisions.json',
              reason: `evaluated repair finding dec-repair-finding-${patch.case_id} is missing from Decision Inbox`,
              changedSources: ['decisions.json'],
            });
          }
        }
      }
    }
  }

  // ------------------------------------------------------------------ Stage 8: Cross-Model Independent Auditor
  const allAutomationOutputs = [
    ...autoOutcomes.map((x) => (x.outcome as { kind: 'done'; value: AutomationAreaOutput }).value),
    ...disabledSurfaceOutputs,
  ];
  let auditOut: AuditOutput;

  if (inRange('audit')) {
    if (staleInputs.length > 0) return failStale();
    state.stage = 'audit';
    state.pausedReason = null;
    saveRunState(meta.controlDir, state);
    writeConsolidatedMapping(meta.workspaceDir, allAreaCases, allAutomationOutputs);
    if (!needsTriage) {
      // No triage in this execution: no triage audit, and an earlier one's
      // output must not be snapshotted or stamped as current.
      const triageAudit = state.jobs['auditor:triage'];
      if (triageAudit && triageAudit.status !== 'skipped') {
        markJobSkipped(state, { jobId: 'auditor:triage', role: triageAudit.role, provider: triageAudit.provider, model: triageAudit.model, outputPath: triageAudit.outputPath, area: 'triage' });
      }
      fs.rmSync(path.join(meta.workspaceDir, 'work', 'audit', 'triage.json'), { force: true });
      saveRunState(meta.controlDir, state);
    }

    const auditorRole = manifest.roles['auditor'];
    const jobEnvironment = {
      meta, state, adapters: opts.adapters, allowFallback, defaultTimeoutSeconds: manifest.opencode_timeout_seconds,
      manifest, providers, prices, effectiveBudget, allowRemoteTarget: opts.allowRemoteTarget,
    };
    if (reworkActive && reworkRunner) {
      await assertNoBundleDrift('audit');
      const pause = await runAuditReworkStage({
        workspaceDir: meta.workspaceDir,
        controlDir: meta.controlDir,
        state,
        config: reworkConfig,
        areas: allAreaCases,
        outputs: allAutomationOutputs,
        caseOutcomes: state.executionSummary?.caseOutcomes ?? {},
        profile,
        flowVerifiedTestIds: new Map(Object.entries(flowVerification).map(([caseId, ids]) => [caseId, new Set(ids)])),
        specRun: reworkRunner,
        ...(stimulusDeletionRunner ? { deletionRun: stimulusDeletionRunner } : {}),
        // The same cold prompt as the final audit; only the output path differs.
        runAudit: (area, round) => {
          const outputPath = reworkAuditPath(area, round);
          const role: RoleSpec = { ...auditorRole, writes: [outputPath] };
          return runJobWithGate({
            ...jobEnvironment,
            jobId: reworkAuditJobId(area, round),
            role,
            area,
            outputPath,
            contextFiles: declaredContextFiles(meta.workspaceDir, role, { area, scope: 'area' }),
            buildPrompt: (errs) => buildAuditorPrompt(role, outputPath, errs, area),
            gate: (v, res) => checkAuditGate(v, { scope: 'area', expectedFindings: 0, workspaceDir: meta.workspaceDir, area, toolTrace: res?.toolTrace }),
            gateContext: { scope: 'area', area, expected_findings: 0 },
          });
        },
        runWriter: ({ kind, area, round, flagged, disagreements, feedback }) => {
          const base = manifest.roles[`automation-${kind}`];
          const outputPath = reworkWriterPath(kind, area, round);
          const role: RoleSpec = { ...base, writes: ['e2e/web/', outputPath] };
          const jobId = reworkWriterJobId(kind, area, round);
          const targets = flagged.map((f) => ({ testCase: caseById.get(f.caseId)!, specPaths: f.specPaths }));
          return runJobWithGate({
            ...jobEnvironment,
            jobId,
            role,
            area,
            outputPath,
            contextFiles: [...declaredContextFiles(meta.workspaceDir, role, { area }), ...flagged.flatMap((f) => f.specPaths)],
            buildPrompt: (errs) => buildAuditReworkPrompt(role, kind, area, targets, disagreements, outputPath, errs, profile),
            // What the writer says it did decides nothing. Its last attempt is judged by verifyAuditRework.
            gate: (v) => {
              const schema = validateAutomationAreaOutput(v);
              const errors = [...schema.errors];
              if (schema.ok && ((v as AutomationAreaOutput).kind !== kind || (v as AutomationAreaOutput).area !== area)) errors.push(`output must have kind "${kind}" and area "${area}"`);
              if (schema.ok && (v as AutomationAreaOutput).specs.some((entry) => entry.extra_spec_paths !== undefined)) errors.push('extra_spec_paths is written by the orchestrator only; leave it out');
              if (errors.length === 0 && state.jobs[jobId].attempts <= role.max_retries) errors.push(...feedback());
              return { ok: errors.length === 0, errors };
            },
          });
        },
        pool: (items, worker) => runPool(items, concurrency, worker),
        onAccepted: () => {
          writeConsolidatedMapping(meta.workspaceDir, allAreaCases, allAutomationOutputs);
          // The accepted specs passed: the execution stands for them, and a resume does not run the suite again.
          specHash = hashSpecInputs(meta.workspaceDir);
          Object.assign(state.executionSummary!, { specHash, resetPlanHash: planTestData().resetPlanHash });
          fs.rmSync(path.join(meta.controlDir, 'snapshots', 'pre-audit'), { recursive: true, force: true });
          invalidateVerifyStamp(meta.controlDir, state);
        },
        save: () => saveRunState(meta.controlDir, state),
      });
      if (pause) {
        state.pausedReason = pause.reason;
        saveRunState(meta.controlDir, state);
        return {
          status: pause.kind,
          stage: state.stage,
          message: pause.reason,
          state,
          ...(pause.kind === 'pending_external' ? { pendingExternalJobs: pause.jobIds } : {}),
          stageRange,
        };
      }
      await assertNoBundleDrift('audit');
    } else if (state.auditRework) {
      // Rework is off now: keep the record only of specs that are still there.
      for (const area of Object.keys(state.auditRework.areas)) {
        if (state.auditRework.areas[area].cycle !== reworkCycle(state, area)) delete state.auditRework.areas[area];
      }
    }
    snapshotPreAudit(meta.workspaceDir, meta.controlDir);
    const hasRework = (): boolean => state.auditRework !== undefined || fs.existsSync(path.join(meta.workspaceDir, AUDIT_REWORK_DIR));

    if (auditorRole.sharded === 'area') {
    const auditShards: string[] = [...areas];
    if (needsTriage) auditShards.push('triage');

    // An area whose first audit left nothing to rework was audited cold on
    // exactly these files a moment ago: its answer is the final one. An area
    // that had a writer is always audited again.
    const promoteCleanAudit = (area: string, contextFiles: string[]): void => {
      const record = state.auditRework?.areas[area];
      const first = state.jobs[reworkAuditJobId(area, 1)];
      const jobId = `auditor:${area}`;
      const outputPath = `work/audit/${area}.json`;
      if (record?.rounds.length !== 1 || record.rounds[0].actionable.length > 0 || first?.status !== 'done') return;
      // Another auditor is asked now: the answer of the earlier one, or of a fallback, is not its answer.
      if (first.provider !== auditorRole.provider || first.model !== auditorRole.model) return;
      if (!first.sourceHashes || !first.sourceContextFiles || diffSourceHashes(meta.workspaceDir, first.sourceContextFiles, first.sourceHashes).length > 0) return;
      const inputs = inputHash(meta.workspaceDir, contextFiles, buildAuditorPrompt(auditorRole, outputPath, [], area), undefined, { provider: auditorRole.provider, model: auditorRole.model });
      const existing = state.jobs[jobId];
      if (existing?.status === 'done' && existing.inputHash === inputs && resolveRegularFile(meta.workspaceDir, outputPath)) return;
      const bytes = readOptionalRegularFileBytes(meta.workspaceDir, first.outputPath);
      if (bytes === null || crypto.createHash('sha256').update(bytes).digest('hex') !== first.outputHash) return;
      if (!checkAuditGate(JSON.parse(bytes.toString('utf8')), { scope: 'area', expectedFindings: 0, workspaceDir: meta.workspaceDir, area }).ok) return;
      writeRegularFileAtomic(meta.workspaceDir, outputPath, bytes);
      state.jobs[jobId] = {
        ...(existing ?? { usage: EMPTY_USAGE('api-equivalent'), attempts: 0 }),
        jobId, role: auditorRole.id, area, status: 'done', provider: first.provider, model: first.model, outputPath,
        inputHash: inputs, gateErrors: [], gateWarnings: first.gateWarnings, lastError: undefined,
        finishedAt: first.finishedAt, promotedFrom: first.jobId,
      };
      invalidateVerifyStamp(meta.controlDir, state);
    };

    const auditOutcomes = await runPool(auditShards, concurrency, async (shard) => {
      const isTriage = shard === 'triage';
      const jobId = `auditor:${shard}`;
      const outputPath = `work/audit/${shard}.json`;
      const contextFiles = declaredContextFiles(meta.workspaceDir, auditorRole, {
        area: shard,
        scope: isTriage ? 'triage' : 'area',
      });
      if (hasRework()) assertFinalAuditIsolation(meta.workspaceDir, auditorRole, shard, { contextFiles, prompt: buildAuditorPrompt(auditorRole, outputPath, [], shard) });
      if (reworkActive && !isTriage) promoteCleanAudit(shard, contextFiles);
      const r = await runJobWithGate({
        jobId,
        role: auditorRole,
        area: shard,
        outputPath,
        contextFiles,
        buildPrompt: (errs) => buildAuditorPrompt(auditorRole, outputPath, errs, shard),
        gate: (v, res) =>
          checkAuditGate(v, {
            scope: isTriage ? 'triage' : 'area',
            expectedFindings: isTriage ? triageOut.findings.length + triageOut.drafts.length : 0,
            workspaceDir: meta.workspaceDir,
            area: isTriage ? undefined : shard,
            toolTrace: res?.toolTrace,
          }),
        meta,
        state,
        adapters: opts.adapters,
        allowFallback,
        defaultTimeoutSeconds: manifest.opencode_timeout_seconds,
        manifest,
        providers,
        prices,
        effectiveBudget,
        allowRemoteTarget: opts.allowRemoteTarget,
        // An area shard audits cases, mapping and specs: its input hash already
        // covers them, so a new execution reopens only the triage shard.
        executionId: isTriage ? executionId : undefined,
        gateContext: {
          scope: isTriage ? 'triage' : 'area',
          area: shard,
          expected_findings: isTriage ? triageOut.findings.length + triageOut.drafts.length : 0,
        },
      });
      return { shard, jobId, outcome: r };
    });

    const nonDoneAudit = auditOutcomes.filter((x) => x.outcome.kind !== 'done');
    if (nonDoneAudit.length > 0) {
      const budgetPaused = nonDoneAudit.find((x) => x.outcome.kind === 'paused_budget');
      const rateLimited = nonDoneAudit.find((x) => x.outcome.kind === 'paused_rate_limit');
      const pendingExt = nonDoneAudit.filter((x) => x.outcome.kind === 'pending_external');
      if (budgetPaused && budgetPaused.outcome.kind === 'paused_budget') {
        state.pausedReason = budgetPaused.outcome.reason;
        saveRunState(meta.controlDir, state);
        return { status: 'paused_budget', stage: state.stage, message: budgetPaused.outcome.reason, state, stageRange };
      }
      if (rateLimited && rateLimited.outcome.kind === 'paused_rate_limit') {
        state.pausedReason = rateLimited.outcome.reason;
        saveRunState(meta.controlDir, state);
        return { status: 'paused_rate_limit', stage: state.stage, message: rateLimited.outcome.reason, state, stageRange };
      }
      if (pendingExt.length > 0) {
        state.pausedReason = `awaiting external audit jobs: ${pendingExt.map((x) => x.jobId).join(', ')}`;
        saveRunState(meta.controlDir, state);
        return {
          status: 'pending_external',
          stage: state.stage,
          message: state.pausedReason,
          state,
          pendingExternalJobs: pendingExt.map((x) => x.jobId),
          stageRange,
        };
      }
      const firstFail = nonDoneAudit[0].outcome;
      const msg = firstFail.kind === 'failed' ? firstFail.reason : 'audit failed';
      state.pausedReason = msg;
      saveRunState(meta.controlDir, state);
      return { status: 'failed', stage: state.stage, message: msg, state, stageRange };
    }

    for (const [area, record] of Object.entries(state.auditRework?.areas ?? {})) {
      const job = state.jobs[`auditor:${area}`];
      if (job) record.final_audit = job.promotedFrom ? 'promoted' : 'fresh';
    }

    // Deterministically merge sharded audit outputs into canonical `work/audit.json`
    const seenIds = new Set<string>();
    const mergedDisagreements: AuditOutput['disagreements'] = [];
    const summaries: string[] = [];
    let casesChecked = 0;
    let specsChecked = 0;
    let findingsChecked = 0;
    let auditorModel = auditorRole.model;

    for (const item of auditOutcomes) {
      const part = (item.outcome as { kind: 'done'; value: AuditOutput }).value;
      if (part.auditor_model) auditorModel = part.auditor_model;
      casesChecked += part.checks_performed.cases_checked;
      specsChecked += part.checks_performed.specs_checked;
      findingsChecked += part.checks_performed.findings_checked;
      summaries.push(`[${item.shard}] ${part.summary}`);
      for (const d of part.disagreements) {
        let uid = d.id;
        if (seenIds.has(uid)) uid = `${item.shard}-${d.id}`;
        let suffix = 2;
        while (seenIds.has(uid)) {
          uid = `${item.shard}-${d.id}-${suffix++}`;
        }
        seenIds.add(uid);
        mergedDisagreements.push({ ...d, id: uid });
      }
    }

    auditOut = {
      auditor_model: auditorModel,
      verdict: mergedDisagreements.length > 0 ? 'flag' : 'agree',
      checks_performed: {
        cases_checked: casesChecked,
        specs_checked: specsChecked,
        findings_checked: findingsChecked,
      },
      disagreements: mergedDisagreements,
      summary: summaries.join(' | '),
    };
    writeRegularFile(meta.workspaceDir, 'work/audit.json', JSON.stringify(auditOut, null, 2) + '\n');
    state.auditOutputHash = fileSha256(meta.workspaceDir, 'work/audit.json') ?? undefined;
    saveRunState(meta.controlDir, state);
  } else {
    const contextFiles = declaredContextFiles(meta.workspaceDir, auditorRole);
    if (hasRework()) assertFinalAuditIsolation(meta.workspaceDir, auditorRole, null, { contextFiles, prompt: buildAuditorPrompt(auditorRole, 'work/audit.json', []) });
    const audRes = await runJobWithGate({
      jobId: 'auditor',
      role: auditorRole,
      outputPath: 'work/audit.json',
      contextFiles,
      buildPrompt: (errs) => buildAuditorPrompt(auditorRole, 'work/audit.json', errs),
      gate: (v, res) => checkAuditGate(v, { scope: 'all', workspaceDir: meta.workspaceDir, toolTrace: res?.toolTrace }),
      meta,
      state,
      adapters: opts.adapters,
      allowFallback,
      defaultTimeoutSeconds: manifest.opencode_timeout_seconds,
      manifest,
      providers,
      prices,
      effectiveBudget,
      allowRemoteTarget: opts.allowRemoteTarget,
      executionId,
      gateContext: { scope: 'all' },
    });
    if (audRes.kind !== 'done') {
      state.pausedReason = audRes.kind === 'pending_external' ? audRes.requestPath : audRes.reason;
      saveRunState(meta.controlDir, state);
      return {
        status: audRes.kind,
        stage: state.stage,
        message: audRes.kind === 'pending_external' ? 'awaiting external job: auditor' : audRes.reason,
        state,
        pendingExternalJobs: audRes.kind === 'pending_external' ? ['auditor'] : undefined,
        stageRange,
      };
    }
    auditOut = audRes.value as AuditOutput;
    state.auditOutputHash = fileSha256(meta.workspaceDir, 'work/audit.json') ?? undefined;
    saveRunState(meta.controlDir, state);
  }
    if (stageRange.to === 'audit') {
      writeStageReport('completed');
      return {
        status: 'completed',
        stage: 'audit',
        message: 'Stage-limited run completed after audit.',
        state,
        stageRange,
      };
    }
  } else {
    // Every audit shard the current inputs need must be current; the triage
    // shard (or the single auditor) is execution-bound.
    if (manifest.roles['auditor'].sharded === 'area') {
      for (const area of areas) {
        pushStale(checkSkippedJob(meta.workspaceDir, state, { stage: 'audit', jobId: `auditor:${area}`, outputPath: `work/audit/${area}.json` }));
      }
      const triageAudit = state.jobs['auditor:triage'];
      if (needsTriage) {
        pushStale(checkSkippedJob(meta.workspaceDir, state, {
          stage: 'audit',
          jobId: 'auditor:triage',
          outputPath: 'work/audit/triage.json',
          executionId,
        }));
      } else if (triageAudit && triageAudit.status !== 'skipped') {
        pushStale({
          stage: 'audit',
          jobId: 'auditor:triage',
          outputPath: triageAudit.outputPath,
          reason: `execution ${executionId} needs no triage audit, but auditor:triage is ${triageAudit.status} for execution ${triageAudit.executionId ?? '(none)'}`,
          changedSources: ['execution'],
        });
      }
    } else {
      pushStale(checkSkippedJob(meta.workspaceDir, state, { stage: 'audit', jobId: 'auditor', outputPath: 'work/audit.json', executionId }));
    }
    const loaded = readRequiredArtifact<AuditOutput>(meta.workspaceDir, 'work/audit.json', validateAuditOutput, 'audit output');
    if ('error' in loaded) return missingPrerequisite('audit', 'auditor', 'work/audit.json', loaded.error);
    const currentAuditSha = fileSha256(meta.workspaceDir, 'work/audit.json');
    if (!state.auditOutputHash || currentAuditSha === null || currentAuditSha !== state.auditOutputHash) {
      pushStale({
        stage: 'audit',
        jobId: 'auditor',
        outputPath: 'work/audit.json',
        reason: !state.auditOutputHash
          ? 'no recorded hash for merged work/audit.json; rerun audit'
          : 'merged work/audit.json was modified after audit ran',
        changedSources: ['work/audit.json'],
      });
    }
    auditOut = loaded.value;
  }

  // ------------------------------------------------------------------ Stage 9: Hard Verify-Gate + Findings Inbox
  if (staleInputs.length > 0) return failStale();
  state.stage = 'verify';
  state.pausedReason = null;
  saveRunState(meta.controlDir, state);

  // Both reader documents are written before the hard stamp so the stamp
  // describes the same work directory the owner receives. A write that would
  // follow a planted link is refused and stops the run, like any gate.
  try {
    if (!testIdsBlock) {
      const debt = collectTestabilityDebt({
        workspaceDir: meta.workspaceDir,
        executionId,
        caseExecutions,
        caseOutcomes: state.executionSummary?.caseOutcomes ?? {},
        missingIds,
        failingCases: execRes.failingCases,
        cases: allCases,
        testability: testabilityOut,
        triage: triageOut,
      });
      if (debt.items.length > 0) {
        writeRegularFileAtomic(meta.workspaceDir, TESTABILITY_DEBT_FILE, JSON.stringify(debt, null, 2) + '\n');
      } else {
        unlinkRegularFile(meta.workspaceDir, TESTABILITY_DEBT_FILE);
      }
    }
    writePrdAnalysis(meta.workspaceDir);
    writeRunReport(meta.workspaceDir);
  } catch (error) {
    state.pausedReason = `report write failed: ${error instanceof Error ? error.message : String(error)}`;
    saveRunState(meta.controlDir, state);
    return { status: 'failed', stage: state.stage, message: state.pausedReason, state, stageRange };
  }

  const verify = runVerifyGate(meta);
  if (!verify.ok) {
    state.pausedReason = `verify-gate failed: ${verify.errors.join('; ')}`;
    saveRunState(meta.controlDir, state);
    return { status: 'failed', stage: state.stage, message: state.pausedReason, state, stageRange };
  }
  state.verifyStampPath = path.join(meta.controlDir, 'verify-stamp.json');

  // Populate Decision Inbox with all actionable items for owner (or future policy approver).
  // A draft that repeats a queued onboarding question is not a second item to decide.
  const inboxDrafts = queuesQuestions
    ? triageOut.drafts.filter((d) => !draftRepeatsQueuedQuestion(d, allAreaCases))
    : triageOut.drafts;
  for (const d of inboxDrafts) {
    activeFindingIds.add(`dec-draft-${d.id}`);
    upsertDecision(meta.controlDir, {
      id: `dec-draft-${d.id}`,
      stage: 'findings',
      kind: d.kind,
      title: d.title,
      payload: d,
    });
  }
  // Only a test id that blocks its cases is a question for the owner; the
  // semantic-first ones are already in the report as testability debt.
  const testIdRequests = testIdsBlock ? testabilityOut.decisions.filter((x) => x.verdict === 'testid-request') : [];
  for (const tid of testIdRequests) {
    activeFindingIds.add(`dec-testid-${tid.test_id}`);
    upsertDecision(meta.controlDir, {
      id: `dec-testid-${tid.test_id}`,
      stage: 'findings',
      kind: 'testid-request',
      title: `Add data-testid="${tid.test_id}" on ${tid.screen}`,
      payload: tid,
    });
  }
  for (const fl of auditOut.disagreements) {
    activeFindingIds.add(`dec-audit-${fl.id}`);
    upsertDecision(meta.controlDir, {
      id: `dec-audit-${fl.id}`,
      stage: 'findings',
      kind: 'audit-flag',
      title: `[Auditor ${fl.severity}] ${fl.category}: ${fl.target_ref}`,
      payload: fl,
    });
  }

  // A pending item an earlier execution raised and this one did not is no
  // longer a question for the owner. Decided items keep their decision.
  supersedeStaleFindings(meta.controlDir, activeFindingIds, executionId);

  // Also ensure automation outputs are readable for downstream exporter
  void (autoOutcomes.map((x) => (x.outcome as { kind: 'done'; value: AutomationAreaOutput }).value));

  const hasPendingFindings =
    inboxDrafts.length > 0 ||
    testIdRequests.length > 0 ||
    repairPending ||
    auditOut.disagreements.length > 0;

  state.stage = hasPendingFindings ? 'awaiting_findings_decision' : 'completed';
  state.pausedReason = hasPendingFindings ? 'Findings ready in Decision Inbox for owner approval' : null;
  saveRunState(meta.controlDir, state);

  return {
    status: hasPendingFindings ? 'awaiting_decision' : 'completed',
    stage: state.stage,
    message: hasPendingFindings ? state.pausedReason! : 'Pipeline completed cleanly with zero pending findings.',
    state,
    stageRange,
  };
}
