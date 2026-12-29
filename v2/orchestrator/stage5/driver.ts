// Stage 5 in packets, from the plan to the manifest of an area
// (docs/adr/stage5-packet-decomposition.md): 5.0 plan, 5.1 atlas, 5.2 author,
// 5.3 verify, 5.4a classify, 5.4b draft fix, 5.4c stimulus strengthening, 5.5 assemble.
//
// The engine decides whether this runs and gives it what it needs: how to call a
// model (`runJob`, the same runner with the same caps as every other job), how to
// run a spec, and the state. Everything here is code; a model is asked in 5.2, 5.4b
// and 5.4c only, for a few files each time.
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
import { EMPTY_USAGE, isTimeoutMessage } from '../../adapters/types.ts';
import { assertingNames, parse } from '../audit-rework.ts';
import { judgeAutomationArea, type GateResult } from '../gates.ts';
import { InfraError, isInfraError, type InfraErrorRecord } from '../infra-error.ts';
import type { EvidenceNotes } from '../runner.ts';
import { readJsonFile, readRegularFile, removeRegularFileIfPresent, walkRegularFiles, writeRegularFileAtomic } from '../safe-fs.ts';
import { snapshotSourceHashes } from '../stages.ts';
import { spendingJobs, type JobRecord, type RunState } from '../state.ts';
import { MAX_SPEC_BYTES, parseDraftFixAnswer, parsePacketSidecar } from './answers.ts';
import { AssembleError, writeAssembledArea, type BlockedCase } from './assemble.ts';
import { namedNodes } from './aria-page.ts';
import { atlasSliceForPacket, buildAtlas, compareWithDesign, driftFindings, pairsForPackets, type AtlasCapture, type Stage5Atlas } from './atlas.ts';
import { contestedNeed, declaredCapabilities, groundingLines } from './capabilities.ts';
import { caseKind, caseSha256, screensOf, seesAsVisitor } from './case-facts.ts';
import { classifyFailure, detectFailureClusters, didFailureAdvance, mayFix, MIN_CLUSTER_SIZE, type FailureCluster, type FailureInput, type FailureVerdict } from './classify.ts';
import { applyRewrites, locatorRewrites, type LocatorRewrite } from './cluster-repair.ts';
import { buildContractSlice, contractCovers, contractForChecks, loadContractIndex, type ContractIndex, type ContractSlice } from './contract-slice.ts';
import { diagnosticSha256, formatDiagnosticSummary, formatPooledShapes, maskReceivedValues, maskTexts, pooledShapes, receivedTexts } from './diagnostic-recorder.ts';
import { checkDraftFix, importedText, type DraftFixInput, type DraftFixVerdict } from './draft-guard.ts';
import { closedBy, loadDraft, restoreSpec, saveDraft, STRENGTHENED, type DraftRecord, type KeptFailure, type RoundOutcome } from './drafts.ts';
import { helperSignatures, type HelperSignatures } from './helper-signatures.ts';
import { isLedgerEntryCurrent, ledgerEntry, loadLedger, mayStartDraftFix, recordResult, type LedgerEntry, type LedgerStatus } from './ledger.ts';
import type { AutomationConfig } from './limits.ts';
import { pagesOfCase, viewsOfCase, visibleTwinScopes, type PageFacts } from './page-facts.ts';
import { packetCaseCap, packetInputSha256, planAreaPackets, turn1CeilingTokens, type AreaPacketPlan, type Packet } from './plan.ts';
import { buildDraftFixPrompt, buildPacketAuthorPrompt, buildStrengthenPrompt, draftFixPromptLimitBytes, PromptTooLargeError, repairLine } from './prompts.ts';
import { byteLength, byText, canonicalJson, hashOf, safeLine, scrubbed, sha256 } from './shared.ts';
import { repairableSetupActor, type SetupActorRepair } from './setup-actor.ts';
import { calledEndpoints } from './spec-calls.ts';
import { sideOf } from './spec-events.ts';
import { checkStrengthening, outcomeItems, statesExpectedValue } from './strengthen-guard.ts';
import { withSupportImport } from './support-import.ts';
import { currentHashes, diagnoseFailure, diagnosticKey, envelopeFindings, failedStepInfo, gateOutputOf, savedDiagnostic, staticFindings, verifyCase, writeFailureEvidence, type CaseCheck, type CaseFailure, type CaseInput, type KeyedDiagnostic, type VerifyContext } from './verify.ts';

type Kind = 'api' | 'web';

// ---------------------------------------------------------------- what the engine gives and gets

/** How a job of this stage ended. The same shape as every other job of the engine. */
export type Stage5JobOutcome =
  | { kind: 'done'; value: unknown; reused?: boolean }
  | { kind: 'paused_rate_limit'; reason: string }
  | { kind: 'paused_budget'; reason: string }
  | { kind: 'pending_external'; requestPath: string }
  | { kind: 'retry'; backoffMs: number }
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
  /** What `spec_lint` has to know beyond the specs: `contract_specs`, those whose author sees the document of an endpoint. */
  gateContext?: Record<string, unknown>;
  /** What the area may still spend, asked again before every attempt. */
  areaBudget: () => { turnsLeft: number; reason: string | null };
  /** An answer that is empty or no JSON is asked for once more within the job, and so is a call that timed out before the first turn of the model. */
  retriesEmptyAnswer?: boolean;
  /** Called for every attempt that timed out before the first turn of the model, before the job goes on. */
  onZeroTurnTimeout?: () => void;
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
  verify: Pick<VerifyContext, 'runSpec' | 'runDeletion' | 'freshInstance' | 'checkInstance' | 'recordDiagnostic' | 'enforceDesign'>;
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
export const strengthenJobId = (kind: Kind, area: string, caseId: string): string => `strengthen:${kind}:${area}:${caseId}`;
const PACKET_JOB_RE = /^(?:automation-(?:api|web)-(?:packet|draftfix-r\d+)|strengthen:(?:api|web)):/;

/** A model call of Stage 5 in packets. */
export const isPacketStageJob = (jobId: string): boolean => PACKET_JOB_RE.test(jobId);

const manifestPath = (kind: Kind, area: string): string => `work/automation/${kind}-${area}.json`;
/** Answers of the models. Not in `work/automation/`, where every file has to be a manifest. */
const sidecarPath = (packetId: string): string => `work/stage5/packets/${packetId}.json`;
const fixAnswerPath = (caseId: string, round: number): string => `work/stage5/draft-fix/${caseId}-r${round}.json`;
const strengthenAnswerPath = (caseId: string): string => `work/stage5/strengthen/${caseId}.json`;

const HELPER_MODULE = 'e2e/web/support.ts';
/** The pages of one case that decide whether its author is asked again, whatever size its packet has. */
const FINGERPRINT_ATLAS_BYTES = 36_000;
/** How the ledger names what a draft fix reports instead of a patch. */
const FIX_FINDING = 'finding of the draft fix, which no check confirms: ';
/** How the ledger names a case that nobody got as far as its check. The application may be the reason, so triage hears of it. */
const NOT_REACHED = 'no draft reached the check of this case: ';
/** Which fix a draft took over without a model. */
const CARRIED_OVER = 'the locator that repaired another case: ';
/** Which round made a draft notice its event. */
const STRENGTHENED_BY = 'strengthen:';
/** Turns of one draft fix. It answers with a file and explores nothing, so one that goes on for longer has lost its way. */
export const MAX_DRAFT_FIX_TURNS = 12;
const NOT_CHECKED_YET = 'the author wrote this draft, and nothing has checked it yet';
/** More imports than this are no slip of the author. */
const MAX_IMPORTS_ADDED = 5;
/** Drafts of a cluster that a model repairs one after the other before every other one gets a fix of its own. */
const MAX_CLUSTER_LEADS = 2;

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

const PACKET_TIMEOUT_SECONDS = 600;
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

/** The fixer of one draft. Its round is the retry, so a call has none of its own; only an empty answer and a provider that stalled before the first turn are asked once more (`retriesEmptyAnswer`). */
export const draftFixRole = (base: RoleSpec, area: string, specPath: string, outputPath: string): RoleSpec =>
  confinedRole(base, area, [specPath, outputPath], {
    purpose: 'Repair how one draft of a Playwright spec reaches the application, or report what the application does wrong.',
    max_retries: 0,
    timeout_seconds: cappedTimeout(base, DRAFT_FIX_TIMEOUT_SECONDS),
  });

/** The one who adds checks to a blind draft. Like a draft fix it has one call and answers with a file. */
export const strengthenRole = (base: RoleSpec, area: string, specPath: string, outputPath: string): RoleSpec => ({
  ...draftFixRole(base, area, specPath, outputPath), purpose: 'Add the checks that make one Playwright spec notice its event, with expected values of the case alone.',
});

// ---------------------------------------------------------------- one gate for all model calls

/** Calls in a row that have to come back in time before a throttled gate lets one more run at a time. */
const HEALTHY_CALLS_PER_STEP = 4;

/**
 * Lets a number of model calls run at a time over all areas, and none after a pause. A
 * provider that stalls halves the number, and calls that come back in time raise it again
 * by one at a time, up to what the run asked for.
 */
export class CallGate {
  readonly #maxLimit: number;
  #currentLimit: number;
  #active = 0;
  #healthyStreak = 0;
  readonly #waiting: Array<() => void> = [];
  /** Nobody starts anything new. */
  stopped = false;
  /** It stopped at an error or a broken environment, so what was still to be judged is not judged either. */
  broken = false;
  constructor(limit: number) {
    this.#maxLimit = Math.max(1, Math.floor(limit));
    this.#currentLimit = this.#maxLimit;
  }
  /** How many calls may run at a time now. */
  get limit(): number {
    return this.#currentLimit;
  }
  /** A model timed out before its first turn. The calls that run go on, and no waiting one starts until fewer of them run than the new limit. */
  throttle(warn: (message: string) => void = () => {}): void {
    const before = this.#currentLimit;
    this.#currentLimit = Math.max(1, Math.floor(before / 2));
    this.#healthyStreak = 0;
    if (this.#currentLimit < before) warn(`adaptive concurrency lowered from ${before} to ${this.#currentLimit} after zero-turn upstream timeout`);
  }
  #count(isHealthy: boolean | null): void {
    if (isHealthy === null) return;
    this.#healthyStreak = isHealthy && this.#currentLimit < this.#maxLimit ? this.#healthyStreak + 1 : 0;
    if (this.#healthyStreak < HEALTHY_CALLS_PER_STEP) return;
    this.#currentLimit += 1;
    this.#healthyStreak = 0;
  }
  stop(): void {
    this.stopped = true;
    for (const wake of this.#waiting.splice(0)) wake();
  }
  fail(): void {
    this.broken = true;
    this.stop();
  }
  /**
   * Null when the stage stopped before this call could start. An error, or a result that
   * `stops`, ends the stage before the next one can. A result that is `false` breaks the
   * row of calls that raises a lowered limit; `null` leaves the streak unchanged.
   */
  async run<T>(call: () => Promise<T>, stops: (result: T) => boolean, healthy: (result: T) => boolean | null = () => true): Promise<T | null> {
    while (!this.stopped && this.#active >= this.#currentLimit) await new Promise<void>((resolve) => this.#waiting.push(resolve));
    if (this.stopped) return null;
    this.#active += 1;
    try {
      const result = await call();
      if (stops(result)) this.stop();
      else this.#count(healthy(result));
      return result;
    } catch (error) {
      this.fail();
      throw error;
    } finally {
      this.#active -= 1;
      for (const wake of this.#waiting.splice(0, Math.max(0, this.#currentLimit - this.#active))) wake();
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
type Failing = {
  planned: PlannedCase;
  input: CaseInput;
  check: CaseCheck & { result: 'failed' };
  verdict: FailureVerdict;
  evidence: string;
  /** What one more run of the same draft through the recorder showed. It says how far the draft came and never that it passes. */
  diagnostic: KeyedDiagnostic | null;
  step: NonNullable<FailureInput['step']>;
};
/**
 * The round of the draft fix that a check belongs to. `log` hears the result before the
 * ledger counts the round; null is an accepted or an unusable spec. `evidence` names what
 * the text comes from, when that is no answer of a model for this case.
 */
type FixRound = {
  round: number;
  log: (failed: Failing | null) => void;
  evidence?: string[];
  /** An earlier failure of this case that is a question for triage as long as no fix is accepted (`staysFailed`). Then a fix that proves nothing leaves the case failed and not without a result. */
  keepsFailure?: KeptFailure;
};
/** Whether triage hears of a failure when no fix gets past it: the application refused the event, or the failure would have gone there without the rule that opened its fix. */
const staysFailed = (verdict: FailureVerdict): boolean => verdict.eventRefused === true || verdict.keepsFailureOnExhaustion === true;
/** How the draft fix of one case ended. `application` is a failure of the fixed draft that belongs to triage. */
type FixEnd = 'accepted' | 'application' | 'finding' | 'given-up';
type FixResult = { stop: Interruption | null; end: FixEnd };

/**
 * What the documents say about the endpoints of one case, as far as a slice can show
 * it. Neither the window of the model nor the other cases of a packet change it.
 */
const caseContract = (contract: ContractIndex | null, testCase: TestCase): ContractSlice | null => buildContractSlice(contract, [testCase], { indexAlone: true });
/**
 * The same for a draft that failed: also the endpoints it calls. A case seldom names
 * the calls that set it up, and those are the ones a first draft gets wrong.
 */
const draftContract = (contract: ContractIndex | null, testCase: TestCase, source: string, diagnostic: KeyedDiagnostic | null, maxTokens?: number): ContractSlice | null =>
  contract && buildContractSlice(contract, [testCase], { maxTokens, calls: calledEndpoints(source, diagnostic?.run.trace.calls ?? []), indexAlone: true });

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
  /** The API documents of the workspace. Every plan reads them again, and parses them only when one of them changed. */
  let documents: ContractIndex | null = null;
  const contractIndex = (): ContractIndex | null => (documents = loadContractIndex(workspaceDir, documents));
  /** What the prompt of every author says about the actors and the runner. Every plan counts it. */
  const grounding = (): string[] => groundingLines(profile, declaredCapabilities(workspaceDir));
  const planOf = (kind: Kind, area: AreaCasesOutput, atlas: Stage5Atlas | null, signatures: HelperSignatures | null, contract: ContractIndex | null): AreaPacketPlan =>
    planAreaPackets({ area, kind, profile, contextWindowTokens: config.contextWindowTokens, ...(signatures ? { helpers: signatures } : {}), grounding: grounding(), atlas, contract });

  /** All plans without an atlas. Which cases share a packet does not depend on it. */
  function plans(signatures = helpers(), contract = contractIndex()): Map<string, AreaPacketPlan> {
    const out = new Map<string, AreaPacketPlan>();
    const problems: string[] = [];
    const users = new Map<string, PlannedCase>();
    const ids = new Map<string, string>();
    for (const area of areas) {
      for (const kind of kinds) {
        const plan = planOf(kind, area, null, signatures, contract);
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
    const [packet] = planOf(planned.kind, { ...area, cases: [planned.testCase] }, null, signatures, null).packets;
    return { ...packet, spec_paths: { [planned.testCase.id]: planned.specPath } };
  }

  /** The words around a contract slice are part of the prompt. The slice has a hash of its own, so it stands here without its text. */
  const singlePrompt = (packet: Packet, role: RoleSpec, signatures: HelperSignatures | null, contract: ContractSlice | null): string =>
    buildPacketAuthorPrompt({ role, packet, profile, atlas: null, helpers: signatures, contract: contract && { text: '' }, grounding: grounding(), outputPath: sidecarPath(packet.packet_id) });

  /**
   * What decides the work of the author for one case: the case, its page, the documents
   * of its endpoints, its prompt and what its role may do. The hash of a finished area and the hash of a draft both
   * come from here, so neither can miss a change that the other one sees. How often an
   * author may try is no part of it: one more attempt makes no draft wrong.
   */
  function authorSha256(entry: PlannedCase, signatures: HelperSignatures | null, atlasSliceSha256: string | null, contractSlice: ContractSlice | null): string {
    const single = alone(entry, signatures);
    const role = packetAuthorRole(roles[entry.kind], entry.area, [entry.specPath], sidecarPath(single.packet_id), config.maxPacketAttempts);
    const { purpose, reads, writes, tools, mcp_tools } = role;
    return options.hashInputs(options.contextFilesOf(role, entry.area), canonicalJson({
      version: 1,
      input: packetInputSha256(single, { atlasSliceSha256, helperSha256: signatures?.sha256 ?? null, contractSliceSha256: contractSlice?.sha256 ?? null }),
      prompt: sha256(singlePrompt(single, role, signatures, contractSlice)),
      role: { purpose, reads, writes, tools, mcp_tools },
    }), role);
  }

  const flowOf = (planned: readonly PlannedCase[]): Record<string, readonly string[]> =>
    Object.fromEntries(planned.filter(({ testCase }) => options.flowVerification[testCase.id]).map(({ testCase }) => [testCase.id, options.flowVerification[testCase.id]]));

  function rollUpInputHash(kind: Kind, area: string, plan: AreaPacketPlan = plans().get(planKey(kind, area))!): string {
    const signatures = helpers();
    const contract = contractIndex();
    const role = roles[kind];
    const planned = casesOf(plan).sort((a, b) => byText(a.testCase.id, b.testCase.id));
    // Neither the grouping nor a cap that only pauses is here: they do not change what a finished area says.
    // The build is not here either, because a skipped stage cannot ask for it; the record keeps it apart.
    return options.hashInputs(options.contextFilesOf(role, area), canonicalJson({
      version: 1,
      mode: 'packets',
      // No page is here: a skipped stage has none, and a new page alone does not reopen an area.
      cases: planned.map((entry) => [entry.testCase.id, entry.specPath, caseSha256(entry.testCase), authorSha256(entry, signatures, null, caseContract(contract, entry.testCase))]),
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
    const contract = contractIndex();
    const planned = plans(signatures, contract);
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
    const ready = work.map((entry) => ({ ...entry, plan: atlas && entry.shard.kind === 'web' && entry.finished === null ? planOf('web', areaOfOutput(options, entry.shard.area), atlas, signatures, contract) : entry.plan }));
    const calls = new CallGate(run.concurrency);
    // Record the run's capacity summary on RunState (not gateWarnings) once before any model call starts.
    if (ready.some((entry) => entry.finished === null)) {
      state.stage5Capacity = capacityNote(calls.limit);
      run.save();
    }
    // On a shared target two areas would meet as two cases of one area do. With instances of their own they cannot.
    const shared = run.verify.freshInstance ? null : new CheckQueue();
    return run.pool(ready, async (entry) => {
      const { shard, plan, inputHash, finished } = entry;
      const jobId = rollUpJobId(shard.kind, shard.area);
      if (finished) return { shard, jobId, outcome: { kind: 'done' as const, value: finished, reused: true } };
      const outcome = calls.stopped ? { kind: 'stopped' as const }
        : await areaRun({ shard, plan, inputHash, run, calls, checks: shared ?? new CheckQueue(), signatures, contract, atlas: shard.kind === 'web' ? atlas : null, notes: [] }).catch((error: unknown) => {
            calls.fail();
            throw error;
          });
      return { shard, jobId, outcome };
    });
  }

  /** What the calls of a run may use, in one line, so that nobody has to look for a limit after a call has met it. */
  function capacityNote(concurrency: number): string {
    const seconds = (cap: number): string => {
      const [api, web] = [cappedTimeout(roles.api, cap), cappedTimeout(roles.web, cap)];
      return api === web ? `${api} s` : `${api} s (api) or ${web} s (web)`;
    };
    return `capacity: context window ${config.contextWindowTokens} tokens, first turn at most ${turn1CeilingTokens(config.contextWindowTokens)}; at most ${packetCaseCap('api', config.maxCasesPerPacket)} api or ${packetCaseCap('web', config.maxCasesPerPacket)} web case(s) per packet; ${concurrency} model call(s) at a time at the start; time limit ${seconds(PACKET_TIMEOUT_SECONDS)} per packet call and ${seconds(DRAFT_FIX_TIMEOUT_SECONDS)} per draft fix call`;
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
      if (!draft || draft.pending || draft.strengthening?.outcome === null || draft.source === null || entry?.spec_path !== draft.spec_path || entry.accepted_once) continue;
      const source = readRegularFile(workspaceDir, draft.spec_path);
      if (source === null || source === draft.source || sha256(source) === entry.spec_sha256) continue;
      saveDraft(controlDir, { ...draft, source, advanced: false, feedback: [], finding: null, drift_notes: undefined, code_fixes: undefined, kept_failure: undefined, strengthening: undefined });
    }
  }

  /** Brings a draft whose round did not come to its end in line with the ledger, which alone says whether the round counts. */
  function recoverPendingDrafts(planned: readonly PlannedCase[]): void {
    const ledger = loadLedger(controlDir);
    for (const { testCase } of planned) {
      const draft = loadDraft(controlDir, testCase.id);
      const entry = ledgerEntry(ledger, testCase.id);
      if (draft?.strengthening?.outcome === null) {
        // Accepted, and killed before the round was closed. Otherwise nobody has judged the new text to its end: the author's comes back, and the answer that was paid for is used again.
        if (entry?.accepted_once) saveDraft(controlDir, { ...draft, strengthening: { outcome: STRENGTHENED } });
        else if (draft.source !== null && readRegularFile(workspaceDir, draft.spec_path) !== draft.source) restoreSpec(workspaceDir, draft.spec_path, draft.source);
      }
      if (!draft?.pending) continue;
      // Without an outcome nobody has judged the round, and what an earlier one kept still holds.
      const { round, source, outcome = { advanced: false, feedback: [], finding: null, kept_failure: draft.kept_failure } } = draft.pending;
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
      saveDraft(controlDir, closedBy(draft, outcome));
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
    contract: ContractIndex | null;
    atlas: Stage5Atlas | null;
    /** What the record of this area says about the whole run. */
    notes: readonly string[];
  }): Promise<ShardOutcome> {
    const { shard: { kind, area: areaId }, plan, inputHash, run, calls, checks, signatures, contract, atlas, notes } = args;
    const area = areaOfOutput(options, areaId);
    const base = roles[kind];
    const planned = casesOf(plan);
    const byId = new Map(planned.map((entry) => [entry.testCase.id, entry]));
    const drift = atlas ? driftFindings(atlas, plan.packets) : [];
    const driftOf = (caseId: string): AutomationDriftFinding[] => drift.filter((entry) => entry.case_ids.includes(caseId));
    /** The pages of a case as the atlas saw them before any run. What a failed run shows never gets in here. */
    const pagesOf = ({ testCase, packet }: PlannedCase): PageFacts[] => {
      if (kind !== 'web') return [];
      const { routes } = screensOf(testCase, profile);
      return pagesOfCase(atlas, seesAsVisitor(packet) ? [null, ...packet.actors] : packet.actors, routes.length > 0 ? routes : packet.routes);
    };
    const rules = new Map(area.rules.map((rule) => [rule.rule_id, rule]));
    /** The sign-in of a setup that the application refused and that another actor may do. Null as well when nobody recorded what it answered. */
    const setupActorOf = ({ testCase, specPath }: PlannedCase, source: string, diagnostic: KeyedDiagnostic | null): SetupActorRepair | null => {
      if (diagnostic === null) return null;
      const sf = parse(source);
      return repairableSetupActor(sideOf(sf, assertingNames(sf)), {
        testCase, profile, rules, calls: diagnostic.run.trace.calls, importedText: (specifier) => importedText({ workspaceDir, specPath }, specifier) ?? null,
      });
    };
    const flowCases = new Set(Object.keys(flowOf(planned)));
    const extras = acceptedExtras(kind, areaId);
    /** What the documents say about the endpoints of one case, for its hashes. Computed once for the area. */
    const contracts = new Map(planned.map((entry) => [entry.testCase.id, caseContract(contract, entry.testCase)]));
    /** The cases whose author sees a document of one of their endpoints. */
    const documented = new Set(planned.filter((entry) => contractCovers(entry.packet.contract_slice, entry.testCase.id)).map((entry) => entry.testCase.id));
    const warnings: string[] = [
      ...notes,
      ...(contract?.problems ?? []).map((problem) => safeLine(`api-documents: ${problem}`, 300, run.secrets)),
      ...plan.packets.flatMap(({ packet_id: id, contract_slice: slice }) => (slice && slice.omitted_endpoints.length > 0 ? [safeLine(`api-documents: packet ${id} has no room for ${slice.omitted_endpoints.join(', ')}`, 1_000, run.secrets)] : [])),
    ];
    const verifyContext: VerifyContext = {
      workspaceDir, controlDir, profile, appBuildSha256: run.appBuildSha256, secrets: run.secrets, ...run.verify,
      warn: (message) => void warnings.push(message),
    };

    const rollUp = beginRollUp(kind, areaId, inputHash, run, warnings);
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
    /** `turnCap` holds for this one call. Reaching it ends the call and never the run, as the cap of the area does. */
    const call = async (request: Omit<Stage5JobRequest, 'area' | 'areaBudget' | 'contextFiles' | 'onZeroTurnTimeout'>, turnCap = Infinity): Promise<Exclude<Stage5JobOutcome, { kind: 'retry' }> | null> => {
      while (true) {
        const outcome = await calls.run(() => {
          const job = state.jobs[request.jobId];
          // Nobody else runs this job, so "running" is what a killed process left behind. Its attempt had no result.
          if (job?.status === 'running') Object.assign(job, { status: 'pending', attempts: Math.max(0, job.attempts - 1) });
          specsWillChange();
          const budget: typeof areaBudget = () => {
            const { turnsLeft, reason } = areaBudget();
            const used = state.jobs[request.jobId]?.usage.turns ?? 0;
            return { turnsLeft: Math.min(turnsLeft, Math.max(0, turnCap - used)), reason };
          };
          return run.runJob({
            ...request, area: areaId, areaBudget: budget, contextFiles: options.contextFilesOf(request.role, areaId),
            onZeroTurnTimeout: () => calls.throttle((message) => void warnings.push(message)),
          });
        }, ({ kind: ended }) => ended === 'paused_budget' || ended === 'paused_rate_limit',
        // An answer that a gate refused came back in time all the same. One that was on disk already leaves the streak unchanged.
        (outcome) => (
          outcome.kind === 'retry' ? false
          : outcome.kind === 'done' ? (outcome.reused === true ? null : true)
          : outcome.kind === 'failed' && !isTimeoutMessage(state.jobs[request.jobId]?.lastError)
        ));
        if (outcome === null) return null;
        if (outcome.kind !== 'retry') return outcome;
        if (calls.stopped) return null;
        if (outcome.backoffMs > 0) await new Promise((resolve) => setTimeout(resolve, outcome.backoffMs));
        if (calls.stopped) return null;
      }
    };

    // ---------------------------------------------------------- the ledger

    /** Whether a spec is no longer what its author wrote, because a fix or an added check changed it: one of a model, or one of code. */
    const isFixed = ({ testCase: { id: caseId }, specPath }: PlannedCase): boolean => {
      const draft = loadDraft(controlDir, caseId);
      if (!draft || draft.source === null) return false;
      if ((draft.code_fixes ?? 0) > 0) return true;
      const hadFix = draft.pending !== null || draft.strengthening !== undefined || (ledgerEntry(loadLedger(controlDir), caseId)?.draft_fix_rounds ?? 0) > 0;
      return hadFix && readRegularFile(workspaceDir, specPath) !== draft.source;
    };
    const inputOf = (entry: PlannedCase): CaseInput => ({ ...plainInputOf(entry), afterFix: isFixed(entry) });
    const plainInputOf = ({ testCase, specPath }: PlannedCase): CaseInput => ({
      testCase, area: areaId, kind, areaCases: area.cases, specPath,
      extraSpecPaths: (extras.get(testCase.id) ?? []).filter((file) => readRegularFile(workspaceDir, file) !== null),
      warningOptOuts: loadDraft(controlDir, testCase.id)?.warning_opt_outs ?? [],
      flowVerificationCases: flowCases,
      // A document that arrives later is no reason to refuse a spec that has passed.
      hasContract: documented.has(testCase.id) && ledgerEntry(loadLedger(controlDir), testCase.id)?.accepted_once !== true,
    });
    const isAcceptedOnce = (item: Failing): boolean => ledgerEntry(loadLedger(controlDir), item.planned.testCase.id)?.accepted_once === true;
    const recordCase = (entry: PlannedCase, check: Pick<CaseCheck, 'hashes' | 'run_ids' | 'verification_mode' | 'deletion_verdict' | 'last_failed_step_index' | 'attempt_failed'>, status: LedgerStatus, more: { reason?: string; rounds?: number; evidence?: string[] } = {}): LedgerEntry => {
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
      ({ hashes: currentHashes(verifyContext, { testCase: entry.testCase, specPath: entry.specPath }), run_ids: [], verification_mode: null, deletion_verdict: null, last_failed_step_index: null, attempt_failed: null });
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
      authorSha256(entry, signatures, atlas && run.appBuildSha256 !== null ? atlasSliceForPacket(atlas, alone(entry, signatures), FINGERPRINT_ATLAS_BYTES).sha256 : null, contracts.get(entry.testCase.id)!);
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
      // The slice that the plan measured. Its budget already counts the fence around it, so fitting once more would cut it a second time.
      const documents = packet.contract_slice;
      const contractSpecs = cases.filter((testCase) => contractCovers(documents, testCase.id)).map((testCase) => specPaths[testCase.id]);
      const buildPrompt = (priorErrors: string[]): string => buildPacketAuthorPrompt({ role, packet: narrowed, profile, atlas: slice, helpers: signatures, contract: documents, grounding: grounding(), outputPath, priorErrors });
      const hashPrompt = canonicalJson({ step: 'author', cases: cases.map((testCase) => [testCase.id, fingerprints.get(testCase.id)]) });
      /** `contested` holds the cases whose author stands by a need that the runner meets. */
      const accept = (specs: ReadonlyArray<{ case_id: string; spec_path: string | null; missing_need: string | null }>, optOuts: DraftRecord['warning_opt_outs'], contested: ReadonlyMap<string, string>): void => {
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
            missing_need: need, ...(contested.has(caseId) ? { missing_need_contested: true as const } : {}), source, warning_opt_outs: optOuts.filter((optOut) => optOut.spec_path === specPath),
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
        ...(contractSpecs.length > 0 ? { gateContext: { contract_specs: contractSpecs } } : {}),
        gate: (value, { routeWarnings }) => {
          const parsed = parsePacketSidecar(value, narrowed);
          if (parsed.value === null) return { ok: false, errors: parsed.problems };
          const { specs, warning_opt_outs: optOuts } = parsed.value;
          const output = gateOutputOf(kind, areaId, specs.map((entry) => ({ testCase: byId.get(entry.case_id)!.testCase, ...entry })), optOuts);
          const judged = judgeAutomationArea(output, cases, workspaceDir, area.cases, { profile, routeWarnings, flowVerificationCases: flowCases }).result;
          const tooLong = specs.flatMap(({ spec_path: file }) => (file !== null && byteLength(readRegularFile(workspaceDir, file) ?? '') > MAX_SPEC_BYTES ? [`${file} is longer than ${MAX_SPEC_BYTES} bytes`] : []));
          const refused = [...tooLong, ...specs.flatMap(({ spec_path: file }) => (file !== null && contractSpecs.includes(file) ? envelopeFindings(workspaceDir, file) : []))];
          // A question to the author and no fault of its answer: the parser would give up on the whole packet, this only asks again.
          const contested = new Map(specs.flatMap(({ case_id: caseId, missing_need: need }) => {
            const doubt = need === null ? null : contestedNeed(need, kind, profile);
            return doubt === null ? [] : [[caseId, `case ${caseId}: ${doubt}`] as const];
          }));
          const more = [...refused, ...contested.values()];
          const result = more.length === 0 ? judged : { ...judged, ok: false, errors: [...judged.errors, ...more] };
          const attempt = state.jobs[jobId];
          const last = attempt.attempts > role.max_retries + (attempt.warningAttempts ?? 0);
          const onlyWarnings = result.routed !== undefined && result.routed.length === result.errors.length;
          if (!result.ok && (!last || onlyWarnings)) return result;
          // One spec that breaks a gate is no reason to lose the others: 5.3 looks at each case alone.
          accept(specs, optOuts, contested);
          return result.ok ? result : {
            ok: true, errors: [],
            warnings: [...(result.warnings ?? []), ...[...judged.errors, ...refused].map((error) => `left to the check of each case: ${error}`), ...[...contested.values()].map((doubt) => `contested, and no test stands for it: ${doubt}`)],
          };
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

    const judge = (entry: PlannedCase, input: CaseInput, check: CaseCheck & { result: 'failed' }, diagnostic: KeyedDiagnostic | null = null): Failing => {
      const { failure } = check;
      const { testCase } = entry;
      const source = readRegularFile(workspaceDir, entry.specPath) ?? '';
      const step = { ...failedStepInfo(failure.errors, source, testCase), line: failure.errors.find((error) => error.line !== null)?.line ?? null };
      const verdict = classifyFailure({
        error: failure.errors.map((error) => error.message),
        thrown_in_spec: failure.errors.map((error) => error.thrown_in_spec === true),
        infra_error: failure.infra,
        static_findings: failure.static_findings,
        responses: failure.responses,
        aria_excerpt: failure.aria?.text ?? null,
        drift: driftOf(testCase.id), pages: pagesOf(entry),
        attempt_failed: check.attempt_failed, step, diagnostic: diagnostic?.run ?? null, setup_actor: () => setupActorOf(entry, source, diagnostic) !== null, spec_source: source, test_case: testCase, contract_slice: contractForChecks(contract, draftContract(contract, testCase, source, diagnostic)),
      });
      return { planned: entry, input, check, verdict, step, diagnostic, evidence: verdict.class === 'infra' ? '' : writeFailureEvidence(controlDir, input, check, verdict, diagnostic) };
    };
    /**
     * Looks at a failing draft once more through the recorder, keeps the trace with its
     * evidence, and judges the same failure again with it: an earlier call that was
     * refused says that the draft never reached its check. The failure is written down by
     * now, and it stays one even when the draft passes here. An accepted spec is not
     * looked at, because only the owner changes it, and neither is a draft that never ran
     * or one whose time was up, because it would only hang again.
     */
    const withDiagnostic = async (item: Failing): Promise<Failing> => {
      const { planned, planned: { testCase }, input, check, verdict } = item;
      if (verdict.class === 'infra' || check.failure.infra?.code === 'run_timeout' || check.failure.static_findings.length > 0 || !verifyContext.recordDiagnostic || isAcceptedOnce(item)) return item;
      const key = diagnosticKey(check.hashes, run.buildFingerprint);
      const recorded = savedDiagnostic(controlDir, testCase.id, key) ?? await diagnoseFailure(verifyContext, input);
      return recorded === null ? item : judge(planned, input, check, { key, run: recorded });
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
    const settle = (entry: PlannedCase, fix?: FixRound): Promise<Failing | Interruption | null> => inTurn(() => settleNow(entry, fix));
    const inTurn = <T>(check: () => Promise<T>): Promise<T> => checks.run(() => check().catch((error: unknown) => {
      // Before the next check in the queue can start.
      calls.fail();
      throw error;
    }));
    /** What the check of a case says, or why it could not say anything. */
    const checkNow = async (entry: PlannedCase, input: CaseInput): Promise<CaseCheck | Interruption> => {
      try {
        const check = await verifyCase(verifyContext, input);
        const changed = await run.confirmBuild?.();
        if (changed) throw new InfraError({ ...changed, case_id: entry.testCase.id });
        return check;
      } catch (error) {
        if (!isInfraError(error)) throw error;
        calls.fail();
        return { kind: 'infra_error', record: { ...error.record, stage: 'automation' } };
      }
    };
    const settleNow = async (entry: PlannedCase, fix?: FixRound): Promise<Failing | Interruption | null> => {
      // After a pause only a fix is still judged, because its answer is paid for. After an error nothing is.
      if (calls.broken || (calls.stopped && fix === undefined)) return { kind: 'stopped' };
      const input = inputOf(entry);
      const check = await checkNow(entry, input);
      if (isInterruption(check)) return check;
      const rounds = fix?.round;
      const evidence = fix?.evidence ?? (rounds === undefined ? [] : [draftFixJobId(kind, areaId, entry.testCase.id, rounds)]);
      if (check.result !== 'failed') fix?.log(null);
      if (check.result === 'accepted') {
        recordCase(entry, check, check.verification_mode === 'fresh+repeat' ? 'verified' : 'verified-shared', { rounds, evidence });
        return null;
      }
      if (check.result === 'unusable') {
        if (fix?.keepsFailure) recordCase(entry, check, 'failed', { rounds, evidence: [...evidence, noFixPast(fix.keepsFailure, check.reason)] });
        else giveUp(entry, check, check.reason, { rounds, evidence });
        return null;
      }
      const judged = judge(entry, input, check);
      // Nothing is written for it: the case is checked again once the environment works.
      if (judged.verdict.class === 'infra') return infraOf(judged);
      const item = await withDiagnostic(judged);
      fix?.log(item);
      recordCase(entry, check, 'failed', { rounds, evidence: [item.evidence, ...evidence] });
      return item;
    };
    const isInterruption = (value: Failing | CaseCheck | Interruption): value is Interruption => 'kind' in value;

    for (const entry of planned) {
      const caseId = entry.testCase.id;
      if (failedAuthors.has(caseId)) continue;
      const draft = loadDraft(controlDir, caseId);
      const result = ledgerEntry(loadLedger(controlDir), caseId);
      const accepted = result?.accepted_once === true && result.case_sha256 === caseSha256(entry.testCase) && result.spec_path === entry.specPath && result.kind === kind && result.area === areaId;
      if (draft?.missing_need && !accepted) {
        // A testability decision waits for the run of such a case, so it may not just be left out.
        if (flowCases.has(caseId)) giveUp(entry, unchecked(entry), `the case has to run to settle its testability, but its author names a missing capability${draft.missing_need_contested ? ' that the runner has' : ''}: ${draft.missing_need}`, { rounds: 0 });
        else blocked.push({ case_id: caseId, missing_need: draft.missing_need, contested: draft.missing_need_contested === true });
        continue;
      }
      const hashes = currentHashes(verifyContext, inputOf(entry));
      if (result && result.kind === kind && result.area === areaId && result.spec_path === entry.specPath) {
        if (hashes.spec_sha256 !== null && hashes.app_build_sha256 !== null && isLedgerEntryCurrent(result, { ...hashes, spec_sha256: hashes.spec_sha256, app_build_sha256: hashes.app_build_sha256 })) continue;
        // All rounds were used on this very draft, and it went back to what its author wrote. Another look would only wait for luck.
        // The same holds for a blind draft that got its one round.
        const { outcome = null } = draft?.strengthening ?? {};
        const usedUp = result.status === 'unverified' && ((config.maxDraftFixRounds > 0 && result.draft_fix_rounds >= config.maxDraftFixRounds) || (outcome !== null && outcome !== STRENGTHENED));
        if (usedUp && hashes.app_build_sha256 !== null && (['case_sha256', 'spec_sha256', 'helper_sha256', 'app_build_sha256'] as const).every((field) => result[field] === hashes[field])) continue;
      }
      // What another build did says nothing about this one.
      if (draft?.kept_failure && result?.app_build_sha256 !== hashes.app_build_sha256) saveDraft(controlDir, { ...draft, kept_failure: undefined });
      const item = await settle(entry);
      if (item === null) continue;
      if (isInterruption(item)) return interrupted(item);
      failing.push(item);
    }

    // ---------------------------------------------------------- 5.4a classify, after the last run of the area

    const messagesOf = (failure: CaseFailure): string[] => failure.errors.map((error) => error.message);
    const compared = atlas ? plan.packets.flatMap((packet) => compareWithDesign(atlas, packet)) : [];
    const clusters = detectFailureClusters(failing.filter((item) => item.check.failure.errors.length > 0)
      .map((item) => ({ case_id: item.planned.testCase.id, spec_path: item.planned.specPath, error: messagesOf(item.check.failure), step: item.step, test_case: item.planned.testCase, pages: pagesOf(item.planned) })), MIN_CLUSTER_SIZE, {
      // The pages of the atlas, and those on which a run of this area ended: a dialog that one draft opened shows what another one looks for.
      pages: [
        ...(atlas?.states ?? []).filter((state) => state.health === 'ok').map((state) => ({ nodes: state.controls, truncated: false })),
        ...failing.flatMap(({ check: { failure: { aria } } }) => (aria ? [{ nodes: namedNodes(aria.text), truncated: aria.truncated }] : [])),
      ],
      not_seen_when_opened: compared.flatMap((entry) => entry.not_seen),
      renamed: compared.flatMap((entry) => entry.drift.map(({ role, designed }) => ({ role, name: designed }))),
      states: atlas?.states ?? [],
    });
    const clusterOf = new Map(clusters.flatMap((cluster) => cluster.case_ids.map((caseId) => [caseId, cluster] as const)));
    /** Clusters that triage hears of, unless all their cases pass in the end. One whose drafts can be repaired becomes a finding only when that fails. */
    const reported = new Set(clusters.filter((cluster) => cluster.cause !== 'repairable'));
    /** What the ledger keeps of a failure that came before the check of its case. */
    const notReached = (...items: Failing[]): string[] => {
      const found = items.find((item) => item.verdict.zone === 'reach');
      return found ? [`${NOT_REACHED}${safeLine(found.verdict.reason, 500, run.secrets)}`] : [];
    };
    const keptFrom = (verdict: FailureVerdict): KeptFailure | null =>
      (staysFailed(verdict) ? { reason: safeLine(verdict.reason, 500, run.secrets), ...(verdict.eventRefused ? { event_refused: true } : {}) } : null);
    /** The failure that triage hears of when no fix of this draft is accepted. What an earlier round met comes first, also when that was before a pause. */
    const keptOf = ({ planned: { testCase: { id: caseId } }, verdict }: Failing): KeptFailure | null => loadDraft(controlDir, caseId)?.kept_failure ?? keptFrom(verdict);
    /** What triage reads about a kept failure that no fix got past. */
    const noFixPast = ({ event_refused: isEventRefused }: KeptFailure, reason: string): string =>
      `${FIX_FINDING}${safeLine(`${isEventRefused ? 'the application refused the event of the case' : 'the application may be at fault as well as the draft'}, and no fix got past that: ${reason}`, 500, run.secrets)}`;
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
        writeFailureEvidence(controlDir, first.input, first.check, first.verdict, first.diagnostic);
        return first;
      }
      // Its check was in an earlier run. The runs of a fix say nothing about it, but the static gates do.
      const input = inputOf(entry);
      const findings = staticFindings(verifyContext, input).map((line) => safeLine(line, 600, run.secrets));
      return {
        ...item, input, diagnostic: null, step: { phase: 'unknown', itemId: null, itemKind: null, line: null },
        check: { ...unchecked(entry), result: 'failed', failure: { static_findings: findings, errors: [], infra: null, aria: null, responses: [] } },
      };
    };
    /** What a fix found out about the application, for the text and the build it answers for. That text is the draft of the author, which is what stays. */
    const findingOf = (caseId: string, text: string): NonNullable<DraftRecord['finding']> =>
      ({ spec_sha256: sha256(loadDraft(controlDir, caseId)!.source!), app_build_sha256: run.appBuildSha256, text: safeLine(text, 500, run.secrets) });
    const suspectAfterFix = ({ verdict }: Failing): string =>
      (verdict.class === 'state-dependent' ? `with a fixed draft ${verdict.reason}` : `with a fixed draft the run failed in the application: ${verdict.reason}`);

    const sameFailure = (cluster: FailureCluster): string => `${cluster.case_ids.length} cases fail at the same ${cluster.kind} (${cluster.signature})`;
    /**
     * Ends a draft of a cluster for which the area has no turn left. Only then does a
     * draft of a cluster go without a fix of its own. It has no result, which counts
     * like a failure everywhere.
     */
    const outOfTurns = (item: Failing, cluster: FailureCluster, spent: string): void => {
      const told = withoutFixes(item);
      const reason = `turn-cap: ${sameFailure(cluster)}, and no turn is left for a fix: ${spent}`;
      const kept = keptOf(item);
      if (kept !== null) leaveToTriage(told, item.verdict.reason, { evidence: [noFixPast(kept, reason)] });
      else giveUp(told.planned, told.check, reason, { evidence: [item.evidence, ...notReached(item)] });
    };
    const fixable: Failing[] = [];
    for (const item of failing) {
      const { id: caseId } = item.planned.testCase;
      const cluster = clusterOf.get(caseId);
      const draft = loadDraft(controlDir, caseId);
      const known = draft?.finding;
      if (isAcceptedOnce(item)) leaveToTriage(item, 'the spec was accepted before, so only the owner may change it');
      else if (!mayFix(item.verdict)) {
        const told = withoutFixes(item);
        if (told === item) leaveToTriage(item, item.verdict.reason);
        else {
          // The run went on with a chain of fixes that an earlier one left open.
          const finding = findingOf(caseId, suspectAfterFix(item));
          leaveToTriage(told, item.verdict.reason, { evidence: [`${FIX_FINDING}${finding.text}`] });
          saveDraft(controlDir, { ...draft!, advanced: false, feedback: [], finding, kept_failure: undefined, pending: null });
        }
      } else if (cluster?.cause === 'drift' && areaBudget().reason !== null) outOfTurns(item, cluster, areaBudget().reason!);
      else if (known && known.spec_sha256 === item.check.hashes.spec_sha256 && known.app_build_sha256 === item.check.hashes.app_build_sha256) leaveToTriage(item, 'the draft fix reported a finding', { evidence: [`${FIX_FINDING}${known.text}`] });
      else if (config.maxDraftFixRounds < 1) {
        const told = withoutFixes(item);
        const kept = keptOf(item);
        if (kept !== null) leaveToTriage(told, item.verdict.reason, { evidence: [noFixPast(kept, `the draft fix is turned off; ${item.verdict.reason}`)] });
        else giveUp(told.planned, told.check, `the draft fix is turned off, and the draft has a script error: ${item.verdict.reason}`, { evidence: [item.evidence, ...notReached(item)] });
      } else fixable.push(item);
    }

    // ---------------------------------------------------------- 5.4b draft fix

    /** The page of the draft itself, or else how another failure of the area showed the same screen. */
    const pageFor = (item: Failing): { text: string; truncated: boolean; of_case?: string; /** The errors of the run that ended on it. */ errors: string[] } | null => {
      // The longer page is for this prompt alone. What classified the failure was the short one.
      const longest = ({ aria, fix_aria: more }: CaseFailure): CaseFailure['aria'] => more ?? aria;
      const own = longest(item.check.failure);
      if (own) return { ...own, errors: messagesOf(item.check.failure) };
      const { primary_screen: screen, primary_actor: actor } = item.planned.packet;
      const other = kind === 'web' && screen !== null
        ? failing.find((entry) => entry !== item && entry.check.failure.aria !== null && entry.planned.packet.primary_screen === screen && entry.planned.packet.primary_actor === actor)
        : undefined;
      return other ? { ...longest(other.check.failure)!, of_case: other.planned.testCase.id, errors: messagesOf(other.check.failure) } : null;
    };

    /** What the endpoints of the area answered to any of its failing drafts, names and types only. It is for the fix of a draft and never for an author. */
    const pool = pooledShapes(failing.flatMap((item) => (item.diagnostic ? [item.diagnostic.run] : [])));
    /** The guard with everything the area knows about a case. */
    const guard = (item: Failing, texts: Pick<DraftFixInput, 'beforeSource' | 'afterSource' | 'originalSource'>): DraftFixVerdict => {
      const { testCase, specPath } = item.planned;
      return checkDraftFix({ ...texts, ...guardContext(testCase, specPath, item, texts.beforeSource) });
    };
    /** The one change that a failure allows, in words for its fixer. */
    const onlyChangeOf = ({ planned, verdict: { repair } }: Failing): string | null => {
      if (!repair) return null;
      const { target } = repair;
      return repairLine(repair, repair.kind === 'hidden-duplicate' && target?.role ? visibleTwinScopes(pagesOf(planned), { role: target.role, name: target.name }, viewsOfCase(planned.testCase)) : []);
    };
    const guardContext = (testCase: TestCase, specPath: string, item: Failing, before: string): Omit<DraftFixInput, 'beforeSource' | 'afterSource' | 'originalSource'> =>
      ({ testCase, specPath, workspaceDir, profile, rules, zone: item.verdict.zone, drift: driftOf(testCase.id), pages: pagesOf(item.planned), ...(item.verdict.repair ? { repair: item.verdict.repair } : {}), contractSlice: contractForChecks(contract, draftContract(contract, testCase, before, item.diagnostic)), diagnosticTrace: item.diagnostic?.run.trace ?? null });

    /**
     * Adds an import that the draft of the author forgot, without a model, and checks the
     * draft again. The new text takes the place of what the author wrote, because an
     * import says nothing about the application: whatever the draft finds out next, it
     * finds out with it. Null when this is not what is wrong with the draft.
     */
    async function completeImport(item: Failing): Promise<{ after: Failing | Interruption | null } | null> {
      const { planned: entry, planned: { testCase, specPath } } = item;
      const draft = loadDraft(controlDir, testCase.id);
      const before = readRegularFile(workspaceDir, specPath);
      const infra = item.check.failure.infra;
      if (!draft || before === null || calls.stopped) return null;
      const repaired = withSupportImport(before, [...messagesOf(item.check.failure), ...(infra ? [infra.message] : [])], readRegularFile(workspaceDir, HELPER_MODULE));
      // A run that was killed at this point has kept the new text and not written it into the folder yet.
      const isKept = repaired !== null && repaired.source === draft.source;
      if (repaired === null || (before !== draft.source && !isKept) || !guard(item, { beforeSource: before, afterSource: repaired.source }).ok) return null;
      warnings.push(safeLine(`support-import: ${specPath} used ${repaired.name} of ${HELPER_MODULE} without an import, and code added it`));
      if (!isKept) saveDraft(controlDir, { ...draft, source: repaired.source, code_fixes: (draft.code_fixes ?? 0) + 1 });
      restoreSpec(workspaceDir, specPath, repaired.source);
      return { after: await settle(entry) };
    }

    async function fixDraft(broken: Failing): Promise<FixResult> {
      let first = broken;
      // One import after the other: a run stops at the first name it does not know.
      for (let left = MAX_IMPORTS_ADDED; left > 0 && mayFix(first.verdict); left -= 1) {
        const done = await completeImport(first);
        if (done === null) break;
        const { after } = done;
        if (after === null) return { stop: null, end: isAcceptedOnce(first) ? 'accepted' : 'given-up' };
        if (isInterruption(after)) return { stop: after, end: 'given-up' };
        first = after;
      }
      if (!mayFix(first.verdict)) {
        leaveToTriage(first, first.verdict.reason);
        return { stop: null, end: 'application' };
      }
      const entry = first.planned;
      const { testCase, specPath } = entry;
      const caseId = testCase.id;
      const found = loadDraft(controlDir, caseId);
      /** The failure that triage hears of when no fix is accepted. That of the author's draft is the news, whatever became of its fixes; after it, the first one that a fix ran into. */
      let kept = keptOf(first);
      if (!found || found.source === null) {
        if (kept !== null) {
          leaveToTriage(first, first.verdict.reason, { evidence: [noFixPast(kept, `nobody can undo a fix of this draft; ${first.verdict.reason}`)] });
          return { stop: null, end: 'application' };
        }
        giveUp(entry, first.check, 'nothing says what the author wrote, so a fix could not be undone', { evidence: [first.evidence] });
        return { stop: null, end: 'given-up' };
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
      const log = (outcome: RoundOutcome): void => {
        // A finding goes to triage itself, so nothing has to be kept for later.
        const isOver = kept === null || outcome.finding !== null;
        update({ pending: { ...draft.pending!, outcome: { ...outcome, ...(isOver ? {} : { kept_failure: kept! }) } } });
      };
      const close = (): void => void (draft = saveDraft(controlDir, closedBy(draft, draft.pending!.outcome!)));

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
        const page = pageFor(current);
        const errors = messagesOf(current.check.failure);
        // What the application answered would only teach the check to accept it. So not even the page may show it, whatever is wrong with the draft: the page can be that of another case.
        const hiddenTexts = receivedTexts([...errors, ...(page?.errors ?? [])].join('\n'), run.secrets);
        const seen = new Set(current.diagnostic?.run.trace.calls.map((entry) => `${entry.method} ${entry.path}`));
        const { static_findings: refusedBy } = current.check.failure;
        const shown = { error: refusedBy.length > 0 ? refusedBy.join('\n') : maskReceivedValues(errors.join('\n\n'), run.secrets), pooledShapes: formatPooledShapes(pool, seen), drift: driftOf(caseId) };
        const onlyChange = onlyChangeOf(current);
        const setupActor = current.verdict.zone === 'reach' ? setupActorOf(entry, before, current.diagnostic) : null;
        const promptWith = (refusals: string[]): string => buildDraftFixPrompt({
          role, testCase, specPath, specSource: before, profile, secrets: run.secrets, outputPath,
          ...shown, ariaExcerpt: page, onlyChange, setupActor, hiddenTexts, priorErrors: refusals,
          diagnosticSummary: current.diagnostic && formatDiagnosticSummary(current.diagnostic.run),
          contract: (maxTokens) => draftContract(contract, testCase, before, current.diagnostic, maxTokens),
          maxPromptBytes: draftFixPromptLimitBytes(config.contextWindowTokens),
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

        // A run that was killed in this round asks what it asked then: the second check of the same text may word its error differently, and the answer is paid for.
        const asked = draft.pending?.round === round && draft.pending.source === before ? draft.pending.shown_sha256 : undefined;
        const shownSha256 = asked ?? hashOf({ ...shown, page: page && { text: sha256(maskTexts(scrubbed(page.text, run.secrets), hiddenTexts)), truncated: page.truncated, of_case: page.of_case } });
        // From here on the file may change. This is what it goes back to when nobody can judge the change.
        update({ pending: { round, source: before, shown_sha256: shownSha256 }, ...(kept === null ? {} : { kept_failure: kept }) });
        const outcome = await call({
          jobId, role, outputPath, buildPrompt, routesWarnings: false, specCases: { [specPath]: testCase }, retriesEmptyAnswer: true,
          ...(current.input.hasContract ? { gateContext: { contract_specs: [specPath] } } : {}),
          hashPrompt: canonicalJson({ step: 'draft-fix', round, build: run.buildFingerprint, case: caseSha256(testCase), spec_path: specPath, before: sha256(before), feedback, shown: shownSha256,
            contract: draftContract(contract, testCase, before, current.diagnostic)?.sha256, diagnostic: current.diagnostic ? diagnosticSha256(current.diagnostic.run) : undefined, only_change: onlyChange ?? undefined, setup_actor: setupActor ?? undefined }),
          gate: (value) => {
            const { problems } = parseDraftFixAnswer(value, caseId);
            return { ok: problems.length === 0, errors: problems };
          },
        }, MAX_DRAFT_FIX_TURNS);
        // The answer decides, not what the job did to the file.
        restoreSpec(workspaceDir, specPath, before);
        if (outcome === null) return { stop: { kind: 'stopped' }, end: 'given-up' };
        const paused = outcome.kind === 'paused_budget' || outcome.kind === 'paused_rate_limit' ? outcome : null;
        // A cap can be reached by a job that finished. Its answer is paid for, so it counts before the run pauses.
        if (paused && state.jobs[jobId]?.status !== 'done') return { stop: paused, end: 'given-up' };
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
          return { stop: paused, end: 'finding' };
        } else {
          const after = answer.value.spec_source;
          const judged = after === before ? { problems: ['the answer changes nothing'] } : guard(current, { beforeSource: before, afterSource: after, originalSource: original });
          const { problems: refused, driftNotes: notes } = judged as DraftFixVerdict;
          if (refused.length > 0) spend(refused);
          else {
            restoreSpec(workspaceDir, specPath, after);
            const next = await settle(entry, {
              round,
              ...(kept === null ? {} : { keepsFailure: kept }),
              log: (failed) => {
                if (failed?.verdict.keepsFailureOnExhaustion) kept ??= keptFrom(failed.verdict);
                log({
                  advanced: failed !== null && didFailureAdvance(current.check.last_failed_step_index, failed.check.last_failed_step_index),
                  feedback: [],
                  finding: failed !== null && !mayFix(failed.verdict) ? findingOf(caseId, suspectAfterFix(failed)) : null,
                  drift_notes: notes,
                });
              },
            });
            // The round closes last: as long as it is open, a killed run still goes back to the draft of the author.
            if (next === null) {
              const settled = ledgerEntry(loadLedger(controlDir), caseId)!;
              if (settled.status === 'unverified') {
                restoreSpec(workspaceDir, specPath, original);
                giveUp(entry, unchecked(entry), settled.unverified_reason!, { rounds: round, evidence: [...settled.evidence_refs, ...notReached(first)] });
              } else if (settled.status === 'failed') {
                restoreSpec(workspaceDir, specPath, original);
                leaveToTriage(withoutFixes(item, first), first.verdict.reason, { rounds: round, evidence: settled.evidence_refs });
              }
              close();
              return { stop: paused, end: settled.status === 'unverified' ? 'given-up' : settled.status === 'failed' ? 'application' : 'accepted' };
            }
            if (isInterruption(next)) return { stop: next, end: 'given-up' };
            if (!mayFix(next.verdict)) {
              leaveToTriage(withoutFixes(next, first), next.verdict.reason, { rounds: round, evidence: [...evidence, `${FIX_FINDING}${draft.pending!.outcome!.finding!.text}`] });
              close();
              return { stop: paused, end: 'application' };
            }
            close();
            item = next;
            last = next.verdict.reason;
          }
        }
        if (paused) return { stop: paused, end: 'given-up' };
      }
      // Nothing passed. What stays is the draft of the author, never a half accepted chain of fixes.
      const changed = readRegularFile(workspaceDir, specPath) !== original;
      if (changed) restoreSpec(workspaceDir, specPath, original);
      update({ pending: null, advanced: false, drift_notes: undefined });
      const { draft_fix_rounds: rounds = 0 } = ledgerEntry(loadLedger(controlDir), caseId) ?? {};
      if (kept !== null) {
        // The application may be the one at fault. Without a better draft that is a finding, and a case without a result would hide it.
        leaveToTriage(withoutFixes(item, first), first.verdict.reason, { evidence: [noFixPast(kept, `${kept.reason}; no accepted run after ${rounds} round(s) of the draft fix: ${last}`)] });
        // Only now, because a run that is killed before this has to find it again.
        update({ kept_failure: undefined });
        return { stop: null, end: 'application' };
      }
      // The last runs were those of a fix. The evidence keeps them, but they say nothing about the text that stays.
      giveUp(entry, changed ? unchecked(entry) : item.check, `no accepted run after ${rounds} round(s) of the draft fix: ${last}`, { evidence: [item.evidence, ...notReached(item, first)] });
      return { stop: null, end: 'given-up' };
    }

    /**
     * Does to one draft what repaired another one of its cluster, without a model and
     * without a round. The guard judges it for this case, and the draft goes through its
     * own whole check. `own-fix` means that this did not help, and the draft is what it was.
     */
    async function carryOver(item: Failing, rewrites: readonly LocatorRewrite[], from: string): Promise<Interruption | 'done' | 'own-fix'> {
      const { planned: entry, planned: { testCase: { id: caseId }, specPath } } = item;
      const draft = loadDraft(controlDir, caseId);
      const before = readRegularFile(workspaceDir, specPath);
      const after = before === null || before !== draft?.source ? null : applyRewrites(before, rewrites);
      if (!draft || before === null || after === null) return 'own-fix';
      const { ok, driftNotes: notes } = guard(item, { beforeSource: before, afterSource: after });
      if (!ok) return 'own-fix';
      if (calls.stopped) return { kind: 'stopped' };
      const rounds = ledgerEntry(loadLedger(controlDir), caseId)?.draft_fix_rounds ?? 0;
      const evidence = [`${CARRIED_OVER}${from}`];
      const kept = draft.kept_failure ?? (item.verdict.keepsFailureOnExhaustion ? keptFrom(item.verdict) : null);
      // Not counted, but open like a round: a run that is killed now goes back to the draft.
      let open = saveDraft(controlDir, { ...draft, pending: { round: rounds + 1, source: before } });
      restoreSpec(workspaceDir, specPath, after);
      const next = await settle(entry, {
        round: rounds, evidence, ...(kept === null ? {} : { keepsFailure: kept }),
        log: (failed) => {
          const finding = failed !== null && !mayFix(failed.verdict) ? findingOf(caseId, suspectAfterFix(failed)) : null;
          const outcome: RoundOutcome = { advanced: draft.advanced, feedback: draft.feedback, finding, ...(kept === null || finding !== null ? {} : { kept_failure: kept }), ...(failed === null ? { drift_notes: notes, code_fixes: (draft.code_fixes ?? 0) + 1 } : {}) };
          open = saveDraft(controlDir, { ...open, pending: { ...open.pending!, outcome } });
        },
      });
      if (next === null) {
        const settled = ledgerEntry(loadLedger(controlDir), caseId)!;
        if (settled.accepted_once) saveDraft(controlDir, closedBy(open, open.pending!.outcome!));
        else {
          restoreSpec(workspaceDir, specPath, before);
          if (settled.status === 'failed') leaveToTriage(withoutFixes(item), item.verdict.reason, { evidence: settled.evidence_refs });
          else giveUp(entry, unchecked(entry), settled.unverified_reason ?? 'the check of the fixed draft proves nothing', { evidence: [...evidence, ...notReached(item)] });
          saveDraft(controlDir, draft);
        }
        return 'done';
      }
      if (isInterruption(next)) return next;
      if (!mayFix(next.verdict)) {
        const finding = findingOf(caseId, suspectAfterFix(next));
        leaveToTriage(withoutFixes(next, item), next.verdict.reason, { evidence: [...evidence, `${FIX_FINDING}${finding.text}`] });
        saveDraft(controlDir, { ...draft, finding, kept_failure: undefined, pending: null });
        return 'done';
      }
      // The text, the evidence and the result are those of the draft again, which now gets a fix of its own.
      restoreSpec(workspaceDir, specPath, before);
      writeFailureEvidence(controlDir, item.input, item.check, item.verdict, item.diagnostic);
      recordCase(entry, item.check, 'failed', { evidence: [item.evidence] });
      saveDraft(controlDir, draft);
      return 'own-fix';
    }

    /** Gives every draft a fix of its own, as long as the area has turns. */
    const fixAlone = async (cluster: FailureCluster, items: readonly Failing[]): Promise<Interruption[]> =>
      stopsOf(await settleAll(items, async (item): Promise<FixResult> => {
        const { reason } = areaBudget();
        if (reason === null) return fixDraft(item);
        outOfTurns(item, cluster, reason);
        return { stop: null, end: 'given-up' };
      }, () => calls.fail()));

    /**
     * Repairs one draft of a cluster with a model and carries that over to the others.
     * What stopped one lead need not stop the next one, whether nobody could repair it, it
     * turned out to be a finding, or it went on to fail somewhere else. So a second one
     * takes its place. When neither gets through, nothing is known about the other drafts,
     * and each of them gets a fix of its own.
     */
    async function fixCluster(cluster: FailureCluster, members: readonly Failing[]): Promise<Interruption[]> {
      const waiting = [...members];
      for (let left = MAX_CLUSTER_LEADS; left > 0 && waiting.length > 0; left -= 1) {
        const lead = waiting.shift()!;
        const { planned: { testCase: { id: leadId }, testCase, specPath } } = lead;
        const { stop: interruption, end } = await fixDraft(lead);
        if (interruption) return [interruption];
        if (end !== 'accepted') {
          if (end !== 'application') reported.add(cluster);
          continue;
        }
        const [before, after] = [loadDraft(controlDir, leadId)?.source ?? null, readRegularFile(workspaceDir, specPath)];
        const rewrites = before === null || after === null || before === after ? null
          : locatorRewrites({ beforeSource: before, afterSource: after, ...guardContext(testCase, specPath, lead, before) });
        const own: Failing[] = [];
        for (const item of waiting) {
          const result = rewrites === null || rewrites.length === 0 ? 'own-fix' : await carryOver(item, rewrites, leadId);
          if (result === 'own-fix') own.push(item);
          else if (result !== 'done') return [result];
        }
        return fixAlone(cluster, own);
      }
      return fixAlone(cluster, waiting);
    }
    const stopsOf = (results: readonly FixResult[]): Interruption[] => results.flatMap(({ stop: interruption }) => (interruption ? [interruption] : []));

    // Drafts that fail at one element are one piece of work, and so is every other draft.
    const together = Map.groupBy(fixable, (item) => {
      const cluster = clusterOf.get(item.planned.testCase.id);
      return cluster?.kind === 'locator' && cluster.cause !== 'symptom' ? cluster : item;
    });
    const fixes = (await settleAll([...together], ([key, items]) => ('case_ids' in key && items.length > 1 ? fixCluster(key, items) : fixDraft(items[0]).then((result) => stopsOf([result]))), () => calls.fail())).flat();
    const fixStop = fixes.find((entry) => entry.kind === 'infra_error') ?? fixes.find((entry) => entry.kind !== 'stopped') ?? fixes[0];
    if (fixStop) return interrupted(fixStop);

    // ---------------------------------------------------------- 5.4c stimulus strengthening

    /** A draft that passed twice and passed without its event as well, and that no fix has touched. */
    const isBlind = ({ testCase: { id: caseId }, specPath }: PlannedCase): boolean => {
      const result = ledgerEntry(loadLedger(controlDir), caseId);
      const source = loadDraft(controlDir, caseId)?.source ?? null;
      return result?.status === 'unverified' && result.deletion_verdict === 'blind' && !result.accepted_once && result.draft_fix_rounds === 0
        && source !== null && readRegularFile(workspaceDir, specPath) === source;
    };
    /**
     * Asks once for the checks that a blind draft lacks. The new text is accepted only when
     * it passes both runs, fails without the event, and fails there at an item with a stated
     * value. Whatever else happens, the draft of the author stays and the case has no result.
     */
    async function strengthen(entry: PlannedCase): Promise<Interruption | null> {
      const { testCase, specPath } = entry;
      const caseId = testCase.id;
      const known = ledgerEntry(loadLedger(controlDir), caseId)!;
      const jobId = strengthenJobId(kind, areaId, caseId);
      const outputPath = strengthenAnswerPath(caseId);
      const role = strengthenRole(base, areaId, specPath, outputPath);
      const draft = loadDraft(controlDir, caseId)!;
      const original = draft.source!;
      const items = outcomeItems(testCase).map((item) => ({ id: item.id, statesValue: statesExpectedValue(item) }));
      const evidence = [`${STRENGTHENED_BY}${jobId}`];
      const close = (outcome: string): void => void saveDraft(controlDir, { ...draft, strengthening: { outcome } });
      const giveUpWith = (reason: string, more: string[] = []): void => {
        restoreSpec(workspaceDir, specPath, original);
        const outcome = safeLine(reason, 500, run.secrets);
        giveUp(entry, { ...unchecked(entry), run_ids: known.run_ids, deletion_verdict: 'blind' }, `${outcome}; ${known.unverified_reason}`, { rounds: 0, evidence: [...evidence, ...more] });
        close(outcome);
      };

      let prompt: string;
      try {
        prompt = buildStrengthenPrompt({ role, testCase, specPath, specSource: original, items, profile, outputPath, maxPromptBytes: draftFixPromptLimitBytes(config.contextWindowTokens) });
      } catch (error) {
        if (!(error instanceof PromptTooLargeError)) throw error;
        giveUpWith(`strengthening-failed: ${error.message}`);
        return null;
      }
      // From here on the file may change, so the round is open.
      saveDraft(controlDir, { ...draft, strengthening: { outcome: null } });
      const outcome = await call({
        jobId, role, outputPath, buildPrompt: () => prompt, routesWarnings: false, specCases: { [specPath]: testCase }, retriesEmptyAnswer: true,
        ...(documented.has(caseId) ? { gateContext: { contract_specs: [specPath] } } : {}),
        hashPrompt: canonicalJson({ step: 'strengthen', case: caseSha256(testCase), spec_path: specPath, before: sha256(original) }),
        gate: (value) => {
          const { problems } = parseDraftFixAnswer(value, caseId);
          return { ok: problems.length === 0, errors: problems };
        },
      }, MAX_DRAFT_FIX_TURNS);
      // The answer decides, not what the job did to the file.
      restoreSpec(workspaceDir, specPath, original);
      if (outcome === null) return { kind: 'stopped' };
      const paused = outcome.kind === 'paused_budget' || outcome.kind === 'paused_rate_limit' ? outcome : null;
      if (paused && state.jobs[jobId]?.status !== 'done') return paused;
      if (outcome.kind === 'pending_external') {
        Object.assign(state.jobs[jobId], { status: 'skipped', skipReason: 'external-writer' });
        giveUpWith('strengthening-failed: the model of this role answers outside the run, and nobody waits for it here');
        return null;
      }
      const answer = outcome.kind === 'failed' ? null : parseDraftFixAnswer(readJsonFile<unknown>(workspaceDir, outputPath), caseId);
      if (answer === null || answer.value === null) giveUpWith(`strengthening-failed: ${outcome.kind === 'failed' ? outcome.reason : answer?.problems[0]}`);
      else if (answer.value.result === 'finding') giveUpWith(`strengthening-failed: no check was added: ${answer.value.finding}`);
      else {
        const { spec_source: after } = answer.value;
        const { ok, problems } = checkStrengthening({ beforeSource: original, afterSource: after, testCase });
        if (!ok) giveUpWith(`strengthening-refused: ${problems[0]}`);
        else {
          restoreSpec(workspaceDir, specPath, after);
          const input = inputOf(entry);
          const check = await inTurn(async () => (calls.broken ? { kind: 'stopped' as const } : checkNow(entry, input)));
          if (isInterruption(check)) return check;
          if (check.result === 'failed') {
            const failed = judge(entry, input, check);
            if (failed.verdict.class === 'infra') return infraOf(failed);
            giveUpWith(`strengthening-failed: with its event the new text does not pass, and nobody has judged whether the application or the case is wrong: ${failed.verdict.reason}`, [failed.evidence]);
          } else if (check.result === 'unusable') giveUpWith(`strengthening-failed: ${check.reason}`);
          else {
            const { deletion_item: noticedBy } = check;
            if (check.deletion_verdict !== 'sensitive' || !items.some(({ id, statesValue }) => id === noticedBy && statesValue)) {
              giveUpWith(`strengthening-failed: ${noticedBy ?? 'no item'} notices that the event is gone, and the case states no expected value for it`);
            } else {
              recordCase(entry, check, check.verification_mode === 'fresh+repeat' ? 'verified' : 'verified-shared', { rounds: 0, evidence });
              close(STRENGTHENED);
            }
          }
        }
      }
      return paused;
    }

    const blind = planned.filter(isBlind);
    // Each of them gets the one round, whatever its surface. The rounds of the draft fix are for a draft that fails, so a profile without any does not take this one away.
    const open = blind.filter((entry) => (loadDraft(controlDir, entry.testCase.id)?.strengthening?.outcome ?? null) === null);
    const strengthened = (await settleAll(open, async (entry) => (areaBudget().reason === null ? strengthen(entry) : null), () => calls.fail())).filter((entry) => entry !== null);
    const strengthenStop = strengthened.find((entry) => entry.kind === 'infra_error') ?? strengthened.find((entry) => entry.kind !== 'stopped') ?? strengthened[0];
    if (strengthenStop) return interrupted(strengthenStop);
    // The drafts keep what became of every round, also of one in an earlier run.
    const rounds = planned.flatMap(({ testCase }) => loadDraft(controlDir, testCase.id)?.strengthening?.outcome ?? []);
    const helped = rounds.filter((outcome) => outcome === STRENGTHENED).length;
    const blindLeft = planned.filter(isBlind).length;
    // Also those that no turn was left for: a count without them would hide them.
    if (rounds.length + blind.length > 0) warnings.push(`stimulus-strengthening: ${rounds.length} round(s) for drafts that passed without their event, ${helped} accepted; ${blindLeft} blind draft(s) left without a result`);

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
        driftFindings: [...drift, ...clusters.filter((cluster) => reported.has(cluster) && !cluster.case_ids.every((caseId) => own[caseId]?.status.startsWith('verified'))).map((cluster) => clusterFinding(cluster, byId)), ...planned.flatMap((entry) => pathFindings(entry, own[entry.testCase.id]))],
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

  /** What an accepted fix hides: the draft read one place of an answer, or sent a value, the application wants another, and no document says which is right. */
  function pathFindings({ testCase: { id: caseId }, specPath, packet }: PlannedCase, result: LedgerEntry | undefined): AutomationDriftFinding[] {
    const draft = loadDraft(controlDir, caseId);
    if (!draft?.drift_notes?.length || result?.accepted_once !== true || readRegularFile(workspaceDir, specPath) === draft.source) return [];
    return draft.drift_notes.map((note) => ({
      actor: packet.primary_actor ?? 'guest', route: packet.primary_screen ?? '(no route named)', role: 'answer', designed: 'what the draft of the author read or sent', observed: safeLine(note), case_ids: [caseId],
    }));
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
   * job of that name spent in `area` mode moves to a record of its own. The record keeps
   * the list `warnings` itself, so the state shows its first lines before any call, and a
   * pause loses none that comes later.
   */
  function beginRollUp(kind: Kind, area: string, inputHash: string, run: PacketRunOptions, warnings: string[]): JobRecord {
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
      usage: usageOf(kind, area), gateErrors: [], gateWarnings: warnings, startedAt: new Date().toISOString(), inputHash, appBuildHash: run.buildFingerprint, aggregates: jobsOf(kind, area),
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
      const refs = ledgerEntry(ledger, caseId)?.evidence_refs ?? [];
      const said = (prefix: string): string | undefined => refs.find((ref) => ref.startsWith(prefix))?.slice(prefix.length);
      const [finding, notReached] = [said(FIX_FINDING), said(NOT_REACHED)];
      if (found.length > 0 || finding !== undefined || notReached !== undefined) {
        notes.set(caseId, {
          untrusted: true, ...(found.length > 0 ? { drift_findings: found } : {}), ...(finding === undefined ? {} : { draft_fix_finding: finding }),
          ...(notReached === undefined ? {} : { check_not_reached: notReached }),
        });
      }
    }
  }
  return notes;
}

/** The cases that have no result because no draft came as far as their check. It lies beside the evidence of the failures, and is none. */
export const NOT_REACHED_FILE = 'work/evidence/stage5-not-reached.json';
const MAX_NOT_REACHED = 50;

/**
 * Writes that list for triage and for a person, and returns it. Without a case there is
 * no file, and one that an earlier execution left is removed. `executionId` is null when
 * every case is unverified, so that nothing could run.
 */
export function writeNotReached(workspaceDir: string, notes: ReadonlyMap<string, EvidenceNotes>, executionId: string | null): Array<{ case_id: string; check_not_reached: string }> {
  const cases = [...notes].flatMap(([caseId, note]) => (note.check_not_reached === undefined ? [] : [{ case_id: caseId, check_not_reached: note.check_not_reached }])).sort((a, b) => byText(a.case_id, b.case_id));
  if (cases.length === 0) {
    removeRegularFileIfPresent(workspaceDir, NOT_REACHED_FILE);
    return cases;
  }
  writeRegularFileAtomic(workspaceDir, NOT_REACHED_FILE, `${JSON.stringify({
    untrusted: true,
    execution_id: executionId,
    about: 'These cases did not run: no draft of them came as far as its check, and the reason may be a broken setup of the application. This is no evidence packet. Write no finding and no draft for them and do not cite this file. When a failing case shows the same symptom, name them in its reason.',
    total: cases.length,
    cases: cases.slice(0, MAX_NOT_REACHED),
  }, null, 2)}\n`);
  return cases;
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
