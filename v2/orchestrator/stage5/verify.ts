// Step 5.3: what one spec really does, found out by code and two runs
// (docs/adr/stage5-packet-decomposition.md). No model is called.
//
// The static gates come first, because a spec that breaks them must not reach the
// application. Then the spec runs twice: on a fresh instance and again on the same
// one when the target offers that (`EphemeralTargetProvider`), or twice on the
// shared target. Last, the stimulus is taken out of a copy. The result of a case
// says what was seen; whether that is the fault of the spec or of the application
// is decided in step 5.4a (classify.ts).
import type { TargetProfile } from '../../profile.ts';
import type { AutomationAreaOutput, TestCase, VerificationMode, WarningOptOut } from '../../schemas.ts';
import { parseSpecHeader } from '../../../runner/src/webflows.ts';
import { projectSpecPreflightProblems } from '../../broker/tools.ts';
import { mappingHelperPaths } from '../../roles.ts';
import type { AriaExcerpt } from '../aria-excerpt.ts';
import { judgeAutomationArea } from '../gates.ts';
import { InfraError, isInfraError, type InfraErrorRecord } from '../infra-error.ts';
import { collectCaseItems, type StimulusDeletionStatus } from '../mapping.ts';
import { usesBenchRunner, type RunFailure, type RunRecord } from '../runner.ts';
import { readRegularFile, writeRegularFileAtomic } from '../safe-fs.ts';
import { runStimulusDeletionCheck } from '../stimulus-deletion.ts';
import { DELETION_KINDS } from '../stimulus-gate.ts';
import { caseSha256 } from './case-facts.ts';
import type { LedgerHashes } from './ledger.ts';
import { byText, hashOf, safeLine, scrubbed, sha256 } from './shared.ts';

// ---------------------------------------------------------------- where a spec runs

export type FreshInstanceRequest = {
  case_id: string;
  area: string;
  kind: 'api' | 'web';
  /** Both runs of `verify` share one instance; every run of `stimulus-deletion` gets its own. */
  purpose: 'verify' | 'stimulus-deletion';
};

/**
 * An instance that nobody has used yet. It has to name the address of the surface that
 * was asked for (`instanceAddressProblems`). The other one may be left out and is then
 * the address of the run, so an instance with both surfaces names both.
 */
export type EphemeralTarget = { apiUrl?: string; webUrl?: string; stop: () => Promise<void> };

/**
 * Starts a fresh instance of the application under test. The core knows no
 * application, so it never implements this itself: a bench, a test or a customer
 * with a container of their own passes one to the engine. Without it the target is
 * a shared system that nobody resets, and an accepted case is `verified-shared`.
 */
export type EphemeralTargetProvider = (request: FreshInstanceRequest) => Promise<EphemeralTarget>;

export type SpecRunRequest = { workspaceDir: string; caseId: string; apiUrl?: string; webUrl?: string };
/** One run of all specs of a case in the runner jail. */
export type PacketSpecRunner = (request: SpecRunRequest) => Promise<RunRecord>;

export type VerifyContext = {
  workspaceDir: string;
  controlDir: string;
  profile: TargetProfile;
  /** Null when nothing says which build answers. Such a result is never reused. */
  appBuildSha256: string | null;
  /** `test_design.enforce`: only then a spec has to notice that its stimulus is gone. */
  enforceDesign: boolean;
  runSpec: PacketSpecRunner;
  /** Runs the shortened copy of the deletion check. Default: `runSpec`. */
  runDeletion?: PacketSpecRunner;
  freshInstance?: EphemeralTargetProvider;
  /** Refuses an instance that is not an allowed target or serves another build. */
  checkInstance?: (target: EphemeralTarget, request: FreshInstanceRequest) => Promise<InfraErrorRecord | null>;
  /** Values that may appear in no text: the credentials of the actors. */
  secrets: readonly string[];
  /** Something a reader of the run should know and that changes no result. */
  warn: (message: string) => void;
};

export type CaseInput = {
  testCase: TestCase;
  area: string;
  kind: 'api' | 'web';
  /** All cases of the area: a gate also asks whether a spec names a case of somebody else. */
  areaCases: TestCase[];
  specPath: string;
  /** Specs that an accepted audit rework added to the case. They run with it. */
  extraSpecPaths?: readonly string[];
  warningOptOuts?: readonly WarningOptOut[];
  flowVerificationCases?: ReadonlySet<string>;
};

/** What a failed check leaves for the classifier and the draft fix. All texts are scrubbed. */
export type CaseFailure = {
  /** What a static gate refused; then the spec never ran. */
  static_findings: string[];
  errors: RunFailure[];
  infra: InfraErrorRecord | null;
  aria: AriaExcerpt | null;
  /** Answers of the application that the call log of a failed request shows. */
  responses: Array<{ status: number }>;
};

export type CaseCheck = {
  hashes: Omit<LedgerHashes, 'app_build_sha256' | 'spec_sha256'> & { spec_sha256: string | null; app_build_sha256: string | null };
  run_ids: string[];
  verification_mode: VerificationMode | null;
  deletion_verdict: StimulusDeletionStatus | null;
  last_failed_step_index: number | null;
} & (
  | { result: 'accepted' }
  | { result: 'failed'; failure: CaseFailure }
  /** No draft that can be fixed: no file, a header of another case, or a check that proves nothing. */
  | { result: 'unusable'; reason: string; misnamed: boolean }
);

// ---------------------------------------------------------------- hashes

/** One hash over the helpers of the specs of a case: their names and what is in them. */
export function helperSha256(workspaceDir: string, specPaths: readonly string[]): string {
  const files = mappingHelperPaths(workspaceDir, [...specPaths]).sort(byText);
  return hashOf(files.map((file) => [file, sha256(readRegularFile(workspaceDir, file) ?? '')]));
}

/** What a result of this case would rest on right now. A missing spec has no hash. */
export function currentHashes(ctx: Pick<VerifyContext, 'workspaceDir' | 'appBuildSha256'>, input: Pick<CaseInput, 'testCase' | 'specPath' | 'extraSpecPaths'>): CaseCheck['hashes'] {
  const source = readRegularFile(ctx.workspaceDir, input.specPath);
  const extras = input.extraSpecPaths ?? [];
  return {
    case_sha256: caseSha256(input.testCase),
    spec_sha256: source === null ? null : sha256(source),
    // An added spec of the case runs with it, so a change of it asks for a new check, too.
    helper_sha256: extras.length === 0 ? helperSha256(ctx.workspaceDir, [input.specPath])
      : hashOf([helperSha256(ctx.workspaceDir, [input.specPath, ...extras]), ...[...extras].sort(byText).map((file) => [file, sha256(readRegularFile(ctx.workspaceDir, file) ?? '')])]),
    app_build_sha256: ctx.appBuildSha256,
  };
}

// ---------------------------------------------------------------- the static gates

/** The output an automation role would hand in for these specs, for the gate that judges one. */
export function gateOutputOf(
  kind: 'api' | 'web',
  area: string,
  specs: ReadonlyArray<{ testCase: TestCase; spec_path: string | null; missing_need: string | null }>,
  warningOptOuts: readonly WarningOptOut[] = [],
): AutomationAreaOutput {
  return {
    kind,
    area,
    specs: specs.map(({ testCase, spec_path, missing_need }) => (spec_path === null
      ? { case_id: testCase.id, spec_path: null, state: 'not-automated', evidence: 'the author named a missing capability', missing_need: missing_need ?? 'unknown', checked_rules: [] }
      : { case_id: testCase.id, spec_path, state: 'verified', evidence: 'written, not run yet', checked_rules: testCase.covers_rules ?? [] })),
    ...(warningOptOuts.length > 0 ? { warning_opt_outs: [...warningOptOuts] } : {}),
  };
}

/** Everything that is wrong with a spec without running it: lint, item mapping, stimulus contract, and what the runner would refuse. */
export function staticFindings(ctx: Pick<VerifyContext, 'workspaceDir' | 'profile'>, input: CaseInput): string[] {
  const output = gateOutputOf(input.kind, input.area, [{ testCase: input.testCase, spec_path: input.specPath, missing_need: null }], input.warningOptOuts);
  const { result } = judgeAutomationArea(output, [input.testCase], ctx.workspaceDir, input.areaCases, {
    profile: ctx.profile,
    routeWarnings: false,
    ...(input.flowVerificationCases ? { flowVerificationCases: new Set(input.flowVerificationCases) } : {}),
  });
  const refused = usesBenchRunner(ctx.profile) ? [] : projectSpecPreflightProblems(ctx.workspaceDir, input.specPath, ctx.profile);
  // The lint of the gate finds most refusals of the runner, too; the same line twice helps nobody.
  const known = result.errors.join('\n');
  return [...result.errors, ...refused.map((problem) => `${input.specPath} ${problem}`).filter((problem) => !known.includes(problem.slice(problem.indexOf(': ') + 2)))];
}

// ---------------------------------------------------------------- reading a failed run

/** Answers in the call log that Playwright adds to an error of its request API. */
function responsesOf(errors: readonly RunFailure[]): Array<{ status: number }> {
  return errors.flatMap(({ message }) => [...message.matchAll(/^\s*-\s*← (\d{3})\b/gm)].map((match) => ({ status: Number(match[1]) })));
}

/**
 * The step of the case at which a run failed, counted from 0. An assertion names
 * its item. An action does not, so its line is compared with the assertions of the
 * spec: it belongs to the first check that comes after it. Null when neither says.
 */
export function failedStepIndex(errors: readonly RunFailure[], source: string, testCase: TestCase): number | null {
  const stepOf = new Map(testCase.steps.flatMap((step, index) => (step.items ?? []).map((item) => [item.id, index] as const)));
  const ids = collectCaseItems(testCase).map((item) => item.id).filter((id) => stepOf.has(id)).sort((a, b) => b.length - a.length || byText(a, b));
  const names = (text: string, id: string): boolean => {
    for (let at = text.indexOf(id); at >= 0; at = text.indexOf(id, at + 1)) {
      // `jobs-001.1.a` is no part of `jobs-001.1.ab`.
      if (!/[\w.-]/.test(text[at - 1] ?? '') && !/[\w-]/.test(text[at + id.length] ?? '')) return true;
    }
    return false;
  };
  const lines = source.split('\n');
  for (const { message, line } of errors) {
    // Playwright prints the message of `expect(value, message)` first. What the application said stands below it.
    const named = ids.find((id) => names(message.split('\n', 1)[0], id));
    if (named !== undefined) return stepOf.get(named)!;
    if (line === null) continue;
    for (let at = line - 1; at < lines.length; at += 1) {
      const next = ids.find((id) => names(lines[at], id));
      if (next !== undefined) return stepOf.get(next)!;
    }
  }
  return null;
}

function failureOf(record: RunRecord, secrets: readonly string[]): CaseFailure {
  const errors: RunFailure[] = record.errors && record.errors.length > 0 ? record.errors
    : typeof record.error === 'string' && record.error.trim() !== '' ? [{ message: record.error, line: null }] : [];
  const clean = errors.map(({ message, line }) => ({ message: scrubbed(message, secrets), line }));
  return {
    static_findings: [],
    errors: clean,
    infra: record.infraError ? { ...record.infraError, message: safeLine(record.infraError.message, 1_000, secrets) } : null,
    aria: record.ariaExcerpt ? { text: scrubbed(record.ariaExcerpt.text, secrets), untrusted: true, truncated: record.ariaExcerpt.truncated } : null,
    responses: responsesOf(clean),
  };
}

// ---------------------------------------------------------------- the check of one case

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** What is wrong with the addresses of an instance. A run that fell back to the shared target would still count as one on a fresh instance. */
export function instanceAddressProblems(target: Pick<EphemeralTarget, 'apiUrl' | 'webUrl'>, kind: FreshInstanceRequest['kind']): string[] {
  const needed = kind === 'api' ? 'apiUrl' : 'webUrl';
  return (['apiUrl', 'webUrl'] as const).flatMap((field) => {
    const value: unknown = target[field];
    if (value === undefined) return field === needed ? [`it names no ${field}, which a case of kind ${kind} needs`] : [];
    const isAddress = typeof value === 'string' && value !== '' && !/\s/.test(value) && URL.canParse(value) && /^https?:$/.test(new URL(value).protocol);
    return isAddress ? [] : [`its ${field} is no web address`];
  });
}

/** Runs `use` with a fresh instance and stops it afterwards, whatever happens. */
async function withInstance<T>(ctx: VerifyContext, request: FreshInstanceRequest, use: (target: Pick<EphemeralTarget, 'apiUrl' | 'webUrl'>) => Promise<T>): Promise<T> {
  if (!ctx.freshInstance) return use({});
  let target: EphemeralTarget;
  try {
    target = await ctx.freshInstance(request);
  } catch (error) {
    throw new InfraError(isInfraError(error) ? { ...error.record, case_id: request.case_id }
      : { code: 'server_start', message: safeLine(`no fresh instance for case ${request.case_id}: ${messageOf(error)}`, 1_000, ctx.secrets), case_id: request.case_id });
  }
  try {
    const refused = await ctx.checkInstance?.(target, request);
    if (refused) throw new InfraError({ ...refused, case_id: request.case_id });
    return await use({ ...(target.apiUrl === undefined ? {} : { apiUrl: target.apiUrl }), ...(target.webUrl === undefined ? {} : { webUrl: target.webUrl }) });
  } finally {
    // An instance that does not stop changes no result, but somebody has to clean it up.
    await target.stop().catch((error: unknown) => ctx.warn(safeLine(`the fresh instance of case ${request.case_id} did not stop: ${messageOf(error)}`, 300, ctx.secrets)));
  }
}

/**
 * Checks one spec. It throws an `InfraError` only when an instance could not be
 * used; a run that broke around the test is part of the failure, because some of
 * those are the fault of the spec (a file that does not compile leaves no result).
 */
export async function verifyCase(ctx: VerifyContext, input: CaseInput): Promise<CaseCheck> {
  const { testCase, specPath, area, kind } = input;
  const hashes = currentHashes(ctx, input);
  const base = { hashes, run_ids: [] as string[], verification_mode: null, deletion_verdict: null, last_failed_step_index: null };
  const source = readRegularFile(ctx.workspaceDir, specPath);
  if (source === null) return { ...base, result: 'unusable', reason: `the author left no file at ${specPath}`, misnamed: false };
  const named = parseSpecHeader(source).caseId;
  // A run picks specs by this line, so the draft would run under another id, or under none.
  if (named !== testCase.id) return { ...base, result: 'unusable', reason: named === '' ? 'the draft names no case in its header' : `the draft names case ${safeLine(named, 80)} in its header`, misnamed: true };
  const refused = staticFindings(ctx, input);
  if (refused.length > 0) return { ...base, result: 'failed', failure: { static_findings: refused.map((line) => safeLine(line, 600, ctx.secrets)), errors: [], infra: null, aria: null, responses: [] } };

  const contract = testCase.stimulus_contract;
  const shared = { workspaceDir: ctx.workspaceDir, caseId: testCase.id };
  const runIds: string[] = [];
  const failed = await withInstance(ctx, { case_id: testCase.id, area, kind, purpose: 'verify' }, async (target): Promise<RunRecord | null> => {
    for (const attempt of [1, 2]) {
      const record = await ctx.runSpec({ ...shared, ...target });
      // The ids of the project runner count seconds, and two runs of one spec can start in the same one.
      const id = `${record.runId ?? `${new Date().toISOString().replace(/[-:]|\.\d+/g, '')}_${testCase.id}`}#${attempt}`;
      runIds.push(id);
      if (!record.ok) return record;
    }
    return null;
  });
  const after = currentHashes(ctx, input);
  if (after.spec_sha256 !== hashes.spec_sha256 || after.helper_sha256 !== hashes.helper_sha256) {
    return { ...base, run_ids: runIds, result: 'unusable', reason: 'the spec or a helper of it changed while it was checked', misnamed: false };
  }
  if (failed) {
    const failure = failureOf(failed, ctx.secrets);
    return { ...base, run_ids: runIds, last_failed_step_index: failedStepIndex(failure.errors, source, testCase), result: 'failed', failure };
  }

  let verdict: StimulusDeletionStatus | null = null;
  if (ctx.enforceDesign && contract) {
    if (!DELETION_KINDS.has(contract.kind)) verdict = 'not-applicable';
    else {
      const run = ctx.runDeletion ?? ctx.runSpec;
      const broken: InfraError[] = [];
      const deletion = await runStimulusDeletionCheck({
        workspaceDir: ctx.workspaceDir,
        specPath,
        testCase,
        // The check runs copies of the workspace, and none may see what an earlier one left behind.
        specRun: (workspaceDir, caseId) => withInstance(ctx, { case_id: testCase.id, area, kind, purpose: 'stimulus-deletion' }, (target) => run({ workspaceDir, caseId, ...target })).catch((error: unknown) => {
          if (isInfraError(error)) broken.push(new InfraError(error.record));
          throw error;
        }),
      });
      // The check calls every error inconclusive. An instance that nobody could use says nothing about the spec at all.
      if (broken.length > 0) throw broken[0];
      verdict = deletion.status;
      // A fix may not touch what the spec asserts, so a blind spec is a finding about the test and no draft error.
      if (verdict === 'blind') return { ...base, run_ids: runIds, deletion_verdict: verdict, result: 'unusable', reason: safeLine(deletion.detail, 600, ctx.secrets), misnamed: false };
      if (verdict === 'inconclusive') ctx.warn(safeLine(`stimulus-deletion-inconclusive ${specPath} (case ${testCase.id}): ${deletion.detail}`, 400, ctx.secrets));
    }
  }
  return { ...base, run_ids: runIds, verification_mode: ctx.freshInstance ? 'fresh+repeat' : 'shared-repeat', deletion_verdict: verdict, result: 'accepted' };
}

// ---------------------------------------------------------------- evidence

export const EVIDENCE_DIR = 'stage5-evidence';

/** Keeps what a failed check showed in the control folder and returns how the ledger names it. */
export function writeFailureEvidence(controlDir: string, input: Pick<CaseInput, 'testCase' | 'specPath'>, check: CaseCheck, verdict: { class: string; reason: string }): string {
  const file = `${EVIDENCE_DIR}/${input.testCase.id}.json`;
  const failure = check.result === 'failed' ? check.failure : null;
  writeRegularFileAtomic(controlDir, file, `${JSON.stringify({
    version: 1,
    untrusted: true,
    case_id: input.testCase.id,
    spec_path: input.specPath,
    spec_sha256: check.hashes.spec_sha256,
    run_ids: check.run_ids,
    verdict,
    static_findings: failure?.static_findings ?? [],
    errors: failure?.errors.map((error) => ({ ...error, message: error.message.slice(0, 8_000) })) ?? [],
    responses: failure?.responses ?? [],
    last_failed_step_index: check.last_failed_step_index,
    aria_excerpt: failure?.aria ?? null,
  }, null, 2)}\n`);
  return file;
}
