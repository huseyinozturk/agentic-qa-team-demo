// Stage 7 in shards. With many failures one triage job would have to read every
// packet of every area. Then each area gets a job of its own that can open only
// its own packets, and code merges the answers into the one `work/triage.json`
// that the later stages read. No model takes part in the plan or in the merge.
import crypto from 'node:crypto';
import path from 'node:path';
import { EMPTY_USAGE, type AdapterUsage } from '../adapters/types.ts';
import { resolveRoleReads, resolveRoleWrites, TRIAGE_SHARDS_DIR, type RoleSpec } from '../roles.ts';
import { validateTriageOutput, type AreaCasesOutput, type TestabilityDecision, type TicketDraft, type TriageOutput } from '../schemas.ts';
import { escapeRegExp } from './cue-packs.ts';
import { checkTriageGate, inReadScope, parseEvidenceFileRef, type TriageGateOptions } from './gates.ts';
import { readRegularFile, removeRegularFileIfPresent, unlinkRegularFile, writeRegularFileAtomic } from './safe-fs.ts';
import { byText } from './stage5/shared.ts';
import { snapshotSourceHashes } from './stages.ts';
import { jobHasRun, type JobRecord, type RunState } from './state.ts';

/** More failing cases than this split Stage 7 into shards, and no shard explains more. */
export const MAX_TRIAGE_SHARD_CASES = 20;
/** The shard of what belongs to no single area. An area name has no dot, and the parts of an area count from 1. */
export const GLOBAL_TRIAGE_SHARD = 'global.0';
export const TRIAGE_JOB = 'triage-drafter';
export const TRIAGE_OUTPUT = 'work/triage.json';
const SHARD_JOB_PREFIX = `${TRIAGE_JOB}:`;
const TESTABILITY_FILE = 'work/testability.json';
const MAX_NOT_REACHED = 50;

const sorted = (values: Iterable<string>): string[] => [...new Set(values)].sort(byText);
const sha256 = (value: string): string => crypto.createHash('sha256').update(value).digest('hex');
const packetPath = (caseId: string): string => `work/evidence/${caseId}.json`;
const snapshotPath = (caseId: string): string => `work/evidence/${caseId}.aria-snapshot.md`;

export type TriageMode = 'single' | 'sharded';
export const triageModeFor = (failingCases: number, maxCases: number): TriageMode => (failingCases > maxCases ? 'sharded' : 'single');

export type NotReachedEntry = { case_id: string; check_not_reached: string };

export type TriageShard = {
  shardId: string;
  /** null for the global shard. */
  area: string | null;
  /** The failing cases this shard writes a finding for. Every failing case is in exactly one shard. */
  caseIds: string[];
  /**
   * The failing cases whose evidence it may open and which its drafts may name.
   * These are its own cases; for the global shard also the failing cases that its
   * decisions block, or none of its drafts could ever quote what was observed.
   */
  evidenceCaseIds: string[];
  /** Ids of the clarifications it drafts for, all from the case file of its area. */
  clarifications: string[];
  missingFeatures: TestabilityDecision[];
  notReached: NotReachedEntry[];
};

export const triageShardJobId = (shardId: string): string => `${SHARD_JOB_PREFIX}${shardId}`;
const shardFile = (shardId: string, name: 'triage' | 'testability' | 'not-reached'): string => `${TRIAGE_SHARDS_DIR}${shardId}/${name}.json`;

// ---------------------------------------------------------------- the plan

type AreaCases = Pick<AreaCasesOutput, 'area' | 'cases' | 'clarifications'>;

/** The area whose case file defines a case. */
export function areaIndex(areas: ReadonlyArray<Pick<AreaCases, 'area' | 'cases'>>): Map<string, string> {
  const index = new Map<string, string>();
  for (const { area, cases } of areas) for (const { id } of cases) if (!index.has(id)) index.set(id, area);
  return index;
}

/** The area a missing-feature decision belongs to; null when it spans areas or blocks no known case. */
export function decisionArea(decision: Pick<TestabilityDecision, 'blocks_cases'>, areaOf: ReadonlyMap<string, string>): string | null {
  const areas = new Set(decision.blocks_cases.map((id) => areaOf.get(id) ?? null));
  return areas.size === 1 ? [...areas][0] : null;
}

/**
 * Splits what wakes triage into shards, sorted by id. An area that is split keeps
 * each decision in one part, so that no two parts draft for the same one: the part
 * with its first failing case. What names no failing case goes to the first part.
 */
export function planTriageShards(input: {
  areas: readonly AreaCases[];
  failingCases: readonly string[];
  missingFeatures: readonly TestabilityDecision[];
  notReached: readonly NotReachedEntry[];
  maxCases: number;
}): TriageShard[] {
  const { areas, failingCases, missingFeatures, notReached, maxCases } = input;
  const areaOf = areaIndex(areas);
  const failing = sorted(failingCases);
  const shards: TriageShard[] = [];

  for (const area of sorted(areas.map((entry) => entry.area))) {
    const cases = failing.filter((id) => areaOf.get(id) === area);
    const clarifications = sorted(areas.filter((entry) => entry.area === area).flatMap((entry) => entry.clarifications.map((c) => c.id)));
    const decisions = missingFeatures.filter((decision) => decisionArea(decision, areaOf) === area);
    if (cases.length === 0 && clarifications.length === 0 && decisions.length === 0) continue;
    const parts = cases.length > maxCases
      ? Array.from({ length: Math.ceil(cases.length / maxCases) }, (_unused, i) => cases.slice(i * maxCases, (i + 1) * maxCases))
      : [cases];
    const partOf = (decision: TestabilityDecision): number => Math.max(0, parts.findIndex((part) => part.some((id) => decision.blocks_cases.includes(id))));
    for (const [i, part] of parts.entries()) {
      shards.push({
        shardId: parts.length > 1 ? `${area}.${i + 1}` : area,
        area,
        caseIds: part,
        evidenceCaseIds: part,
        clarifications: i === 0 ? clarifications : [],
        missingFeatures: decisions.filter((decision) => partOf(decision) === i),
        notReached: i === 0 ? notReached.filter((entry) => areaOf.get(entry.case_id) === area) : [],
      });
    }
  }

  const spanning = missingFeatures.filter((decision) => decisionArea(decision, areaOf) === null);
  // A case that no area defines any more still needs its finding.
  const orphans = failing.filter((id) => !areaOf.has(id));
  if (spanning.length > 0 || orphans.length > 0) {
    const blocked = new Set(spanning.flatMap((decision) => decision.blocks_cases));
    shards.push({
      shardId: GLOBAL_TRIAGE_SHARD, area: null, caseIds: orphans, evidenceCaseIds: failing.filter((id) => blocked.has(id) || !areaOf.has(id)),
      clarifications: [], missingFeatures: spanning, notReached: [],
    });
  }
  return shards.sort((a, b) => byText(a.shardId, b.shardId));
}

/** The executions a shard's failures come from. The id of the whole run changes with every approved repair, these only for the case that ran again. */
export function shardExecutionKey(shard: TriageShard, caseExecutions: Readonly<Record<string, string>>): string {
  return sha256(JSON.stringify(sorted(shard.evidenceCaseIds).map((id) => [id, caseExecutions[id] ?? null])));
}

// ---------------------------------------------------------------- what a job may read and write

const SHARED_READS = ['inputs/environment.json', 'inputs/env-capabilities.json', 'inputs/source-hierarchy.md', 'work/watch.json', 'inputs/tracker/all-tickets.json'];

/** The role of the one triage job, which has no use for the files of the shards. */
export function singleTriageRole(role: RoleSpec): RoleSpec {
  if (!Array.isArray(role.reads)) return role;
  const others = (entries: string[]): string[] => entries.filter((entry) => entry !== TRIAGE_SHARDS_DIR);
  return { ...role, reads: others(role.reads), writes: others(role.writes) };
}

/**
 * The role of one shard. The jail and the tool permissions of a job come from its
 * role, so the exact files here are all that the shard can open or write.
 */
export function shardRole(role: RoleSpec, shard: TriageShard): RoleSpec {
  return {
    ...role,
    reads: [
      ...shard.evidenceCaseIds.map(packetPath),
      ...shard.evidenceCaseIds.map(snapshotPath),
      ...SHARED_READS,
      ...(shard.area === null ? [] : [`work/cases/${shard.area}.json`]),
      shardFile(shard.shardId, 'testability'),
      ...(shard.notReached.length === 0 ? [] : [shardFile(shard.shardId, 'not-reached')]),
    ],
    writes: [shardFile(shard.shardId, 'triage')],
  };
}

/** Paths of a shard that the role in the manifest does not grant. A shard may only ever narrow its role. */
export function ungrantedPaths(role: RoleSpec, derived: RoleSpec): string[] {
  const outside = (grants: string[], paths: string[]): string[] =>
    paths.filter((entry) => path.posix.normalize(entry) !== entry || entry.startsWith('../') || path.isAbsolute(entry) || !inReadScope(grants, entry));
  return [...outside(resolveRoleReads(role), resolveRoleReads(derived)), ...outside(resolveRoleWrites(role), resolveRoleWrites(derived))];
}

/** The parts of the shared files that belong to a shard, in place of files that would show it the other areas. */
function writeShardInputs(workspaceDir: string, shard: TriageShard): void {
  const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
  writeRegularFileAtomic(workspaceDir, shardFile(shard.shardId, 'testability'), json({ decisions: shard.missingFeatures }));
  const list = shardFile(shard.shardId, 'not-reached');
  if (shard.notReached.length === 0) return unlinkRegularFile(workspaceDir, list);
  // It names no execution: the list stays the same when only another case ran again.
  writeRegularFileAtomic(workspaceDir, list, json({
    untrusted: true,
    about: 'These cases did not run: no draft of them came as far as its check, and the reason may be a broken setup of the application. This is no evidence packet. Write no finding and no draft for them and do not cite this file. When a failing case shows the same symptom, name them in its reason.',
    total: shard.notReached.length,
    cases: shard.notReached.slice(0, MAX_NOT_REACHED),
  }));
}

/** What a shard has to know beyond the triage prompt. It says nothing about the other shards that could change without this one. */
export function shardPromptNotes(shard: TriageShard): string {
  const list = (ids: readonly string[]): string => ids.join(', ');
  const casesFile = `work/cases/${shard.area}.json`;
  const slice = shardFile(shard.shardId, 'testability');
  const [hasEvidence, hasFeatures, hasClarifications] = [shard.evidenceCaseIds, shard.missingFeatures, shard.clarifications].map((list) => list.length > 0);
  return [
    '',
    `This is part ${shard.shardId} of a larger triage. Other parts explain the other failing cases; you cannot open their files.`,
    shard.caseIds.length > 0
      ? `- Write exactly one finding for each of these cases, and none for any other: ${list(shard.caseIds)}.`
      : '- Write no finding: findings[] stays empty. Another part owns every failing case.',
    hasEvidence ? `- A draft may name only these failing cases and cite only their evidence: ${list(shard.evidenceCaseIds)}.`
      : hasFeatures || hasClarifications ? '- There is no evidence packet in this part, so no draft names a failing case: failing_cases is [] in each of them.'
      : '- There is no evidence packet in this part. A draft without a quote from a packet is refused, so leave drafts[] empty.',
    ...(hasFeatures ? [
      `- ${slice} holds the missing-feature decisions of this part: ${list(shard.missingFeatures.map((d) => d.test_id))}. Draft for no other.`,
      `- A draft for a missing feature that no failing case shows cites ${slice}, and its observed_quote is copied exactly from the page_text_evidence of its decision. It has failing_cases [], so as a bug it needs the ticket_key of the decision; without one it is a clarification with violated_sources.`,
    ] : ['- This part has no missing-feature decision.']),
    ...(shard.area === null ? [] : hasClarifications ? [
      `- Of the clarifications in ${casesFile}, draft only for: ${list(shard.clarifications)}.`,
      `- A clarification draft that no failing case shows has failing_cases []. It cites the file with its record, which is ${casesFile}, work/watch.json or inputs/tracker/all-tickets.json, and its observed_quote is copied exactly from that clarification, ticket or chat message. A bug or an env-note never quotes these files.`,
    ] : [`- Draft for no clarification of ${casesFile}: another part does, or a person already has the question.`]),
    ...(shard.notReached.length === 0 ? [] : [`- ${shardFile(shard.shardId, 'not-reached')} is context only: no finding, no draft and no reference for it.`]),
    `- Leave out a draft that you cannot ground in ${hasFeatures || hasClarifications ? 'a packet of this part or in one of the records above' : 'a packet of this part'}.`,
  ].join('\n');
}

/** What `validate_output` checks an answer with, so that it says the same as the gate. */
export function triageGateContext(failingCases: readonly string[], options: TriageGateOptions): Record<string, unknown> {
  return {
    failed_cases: failingCases,
    current_execution_id: options.currentExecutionId,
    case_execution_ids: options.caseExecutionIds,
    case_definitions: options.caseDefinitions,
    require_observed_quote: options.requireObservedQuote,
    statement_ids: [...(options.statementIds ?? [])],
    ticket_keys: [...(options.ticketKeys ?? [])],
    missing_test_id_cases: [...(options.missingTestIdCases ?? [])],
    ...(options.readScope === undefined ? {} : { read_scope: [...options.readScope] }),
    ...(options.shardCaseIds === undefined ? {} : { shard_case_ids: [...options.shardCaseIds] }),
  };
}

function shardGateOptions(options: TriageGateOptions, shard: TriageShard, readScope: readonly string[]): TriageGateOptions {
  const own = new Set(shard.caseIds);
  return { ...options, missingTestIdCases: [...(options.missingTestIdCases ?? [])].filter((id) => own.has(id)), readScope, shardCaseIds: shard.evidenceCaseIds };
}

// ---------------------------------------------------------------- the merge

/**
 * Renames the draft ids of a shard where its own text names them. After the word
 * "draft" any id counts. Alone an id counts only when it looks like one (`d-1`) and
 * names nothing else, so no ordinary word, case or ticket is ever changed.
 */
function draftIdRewriter(shardId: string, ids: readonly string[], otherIds: ReadonlySet<string>): (text: string) => string {
  if (ids.length === 0) return (text) => text;
  const either = (values: readonly string[]): string => (values.length === 0 ? '(?!)' : [...values].sort((a, b) => b.length - a.length || byText(a, b)).map(escapeRegExp).join('|'));
  const free = ids.filter((id) => !otherIds.has(id) && !/^C\d+$/.test(id));
  const distinct = free.filter((id) => /[A-Za-z]/.test(id) && /\d/.test(id));
  const end = '(?![\\w-]|[./]\\w)';
  const reference = new RegExp(`(\\b[Dd]rafts?\\s+["'\`]?)(${either(ids)})${end}|(\\bfinding:)(${either(free)})${end}|(?<![\\w./:-])(${either(distinct)})${end}`, 'g');
  return (text) => text.replace(reference, (_match, draftWord?: string, afterDraft?: string, findingWord?: string, afterFinding?: string, alone?: string) =>
    `${draftWord ?? findingWord ?? ''}${shardId}.${afterDraft ?? afterFinding ?? alone}`);
}

export type TriageShardPart = {
  shardId: string;
  output: unknown;
  /** Whether its slice of the testability output holds a decision. */
  hasDecisions?: boolean;
};

/**
 * One triage output from the answers of all shards. The order in which the shards
 * finished does not matter. It drops and combines nothing: two shards that draft
 * the same defect both stay, and a person or the auditor sees both.
 */
export function mergeTriageShards(
  parts: readonly TriageShardPart[],
  failingCases: readonly string[],
  otherIds: Iterable<string> = [],
): { merged: TriageOutput; errors: string[] } {
  const merged: TriageOutput = { findings: [], drafts: [] };
  const errors: string[] = [];
  const known = new Set(otherIds);
  const findingOwner = new Map<string, string>();
  const draftIds = new Set<string>();
  for (const { shardId, output, hasDecisions = false } of [...parts].sort((a, b) => byText(a.shardId, b.shardId))) {
    const schema = validateTriageOutput(output);
    if (!schema.ok) {
      errors.push(...schema.errors.map((error) => `shard ${shardId}: ${error}`));
      continue;
    }
    const { findings, drafts } = output as TriageOutput;
    const ownSlice = shardFile(shardId, 'testability');
    const rename = draftIdRewriter(shardId, drafts.map((draft) => draft.id), known);
    // The slice repeats decisions of the shared file, and only that one is there for the later stages.
    // An empty slice proves nothing, and without a decision the shared file may be missing: Stage 4 does not write it for a range of the API role alone.
    const prose = (text: string): string => rename(text.replaceAll(ownSlice, TESTABILITY_FILE));
    const refs = (entries: string[]): string[] => [...new Set(entries.flatMap((ref) => (parseEvidenceFileRef(ref)?.rel !== ownSlice ? [ref] : hasDecisions ? [TESTABILITY_FILE] : [])))];
    for (const finding of findings) {
      const owner = findingOwner.get(finding.case_id);
      if (owner !== undefined) errors.push(`failing case ${finding.case_id} has a finding in shard ${owner} and in shard ${shardId}`);
      findingOwner.set(finding.case_id, shardId);
      merged.findings.push({ ...finding, evidence_refs: refs(finding.evidence_refs), reason: prose(finding.reason) });
    }
    const ownDrafts = new Set(drafts.map((draft) => draft.id));
    for (const draft of drafts) {
      const id = `${shardId}.${draft.id}`;
      if (draftIds.has(id)) errors.push(`draft id ${id} is not unique after the merge`);
      draftIds.add(id);
      const { clarification_id: clarification } = draft;
      merged.drafts.push({
        ...draft,
        id,
        title: prose(draft.title),
        expected_behavior: prose(draft.expected_behavior),
        observed_symptom: prose(draft.observed_symptom),
        evidence_refs: refs(draft.evidence_refs),
        ...(clarification !== undefined && ownDrafts.has(clarification) && !/^C\d+$/.test(clarification) ? { clarification_id: `${shardId}.${clarification}` } : {}),
        body: prose(draft.body),
      } satisfies TicketDraft);
    }
  }
  for (const id of sorted(failingCases)) if (!findingOwner.has(id)) errors.push(`failing case ${id} has no finding in any shard`);
  merged.findings.sort((a, b) => byText(a.case_id, b.case_id));
  return { merged, errors };
}

// ---------------------------------------------------------------- job records

/**
 * Takes the shards that are no longer asked for out of the current run. What they
 * spent stays on their records, as with every other job that is skipped.
 */
export function retireTriageShards(state: RunState, keep: ReadonlySet<string> = new Set()): void {
  for (const [jobId, job] of Object.entries(state.jobs)) {
    if (!jobId.startsWith(SHARD_JOB_PREFIX) || keep.has(jobId) || job.status === 'skipped') continue;
    Object.assign(job, { status: 'skipped', skipReason: 'not-in-triage-plan', gateErrors: [], gateWarnings: [], lastError: undefined });
  }
}

/** Removes the record that only sums up shards. Without its `aggregates` it would count their usage again. */
export function dropTriageRollUp(workspaceDir: string, state: RunState): void {
  if (state.jobs[TRIAGE_JOB]?.aggregates === undefined) return;
  delete state.jobs[TRIAGE_JOB];
  removeRegularFileIfPresent(workspaceDir, TRIAGE_OUTPUT);
}

/** The shard jobs that an approved repair of a case in `area` opens again, next to the roll-up. */
export function triageShardJobsOfRepair(
  state: Pick<RunState, 'triage_mode' | 'jobs'>,
  area: string,
  areas: ReadonlyArray<Pick<AreaCases, 'area' | 'cases'>>,
  missingFeatures: ReadonlyArray<Pick<TestabilityDecision, 'blocks_cases'>>,
): string[] {
  if (state.triage_mode !== 'sharded') return [];
  const areaOf = areaIndex(areas);
  const touchesGlobal = missingFeatures.some((decision) => decisionArea(decision, areaOf) === null && decision.blocks_cases.some((id) => areaOf.get(id) === area));
  const own = new RegExp(`^${escapeRegExp(triageShardJobId(area))}(?:\\.[1-9]\\d*)?$`);
  return Object.keys(state.jobs).filter((jobId) => own.test(jobId) || (touchesGlobal && jobId === triageShardJobId(GLOBAL_TRIAGE_SHARD)));
}

function sumUsage(jobs: readonly JobRecord[]): AdapterUsage {
  return jobs.map((job) => job.usage).reduce((sum, usage) => ({
    inputTokens: sum.inputTokens + usage.inputTokens,
    outputTokens: sum.outputTokens + usage.outputTokens,
    cacheReadTokens: sum.cacheReadTokens + usage.cacheReadTokens,
    cacheCreationTokens: sum.cacheCreationTokens + usage.cacheCreationTokens,
    costUsd: Number((sum.costUsd + usage.costUsd).toFixed(6)),
    basis: usage.basis,
    turns: sum.turns + usage.turns,
    durationMs: sum.durationMs + usage.durationMs,
  }), EMPTY_USAGE('api-equivalent'));
}

/** The record of a real triage job moves to a name of its own, so that its spend still counts against every cap. */
function keepEarlierJob(state: RunState): void {
  const previous = state.jobs[TRIAGE_JOB];
  if (previous === undefined || previous.aggregates !== undefined || !jobHasRun(previous)) return;
  const nameOf = (n: number): string => `${TRIAGE_JOB}-earlier${n === 1 ? '' : `-${n}`}`;
  let n = 1;
  while (state.jobs[nameOf(n)]) n += 1;
  state.jobs[nameOf(n)] = { ...previous, jobId: nameOf(n), status: 'skipped', skipReason: 'replaced-by-shards', gateErrors: [], gateWarnings: [] };
}

// ---------------------------------------------------------------- the stage

export type TriageShardJob = {
  jobId: string;
  shard: TriageShard;
  role: RoleSpec;
  outputPath: string;
  contextFiles: string[];
  evidencePaths: string[];
  promptNotes: string;
  gateOptions: TriageGateOptions;
  executionKey: string;
};

export type TriageShardJobOutcome =
  | { kind: 'done'; value: unknown }
  | { kind: 'paused_rate_limit' | 'paused_budget' | 'failed'; reason: string }
  | { kind: 'pending_external'; requestPath: string };

export type TriageShardStageOutcome =
  | { kind: 'done'; value: TriageOutput }
  | { kind: 'paused_rate_limit' | 'paused_budget' | 'failed'; reason: string }
  | { kind: 'pending_external'; reason: string; jobIds: string[] };

export type TriageShardStage = {
  workspaceDir: string;
  state: RunState;
  role: RoleSpec;
  shards: readonly TriageShard[];
  failingCases: readonly string[];
  executionId: string;
  caseExecutions: Readonly<Record<string, string>>;
  /** The options of the one gate over all failing cases, which the merged output has to pass as well. */
  gateOptions: TriageGateOptions;
  /** What the merged output rests on, for a later run that starts after this stage. */
  sourceFiles: string[];
  /** Whether a finished job still answers exactly these inputs. */
  isCurrent: (job: TriageShardJob) => boolean;
  runAll: (jobs: TriageShardJob[]) => Promise<Array<{ job: TriageShardJob; outcome: TriageShardJobOutcome }>>;
  save: () => void;
  /** A new `work/triage.json` was written. */
  onNewOutput: () => void;
};

/**
 * Runs Stage 7 in shards. `work/triage.json` is written once, after every shard is
 * done and the merged output passed the gate; until then there is none.
 */
export async function runTriageShardStage(stage: TriageShardStage): Promise<TriageShardStageOutcome> {
  const { workspaceDir, state, role, failingCases, executionId } = stage;
  const jobs = stage.shards.map((shard): TriageShardJob => {
    const derived = shardRole(role, shard);
    const contextFiles = resolveRoleReads(derived);
    return {
      jobId: triageShardJobId(shard.shardId),
      shard,
      role: derived,
      outputPath: shardFile(shard.shardId, 'triage'),
      contextFiles,
      evidencePaths: [...shard.evidenceCaseIds.map(packetPath), ...(shard.notReached.length === 0 ? [] : [shardFile(shard.shardId, 'not-reached')])],
      promptNotes: shardPromptNotes(shard),
      gateOptions: shardGateOptions(stage.gateOptions, shard, contextFiles),
      executionKey: shardExecutionKey(shard, stage.caseExecutions),
    };
  });
  const jobIds = jobs.map((job) => job.jobId);
  const ungranted = sorted(jobs.flatMap((job) => ungrantedPaths(role, job.role)));
  if (ungranted.length > 0) return { kind: 'failed', reason: `role ${role.id} does not grant what its shards need: ${ungranted.join(', ')}` };

  for (const job of jobs) writeShardInputs(workspaceDir, job.shard);
  retireTriageShards(state, new Set(jobIds));
  keepEarlierJob(state);

  const previous = state.jobs[TRIAGE_JOB]?.aggregates === undefined ? undefined : state.jobs[TRIAGE_JOB];
  const onDisk = readRegularFile(workspaceDir, TRIAGE_OUTPUT);
  const current = previous?.status === 'done' && previous.executionId === executionId && previous.aggregates!.join('\n') === jobIds.join('\n') &&
    onDisk !== null && sha256(onDisk) === previous.outputHash && jobs.every(stage.isCurrent);
  const rollUp: JobRecord = {
    jobId: TRIAGE_JOB, role: role.id, status: 'running', attempts: 1, provider: role.provider, model: role.model, outputPath: TRIAGE_OUTPUT,
    usage: EMPTY_USAGE('api-equivalent'), gateErrors: [], gateWarnings: [], startedAt: new Date().toISOString(), executionId, aggregates: jobIds,
    reopenCount: previous?.reopenCount, lastReopenReason: previous?.lastReopenReason,
  };
  const settle = (change: Partial<JobRecord>): void => {
    Object.assign(rollUp, change, { usage: sumUsage(jobIds.flatMap((id) => state.jobs[id] ?? [])) });
    stage.save();
  };
  if (!current) {
    // An answer to earlier inputs must not pass for the new one if this stage stops half way.
    removeRegularFileIfPresent(workspaceDir, TRIAGE_OUTPUT);
    state.jobs[TRIAGE_JOB] = rollUp;
    settle({});
  }

  const outcomes = await stage.runAll(jobs);
  const stop = (kind: 'paused_budget' | 'paused_rate_limit' | 'pending_external' | 'failed', reason: string, gateErrors: string[] = []): void => {
    state.jobs[TRIAGE_JOB] = rollUp;
    settle({ status: kind, lastError: reason, gateErrors });
  };
  for (const kind of ['paused_budget', 'paused_rate_limit'] as const) {
    const paused = outcomes.find(({ outcome }) => outcome.kind === kind)?.outcome;
    if (paused === undefined || !('reason' in paused)) continue;
    stop(kind, paused.reason);
    return { kind, reason: paused.reason };
  }
  const waiting = outcomes.filter(({ outcome }) => outcome.kind === 'pending_external').map(({ job }) => job.jobId);
  if (waiting.length > 0) {
    const reason = `awaiting external triage jobs: ${waiting.join(', ')}`;
    stop('pending_external', reason);
    return { kind: 'pending_external', reason, jobIds: waiting };
  }
  const failed = outcomes.flatMap(({ outcome }) => (outcome.kind === 'failed' ? [outcome.reason] : []));
  if (failed.length > 0) {
    stop('failed', failed[0]);
    return { kind: 'failed', reason: failed.join(' | ') };
  }

  const { gateOptions } = stage;
  const { merged, errors } = mergeTriageShards(
    outcomes.map(({ job, outcome }) => ({ shardId: job.shard.shardId, output: (outcome as { value: unknown }).value, hasDecisions: job.shard.missingFeatures.length > 0 })),
    failingCases,
    [...(gateOptions.caseDefinitions ?? []).map((c) => c.id), ...(gateOptions.statementIds ?? []), ...(gateOptions.ticketKeys ?? [])],
  );
  const problems = errors.length > 0 ? errors : checkTriageGate(merged, [...failingCases], workspaceDir, gateOptions).errors;
  if (problems.length > 0) {
    const reason = `the merged triage of ${jobs.length} shard(s) failed its gate: ${problems.join('; ')}`;
    removeRegularFileIfPresent(workspaceDir, TRIAGE_OUTPUT);
    stop('failed', reason, problems);
    return { kind: 'failed', reason };
  }
  const text = `${JSON.stringify(merged, null, 2)}\n`;
  const unchanged = current && previous!.outputHash === sha256(text);
  if (!unchanged) {
    writeRegularFileAtomic(workspaceDir, TRIAGE_OUTPUT, text);
    stage.onNewOutput();
  }
  state.jobs[TRIAGE_JOB] = rollUp;
  settle({
    status: 'done', outputHash: sha256(text), finishedAt: unchanged ? previous!.finishedAt : new Date().toISOString(),
    sourceContextFiles: [...stage.sourceFiles], sourceHashes: snapshotSourceHashes(workspaceDir, stage.sourceFiles),
  });
  return { kind: 'done', value: merged };
}
