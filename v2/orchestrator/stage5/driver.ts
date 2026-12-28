// Stage 5 in packets, from the plan to the manifest of an area
// (docs/adr/stage5-packet-decomposition.md): 5.0 plan, 5.1 atlas, 5.2 author,
// 5.3 verify, 5.4a classify, 5.4b draft fix, 5.5 assemble.
//
// The engine decides whether this runs and gives it what it needs: how to call a
// model (`runJob`, the same runner with the same caps as every other job), how to
// run a spec, and the state. Everything here is code; a model is asked in 5.2 and
// 5.4b only, for a few files each time.
//
// Whatever a step finds out is on disk before the next one starts: the drafts in
// `stage5-drafts/`, the results in the ledger. So a run that stops at a cap, at a
// rate limit or at a broken environment goes on at the packet and the case where
// it stopped.
import type { RoleSpec } from '../../roles.ts';
import { resolveRoleReads } from '../../roles.ts';
import type { TargetProfile } from '../../profile.ts';
import { validateAutomationManifest, type AreaCasesOutput, type AutomationAreaOutput, type AutomationDriftFinding, type TestCase } from '../../schemas.ts';
import { parseSpecHeader } from '../../../runner/src/webflows.ts';
import { EMPTY_USAGE } from '../../adapters/types.ts';
import { judgeAutomationArea, type GateResult } from '../gates.ts';
import { InfraError, isInfraError, type InfraErrorRecord } from '../infra-error.ts';
import type { EvidenceNotes } from '../runner.ts';
import { readJsonFile, readRegularFile, removeRegularFileIfPresent, walkRegularFiles } from '../safe-fs.ts';
import { snapshotSourceHashes } from '../stages.ts';
import { spendingJobs, type JobRecord, type RunState } from '../state.ts';
import { MAX_SPEC_BYTES, parseDraftFixAnswer, parsePacketSidecar } from './answers.ts';
import { AssembleError, writeAssembledArea, type BlockedCase } from './assemble.ts';
import { atlasSliceForPacket, buildAtlas, driftFindings, pairsForPackets, type AtlasCapture, type Stage5Atlas } from './atlas.ts';
import { caseKind, caseSha256 } from './case-facts.ts';
import { classifyFailure, detectFailureClusters, didFailureAdvance, type FailureCluster, type FailureVerdict } from './classify.ts';
import { checkDraftFix } from './draft-guard.ts';
import { loadDraft, restoreSpec, saveDraft, type DraftRecord, type RoundOutcome } from './drafts.ts';
import { helperSignatures, type HelperSignatures } from './helper-signatures.ts';
import { isLedgerEntryCurrent, ledgerEntry, loadLedger, mayStartDraftFix, recordResult, type LedgerEntry, type LedgerStatus } from './ledger.ts';
import type { AutomationConfig } from './limits.ts';
import { packetInputSha256, planAreaPackets, type AreaPacketPlan, type Packet } from './plan.ts';
import { buildDraftFixPrompt, buildPacketAuthorPrompt, PromptTooLargeError } from './prompts.ts';
import { byteLength, byText, canonicalJson, hashOf, safeLine, sha256 } from './shared.ts';
import { currentHashes, gateOutputOf, staticFindings, verifyCase, writeFailureEvidence, type CaseCheck, type CaseFailure, type CaseInput, type VerifyContext } from './verify.ts';

type Kind = 'api' | 'web';

// ---------------------------------------------------------------- what the engine gives and gets

/** How a job of this stage ended. The same shape as every other job of the engine. */
export type Stage5JobOutcome =
  | { kind: 'done'; value: unknown; reused?: boolean }
  | { kind: 'paused_rate_limit'; reason: string }
  | { kind: 'paused_budget'; reason: string }
  | { kind: 'pending_external'; requestPath: string }
  | { kind: 'failed'; reason: string };

export type Stage5JobRequest = {
  jobId: string;
  /** Derived from the automation role of the surface; the manifest keeps its nine roles. */
  role: RoleSpec;
  area: string;
  outputPath: string;
  contextFiles: string[];
  buildPrompt: (priorErrors: string[]) => string;
  /**
   * What the input hash covers instead of the prompt. The prompt also carries text
   * of a run or of a page (an address, a time), and a resumed run must not pay
   * again because of that.
   */
  hashPrompt: string;
  gate: (value: unknown, opts: { routeWarnings: boolean }) => GateResult;
  routesWarnings: boolean;
  /** The only specs the job may write, each with its case. `spec_lint` answers for these alone, and the archive copies no other. */
  specCases: Readonly<Record<string, TestCase>>;
  /** What the area may still spend, asked again before every attempt. */
  areaBudget: () => { turnsLeft: number; reason: string | null };
};

export type PacketStageOptions = {
  workspaceDir: string;
  controlDir: string;
  profile: TargetProfile;
  config: AutomationConfig;
  roles: Readonly<Record<Kind, RoleSpec>>;
  state: RunState;
  /** Every area of the workspace, also those this range leaves out: their specs lie in the same folder. */
  areas: readonly AreaCasesOutput[];
  /** The surfaces the profile enables. */
  kinds: readonly Kind[];
  /** Cases a testability decision wants to see run, with the test ids. */
  flowVerification: Readonly<Record<string, readonly string[]>>;
  contextFilesOf: (role: RoleSpec, area: string) => string[];
  hashInputs: (contextFiles: string[], prompt: string, role: RoleSpec) => string;
};

/** What a run needs beyond planning. A skipped stage asks only for hashes. */
export type PacketRunOptions = {
  concurrency: number;
  /** Null when nothing names the build; then no saved page and no saved result counts as current. */
  appBuildSha256: string | null;
  /** The build fingerprint of Stage 6, which always exists. It decides whether a finished area is looked at again. */
  buildFingerprint: string;
  verify: Pick<VerifyContext, 'runSpec' | 'runDeletion' | 'freshInstance' | 'checkInstance' | 'enforceDesign'>;
  /** Says when the target serves another build than the one the run began with. A result of such a run belongs to no build. */
  confirmBuild?: () => Promise<InfraErrorRecord | null>;
  capture: AtlasCapture | null;
  webUrl?: string;
  secrets: readonly string[];
  runJob: (request: Stage5JobRequest) => Promise<Stage5JobOutcome>;
  /** Runs areas side by side and starts no new one after a pause. */
  pool: <T, R>(items: T[], worker: (item: T) => Promise<R>) => Promise<R[]>;
  save: () => void;
  /** Something that later stages read has changed. */
  onNewOutput: () => void;
};

export type Stage5Shard = { kind: Kind; area: string };

export type ShardOutcome =
  | { kind: 'done'; value: AutomationAreaOutput; reused?: boolean }
  | { kind: 'paused_rate_limit'; reason: string }
  | { kind: 'paused_budget'; reason: string }
  | { kind: 'pending_external'; jobIds: string[] }
  | { kind: 'failed'; reason: string }
  | { kind: 'infra_error'; record: InfraErrorRecord }
  /** Another area paused or broke first. What this one found out is saved. */
  | { kind: 'stopped' };

/** The plan is impossible, so no model was asked. */
export class PacketPlanError extends Error {
  constructor(problems: readonly string[]) {
    super(`Stage 5 cannot plan the packets: ${problems.join('; ')}`);
    this.name = 'PacketPlanError';
  }
}

// ---------------------------------------------------------------- names

export const rollUpJobId = (kind: Kind, area: string): string => `automation-${kind}:${area}`;
export const packetJobId = (kind: Kind, area: string, packetId: string): string => `automation-${kind}-packet:${area}:${packetId}`;
export const draftFixJobId = (kind: Kind, area: string, caseId: string, round: number): string => `automation-${kind}-draftfix-r${round}:${area}:${caseId}`;
const earlierJobId = (kind: Kind, area: string, n: number): string => `automation-${kind}-earlier${n === 1 ? '' : `-${n}`}:${area}`;
const PACKET_JOB_RE = /^automation-(?:api|web)-(?:packet|draftfix-r\d+):/;

/** A model call of Stage 5 in packets. */
export const isPacketStageJob = (jobId: string): boolean => PACKET_JOB_RE.test(jobId);

const manifestPath = (kind: Kind, area: string): string => `work/automation/${kind}-${area}.json`;
/** Answers of the models. Not in `work/automation/`, where every file has to be a manifest. */
const sidecarPath = (packetId: string): string => `work/stage5/packets/${packetId}.json`;
const fixAnswerPath = (caseId: string, round: number): string => `work/stage5/draft-fix/${caseId}-r${round}.json`;

const HELPER_MODULE = 'e2e/web/support.ts';
/** The pages of one case that decide whether its author is asked again, whatever size its packet has. */
const FINGERPRINT_ATLAS_BYTES = 36_000;
/** How the ledger names what a draft fix reports instead of a patch. */
const FIX_FINDING = 'finding of the draft fix, which no check confirms: ';
const NOT_CHECKED_YET = 'the author wrote this draft, and nothing has checked it yet';

// ---------------------------------------------------------------- the two runtime roles

/** Whether a read rule would show the case file of an area. Then it is no part of a packet job. */
const showsCases = (read: string): boolean => {
  const folder = read.includes('*') ? `${read.slice(0, read.lastIndexOf('/', read.indexOf('*')) + 1)}` : read;
  return folder.startsWith('work/cases') || ((folder === '' || folder.endsWith('/')) && 'work/cases/'.startsWith(folder));
};

function confinedRole(base: RoleSpec, area: string, writes: string[], over: Pick<RoleSpec, 'purpose' | 'max_retries' | 'timeout_seconds'>): RoleSpec {
  return {
    ...base,
    ...over,
    // The jail and the file tools take their scope from these two lists. There is no folder in them.
    reads: resolveRoleReads(base, { area }).filter((read) => !showsCases(read)),
    writes,
    mcp_tools: base.mcp_tools.filter((tool) => tool === 'spec_lint'),
  };
}

const PACKET_TIMEOUT_SECONDS = 420;
const DRAFT_FIX_TIMEOUT_SECONDS = 300;
const cappedTimeout = (base: RoleSpec, cap: number): number =>
  base.timeout_seconds === undefined ? cap : Math.min(base.timeout_seconds, cap);

/** The author of one packet: an automation role that can write the files of its cases and its answer, and can run nothing. */
export const packetAuthorRole = (base: RoleSpec, area: string, specPaths: readonly string[], outputPath: string, maxAttempts: number): RoleSpec =>
  confinedRole(base, area, [...specPaths, outputPath], {
    purpose: 'Write the Playwright specs of a few cases of one area and lint them. The orchestrator runs them.',
    max_retries: maxAttempts - 1,
    timeout_seconds: cappedTimeout(base, PACKET_TIMEOUT_SECONDS),
  });

/** The fixer of one draft. Its round is the retry, so a call has none of its own. */
export const draftFixRole = (base: RoleSpec, area: string, specPath: string, outputPath: string): RoleSpec =>
  confinedRole(base, area, [specPath, outputPath], {
    purpose: 'Repair how one draft of a Playwright spec reaches the application, or report what the application does wrong.',
    max_retries: 0,
    timeout_seconds: cappedTimeout(base, DRAFT_FIX_TIMEOUT_SECONDS),
  });

// ---------------------------------------------------------------- one gate for all model calls

/** Lets a fixed number of model calls run at a time over all areas, and none after a pause. */
class CallGate {
  #free: number;
  readonly #waiting: Array<() => void> = [];
  /** Nobody starts anything new. */
  stopped = false;
  /** It stopped at an error or a broken environment, so what was still to be judged is not judged either. */
  broken = false;
  constructor(limit: number) {
    this.#free = Math.max(1, Math.floor(limit));
  }
  stop(): void {
    this.stopped = true;
    for (const wake of this.#waiting.splice(0)) wake();
  }
  fail(): void {
    this.broken = true;
    this.stop();
  }
  /** Null when the stage stopped before this call could start. An error, or a result that `stops`, ends the stage before the next one can. */
  async run<T>(call: () => Promise<T>, stops: (result: T) => boolean): Promise<T | null> {
    while (!this.stopped && this.#free === 0) await new Promise<void>((resolve) => this.#waiting.push(resolve));
    if (this.stopped) return null;
    this.#free -= 1;
    try {
      const result = await call();
      if (stops(result)) this.stop();
      return result;
    } catch (error) {
      this.fail();
      throw error;
    } finally {
      this.#free += 1;
      this.#waiting.shift()?.();
    }
  }
}

/** Runs checks one after the other, in the order in which they were asked for. */
class CheckQueue {
  #last: Promise<unknown> = Promise.resolve();
  run<T>(check: () => Promise<T>): Promise<T> {
    const result = this.#last.then(check);
    // An error belongs to whoever asked for that check. The next check finds out for itself whether the stage goes on.
    this.#last = result.catch(() => undefined);
    return result;
  }
}

/** Waits for all, also when one of them throws: a call that is still running would go on spending unseen. */
async function settleAll<T, R>(items: readonly T[], worker: (item: T) => Promise<R>, onError: () => void): Promise<R[]> {
  const settled = await Promise.allSettled(items.map(async (item) => {
    try {
      return await worker(item);
    } catch (error) {
      onError();
      throw error;
    }
  }));
  const broken = settled.find((entry) => entry.status === 'rejected');
  if (broken) throw broken.reason;
  return settled.map((entry) => (entry as PromiseFulfilledResult<R>).value);
}

// ---------------------------------------------------------------- the stage

type PlannedCase = { testCase: TestCase; area: string; kind: Kind; specPath: string; packet: Packet };
/** A stop that ends the work on an area. */
type Interruption = Exclude<ShardOutcome, { kind: 'done' }>;
type Failing = { planned: PlannedCase; input: CaseInput; check: CaseCheck & { result: 'failed' }; verdict: FailureVerdict; evidence: string };
/** The round of the draft fix that a check belongs to. `log` hears the result before the ledger counts the round; null is an accepted or an unusable spec. */
type FixRound = { round: number; log: (failed: Failing | null) => void };

const areaOfOutput = (options: PacketStageOptions, area: string): AreaCasesOutput => {
  const found = options.areas.find((entry) => entry.area === area);
  if (!found) throw new Error(`area ${area} is not planned`);
  return found;
};

export type PacketStage = {
  /** Checks the plan of the whole workspace. Throws `PacketPlanError` or `CaseExceedsContextBudgetError` before any call. */
  validate: () => void;
  /** What the finished job of an area answers: its cases, the settings that decide the result, and the files its authors read. */
  rollUpInputHash: (kind: Kind, area: string) => string;
  run: (shards: readonly Stage5Shard[], run: PacketRunOptions) => Promise<Array<{ shard: Stage5Shard; jobId: string; outcome: ShardOutcome }>>;
};

export function createPacketStage(options: PacketStageOptions): PacketStage {
  const { workspaceDir, controlDir, profile, config, roles, state, areas, kinds } = options;
  const planKey = (kind: Kind, area: string): string => `${kind}:${area}`;

  const helpers = (): HelperSignatures | null => {
    const source = readRegularFile(workspaceDir, HELPER_MODULE);
    return source === null ? null : helperSignatures(source);
  };
  const planOf = (kind: Kind, area: AreaCasesOutput, atlas: Stage5Atlas | null, signatures: HelperSignatures | null): AreaPacketPlan =>
    planAreaPackets({ area, kind, profile, contextWindowTokens: config.contextWindowTokens, ...(signatures ? { helpers: signatures } : {}), atlas });

  /** All plans without an atlas. Which cases share a packet does not depend on it. */
  function plans(signatures = helpers()): Map<string, AreaPacketPlan> {
    const out = new Map<string, AreaPacketPlan>();
    const problems: string[] = [];
    const users = new Map<string, PlannedCase>();
    const ids = new Map<string, string>();
    for (const area of areas) {
      for (const kind of kinds) {
        const plan = planOf(kind, area, null, signatures);
        out.set(planKey(kind, area.area), plan);
        for (const planned of casesOf(plan)) {
          const { id } = planned.testCase;
          // Results and drafts are kept under the case id, and a run picks specs by it.
          const twin = ids.get(id);
          if (twin !== undefined) problems.push(`case ${id} exists in area ${twin} and in area ${area.area}`);
          ids.set(id, area.area);
          const other = users.get(planned.specPath);
          if (other && other.testCase.id !== id) {
            problems.push(`case ${other.testCase.id} of area ${other.area} and case ${id} of area ${area.area} would share the file ${planned.specPath}; change the title of one of them`);
          }
          users.set(planned.specPath, planned);
        }
      }
    }
    if (problems.length > 0) throw new PacketPlanError(problems);
    return out;
  }

  const casesOf = (plan: AreaPacketPlan): PlannedCase[] =>
    plan.packets.flatMap((packet) => packet.cases.map((testCase) => ({ testCase, area: plan.area, kind: plan.kind, specPath: packet.spec_paths[testCase.id], packet })));

  /** The packet a case would have alone. Its own actor and routes, so the other cases of its packet do not change its hash. */
  function alone(planned: PlannedCase, signatures: HelperSignatures | null): Packet {
    const area = areaOfOutput(options, planned.area);
    const [packet] = planOf(planned.kind, { ...area, cases: [planned.testCase] }, null, signatures).packets;
    return { ...packet, spec_paths: { [planned.testCase.id]: planned.specPath } };
  }

  const singlePrompt = (packet: Packet, role: RoleSpec, signatures: HelperSignatures | null): string =>
    buildPacketAuthorPrompt({ role, packet, profile, atlas: null, helpers: signatures, outputPath: sidecarPath(packet.packet_id) });

  /**
   * What decides the work of the author for one case: the case, its page, its prompt
   * and what its role may do. The hash of a finished area and the hash of a draft both
   * come from here, so neither can miss a change that the other one sees. How often an
   * author may try is no part of it: one more attempt makes no draft wrong.
   */
  function authorSha256(entry: PlannedCase, signatures: HelperSignatures | null, atlasSliceSha256: string | null): string {
    const single = alone(entry, signatures);
    const role = packetAuthorRole(roles[entry.kind], entry.area, [entry.specPath], sidecarPath(single.packet_id), config.maxPacketAttempts);
    const { purpose, reads, writes, tools, mcp_tools } = role;
    return options.hashInputs(options.contextFilesOf(role, entry.area), canonicalJson({
      version: 1,
      input: packetInputSha256(single, { atlasSliceSha256, helperSha256: signatures?.sha256 ?? null }),
      prompt: sha256(singlePrompt(single, role, signatures)),
      role: { purpose, reads, writes, tools, mcp_tools },
    }), role);
  }

  const flowOf = (planned: readonly PlannedCase[]): Record<string, readonly string[]> =>
    Object.fromEntries(planned.filter(({ testCase }) => options.flowVerification[testCase.id]).map(({ testCase }) => [testCase.id, options.flowVerification[testCase.id]]));

  function rollUpInputHash(kind: Kind, area: string, plan: AreaPacketPlan = plans().get(planKey(kind, area))!): string {
    const signatures = helpers();
    const role = roles[kind];
    const planned = casesOf(plan).sort((a, b) => byText(a.testCase.id, b.testCase.id));
    // Neither the grouping nor a cap that only pauses is here: they do not change what a finished area says.
    // The build is not here either, because a skipped stage cannot ask for it; the record keeps it apart.
    return options.hashInputs(options.contextFilesOf(role, area), canonicalJson({
      version: 1,
      mode: 'packets',
      // No page is here: a skipped stage has none, and a new page alone does not reopen an area.
      cases: planned.map((entry) => [entry.testCase.id, entry.specPath, caseSha256(entry.testCase), authorSha256(entry, signatures, null)]),
      max_packet_attempts: config.maxPacketAttempts,
      max_draft_fix_rounds: config.maxDraftFixRounds,
      enforce_design: profile.test_design.enforce === true,
      flow_verification: flowOf(planned),
    }), role);
  }

  return {
    validate: () => void plans(),
    rollUpInputHash: (kind, area) => rollUpInputHash(kind, area),
    run: (shards, run) => runStage(shards, run),
  };

  // ================================================================ a run

  async function runStage(shards: readonly Stage5Shard[], run: PacketRunOptions): Promise<Array<{ shard: Stage5Shard; jobId: string; outcome: ShardOutcome }>> {
    const signatures = helpers();
    const planned = plans(signatures);
    const everyCase = new Map([...planned.values()].flatMap(casesOf).map((entry) => [entry.testCase.id, entry]));
    adoptChangedDrafts([...everyCase.values()]);
    recoverPendingDrafts([...everyCase.values()]);
    clearSupersededSpecs(everyCase);

    const work = shards.map((shard) => {
      const plan = planned.get(planKey(shard.kind, shard.area))!;
      const inputHash = rollUpInputHash(shard.kind, shard.area, plan);
      return { shard, plan, inputHash, finished: finishedArea(shard, inputHash, run.buildFingerprint) };
    });
    // One look at the pages for all areas, before any author starts.
    const webPlans = work.filter((entry) => entry.shard.kind === 'web' && entry.finished === null).map((entry) => entry.plan);
    const atlas = run.capture && webPlans.length > 0
      ? await buildAtlas({
          profile, controlDir, capture: run.capture, appBuildSha256: run.appBuildSha256, secrets: run.secrets,
          // A cap that somebody raises, or another model, says nothing about the pages.
          profileSha256: hashOf({ ...profile, automation: undefined, models: undefined }),
          pairs: pairsForPackets(webPlans.flatMap((plan) => plan.packets), profile),
          ...(run.webUrl === undefined ? {} : { webUrl: run.webUrl }),
        })
      : null;

    // Planned again with the pages, for all areas before the first call: also this plan can fail.
    const ready = work.map((entry) => ({ ...entry, plan: atlas && entry.shard.kind === 'web' && entry.finished === null ? planOf('web', areaOfOutput(options, entry.shard.area), atlas, signatures) : entry.plan }));
    const calls = new CallGate(run.concurrency);
    // On a shared target two areas would meet as two cases of one area do. With instances of their own they cannot.
    const shared = run.verify.freshInstance ? null : new CheckQueue();
    return run.pool(ready, async ({ shard, plan, inputHash, finished }) => {
      const jobId = rollUpJobId(shard.kind, shard.area);
      if (finished) return { shard, jobId, outcome: { kind: 'done' as const, value: finished, reused: true } };
      const outcome = calls.stopped ? { kind: 'stopped' as const }
        : await areaRun({ shard, plan, inputHash, run, calls, checks: shared ?? new CheckQueue(), signatures, atlas: shard.kind === 'web' ? atlas : null }).catch((error: unknown) => {
            calls.fail();
            throw error;
          });
      return { shard, jobId, outcome };
    });
  }

  // ---------------------------------------------------------------- files of earlier runs

  /**
   * Takes over a draft that somebody changed between two runs, such as a repair the
   * owner approved. A fix that leads nowhere then goes back to this text and not to
   * an older one. While a round is open the text may be anything, so it does not count.
   */
  function adoptChangedDrafts(planned: readonly PlannedCase[]): void {
    const ledger = loadLedger(controlDir);
    for (const { testCase } of planned) {
      const draft = loadDraft(controlDir, testCase.id);
      const entry = ledgerEntry(ledger, testCase.id);
      if (!draft || draft.pending || draft.source === null || entry?.spec_path !== draft.spec_path || entry.accepted_once) continue;
      const source = readRegularFile(workspaceDir, draft.spec_path);
      if (source === null || source === draft.source || sha256(source) === entry.spec_sha256) continue;
      saveDraft(controlDir, { ...draft, source, advanced: false, feedback: [], finding: null });
    }
  }

  /** Brings a draft whose round did not come to its end in line with the ledger, which alone says whether the round counts. */
  function recoverPendingDrafts(planned: readonly PlannedCase[]): void {
    const ledger = loadLedger(controlDir);
    for (const { testCase } of planned) {
      const draft = loadDraft(controlDir, testCase.id);
      if (!draft?.pending) continue;
      const entry = ledgerEntry(ledger, testCase.id);
      const { round, source, outcome = { advanced: false, feedback: [], finding: null } } = draft.pending;
      if (entry?.accepted_once !== true) {
        const counts = (entry?.draft_fix_rounds ?? 0) >= round;
        // Without another round the draft of the author stays, as it does when nobody interrupts the last one.
        const over = counts && (outcome.finding !== null || !mayStartDraftFix(entry, config.maxDraftFixRounds, outcome.advanced));
        const text = over ? draft.source ?? source : source;
        restoreSpec(workspaceDir, draft.spec_path, text);
        // The marker stays until the round counts, so the answer that was paid for is used and not asked for again.
        if (!counts) continue;
        // The result was that of the fix. The rounds and the reason hold, its runs do not.
        if (entry!.spec_sha256 !== sha256(text)) recordResult(controlDir, { ...entry!, spec_sha256: sha256(text), run_ids: [], deletion_verdict: null, last_failed_step_index: null });
      }
      saveDraft(controlDir, { ...draft, ...outcome, pending: null });
    }
  }

  /**
   * Removes specs this stage wrote under another name or for a case that is gone,
   * and refuses to start next to one that somebody else wrote for the same case:
   * a run picks specs by the case id in their header, so both would run.
   */
  function clearSupersededSpecs(everyCase: ReadonlyMap<string, PlannedCase>): void {
    const ledger = loadLedger(controlDir);
    const pinned = new Set([...everyCase.values()].map((entry) => entry.specPath));
    const headerOf = (file: string): string | null => {
      const source = readRegularFile(workspaceDir, file);
      return source === null ? null : parseSpecHeader(source).caseId;
    };
    for (const entry of Object.values(ledger.entries)) {
      const current = everyCase.get(entry.case_id);
      if (pinned.has(entry.spec_path) || headerOf(entry.spec_path) !== entry.case_id) continue;
      // A case that is no longer planned: an accepted spec stays, as it does per area. A draft would run and could pass by luck.
      if (current ? current.specPath !== entry.spec_path : !entry.accepted_once) removeRegularFileIfPresent(workspaceDir, entry.spec_path);
    }
    const added = new Set([
      ...Object.values(state.auditRework?.areas ?? {}).flatMap((area) => area.rounds).flatMap((round) => round.units).flatMap((unit) => unit.specs).flatMap((spec) => spec.added_specs ?? []),
      ...[...everyCase.values()].flatMap(({ kind, area }) => [...acceptedExtras(kind, area).values()].flat()),
    ]);
    const strangers = walkRegularFiles(workspaceDir, 'e2e/web', (name) => name.endsWith('.spec.ts')).flatMap(({ relative }) => {
      if (pinned.has(relative) || added.has(relative)) return [];
      const planned = everyCase.get(headerOf(relative) ?? '');
      return planned ? [`${relative} names case ${planned.testCase.id}, whose spec is ${planned.specPath}. Move it out of e2e/web, or start a new workspace for the packets`] : [];
    });
    if (strangers.length > 0) throw new PacketPlanError(strangers);
  }

  /** The specs an accepted audit rework added, as the last manifest names them. A manifest that somebody changed names none. */
  function acceptedExtras(kind: Kind, area: string): Map<string, string[]> {
    const job = state.jobs[rollUpJobId(kind, area)];
    const source = readRegularFile(workspaceDir, manifestPath(kind, area));
    if (job?.aggregates === undefined || source === null || job.outputHash !== sha256(source)) return new Map();
    const manifest = readJsonFile<AutomationAreaOutput>(workspaceDir, manifestPath(kind, area));
    if (!validateAutomationManifest(manifest).ok) return new Map();
    return new Map(manifest!.specs.flatMap((entry) => (entry.extra_spec_paths ? [[entry.case_id, entry.extra_spec_paths] as const] : [])));
  }

  /** The manifest of an area that is done for exactly these inputs and this build, or null. */
  function finishedArea({ kind, area }: Stage5Shard, inputHash: string, buildFingerprint: string): AutomationAreaOutput | null {
    const job = state.jobs[rollUpJobId(kind, area)];
    if (job?.aggregates === undefined || job.status !== 'done' || job.inputHash !== inputHash || job.appBuildHash !== buildFingerprint) return null;
    const source = readRegularFile(workspaceDir, manifestPath(kind, area));
    if (source === null || job.outputHash !== sha256(source) || readRegularFile(workspaceDir, `work/mapping/${kind}-${area}.json`) === null) return null;
    const manifest = readJsonFile<AutomationAreaOutput>(workspaceDir, manifestPath(kind, area));
    if (!validateAutomationManifest(manifest).ok) return null;
    // Somebody changed a spec that nobody has accepted, such as the owner with an approved repair. What the manifest says about it is out of date.
    // An accepted one changes in the audit rework, which has its own checks and must not start the area over.
    const ledger = loadLedger(controlDir);
    const changed = manifest!.specs.some((entry) => entry.state !== 'verified' && entry.spec_path !== null
      && sha256(readRegularFile(workspaceDir, entry.spec_path) ?? '') !== ledgerEntry(ledger, entry.case_id)?.spec_sha256);
    if (changed) return null;
    const files = manifest!.specs.flatMap((entry) => [...(entry.spec_path === null ? [] : [entry.spec_path]), ...(entry.extra_spec_paths ?? [])]);
    return files.every((file) => readRegularFile(workspaceDir, file) !== null) ? manifest : null;
  }

  // ================================================================ one area and surface

  async function areaRun(args: {
    shard: Stage5Shard;
    plan: AreaPacketPlan;
    inputHash: string;
    run: PacketRunOptions;
    calls: CallGate;
    /** One check at a time. Areas share it when they share the target. */
    checks: CheckQueue;
    signatures: HelperSignatures | null;
    atlas: Stage5Atlas | null;
  }): Promise<ShardOutcome> {
    const { shard: { kind, area: areaId }, plan, inputHash, run, calls, checks, signatures, atlas } = args;
    const area = areaOfOutput(options, areaId);
    const base = roles[kind];
    const planned = casesOf(plan);
    const byId = new Map(planned.map((entry) => [entry.testCase.id, entry]));
    const drift = atlas ? driftFindings(atlas, plan.packets) : [];
    const driftOf = (caseId: string): AutomationDriftFinding[] => drift.filter((entry) => entry.case_ids.includes(caseId));
    const flowCases = new Set(Object.keys(flowOf(planned)));
    const extras = acceptedExtras(kind, areaId);
    const warnings: string[] = [];
    const verifyContext: VerifyContext = {
      workspaceDir, controlDir, profile, appBuildSha256: run.appBuildSha256, secrets: run.secrets, ...run.verify,
      warn: (message) => void warnings.push(message),
    };

    const rollUp = beginRollUp(kind, areaId, inputHash, run);
    const close = (status: JobRecord['status'], reason: string): void => {
      Object.assign(rollUp, { status, lastError: safeLine(reason, 600, run.secrets), usage: usageOf(kind, areaId), aggregates: jobsOf(kind, areaId) });
      run.save();
    };
    const interrupted = (outcome: Interruption): Interruption => {
      const statusOf: Partial<Record<Interruption['kind'], JobRecord['status']>> = { paused_budget: 'paused_budget', paused_rate_limit: 'paused_rate_limit', pending_external: 'pending_external' };
      const reason = outcome.kind === 'infra_error' ? outcome.record.message : 'reason' in outcome ? outcome.reason : outcome.kind === 'pending_external' ? `awaiting ${outcome.jobIds.join(', ')}` : 'another area stopped the stage';
      close(statusOf[outcome.kind] ?? (outcome.kind === 'stopped' ? 'pending' : 'failed'), reason);
      return outcome;
    };
    /** A model is about to change specs, so the audit loop of the area starts over once the area is done. */
    const specsWillChange = (): void => {
      if (rollUp.finishedAt === undefined) return;
      rollUp.finishedAt = undefined;
      run.save();
    };

    // ---------------------------------------------------------- calls to a model

    const areaTurns = (): number => spendingJobs(state).filter((job) => job.area === areaId && isPacketStageJob(job.jobId)).reduce((sum, job) => sum + job.usage.turns, 0);
    const areaBudget = (): { turnsLeft: number; reason: string | null } => {
      const turns = areaTurns();
      return {
        turnsLeft: Math.max(0, config.areaTurnCap - turns),
        reason: turns >= config.areaTurnCap ? `area ${areaId} turn cap reached: ${turns} >= ${config.areaTurnCap} (automation.area_turn_cap)` : null,
      };
    };
    const call = (request: Omit<Stage5JobRequest, 'area' | 'areaBudget' | 'contextFiles'>): Promise<Stage5JobOutcome | null> =>
      calls.run(() => {
        const job = state.jobs[request.jobId];
        // Nobody else runs this job, so "running" is what a killed process left behind. Its attempt had no result.
        if (job?.status === 'running') Object.assign(job, { status: 'pending', attempts: Math.max(0, job.attempts - 1) });
        specsWillChange();
        return run.runJob({ ...request, area: areaId, areaBudget, contextFiles: options.contextFilesOf(request.role, areaId) });
      }, ({ kind: ended }) => ended === 'paused_budget' || ended === 'paused_rate_limit');

    // ---------------------------------------------------------- the ledger

    const inputOf = ({ testCase, specPath }: PlannedCase): CaseInput => ({
      testCase, area: areaId, kind, areaCases: area.cases, specPath,
      extraSpecPaths: (extras.get(testCase.id) ?? []).filter((file) => readRegularFile(workspaceDir, file) !== null),
      warningOptOuts: loadDraft(controlDir, testCase.id)?.warning_opt_outs ?? [],
      flowVerificationCases: flowCases,
    });
    const recordCase = (entry: PlannedCase, check: Pick<CaseCheck, 'hashes' | 'run_ids' | 'verification_mode' | 'deletion_verdict' | 'last_failed_step_index'>, status: LedgerStatus, more: { reason?: string; rounds?: number; evidence?: string[] } = {}): LedgerEntry => {
      const accepted = status === 'verified' || status === 'verified-shared';
      const caseId = entry.testCase.id;
      return ledgerEntry(recordResult(controlDir, {
        case_id: caseId, area: areaId, kind, spec_path: entry.specPath, ...check.hashes,
        verification_mode: accepted ? check.verification_mode : null,
        status,
        run_ids: check.run_ids,
        evidence_refs: more.evidence ?? [],
        checked_rules: accepted || status === 'failed' ? [...(entry.testCase.covers_rules ?? [])] : [],
        deletion_verdict: check.deletion_verdict,
        draft_fix_rounds: more.rounds ?? ledgerEntry(loadLedger(controlDir), caseId)?.draft_fix_rounds ?? 0,
        last_failed_step_index: check.last_failed_step_index,
        unverified_reason: status === 'unverified' ? more.reason ?? 'no reason was recorded' : null,
      }), caseId)!;
    };
    const unchecked = (entry: PlannedCase): Parameters<typeof recordCase>[1] =>
      ({ hashes: currentHashes(verifyContext, { testCase: entry.testCase, specPath: entry.specPath }), run_ids: [], verification_mode: null, deletion_verdict: null, last_failed_step_index: null });
    /** The last word on a case that has no accepted spec. A draft that would run under another case id does not stay in the folder. */
    const giveUp = (entry: PlannedCase, check: Parameters<typeof recordCase>[1], reason: string, more: { rounds?: number; evidence?: string[] } = {}): void => {
      const source = readRegularFile(workspaceDir, entry.specPath);
      const misnamed = source !== null && parseSpecHeader(source).caseId !== entry.testCase.id;
      if (misnamed) removeRegularFileIfPresent(workspaceDir, entry.specPath);
      const { hashes } = unchecked(entry);
      recordCase(entry, { ...check, hashes }, 'unverified', { ...more, reason: misnamed ? `${reason}; its file was removed, and the archive of the job keeps it` : reason });
    };

    // ---------------------------------------------------------- 5.2 author

    /** Without a known build a page may differ for no reason, so it does not count then. */
    const fingerprintOf = (entry: PlannedCase): string =>
      authorSha256(entry, signatures, atlas && run.appBuildSha256 !== null ? atlasSliceForPacket(atlas, alone(entry, signatures), FINGERPRINT_ATLAS_BYTES).sha256 : null);
    const fingerprints = new Map(planned.map((entry) => [entry.testCase.id, fingerprintOf(entry)]));

    const needsAuthor = (entry: PlannedCase): boolean => {
      const { testCase, specPath } = entry;
      const exists = readRegularFile(workspaceDir, specPath) !== null;
      const result = ledgerEntry(loadLedger(controlDir), testCase.id);
      // An accepted spec is never written again for the same case, whatever a new build shows.
      if (result?.accepted_once && result.case_sha256 === caseSha256(testCase) && result.spec_path === specPath && exists) return false;
      const draft = loadDraft(controlDir, testCase.id);
      if (!draft || draft.author_sha256 !== fingerprints.get(testCase.id) || draft.spec_path !== specPath || draft.kind !== kind) return true;
      // Without a file the author has already used its attempts, or named what is missing.
      return draft.source !== null && !exists;
    };

    const failedAuthors = new Map<string, string>();

    async function writePacket(packet: Packet): Promise<Interruption | null> {
      const cases = packet.cases.filter((testCase) => needsAuthor(byId.get(testCase.id)!));
      if (cases.length === 0) return null;
      const specPaths = Object.fromEntries(cases.map((testCase) => [testCase.id, packet.spec_paths[testCase.id]]));
      const narrowed: Packet = { ...packet, cases, spec_paths: specPaths };
      const outputPath = sidecarPath(packet.packet_id);
      const jobId = packetJobId(kind, areaId, packet.packet_id);
      const role = packetAuthorRole(base, areaId, Object.values(specPaths), outputPath, config.maxPacketAttempts);
      const slice = atlas ? atlasSliceForPacket(atlas, narrowed) : null;
      const buildPrompt = (priorErrors: string[]): string => buildPacketAuthorPrompt({ role, packet: narrowed, profile, atlas: slice, helpers: signatures, outputPath, priorErrors });
      const hashPrompt = canonicalJson({ step: 'author', cases: cases.map((testCase) => [testCase.id, fingerprints.get(testCase.id)]) });
      const accept = (specs: ReadonlyArray<{ case_id: string; spec_path: string | null; missing_need: string | null }>, optOuts: DraftRecord['warning_opt_outs']): void => {
        for (const { case_id: caseId, spec_path: specPath, missing_need: need } of specs) {
          const entry = byId.get(caseId)!;
          const text = specPath === null ? null : readRegularFile(workspaceDir, specPath);
          const tooLong = text !== null && byteLength(text) > MAX_SPEC_BYTES;
          if (tooLong) failedAuthors.set(caseId, `the spec of the author is longer than ${MAX_SPEC_BYTES} bytes; its file was removed, and the archive of the job keeps it`);
          const source = tooLong ? null : text;
          // Nothing that is no draft stays there, a link in its place included.
          if (source === null) removeRegularFileIfPresent(workspaceDir, entry.specPath);
          saveDraft(controlDir, {
            version: 1, case_id: caseId, area: areaId, kind, spec_path: entry.specPath, author_sha256: fingerprints.get(caseId)!,
            missing_need: need, source, warning_opt_outs: optOuts.filter((optOut) => optOut.spec_path === specPath),
            advanced: false, feedback: [], finding: null, pending: null,
          });
          // A new draft starts with all its rounds. Only the mark of an earlier acceptance stays.
          if (specPath !== null) recordCase(entry, unchecked(entry), 'unverified', { rounds: 0, reason: NOT_CHECKED_YET });
        }
      };

      const job = state.jobs[jobId];
      const continues = job !== undefined && job.status !== 'done' && job.status !== 'skipped' && job.attempts > 0
        && job.inputHash === options.hashInputs(options.contextFilesOf(role, areaId), hashPrompt, role);
      const giveUpOnAll = (): null => {
        const { attempts, gateErrors } = state.jobs[jobId];
        for (const testCase of cases) failedAuthors.set(testCase.id, `the author gave no usable answer in ${attempts} attempt(s): ${gateErrors.join('; ')}`);
        return null;
      };
      // Its attempts are used up for exactly this work, so there is nobody to ask.
      if (continues && job.status === 'failed' && job.attempts > role.max_retries + (job.warningAttempts ?? 0)) return giveUpOnAll();
      if (!continues && !calls.stopped) {
        // An old file or an old answer must not pass for the new one.
        removeRegularFileIfPresent(workspaceDir, outputPath);
        for (const testCase of cases) for (const file of [specPaths[testCase.id], ...(extras.get(testCase.id) ?? [])]) removeRegularFileIfPresent(workspaceDir, file);
      }
      const outcome = await call({
        jobId, role, outputPath, buildPrompt, hashPrompt, routesWarnings: true, specCases: Object.fromEntries(cases.map((testCase) => [specPaths[testCase.id], testCase])),
        gate: (value, { routeWarnings }) => {
          const parsed = parsePacketSidecar(value, narrowed);
          if (parsed.value === null) return { ok: false, errors: parsed.problems };
          const { specs, warning_opt_outs: optOuts } = parsed.value;
          const output = gateOutputOf(kind, areaId, specs.map((entry) => ({ testCase: byId.get(entry.case_id)!.testCase, ...entry })), optOuts);
          const judged = judgeAutomationArea(output, cases, workspaceDir, area.cases, { profile, routeWarnings, flowVerificationCases: flowCases }).result;
          const tooLong = specs.flatMap(({ spec_path: file }) => (file !== null && byteLength(readRegularFile(workspaceDir, file) ?? '') > MAX_SPEC_BYTES ? [`${file} is longer than ${MAX_SPEC_BYTES} bytes`] : []));
          const result = tooLong.length === 0 ? judged : { ...judged, ok: false, errors: [...judged.errors, ...tooLong] };
          const attempt = state.jobs[jobId];
          const last = attempt.attempts > role.max_retries + (attempt.warningAttempts ?? 0);
          const onlyWarnings = result.routed !== undefined && result.routed.length === result.errors.length;
          if (!result.ok && (!last || onlyWarnings)) return result;
          // One spec that breaks a gate is no reason to lose the others: 5.3 looks at each case alone.
          accept(specs, optOuts);
          return result.ok ? result : { ok: true, errors: [], warnings: [...(result.warnings ?? []), ...result.errors.map((error) => `left to the check of each case: ${error}`)] };
        },
      });
      if (outcome === null) return { kind: 'stopped' };
      if (outcome.kind === 'pending_external') return { kind: 'pending_external', jobIds: [jobId] };
      if (outcome.kind === 'failed') return giveUpOnAll();
      return outcome.kind === 'paused_budget' || outcome.kind === 'paused_rate_limit' ? outcome : null;
    }

    const authored = (await settleAll(plan.packets, writePacket, () => calls.fail())).filter((entry) => entry !== null);
    const stop = authored.find((entry) => entry.kind === 'paused_budget' || entry.kind === 'paused_rate_limit') ?? authored.find((entry) => entry.kind === 'stopped');
    if (stop) return interrupted(stop);
    const waiting = authored.flatMap((entry) => (entry.kind === 'pending_external' ? entry.jobIds : []));
    if (waiting.length > 0) return interrupted({ kind: 'pending_external', jobIds: waiting });
    for (const [caseId, reason] of failedAuthors) giveUp(byId.get(caseId)!, unchecked(byId.get(caseId)!), reason, { rounds: 0 });

    // ---------------------------------------------------------- 5.3 verify

    const blocked: BlockedCase[] = [];
    const failing: Failing[] = [];

    const judge = (entry: PlannedCase, input: CaseInput, check: CaseCheck & { result: 'failed' }): Failing => {
      const { failure } = check;
      const verdict = classifyFailure({
        error: failure.errors.map((error) => error.message),
        infra_error: failure.infra,
        static_findings: failure.static_findings,
        responses: failure.responses,
        aria_excerpt: failure.aria?.text ?? null,
        drift: driftOf(entry.testCase.id),
      });
      return { planned: entry, input, check, verdict, evidence: verdict.class === 'infra' ? '' : writeFailureEvidence(controlDir, input, check, verdict) };
    };
    const infraOf = (item: Failing): Interruption => {
      calls.fail();
      const caseId = item.planned.testCase.id;
      return { kind: 'infra_error', record: { ...(item.check.failure.infra ?? { code: 'server_crash' as const, message: `the run of ${caseId} broke around the test: ${item.verdict.reason}` }), stage: 'automation', case_id: caseId } };
    };
    /**
     * Checks a case and writes what came out of it. Null when nothing is left to do for
     * it. One case of the area at a time, also when several fixes come back together: they
     * would meet on a shared target, and every one of them could want an instance.
     */
    const settle = (entry: PlannedCase, fix?: FixRound): Promise<Failing | Interruption | null> =>
      checks.run(() => settleNow(entry, fix).catch((error: unknown) => {
        // Before the next check in the queue can start.
        calls.fail();
        throw error;
      }));
    const settleNow = async (entry: PlannedCase, fix?: FixRound): Promise<Failing | Interruption | null> => {
      // After a pause only a fix is still judged, because its answer is paid for. After an error nothing is.
      if (calls.broken || (calls.stopped && fix === undefined)) return { kind: 'stopped' };
      const input = inputOf(entry);
      let check: CaseCheck;
      try {
        check = await verifyCase(verifyContext, input);
        const changed = await run.confirmBuild?.();
        if (changed) throw new InfraError({ ...changed, case_id: entry.testCase.id });
      } catch (error) {
        if (!isInfraError(error)) throw error;
        calls.fail();
        return { kind: 'infra_error', record: { ...error.record, stage: 'automation' } };
      }
      const rounds = fix?.round;
      const evidence = rounds === undefined ? [] : [draftFixJobId(kind, areaId, entry.testCase.id, rounds)];
      if (check.result !== 'failed') fix?.log(null);
      if (check.result === 'accepted') {
        recordCase(entry, check, check.verification_mode === 'fresh+repeat' ? 'verified' : 'verified-shared', { rounds, evidence });
        return null;
      }
      if (check.result === 'unusable') {
        giveUp(entry, check, check.reason, { rounds, evidence });
        return null;
      }
      const item = judge(entry, input, check);
      // Nothing is written for it: the case is checked again once the environment works.
      if (item.verdict.class === 'infra') return infraOf(item);
      fix?.log(item);
      recordCase(entry, check, 'failed', { rounds, evidence: [item.evidence, ...evidence] });
      return item;
    };
    const isInterruption = (value: Failing | Interruption): value is Interruption => 'kind' in value;

    for (const entry of planned) {
      const caseId = entry.testCase.id;
      if (failedAuthors.has(caseId)) continue;
      const draft = loadDraft(controlDir, caseId);
      const result = ledgerEntry(loadLedger(controlDir), caseId);
      const accepted = result?.accepted_once === true && result.case_sha256 === caseSha256(entry.testCase) && result.spec_path === entry.specPath && result.kind === kind && result.area === areaId;
      if (draft?.missing_need && !accepted) {
        // A testability decision waits for the run of such a case, so it may not just be left out.
        if (flowCases.has(caseId)) giveUp(entry, unchecked(entry), `the case has to run to settle its testability, but its author names a missing capability: ${draft.missing_need}`, { rounds: 0 });
        else blocked.push({ case_id: caseId, missing_need: draft.missing_need });
        continue;
      }
      const hashes = currentHashes(verifyContext, inputOf(entry));
      if (result && result.kind === kind && result.area === areaId && result.spec_path === entry.specPath) {
        if (hashes.spec_sha256 !== null && hashes.app_build_sha256 !== null && isLedgerEntryCurrent(result, { ...hashes, spec_sha256: hashes.spec_sha256, app_build_sha256: hashes.app_build_sha256 })) continue;
        // All rounds were used on this very draft, and it went back to what its author wrote. Another look would only wait for luck.
        const usedUp = result.status === 'unverified' && config.maxDraftFixRounds > 0 && result.draft_fix_rounds >= config.maxDraftFixRounds;
        if (usedUp && hashes.app_build_sha256 !== null && (['case_sha256', 'spec_sha256', 'helper_sha256', 'app_build_sha256'] as const).every((field) => result[field] === hashes[field])) continue;
      }
      const item = await settle(entry);
      if (item === null) continue;
      if (isInterruption(item)) return interrupted(item);
      failing.push(item);
    }

    // ---------------------------------------------------------- 5.4a classify, after the last run of the area

    const messagesOf = (failure: CaseFailure): string[] => failure.errors.map((error) => error.message);
    const clusters = detectFailureClusters(failing.filter((item) => item.check.failure.errors.length > 0)
      .map((item) => ({ case_id: item.planned.testCase.id, spec_path: item.planned.specPath, error: messagesOf(item.check.failure) })));
    const clusterOf = new Map(clusters.flatMap((cluster) => cluster.case_ids.map((caseId) => [caseId, cluster] as const)));
    const isAcceptedOnce = (item: Failing): boolean => ledgerEntry(loadLedger(controlDir), item.planned.testCase.id)?.accepted_once === true;
    /** A failure for triage. A spec that a static gate refuses cannot be one, because Stage 6 could not run it. */
    const leaveToTriage = (item: Failing, reason: string, more: { rounds?: number; evidence?: string[] } = {}): void => {
      const { static_findings: findings } = item.check.failure;
      const evidence = [item.evidence, ...(more.evidence ?? [])];
      if (findings.length > 0) giveUp(item.planned, item.check, `${reason}, and a static check refuses it: ${findings[0]}`, { ...more, evidence });
      else recordCase(item.planned, item.check, 'failed', { ...more, evidence });
    };
    /**
     * Takes the fixes of a draft back and returns the failure of what its author wrote. Two
     * fixes in a row that nobody accepted are no test, so no later stage may find them.
     * `first` is an earlier failure of the same case, which may be about that text.
     */
    const withoutFixes = (item: Failing, first = item): Failing => {
      const { planned: entry } = item;
      const { testCase: { id: caseId }, specPath } = entry;
      const draft = loadDraft(controlDir, caseId);
      if (!draft || draft.source === null || isAcceptedOnce(item)) return item;
      if (readRegularFile(workspaceDir, specPath) !== draft.source) restoreSpec(workspaceDir, specPath, draft.source);
      const original = sha256(draft.source);
      if (item.check.hashes.spec_sha256 === original) return item;
      if (first.check.hashes.spec_sha256 === original) {
        // The evidence file of a case holds its last check, and that one was about a fix.
        writeFailureEvidence(controlDir, first.input, first.check, first.verdict);
        return first;
      }
      // Its check was in an earlier run. The runs of a fix say nothing about it, but the static gates do.
      const input = inputOf(entry);
      const findings = staticFindings(verifyContext, input).map((line) => safeLine(line, 600, run.secrets));
      return { ...item, input, check: { ...unchecked(entry), result: 'failed', failure: { static_findings: findings, errors: [], infra: null, aria: null, responses: [] } } };
    };
    /** What a fix found out about the application, for the text and the build it answers for. That text is the draft of the author, which is what stays. */
    const findingOf = (caseId: string, text: string): NonNullable<DraftRecord['finding']> =>
      ({ spec_sha256: sha256(loadDraft(controlDir, caseId)!.source!), app_build_sha256: run.appBuildSha256, text: safeLine(text, 500, run.secrets) });
    const appSuspectAfterFix = (item: Failing): string => `with a fixed draft the run failed in the application: ${item.verdict.reason}`;

    const fixable: Failing[] = [];
    for (const item of failing) {
      const { id: caseId } = item.planned.testCase;
      const cluster = clusterOf.get(caseId);
      const draft = loadDraft(controlDir, caseId);
      const known = draft?.finding;
      if (isAcceptedOnce(item)) leaveToTriage(item, 'the spec was accepted before, so only the owner may change it');
      else if (item.verdict.class === 'app-suspect') {
        const told = withoutFixes(item);
        if (told === item) leaveToTriage(item, item.verdict.reason);
        else {
          // The run went on with a chain of fixes that an earlier one left open.
          const finding = findingOf(caseId, appSuspectAfterFix(item));
          leaveToTriage(told, item.verdict.reason, { evidence: [`${FIX_FINDING}${finding.text}`] });
          saveDraft(controlDir, { ...draft!, advanced: false, feedback: [], finding, pending: null });
        }
      } else if (cluster) {
        const told = withoutFixes(item);
        giveUp(told.planned, told.check, `${cluster.case_ids.length} cases fail at the same ${cluster.kind} (${cluster.signature}), so the cause is not this draft`, { evidence: [item.evidence] });
      } else if (known && known.spec_sha256 === item.check.hashes.spec_sha256 && known.app_build_sha256 === item.check.hashes.app_build_sha256) leaveToTriage(item, 'the draft fix reported a finding', { evidence: [`${FIX_FINDING}${known.text}`] });
      else if (config.maxDraftFixRounds < 1) {
        const told = withoutFixes(item);
        giveUp(told.planned, told.check, `the draft fix is turned off, and the draft has a script error: ${item.verdict.reason}`, { evidence: [item.evidence] });
      } else fixable.push(item);
    }

    // ---------------------------------------------------------- 5.4b draft fix

    /** The page of the draft itself, or else how another failure of the area showed the same screen. */
    const pageFor = (item: Failing): { text: string; truncated: boolean; of_case?: string } | null => {
      if (item.check.failure.aria) return item.check.failure.aria;
      const { primary_screen: screen, primary_actor: actor } = item.planned.packet;
      const other = kind === 'web' && screen !== null
        ? failing.find((entry) => entry !== item && entry.check.failure.aria !== null && entry.planned.packet.primary_screen === screen && entry.planned.packet.primary_actor === actor)
        : undefined;
      return other ? { ...other.check.failure.aria!, of_case: other.planned.testCase.id } : null;
    };

    async function fixDraft(first: Failing): Promise<Interruption | null> {
      const entry = first.planned;
      const { testCase, specPath } = entry;
      const caseId = testCase.id;
      const found = loadDraft(controlDir, caseId);
      if (!found || found.source === null) {
        giveUp(entry, first.check, 'nothing says what the author wrote, so a fix could not be undone', { evidence: [first.evidence] });
        return null;
      }
      const original = found.source;
      let draft: DraftRecord = found;
      let item = first;
      let last = item.verdict.reason;
      const update = (change: Partial<DraftRecord>): void => void (draft = saveDraft(controlDir, { ...draft, ...change }));
      /**
       * A round ends in three steps: what the draft will say goes next to the open round,
       * the ledger counts the round, and the round is closed. A run that is killed between
       * two of them finds enough to finish the third (`recoverPendingDrafts`).
       */
      const log = (outcome: RoundOutcome): void => update({ pending: { ...draft.pending!, outcome } });
      const close = (): void => update({ ...draft.pending!.outcome, pending: null });

      for (;;) {
        const known = ledgerEntry(loadLedger(controlDir), caseId);
        if (known === undefined || !mayStartDraftFix(known, config.maxDraftFixRounds, draft.advanced)) break;
        const round = known.draft_fix_rounds + 1;
        const before = readRegularFile(workspaceDir, specPath);
        if (before === null) throw new Error(`${specPath} vanished before its draft fix`);
        const jobId = draftFixJobId(kind, areaId, caseId, round);
        const outputPath = fixAnswerPath(caseId, round);
        const role = draftFixRole(base, areaId, specPath, outputPath);
        const feedback = draft.feedback;
        const current = item;
        const promptWith = (refusals: string[]): string => buildDraftFixPrompt({
          role, testCase, specPath, specSource: before, profile, secrets: run.secrets, outputPath,
          error: current.check.failure.static_findings.length > 0 ? current.check.failure.static_findings.join('\n') : messagesOf(current.check.failure).join('\n\n'),
          ariaExcerpt: pageFor(current), drift: driftOf(caseId), priorErrors: refusals,
        });
        const buildPrompt = (priorErrors: string[]): string => {
          try {
            return promptWith([...feedback, ...priorErrors]);
          } catch (error) {
            // Old refusals help, but the case and the draft come first.
            if (error instanceof PromptTooLargeError) return promptWith([]);
            throw error;
          }
        };
        try {
          promptWith([]);
        } catch (error) {
          if (!(error instanceof PromptTooLargeError)) throw error;
          last = error.message;
          break;
        }

        // From here on the file may change. This is what it goes back to when nobody can judge the change.
        update({ pending: { round, source: before } });
        const outcome = await call({
          jobId, role, outputPath, buildPrompt, routesWarnings: false, specCases: { [specPath]: testCase },
          hashPrompt: canonicalJson({ step: 'draft-fix', round, build: run.buildFingerprint, case: caseSha256(testCase), spec_path: specPath, before: sha256(before), feedback }),
          gate: (value) => {
            const { problems } = parseDraftFixAnswer(value, caseId);
            return { ok: problems.length === 0, errors: problems };
          },
        });
        // The answer decides, not what the job did to the file.
        restoreSpec(workspaceDir, specPath, before);
        if (outcome === null) return { kind: 'stopped' };
        const paused = outcome.kind === 'paused_budget' || outcome.kind === 'paused_rate_limit' ? outcome : null;
        // A cap can be reached by a job that finished. Its answer is paid for, so it counts before the run pauses.
        if (paused && state.jobs[jobId]?.status !== 'done') return paused;
        if (outcome.kind === 'pending_external') {
          // Nobody waits here for a file from outside, and the next stage must not wait for it either.
          Object.assign(state.jobs[jobId], { status: 'skipped', skipReason: 'external-writer' });
          update({ pending: null });
          last = 'the model of this role answers outside the run, and a draft fix cannot wait for it';
          break;
        }

        const evidence = [jobId];
        /** The round is used, and the draft is what it was. */
        const spend = (reasons: string[]): void => {
          log({ advanced: false, feedback: reasons.map((reason) => safeLine(reason, 400, run.secrets)).slice(0, 20), finding: null });
          recordCase(entry, current.check, 'failed', { rounds: round, evidence: [current.evidence, ...evidence] });
          close();
          last = `${current.verdict.reason}; the last fix was refused: ${reasons[0]}`;
        };
        const answer = outcome.kind === 'failed' ? null : parseDraftFixAnswer(readJsonFile<unknown>(workspaceDir, outputPath), caseId);
        if (answer === null) spend([outcome.kind === 'failed' ? outcome.reason : 'no answer']);
        else if (answer.value === null) spend(answer.problems);
        else if (answer.value.result === 'finding') {
          const finding = findingOf(caseId, answer.value.finding);
          log({ advanced: false, feedback: [], finding });
          leaveToTriage(withoutFixes(current, first), `the draft fix reports a finding: ${finding.text}`, { rounds: round, evidence: [...evidence, `${FIX_FINDING}${finding.text}`] });
          close();
          return paused;
        } else {
          const after = answer.value.spec_source;
          const guard = (from: string): string[] => checkDraftFix({ beforeSource: from, afterSource: after, testCase, specPath, workspaceDir, profile, drift: driftOf(caseId) }).problems;
          // Also against the first draft: two allowed steps must not add up to one that is not.
          const refused = after === before ? ['the answer changes nothing'] : [...new Set([...guard(before), ...(before === original ? [] : guard(original))])];
          if (refused.length > 0) spend(refused);
          else {
            restoreSpec(workspaceDir, specPath, after);
            const next = await settle(entry, {
              round,
              log: (failed) => log({
                advanced: failed !== null && didFailureAdvance(current.check.last_failed_step_index, failed.check.last_failed_step_index),
                feedback: [],
                finding: failed?.verdict.class === 'app-suspect' ? findingOf(caseId, appSuspectAfterFix(failed)) : null,
              }),
            });
            // The round closes last: as long as it is open, a killed run still goes back to the draft of the author.
            if (next === null) {
              const settled = ledgerEntry(loadLedger(controlDir), caseId)!;
              if (settled.status === 'unverified') {
                restoreSpec(workspaceDir, specPath, original);
                giveUp(entry, unchecked(entry), settled.unverified_reason!, { rounds: round, evidence: settled.evidence_refs });
              }
              close();
              return paused;
            }
            if (isInterruption(next)) return next;
            if (next.verdict.class === 'app-suspect') {
              leaveToTriage(withoutFixes(next, first), next.verdict.reason, { rounds: round, evidence: [...evidence, `${FIX_FINDING}${draft.pending!.outcome!.finding!.text}`] });
              close();
              return paused;
            }
            close();
            item = next;
            last = next.verdict.reason;
          }
        }
        if (paused) return paused;
      }
      // Nothing passed. What stays is the draft of the author, never a half accepted chain of fixes.
      const changed = readRegularFile(workspaceDir, specPath) !== original;
      if (changed) restoreSpec(workspaceDir, specPath, original);
      update({ pending: null, advanced: false });
      const { draft_fix_rounds: rounds = 0 } = ledgerEntry(loadLedger(controlDir), caseId) ?? {};
      // The last runs were those of a fix. The evidence keeps them, but they say nothing about the text that stays.
      giveUp(entry, changed ? unchecked(entry) : item.check, `no accepted run after ${rounds} round(s) of the draft fix: ${last}`, { evidence: [item.evidence] });
      return null;
    }

    const fixes = (await settleAll(fixable, fixDraft, () => calls.fail())).filter((entry) => entry !== null);
    const fixStop = fixes.find((entry) => entry.kind === 'infra_error') ?? fixes.find((entry) => entry.kind !== 'stopped') ?? fixes[0];
    if (fixStop) return interrupted(fixStop);

    // ---------------------------------------------------------- 5.5 assemble

    // Every case has its result, so no round is open any more. A mark that stayed would undo what the owner repairs after this run.
    for (const { testCase } of planned) {
      const draft = loadDraft(controlDir, testCase.id);
      if (draft?.pending) saveDraft(controlDir, { ...draft, pending: null });
    }
    const blockedIds = new Set(blocked.map((entry) => entry.case_id));
    const ledger = loadLedger(controlDir);
    const own = Object.fromEntries(Object.entries(ledger.entries).filter(([caseId]) => byId.has(caseId) && !blockedIds.has(caseId)));
    let assembled: ReturnType<typeof writeAssembledArea>;
    try {
      assembled = writeAssembledArea({
        workspaceDir, kind, area, ledger: { version: 1, entries: own }, blocked,
        driftFindings: [...drift, ...clusters.map((cluster) => clusterFinding(cluster, byId))],
        warningOptOuts: planned.flatMap((entry) => loadDraft(controlDir, entry.testCase.id)?.warning_opt_outs ?? []),
        extraSpecPaths: new Map(planned.map((entry) => [entry.testCase.id, inputOf(entry).extraSpecPaths ?? []])),
      });
    } catch (error) {
      if (!(error instanceof AssembleError)) throw error;
      return interrupted({ kind: 'failed', reason: error.message });
    }
    const outputHash = sha256(assembled.files.at(-1)!.content);
    // The area is done, so nobody goes on with a call that an earlier plan left open.
    for (const jobId of jobsOf(kind, areaId)) {
      if (state.jobs[jobId].status !== 'done' && state.jobs[jobId].status !== 'failed') Object.assign(state.jobs[jobId], { status: 'skipped', skipReason: 'superseded' });
    }
    const contextFiles = options.contextFilesOf(base, areaId);
    const changed = rollUp.outputHash !== outputHash || rollUp.finishedAt === undefined;
    Object.assign(rollUp, {
      status: 'done', outputHash, usage: usageOf(kind, areaId), aggregates: jobsOf(kind, areaId), lastError: undefined, gateErrors: [], gateWarnings: warnings,
      sourceContextFiles: contextFiles, sourceHashes: snapshotSourceHashes(workspaceDir, contextFiles),
      // Without a new draft or fix the specs are the ones the audit loop knows, and it must not start over.
      finishedAt: rollUp.finishedAt ?? new Date().toISOString(),
    } satisfies Partial<JobRecord>);
    if (changed) run.onNewOutput();
    run.save();
    return { kind: 'done', value: assembled.manifest };
  }

  // ---------------------------------------------------------------- the record of an area

  /** The model calls of one area and surface, in a stable order. */
  function jobsOf(kind: Kind, area: string): string[] {
    return spendingJobs(state).filter((job) => job.area === area && job.role === roles[kind].id && isPacketStageJob(job.jobId)).map((job) => job.jobId).sort(byText);
  }

  function usageOf(kind: Kind, area: string): JobRecord['usage'] {
    return jobsOf(kind, area).map((jobId) => state.jobs[jobId].usage).reduce((sum, usage) => ({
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

  /**
   * Opens the record that stands for the area. Later stages, `spec-publish` and the
   * audit loop read it as they read the job of an area in `area` mode. What a real
   * job of that name spent in `area` mode moves to a record of its own.
   */
  function beginRollUp(kind: Kind, area: string, inputHash: string, run: PacketRunOptions): JobRecord {
    const jobId = rollUpJobId(kind, area);
    const role = roles[kind];
    const previous = state.jobs[jobId];
    if (previous && previous.aggregates === undefined) {
      // A workspace can change its mode more than once, and every such job keeps what it spent.
      let n = 1;
      while (state.jobs[earlierJobId(kind, area, n)]) n += 1;
      const earlierId = earlierJobId(kind, area, n);
      state.jobs[earlierId] = { ...previous, jobId: earlierId, status: 'skipped', skipReason: 'replaced-by-packets', gateErrors: [], gateWarnings: [] };
    }
    const rollUp: JobRecord = {
      jobId, role: role.id, area, status: 'running', attempts: 1, provider: role.provider, model: role.model, outputPath: manifestPath(kind, area),
      usage: usageOf(kind, area), gateErrors: [], startedAt: new Date().toISOString(), inputHash, appBuildHash: run.buildFingerprint, aggregates: jobsOf(kind, area),
      // Until the area is done again these describe its last manifest, which is still on disk.
      ...(previous?.aggregates !== undefined ? { outputHash: previous.outputHash, finishedAt: previous.finishedAt } : {}),
    };
    state.jobs[jobId] = rollUp;
    run.save();
    return rollUp;
  }
}

/**
 * What Stage 5 knows about a case beyond its run, for the evidence of a failure:
 * names a page shows differently, and what a draft fix reported instead of a patch.
 */
export function stage5Notes(controlDir: string, manifests: readonly AutomationAreaOutput[]): Map<string, EvidenceNotes> {
  const ledger = loadLedger(controlDir);
  const notes = new Map<string, EvidenceNotes>();
  for (const { specs, drift_findings: drift = [] } of manifests) {
    for (const { case_id: caseId } of specs) {
      const found = drift.filter((entry) => entry.case_ids.includes(caseId));
      const finding = ledgerEntry(ledger, caseId)?.evidence_refs.find((ref) => ref.startsWith(FIX_FINDING))?.slice(FIX_FINDING.length);
      if (found.length > 0 || finding !== undefined) {
        notes.set(caseId, { untrusted: true, ...(found.length > 0 ? { drift_findings: found } : {}), ...(finding === undefined ? {} : { draft_fix_finding: finding }) });
      }
    }
  }
  return notes;
}

/** A cluster as a finding for triage: what many specs look for in the same place, and that they do not find it. */
function clusterFinding(cluster: FailureCluster, cases: ReadonlyMap<string, PlannedCase>): AutomationDriftFinding {
  const packet = cases.get(cluster.case_ids[0])!.packet;
  const named = /^getByRole\('([a-z]+)', \{ name: '((?:\\.|[^'\\])*)'/.exec(cluster.signature);
  return {
    actor: packet.primary_actor ?? 'guest',
    route: cluster.kind === 'route' ? cluster.signature : packet.primary_screen ?? '(no route named)',
    role: named?.[1] ?? cluster.kind,
    designed: named?.[2] || cluster.signature,
    observed: `${cluster.case_ids.length} cases fail at this ${cluster.kind}: ${cluster.signature}`,
    case_ids: [...cluster.case_ids],
  };
}
