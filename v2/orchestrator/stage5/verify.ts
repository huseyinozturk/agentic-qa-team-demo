// Step 5.3: what one spec really does, found out by code and two runs
// (docs/adr/stage5-packet-decomposition.md). No model is called.
//
// The static gates come first, because a spec that breaks them must not reach the
// application. Then the spec runs twice: each time on a fresh instance of its own
// when the target offers that (`EphemeralTargetProvider`), or twice on the shared
// target. Last, the stimulus is taken out of a copy. The result of a case says what
// was seen; whether that is the fault of the spec or of the application is decided
// in step 5.4a (classify.ts).
import ts from 'typescript';
import type { TargetProfile } from '../../profile.ts';
import type { AutomationAreaOutput, CaseCheckItem, CaseStep, TestCase, VerificationMode, WarningOptOut } from '../../schemas.ts';
import { parseSpecHeader } from '../../../runner/src/webflows.ts';
import { specEnvelopeGuessFindings } from '../../broker/envelope-guess.ts';
import { projectSpecPreflightProblems } from '../../broker/tools.ts';
import { mappingHelperPaths } from '../../roles.ts';
import type { AriaExcerpt } from '../aria-excerpt.ts';
import { parse, walk } from '../audit-rework.ts';
import { judgeAutomationArea } from '../gates.ts';
import { InfraError, isInfraError, type InfraErrorRecord } from '../infra-error.ts';
import { ancestors, callbackCall, HOOK_NAMES, memberOf } from '../mapping-ast.ts';
import { collectCaseItems, ITEM_ID_RE, type StimulusDeletionStatus } from '../mapping.ts';
import { usesBenchRunner, type RunFailure, type RunRecord } from '../runner.ts';
import { readOptionalRegularFileBytes, readRegularFile, writeRegularFileAtomic } from '../safe-fs.ts';
import { runStimulusDeletionCheck } from '../stimulus-deletion.ts';
import { DELETION_KINDS } from '../stimulus-gate.ts';
import { caseSha256 } from './case-facts.ts';
import { isDiagnosticRun, type DiagnosticRun } from './diagnostic-recorder.ts';
import type { LedgerHashes } from './ledger.ts';
import { byText, hashOf, isPlainObject, RUN_TIMED_OUT, RUN_TIMED_OUT_WHY, safeLine, scrubbed, sha256, SHA256_RE } from './shared.ts';
import { callsOf, stimulusSteps } from './spec-events.ts';

// ---------------------------------------------------------------- where a spec runs

export type FreshInstanceRequest = {
  case_id: string;
  area: string;
  kind: 'api' | 'web';
  /** Every run gets an instance of its own, so `verify` asks for two. */
  purpose: 'verify' | 'stimulus-deletion' | 'diagnostic';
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
/** One more run of a failing draft through a recording proxy (diagnostic-recorder.ts). Null when there is nothing it could record. */
export type DiagnosticRunner = (request: SpecRunRequest & { kind: 'api' | 'web' }) => Promise<DiagnosticRun | null>;

export type VerifyContext = {
  workspaceDir: string;
  controlDir: string;
  profile: TargetProfile;
  /** Null when nothing says which build answers. Such a result is never reused. */
  appBuildSha256: string | null;
  /** `test_design.enforce`: only then the text of an author has to notice that its stimulus is gone. A text that a fix changed always has to. */
  enforceDesign: boolean;
  runSpec: PacketSpecRunner;
  /** Runs the shortened copy of the deletion check. Default: `runSpec`. */
  runDeletion?: PacketSpecRunner;
  freshInstance?: EphemeralTargetProvider;
  /** Refuses an instance that is not an allowed target or serves another build. */
  checkInstance?: (target: EphemeralTarget, request: FreshInstanceRequest) => Promise<InfraErrorRecord | null>;
  /** Asked by `diagnoseFailure` alone and never by a check: what runs through a proxy accepts nothing. */
  recordDiagnostic?: DiagnosticRunner;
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
  /** Whether the author saw the document of an endpoint of this case. Then a spec may not guess where an answer keeps its data. */
  hasContract?: boolean;
  /**
   * Whether this text is no longer what its author wrote, because a draft fix changed
   * it. Then a deletion check that decides nothing refuses the spec: a fix could have
   * taken away the very thing that makes the test notice its event.
   */
  afterFix?: boolean;
};

/** What a failed check leaves for the classifier and the draft fix. All texts are scrubbed. */
export type CaseFailure = {
  /** What a static gate refused; then the spec never ran. */
  static_findings: string[];
  errors: RunFailure[];
  infra: InfraErrorRecord | null;
  aria: AriaExcerpt | null;
  /** More of that page for the prompt of a draft fix. Neither the classifier nor the guard ever sees it. */
  fix_aria?: AriaExcerpt;
  /** Answers of the application that the call log of a failed request shows. */
  responses: Array<{ status: number }>;
};

export type CaseCheck = {
  hashes: Omit<LedgerHashes, 'app_build_sha256' | 'spec_sha256'> & { spec_sha256: string | null; app_build_sha256: string | null };
  run_ids: string[];
  verification_mode: VerificationMode | null;
  deletion_verdict: StimulusDeletionStatus | null;
  /** The outcome item whose check noticed first that the event was gone; left out when none did. */
  deletion_item?: string;
  last_failed_step_index: number | null;
  /** Which of the two runs failed. A failure of the second one alone comes from what the first one left on a shared target, or from chance. */
  attempt_failed: 1 | 2 | null;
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

/** Places of an answer that a spec tries one after the other, in the words of the other gates. */
export function envelopeFindings(workspaceDir: string, specPath: string): string[] {
  const source = readRegularFile(workspaceDir, specPath);
  return source === null ? [] : specEnvelopeGuessFindings(source, specPath).map(({ line, rule, message }) => `${specPath}:${line} ${rule}: ${message}`);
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
  return [...result.errors, ...(input.hasContract ? envelopeFindings(ctx.workspaceDir, input.specPath) : []), ...refused.map((problem) => `${input.specPath} ${problem}`).filter((problem) => !known.includes(problem.slice(problem.indexOf(': ') + 2)))];
}

// ---------------------------------------------------------------- reading a failed run

/** Answers in the call log that Playwright adds to an error of its request API. */
function responsesOf(errors: readonly RunFailure[]): Array<{ status: number }> {
  return errors.flatMap(({ message }) => [...message.matchAll(/^\s*-\s*← (\d{3})\b/gm)].map((match) => ({ status: Number(match[1]) })));
}

/** Where a run failed, seen from the first check of an outcome. */
export type FailurePhase = 'before-oracle' | 'in-stimulus' | 'oracle' | 'unknown';

export type FailedStepInfo = {
  /** Counted from 0. */
  stepIndex: number | null;
  /** The check item whose assertion failed, or in whose statement the error arose. */
  itemId: string | null;
  itemKind: CaseCheckItem['kind'] | null;
  stepKind: CaseStep['kind'] | null;
  phase: FailurePhase;
};

/** `jobs-001.1.a` is no part of `jobs-001.1.ab`. */
function namesItem(text: string, id: string): boolean {
  for (let at = text.indexOf(id); at >= 0; at = text.indexOf(id, at + 1)) {
    if (!/[\w.-]/.test(text[at - 1] ?? '') && !/[\w-]/.test(text[at + id.length] ?? '')) return true;
  }
  return false;
}

type Span = { from: number; to: number };

/** The statement around a node that stands in a list of statements. */
function statementOf(node: ts.Node): ts.Node {
  let current = node;
  while (current.parent && !ts.isBlock(current.parent) && !ts.isSourceFile(current.parent)) current = current.parent;
  return current;
}

/** Every statement of a spec that names one of these check items, in order. */
function itemStatements(sf: ts.SourceFile, ids: ReadonlySet<string>): Array<{ id: string; node: ts.Node }> {
  const out: Array<{ id: string; node: ts.Node }> = [];
  walk(sf, (node) => {
    if (!ts.isStringLiteralLike(node)) return;
    for (const [, id] of node.text.matchAll(ITEM_ID_RE)) if (ids.has(id)) out.push({ id, node: statementOf(node) });
  });
  return out;
}

/** The named function a node stands in, or null when it runs where it is written: in the test itself, a step or another callback. */
function namedFunctionOf(node: ts.Node): ts.SignatureDeclaration | null {
  for (const fn of ancestors(node)) if (ts.isFunctionLike(fn) && !callbackCall(fn)) return fn;
  return null;
}

/** Where a node runs, compared with the stimulus and with the first check of an outcome. */
function phaseOf(sf: ts.SourceFile, node: ts.Node, oracle: ts.Node, stimulus: readonly Span[], level = 0): FailurePhase {
  // The test, or a step that holds the check, began before it and may have failed anywhere.
  if (ancestors(oracle).includes(node)) return 'unknown';
  const hook = ancestors(node).find((entry) => ts.isCallExpression(entry) && HOOK_NAMES.has(memberOf(entry.expression)?.key ?? ''));
  if (hook) return /^before/.test(memberOf((hook as ts.CallExpression).expression)!.key) ? 'before-oracle' : 'unknown';
  const fn = namedFunctionOf(node);
  if (fn !== null) {
    // A function that also holds the check runs as one piece, so its place in the file still counts.
    if (!ancestors(oracle).includes(fn)) {
      const uses = level > 3 ? null : callsOf(sf, fn);
      const phases = new Set((uses ?? []).map((use) => phaseOf(sf, use, oracle, stimulus, level + 1)));
      return phases.size === 1 ? [...phases][0] : 'unknown';
    }
  } else if (namedFunctionOf(oracle) !== null) {
    const uses = callsOf(sf, namedFunctionOf(oracle)!);
    if (uses === null || level > 3) return 'unknown';
    return phaseOf(sf, node, uses.reduce((a, b) => (b.pos < a.pos ? b : a)), stimulus, level + 1);
  }
  const at = node.getStart(sf);
  if (stimulus.some(({ from, to }) => from <= at && at < to)) return 'in-stimulus';
  // In a loop around both, the check may have passed before this ran again.
  const isLoop = (entry: ts.Node): boolean => ts.isIterationStatement(entry, false) || (ts.isCallExpression(entry) && ['forEach', 'map'].includes(memberOf(entry.expression)?.key ?? ''));
  const shared = new Set(ancestors(oracle).filter(isLoop));
  if (ancestors(node).some((entry) => shared.has(entry))) return 'unknown';
  return at < oracle.getStart(sf) ? 'before-oracle' : 'oracle';
}

/** The outermost node that begins on a line, leaving out what only opens there and goes on below, such as the test itself. */
function nodeAtLine(sf: ts.SourceFile, line: number): ts.Node | null {
  const starts = sf.getLineStarts();
  if (line < 1 || line > starts.length) return null;
  const [from, to] = [starts[line - 1], starts[line] ?? sf.getEnd() + 1];
  let found: ts.Node | null = null;
  walk(sf, (node) => {
    const at = node.getStart(sf);
    if (found === null && !ts.isSourceFile(node) && at >= from && at < to && node.getWidth(sf) > 0) found = node;
  });
  return found;
}

/**
 * Which step and check item of the case a run failed at, and whether that was before
 * the first check of an outcome. An assertion names its item. An action does not, so
 * its line is compared with the assertions of the spec: its step is that of the first
 * check that comes after it. Everything is null or unknown when neither says.
 */
export function failedStepInfo(errors: readonly RunFailure[], source: string, testCase: TestCase): FailedStepInfo {
  const known = new Map(testCase.steps.flatMap((step, index) => (step.items ?? []).map((item) => [item.id, { index, item, step }] as const)));
  const ids = collectCaseItems(testCase).map((item) => item.id).filter((id) => known.has(id)).sort((a, b) => b.length - a.length || byText(a, b));
  const lines = source.split('\n');
  const about = (id: string | null, phase: FailurePhase, stepIndex?: number): FailedStepInfo => {
    const entry = id === null ? undefined : known.get(id)!;
    const index = entry?.index ?? stepIndex ?? null;
    return { stepIndex: index, itemId: id, itemKind: entry?.item.kind ?? null, stepKind: index === null ? null : testCase.steps[index]?.kind ?? null, phase };
  };

  let tree: { sf: ts.SourceFile; items: ReturnType<typeof itemStatements>; oracle: ts.Node | null; stimulus: Span[] } | null = null;
  const read = (): NonNullable<typeof tree> => {
    if (tree) return tree;
    const sf = parse(source);
    const items = itemStatements(sf, new Set(ids));
    const oracle = items.filter(({ id }) => known.get(id)!.item.kind === 'expectation').map(({ node }) => node).sort((a, b) => a.getStart(sf) - b.getStart(sf))[0] ?? null;
    return (tree = { sf, items, oracle, stimulus: [...stimulusSteps(sf).values()].map((step) => ({ from: step.getStart(sf), to: step.getEnd() })) });
  };
  const phaseAt = (node: ts.Node | null): FailurePhase => {
    const { sf, oracle, stimulus } = read();
    return node === null || oracle === null ? 'unknown' : phaseOf(sf, node, oracle, stimulus);
  };

  for (const { message, line } of errors) {
    // Playwright prints the message of `expect(value, message)` first. What the application said stands below it.
    const [title] = message.split('\n', 1);
    const named = ids.find((id) => namesItem(title, id));
    if (named !== undefined) {
      // The check of an outcome is one wherever it stands, also inside the stimulus.
      if (known.get(named)!.item.kind === 'expectation') return about(named, 'oracle');
      const own = read().items.filter((entry) => entry.id === named).map(({ node }) => node);
      const phases = new Set(own.map(phaseAt));
      return about(named, phases.size === 1 ? [...phases][0] : 'unknown');
    }
    if (line === null) continue;
    let next: string | undefined;
    for (let at = line - 1; at < lines.length && next === undefined; at += 1) next = ids.find((id) => namesItem(lines[at], id));
    const { sf, items } = read();
    const node = nodeAtLine(sf, line);
    // An error inside the statement of a check, for example while its value is read.
    const inside = node === null ? [] : items.filter((entry) => entry.node.getStart(sf) <= node.getStart(sf) && node.getStart(sf) < entry.node.getEnd());
    const innermost = inside.sort((a, b) => a.node.getWidth(sf) - b.node.getWidth(sf))[0]?.id ?? null;
    if (innermost !== null) return about(innermost, known.get(innermost)!.item.kind === 'expectation' ? 'oracle' : phaseAt(node), next === undefined ? undefined : known.get(next)!.index);
    const phase = phaseAt(node);
    if (next !== undefined || phase !== 'unknown') return about(null, phase, next === undefined ? undefined : known.get(next)!.index);
  }
  return about(null, 'unknown');
}

/** The step alone, for a caller that only asks whether a fix moved the failure on. */
export const failedStepIndex = (errors: readonly RunFailure[], source: string, testCase: TestCase): number | null => failedStepInfo(errors, source, testCase).stepIndex;

function failureOf(record: RunRecord, secrets: readonly string[]): CaseFailure {
  const errors: RunFailure[] = record.errors && record.errors.length > 0 ? record.errors
    : typeof record.error === 'string' && record.error.trim() !== '' ? [{ message: record.error, line: null }] : [];
  // The runner only knows that it killed a process. Whoever repairs the draft has to know why.
  const killed: RunFailure[] = record.infraError?.code === 'run_timeout' ? [{ message: `${RUN_TIMED_OUT}: ${RUN_TIMED_OUT_WHY}`, line: null }] : [];
  const clean = [...killed, ...errors].map(({ message, line, thrown_in_spec: isThrownInSpec }): RunFailure => ({ message: scrubbed(message, secrets), line, ...(isThrownInSpec ? { thrown_in_spec: true } : {}) }));
  const pageOf = ({ text, truncated }: AriaExcerpt): AriaExcerpt => ({ text: scrubbed(text, secrets), untrusted: true, truncated });
  return {
    static_findings: [],
    errors: clean,
    infra: record.infraError ? { ...record.infraError, message: safeLine(record.infraError.message, 1_000, secrets) } : null,
    aria: record.ariaExcerpt ? pageOf(record.ariaExcerpt) : null,
    ...(record.fixAriaExcerpt ? { fix_aria: pageOf(record.fixAriaExcerpt) } : {}),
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

/**
 * A spec that was still running when its time was up is a failed run of that one spec,
 * also when the runner throws it. Everything else that a runner throws ends the stage.
 */
const isolated = (run: PacketSpecRunner): PacketSpecRunner => async (request) => {
  try {
    return await run(request);
  } catch (error) {
    if (!isInfraError(error) || error.record.code !== 'run_timeout') throw error;
    return { caseId: request.caseId, ok: false, error: error.record.message, infraError: { ...error.record, case_id: request.caseId } };
  }
};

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
  const base = { hashes, run_ids: [] as string[], verification_mode: null, deletion_verdict: null, last_failed_step_index: null, attempt_failed: null };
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
  let failed: { record: RunRecord; attempt: 1 | 2 } | null = null;
  for (const attempt of [1, 2] as const) {
    // What the first run leaves behind is no fault of the second one, so with a provider each has an instance of its own.
    const record = await withInstance(ctx, { case_id: testCase.id, area, kind, purpose: 'verify' }, (target) => isolated(ctx.runSpec)({ ...shared, ...target }));
    // The ids of the project runner count seconds, and two runs of one spec can start in the same one.
    runIds.push(`${record.runId ?? `${new Date().toISOString().replace(/[-:]|\.\d+/g, '')}_${testCase.id}`}#${attempt}`);
    if (record.ok) continue;
    failed = { record, attempt };
    break;
  }
  const after = currentHashes(ctx, input);
  if (after.spec_sha256 !== hashes.spec_sha256 || after.helper_sha256 !== hashes.helper_sha256) {
    return { ...base, run_ids: runIds, result: 'unusable', reason: 'the spec or a helper of it changed while it was checked', misnamed: false };
  }
  if (failed) {
    const failure = failureOf(failed.record, ctx.secrets);
    return { ...base, run_ids: runIds, last_failed_step_index: failedStepIndex(failure.errors, source, testCase), attempt_failed: failed.attempt, result: 'failed', failure };
  }

  let verdict: StimulusDeletionStatus | null = null;
  let noticedBy: string | undefined;
  // Without the design checks the text of an author is not asked for it, but a fixed text always is.
  if (contract && (ctx.enforceDesign || (input.afterFix === true && DELETION_KINDS.has(contract.kind)))) {
    if (!DELETION_KINDS.has(contract.kind)) verdict = 'not-applicable';
    else {
      const run = isolated(ctx.runDeletion ?? ctx.runSpec);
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
      noticedBy = deletion.item_id;
      // A fix may not touch what the spec asserts, so a blind spec is a finding about the test and no draft error.
      if (verdict === 'blind') return { ...base, run_ids: runIds, deletion_verdict: verdict, result: 'unusable', reason: safeLine(deletion.detail, 600, ctx.secrets), misnamed: false };
      // For the text of an author this is a warning. A fixed text has to prove that it still notices its event.
      if (verdict !== 'sensitive' && input.afterFix === true) {
        return { ...base, run_ids: runIds, deletion_verdict: verdict, result: 'unusable', reason: safeLine(`after a draft fix only a sensitive deletion check accepts a spec, and this one is ${verdict}: ${deletion.detail}`, 600, ctx.secrets), misnamed: false };
      }
      if (verdict === 'inconclusive') ctx.warn(safeLine(`stimulus-deletion-inconclusive ${specPath} (case ${testCase.id}): ${deletion.detail}`, 400, ctx.secrets));
    }
  }
  return { ...base, run_ids: runIds, verification_mode: ctx.freshInstance ? 'fresh+repeat' : 'shared-repeat', deletion_verdict: verdict, ...(noticedBy === undefined ? {} : { deletion_item: noticedBy }), result: 'accepted' };
}

// ---------------------------------------------------------------- one more look at a failure

/**
 * Runs a failing draft once more through the recording proxy. The check is over by
 * then, and nothing here can change it: a draft that passes this time has still
 * failed. Null when there is no recorder or when it could not work, which is a
 * warning, because a failure without a trace is still a failure.
 */
export async function diagnoseFailure(ctx: VerifyContext, input: Pick<CaseInput, 'testCase' | 'area' | 'kind'>): Promise<DiagnosticRun | null> {
  const { recordDiagnostic } = ctx;
  if (!recordDiagnostic) return null;
  const { testCase: { id: caseId }, area, kind } = input;
  try {
    return await withInstance(ctx, { case_id: caseId, area, kind, purpose: 'diagnostic' }, (target) => recordDiagnostic({ workspaceDir: ctx.workspaceDir, caseId, kind, ...target }));
  } catch (error) {
    ctx.warn(safeLine(`no diagnostic trace for case ${caseId}: ${messageOf(error)}`, 400, ctx.secrets));
    return null;
  }
}

// ---------------------------------------------------------------- evidence

export const EVIDENCE_DIR = 'stage5-evidence';
const MAX_EVIDENCE_BYTES = 8 * 1024 * 1024;
/** Traces of other texts of the draft that stay beside the last one. A run that goes on may be back at one of them. */
const MAX_EARLIER_TRACES = 3;

/** A trace and the draft, case, helpers and build it belongs to. */
export type KeyedDiagnostic = { key: string; run: DiagnosticRun };
type SavedTrace = { key: string; trace: DiagnosticRun['trace']; passed_on_diagnostic_rerun: boolean };

/** What a trace belongs to. With another value of any of them it says nothing about the draft. */
export const diagnosticKey = (hashes: CaseCheck['hashes'], buildFingerprint: string): string =>
  hashOf({ case: hashes.case_sha256, spec: hashes.spec_sha256, helper: hashes.helper_sha256, build: buildFingerprint });

/** Every trace the evidence of a case still holds, the last one first. A file that is damaged holds none. */
function savedTraces(controlDir: string, caseId: string): SavedTrace[] {
  let saved: unknown;
  try {
    saved = JSON.parse(readOptionalRegularFileBytes(controlDir, `${EVIDENCE_DIR}/${caseId}.json`, { maxBytes: MAX_EVIDENCE_BYTES })?.toString('utf8') ?? 'null');
  } catch {
    return [];
  }
  if (!isPlainObject(saved) || saved.case_id !== caseId) return [];
  const last = { key: saved.diagnostic_key, trace: saved.diagnostic_trace, passed_on_diagnostic_rerun: saved.passed_on_diagnostic_rerun };
  return [last, ...(Array.isArray(saved.earlier_diagnostic_traces) ? saved.earlier_diagnostic_traces as unknown[] : [])]
    .filter((entry): entry is SavedTrace => isPlainObject(entry) && typeof entry.key === 'string' && SHA256_RE.test(entry.key) && isDiagnosticRun(entry))
    .map(({ key, trace, passed_on_diagnostic_rerun }) => ({ key, trace, passed_on_diagnostic_rerun }));
}

/**
 * The trace of an earlier run for exactly this draft and build. A resumed run takes
 * it instead of a new one: a second trace may list parallel calls in another order,
 * and a draft fix that was paid for would then be asked for again.
 */
export function savedDiagnostic(controlDir: string, caseId: string, key: string): DiagnosticRun | null {
  const found = savedTraces(controlDir, caseId).find((entry) => entry.key === key);
  return found ? { trace: found.trace, passed_on_diagnostic_rerun: found.passed_on_diagnostic_rerun } : null;
}

/**
 * Keeps what a failed check showed in the control folder and returns how the ledger
 * names it. The errors are the real ones, for a person and the triage. Only the
 * trace of `diagnostic` holds no value of the application.
 */
export function writeFailureEvidence(controlDir: string, input: Pick<CaseInput, 'testCase' | 'specPath'>, check: CaseCheck, verdict: { class: string; reason: string; zone?: string }, diagnostic: KeyedDiagnostic | null = null): string {
  const file = `${EVIDENCE_DIR}/${input.testCase.id}.json`;
  const failure = check.result === 'failed' ? check.failure : null;
  const earlier = savedTraces(controlDir, input.testCase.id).filter(({ key }) => key !== diagnostic?.key).slice(0, MAX_EARLIER_TRACES);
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
    attempt_failed: check.attempt_failed,
    aria_excerpt: failure?.aria ?? null,
    diagnostic_key: diagnostic?.key ?? null,
    diagnostic_trace: diagnostic?.run.trace ?? null,
    passed_on_diagnostic_rerun: diagnostic?.run.passed_on_diagnostic_rerun ?? null,
    ...(earlier.length > 0 ? { earlier_diagnostic_traces: earlier } : {}),
  }, null, 2)}\n`);
  return file;
}
