// Owner-approved repair decisions and the transition that follows them.
// This module is shared by `v2/cli.ts` (`decide`) and `v2/decision-delivery.ts`
// (`ingest-decision` / `decide --resume`) without a circular import.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { controlDirFor, type StatementEntry } from './workspace.ts';
import { decideItem } from '../inbox.ts';
import { loadRunState, saveRunState, type RunState } from './state.ts';
import { applyApprovedRepairProposal, areaOfCase, recordRepairDecision } from './repair.ts';
import { buildEvidencePackets, executeIsolatedWebCase, type RunRecord } from './runner.ts';
import { writeConsolidatedMapping } from './mapping.ts';
import { hashSpecInputs } from './engine.ts';
import { listRegularFiles, readJsonFile as safeReadJsonFile, readRegularFile, writeRegularFile } from './safe-fs.ts';
import { InfraError, isInfraError } from './infra-error.ts';
import { triageShardJobsOfRepair } from './triage-shards.ts';
import {
  validateDecisionInbox,
  type AreaCasesOutput,
  type AutomationAreaOutput,
  type DecisionInbox,
  type RepairProposal,
} from '../schemas.ts';

export type CaseExecutor = (workspaceDir: string, caseId: string) => Promise<RunRecord>;

export const CASE_ID_RE = /^[a-z][a-z0-9-]*-\d{3}$/;
export const newExecutionId = (): string => `exec-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

function loadSafeJsonDir<T>(root: string, relativeDir: string): T[] {
  return listRegularFiles(root, relativeDir, '.json')
    .flatMap((file) => {
      const value = safeReadJsonFile<T>(root, `${relativeDir}/${file.name}`);
      return value !== null ? [value] : [];
    });
}

function readControlInboxFailClosed(controlDir: string): DecisionInbox {
  let controlStat: fs.Stats;
  try {
    controlStat = fs.lstatSync(controlDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') throw new Error('decision inbox is missing (fail-closed)');
    throw new Error('decision inbox is unreadable (control directory error)');
  }
  if (controlStat.isSymbolicLink() || !controlStat.isDirectory()) {
    throw new Error('decision inbox is fail-closed: control directory is a symlink or not a directory');
  }
  const inboxAbs = path.join(controlDir, 'decisions.json');
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(inboxAbs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') throw new Error('decision inbox is missing (fail-closed)');
    throw new Error('decision inbox is unreadable (fail-closed)');
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('decision inbox is a symlink or not a regular file (fail-closed)');
  }
  const parsed = safeReadJsonFile<unknown>(controlDir, 'decisions.json');
  if (parsed === null || !validateDecisionInbox(parsed).ok) {
    throw new Error('decision inbox is corrupt or invalid (fail-closed)');
  }
  return parsed as DecisionInbox;
}

function loadControlStateFailClosed(controlDir: string): RunState {
  const stateAbs = path.join(controlDir, 'state.json');
  try {
    const stat = fs.lstatSync(stateAbs);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error('run state is a symlink or not a regular file (fail-closed)');
    }
    const parsed = safeReadJsonFile<unknown>(controlDir, 'state.json');
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('run state is corrupt or invalid (fail-closed)');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
  }
  return loadRunState(controlDir);
}

export function defaultCaseExecutor(workspaceDir: string, opts: { allowRemoteTarget?: boolean } = {}): CaseExecutor {
  const controlDir = controlDirFor(workspaceDir);
  return (dir, caseId) =>
    executeIsolatedWebCase(dir, caseId, {
      controlDir: fs.existsSync(controlDir) ? controlDir : undefined,
      // A remote https target is reached on a repair rerun or a retest only
      // when the caller passed --allow-remote-target, same as `run`.
      ...(opts.allowRemoteTarget === true ? { allowRemoteTarget: true } : {}),
    });
}

export async function runCase(executor: CaseExecutor, workspaceDir: string, caseId: string): Promise<RunRecord> {
  try {
    return await executor(workspaceDir, caseId);
  } catch (error) {
    // Same contract as the broker runner: an executor error is a failed run.
    return { caseId, ok: false, error: error instanceof Error ? error.message : String(error), failureClass: null };
  }
}

function pendingRepairItem(workspaceDir: string, itemId: string): { proposal: RepairProposal; area: string } {
  const item = readControlInboxFailClosed(controlDirFor(workspaceDir)).items.find((candidate) => candidate.id === itemId);
  if (!item || item.kind !== 'repair-proposal') throw new Error(`repair decision item not found: ${itemId}`);
  if (item.status !== 'pending') throw new Error(`${itemId} was already decided (${item.status})`);
  const proposal = item.payload as RepairProposal;
  const area = areaOfCase(workspaceDir, proposal.case_id);
  if (!area) throw new Error(`${proposal.case_id} is in no work/cases/<area>.json`);
  return { proposal, area };
}

/**
 * `decide --status approved` on a repair proposal (D3 step 7): apply the edits
 * only if their lines still hash to before_sha256, record the approval, rerun
 * only the affected case in a new execution, and reopen the jobs that depend on it.
 */
export async function approveRepairProposal(
  workspaceDir: string,
  itemId: string,
  opts: { by?: string; rationale?: string; executor?: CaseExecutor; allowRemoteTarget?: boolean } = {},
): Promise<ReturnType<typeof decideItem>> {
  const { proposal, area } = pendingRepairItem(workspaceDir, itemId);
  if (proposal.decision !== 'waiting-for-owner') {
    throw new Error(`${proposal.patch_id} is ${String(proposal.decision)}; only a proposal waiting for the owner can be approved`);
  }
  const controlDir = controlDirFor(workspaceDir);
  // Fail before mutating specs or the inbox if state.json is corrupt or symlinked.
  const state = loadControlStateFailClosed(controlDir);
  const previousSpec = readRegularFile(workspaceDir, proposal.spec_file);
  applyApprovedRepairProposal(workspaceDir, proposal);
  const executionId = newExecutionId();
  let result: RunRecord;
  try {
    result = await runCase(
      opts.executor ?? defaultCaseExecutor(workspaceDir, { allowRemoteTarget: opts.allowRemoteTarget }),
      workspaceDir,
      proposal.case_id,
    );
    if (result.infraError) {
      throw new InfraError({ ...result.infraError, stage: 'repair-approval', case_id: proposal.case_id });
    }
  } catch (error) {
    writeRegularFile(workspaceDir, proposal.spec_file, previousSpec);
    if (isInfraError(error)) throw error;
    throw error;
  }
  const decided = decideItem(controlDir, itemId, 'approved', opts.by ?? 'human:owner', opts.rationale, undefined, {
    orchestratorPayload: { ...proposal, decision: 'approved' },
  });
  recordRepairDecision(workspaceDir, area, proposal.patch_id, 'approved');
  reopenRepairTransition(workspaceDir, state, { caseId: proposal.case_id, area, executionId, result });
  const record = state.repairProposals?.[proposal.case_id];
  if (record) record.decision = 'approved';
  saveRunState(controlDir, state);
  return decided;
}

/** `decide --status rejected` on a repair proposal: the spec stays as it is. */
export function rejectRepairProposal(
  workspaceDir: string,
  itemId: string,
  opts: { by?: string; rationale?: string } = {},
): ReturnType<typeof decideItem> {
  const { proposal, area } = pendingRepairItem(workspaceDir, itemId);
  const controlDir = controlDirFor(workspaceDir);
  // Validate state.json before touching decisions.json or repair records.
  const state = proposal.decision === 'waiting-for-owner' ? loadControlStateFailClosed(controlDir) : null;
  const decided = decideItem(controlDir, itemId, 'rejected', opts.by ?? 'human:owner', opts.rationale, undefined, {
    orchestratorPayload: { ...proposal, decision: proposal.decision === 'waiting-for-owner' ? 'rejected-by-owner' : proposal.decision },
  });
  if (proposal.decision === 'waiting-for-owner' && state) {
    recordRepairDecision(workspaceDir, area, proposal.patch_id, 'rejected-by-owner');
    // The run's own record of the case's proposal says the same.
    const record = state.repairProposals?.[proposal.case_id];
    if (record) {
      record.decision = 'rejected-by-owner';
      saveRunState(controlDir, state);
    }
  }
  return decided;
}

/**
 * The transition after an approved repair: the case's new result replaces only
 * its own entry in the execution summary, its evidence packet is rewritten for
 * the new execution (or removed when it now passes), its area's mapping is
 * rebuilt, and its triage finding, repair job, area audit shard, triage audit
 * and the verify stamp reopen. Other areas keep their jobs, and with Stage 7 in
 * shards also their triage.
 */
export function reopenRepairTransition(
  workspaceDir: string,
  state: RunState,
  change: { caseId: string; area: string; executionId: string; result: RunRecord },
): void {
  const { caseId, area, executionId } = change;
  const result = { ...change.result, caseId };
  const controlDir = controlDirFor(workspaceDir);
  const areaCases = loadSafeJsonDir<AreaCasesOutput>(workspaceDir, 'work/cases')
    .filter((a) => typeof a.area === 'string' && Array.isArray(a.cases));
  const allCases = areaCases.flatMap((a) => a.cases);
  const inventory = safeReadJsonFile<{ statements?: StatementEntry[] }>(workspaceDir, 'inputs/statement-inventory.json')?.statements ?? [];

  // Evidence: this case only, stamped with the new execution.
  const evidenceDir = path.join(workspaceDir, 'work', 'evidence');
  fs.rmSync(path.join(evidenceDir, `${caseId}.json`), { force: true });
  fs.rmSync(path.join(evidenceDir, `${caseId}.aria-snapshot.md`), { force: true });
  buildEvidencePackets(workspaceDir, [result], allCases, inventory, {}, { executionId });

  // Execution summary: replace only this case's outcome.
  const prior = state.executionSummary;
  const caseOutcomes: Record<string, 'passed' | 'failed'> = { ...(prior?.caseOutcomes ?? {}) };
  if (!prior?.caseOutcomes) for (const id of prior?.failingCases ?? []) caseOutcomes[id] = 'failed';
  caseOutcomes[caseId] = result.ok ? 'passed' : 'failed';
  const caseExecutions = { ...(prior?.caseExecutions ?? {}), [caseId]: executionId };
  const failingCases = [...(prior?.failingCases ?? []).filter((id) => id !== caseId), ...(result.ok ? [] : [caseId])];
  const outcomes = Object.values(caseOutcomes);
  state.executionSummary = {
    total: outcomes.length,
    passed: outcomes.filter((o) => o === 'passed').length,
    failed: outcomes.filter((o) => o === 'failed').length,
    failingCases,
    executionId,
    // The edited spec is part of this execution, so a resume reuses it. A
    // summary from before per-case outcomes existed cannot be reused.
    specHash: prior?.caseOutcomes ? hashSpecInputs(workspaceDir) : '',
    flagsHash: prior?.flagsHash ?? '',
    ...(prior?.liveFlags !== undefined ? { liveFlags: prior.liveFlags } : {}),
    appBuildHash: prior?.appBuildHash ?? '',
    ...(prior?.preflight !== undefined ? { preflight: prior.preflight } : {}),
    ...(prior?.bundle_hash !== undefined ? { bundle_hash: prior.bundle_hash } : {}),
    ...(prior?.api_url !== undefined ? { api_url: prior.api_url } : {}),
    ...(prior?.appBuild !== undefined ? { appBuild: prior.appBuild } : {}),
    ...(prior?.suiteMode !== undefined ? { suiteMode: prior.suiteMode } : {}),
    ...(prior?.selectedCases !== undefined ? { selectedCases: prior.selectedCases } : {}),
    ...(prior?.selectedFlows !== undefined ? { selectedFlows: prior.selectedFlows } : {}),
    ...(prior?.suiteSelectionHash !== undefined ? { suiteSelectionHash: prior.suiteSelectionHash } : {}),
    ...(prior?.hardGate !== undefined ? { hardGate: prior.hardGate } : {}),
    ...(prior?.missingTicketLink !== undefined ? { missingTicketLink: prior.missingTicketLink } : {}),
    ...(prior?.resetPolicy !== undefined ? { resetPolicy: prior.resetPolicy } : {}),
    ...(prior?.resetPlanHash !== undefined ? { resetPlanHash: prior.resetPlanHash } : {}),
    ...(prior?.unverifiedCases !== undefined ? { unverifiedCases: prior.unverifiedCases } : {}),
    caseOutcomes,
    caseExecutions,
    ranAt: new Date().toISOString(),
  };

  // Mapping: rebuilt from the edited spec (other areas' rows come out the same).
  const automation = loadSafeJsonDir<AutomationAreaOutput>(workspaceDir, 'work/automation')
    .filter((a) => typeof a.area === 'string' && Array.isArray(a.specs));
  if (areaCases.length > 0) writeConsolidatedMapping(workspaceDir, areaCases, automation);

  // Jobs whose inputs changed for this case reopen; other areas keep theirs.
  // Only reopen post-flow testability when this repaired case belongs to a
  // needs-flow-verification decision; an unrelated repair does not invalidate
  // another case's post-flow settlement.
  const preFlowTestability = safeReadJsonFile<{ decisions?: Array<{ verdict?: string; blocks_cases?: string[] }> }>(
    controlDir,
    'testability/pre-flow.json',
  ) ?? safeReadJsonFile<{ decisions?: Array<{ verdict?: string; blocks_cases?: string[] }> }>(
    workspaceDir,
    'work/testability.json',
  );
  const affectsPostFlow = Boolean(
    preFlowTestability?.decisions?.some(
      (decision) => decision.verdict === 'needs-flow-verification' && Array.isArray(decision.blocks_cases) && decision.blocks_cases.includes(caseId),
    ),
  );
  // Stage 7 reads its missing-feature decisions from the settled view.
  const missingFeatures = (safeReadJsonFile<{ decisions?: Array<{ verdict?: string; blocks_cases?: string[] }> }>(workspaceDir, 'work/testability.json')?.decisions ?? [])
    .flatMap((decision) => (decision.verdict === 'missing-feature-bug' && Array.isArray(decision.blocks_cases) ? [{ blocks_cases: decision.blocks_cases }] : []));
  const affected = new Set([
    'triage-drafter',
    ...triageShardJobsOfRepair(state, area, areaCases, missingFeatures),
    `repair-proposer:${area}`,
    `auditor:${area}`,
    'auditor:triage',
    'auditor',
    ...(affectsPostFlow ? ['testability-judge:post-flow'] : []),
  ]);
  for (const [jobId, job] of Object.entries(state.jobs)) {
    if (!affected.has(jobId) || job.status === 'skipped') continue;
    // Only a finished job reopens: a second approval before the resume finds
    // it pending already and must not count the same reopen twice.
    if (job.status === 'done') {
      job.reopenCount = (job.reopenCount ?? 0) + 1;
      job.lastReopenReason = 'repair-approved';
    }
    job.status = 'pending';
    job.priorRetries = (job.priorRetries ?? 0) + Math.max(0, job.attempts - 1);
    job.attempts = 0;
    job.inputHash = undefined;
    job.sourceHashes = undefined;
    job.sourceContextFiles = undefined;
    job.outputHash = undefined;
    job.gateErrors = [];
    job.gateWarnings = [];
    job.lastError = undefined;
    job.finishedAt = undefined;
  }
  // Verify (Stage 9) reopens: its stamp described the old outputs. So does
  // the pre-audit snapshot: Stage 8 takes a new one for this execution.
  fs.rmSync(path.join(controlDir, 'verify-stamp.json'), { force: true });
  fs.rmSync(path.join(controlDir, 'snapshots', 'pre-audit'), { recursive: true, force: true });
  state.auditOutputHash = undefined;
  state.verifyStampPath = undefined;
  state.stage = 'triage';
  state.pausedReason = `repair applied for ${caseId}; resume the run to re-triage execution ${executionId}`;
}
