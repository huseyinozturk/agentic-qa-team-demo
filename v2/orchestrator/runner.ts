// Deterministic test suite execution & per-failure Evidence Packet builder.
// Replaces the v1 Runner LLM's execution duties with zero-token code.
// When zero failures occur, the Triage agent never wakes up ($0).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import type { AutomationDriftFinding, TestCase } from '../schemas.ts';
import type { SuiteMode } from './suite-selection.ts';
import type { ResetPolicy, SpecResetDecision } from './test-data.ts';
import { validateResetPolicy } from './test-data.ts';
import {
  controlDirFor,
  type StatementEntry,
} from './workspace.ts';
import { ExecutionBroker } from '../broker/server.ts';
import { errorContexts, projectSpecPreflightProblems, runnerCommand, urlPort } from '../broker/tools.ts';
import { loadBuiltinTokenMartProfile, loadEffectiveProfile, type TargetProfile } from '../profile.ts';
import { resolveActorEnv, scrubSecrets, scrubSecretsDeep } from './actor-env.ts';
import { fixAriaExcerpt, type AriaExcerpt } from './aria-excerpt.ts';
import { planTargetEgress, startTargetProxy } from './target-egress.ts';
import { runProjectSpecs } from './project-runner.ts';
import { isInfraError, type InfraErrorCode, type InfraErrorRecord } from './infra-error.ts';
import { readOptionalRegularFileBytes, walkRegularFiles, writeRegularFile } from './safe-fs.ts';

export type RunRecord = {
  runId?: string;
  batchId?: string;
  caseId: string;
  ok: boolean;
  error?: string | null;
  logPath?: string | null;
  contextPath?: string | null;
  ariaSnapshotPath?: string | null;
  ariaSnapshot?: string | null;
  pageText?: string | null;
  failureClass?: string | null;
  integrationModes?: Record<string, string>;
  durationMs?: number;
  mode?: string;
  resetBefore?: boolean;
  dataKind?: string;
  resetReason?: string;
  /** Set when the run failed around the test (broker, driver, timeout, refusal): not a verdict on the app. */
  infraError?: InfraErrorRecord;
  /** Every error of a failed project run, in the order of the report. Only for a caller that asks for `failureDetails`. */
  errors?: RunFailure[];
  /** The page a failed web case ended on: untrusted text of the application. Only with `failureDetails`. */
  ariaExcerpt?: AriaExcerpt;
  /** More of the same page, what is open on it first. Only for the prompt of a draft fix: no verdict may rest on it. Left out when `ariaExcerpt` is the whole page. */
  fixAriaExcerpt?: AriaExcerpt;
};

/** One error of a run, and the line of the spec it points to when it points there. */
export type RunFailure = {
  message: string;
  line: number | null;
  /** The spec called something that is no function, in its own code and not in a helper, a library or the page. */
  thrown_in_spec?: true;
};

export type RerunAttempt = {
  ok: boolean;
  failure_class: string | null;
  first_error_line: string | null;
  /** Set when this rerun failed around the test: not a verdict on the app. */
  infraError?: InfraErrorRecord;
};

export type Reproducibility = 'persistent' | 'intermittent';

/** Runs one case. `target` names a fresh instance to run it on; an address it leaves out stays the one of the run. */
export type CaseRerunExecutor = (workspaceDir: string, caseId: string, target?: { apiUrl?: string; webUrl?: string }) => Promise<RunRecord>;

export type EvidencePacket = {
  case_id: string;
  run_record: RunRecord;
  environment: unknown;
  case_definition: TestCase | null;
  cited_sources: Array<{ id: string; text: string }>;
  log_tail: string | null;
  error_context: string | null;
  reruns: RerunAttempt[];
  reproducibility: Reproducibility;
  execution_id: string;
  error_context_ref: string;
  aria_snapshot_ref?: string;
  /** Only for a failure of a case that Stage 5 in packets has something to say about. */
  stage5_notes?: EvidenceNotes;
};

/** What a page or a model said about a case in Stage 5. No check confirms it, so it is a hint for triage and no proof. */
export type EvidenceNotes = {
  untrusted: true;
  /** Designed names, and what the page shows instead. */
  drift_findings?: AutomationDriftFinding[];
  /** What a draft fix reported instead of a patch. */
  draft_fix_finding?: string;
  /** Why no draft came as far as the check of its case. The setup of the application may be broken, so this is a question and no result. */
  check_not_reached?: string;
};

export type SuiteExecutionResult = {
  total: number;
  passed: number;
  failed: number;
  failingCases: string[];
  evidencePackets: Record<string, string>; // caseId -> workspace-relative path
  records: RunRecord[];
  executionId: string;
};

export type SuiteSelectionContext = {
  mode: SuiteMode;
  caseIds: string[] | null;
  flows: string[];
  hardGate: boolean;
  resetPolicy?: ResetPolicy;
  resetPlan?: SpecResetDecision[];
};

export type SuiteExecutor = (
  workspaceDir: string,
  selection?: SuiteSelectionContext,
) => Promise<RunRecord[]>;

export function firstErrorLine(error?: string | null): string | null {
  return error?.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? null;
}

export function deriveReproducibility(reruns: RerunAttempt[]): Reproducibility {
  return reruns.some((attempt) => attempt.ok) ? 'intermittent' : 'persistent';
}

export type BrokerRunnerOptions = {
  controlDir?: string;
  apiUrl?: string;
  webUrl?: string;
  profile?: TargetProfile;
  allowRemoteTarget?: boolean;
  /** Adds `errors` and `ariaExcerpt` to the record of a failed run. Off, a record is what it always was. */
  failureDetails?: boolean;
};

type RpcResponse = {
  result?: { structuredContent?: unknown; isError?: boolean; content?: Array<{ text?: string }> };
  error?: { message?: string };
};

async function callBrokerTool(base: string, token: string, args: Record<string, unknown>): Promise<unknown> {
  const response = await fetch(base, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: `spec-run-${Date.now()}-${Math.random()}`,
      method: 'tools/call',
      params: { name: 'spec_run', arguments: args },
    }),
  });
  const body = await response.json() as RpcResponse;
  if (!response.ok) throw new Error(body.error?.message ?? `MCP spec_run failed with HTTP ${response.status}`);
  if (body.error) throw new Error(body.error.message ?? 'MCP spec_run failed');
  if (body.result?.isError) throw new Error(body.result.content?.[0]?.text ?? 'MCP spec_run returned an error');
  return body.result?.structuredContent;
}

/**
 * The lines of `<resultsDir>/runs.jsonl`. Spec code in the runner jail can
 * write the results folder, so the file is read without following a link
 * (a planted link reads as no records, never as a host file).
 */
function readRunsLines(resultsDir: string): string[] {
  const abs = path.resolve(resultsDir);
  let bytes: Buffer | null;
  try {
    bytes = readOptionalRegularFileBytes(path.dirname(abs), `${path.basename(abs)}/runs.jsonl`);
  } catch {
    return [];
  }
  if (bytes === null) return [];
  return bytes.toString('utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Read a run record's evidence file (log, page snapshot, aria snapshot)
 * strictly inside the workspace. The paths come from records and the files
 * from a folder the runner jail can write, so an absolute path outside the
 * workspace or a planted link is never read into an evidence packet.
 */
function readWorkspaceEvidenceText(workspaceDir: string, recordPath: string): string | null {
  const root = path.resolve(workspaceDir);
  const relative = path.isAbsolute(recordPath) ? path.relative(root, recordPath) : recordPath;
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  try {
    const bytes = readOptionalRegularFileBytes(root, relative.split(path.sep).join('/'), { maxBytes: 16 * 1024 * 1024 });
    return bytes === null ? null : bytes.toString('utf8');
  } catch {
    return null;
  }
}

/** The latest record of a case; when the case has several specs, a failing one stands for all of them. */
export function latestRunForCaseSince(resultsDir: string, caseId: string, startIndex: number): RunRecord | null {
  const lines = readRunsLines(resultsDir).slice(startIndex);
  let match: RunRecord | null = null;
  for (const line of lines) {
    try {
      const record = JSON.parse(line) as RunRecord;
      if (record.caseId === caseId && (record.ok !== true || match === null || match.ok)) match = record;
    } catch { /* ignore malformed trailing line */ }
  }
  return match;
}

/**
 * The bench runner writes an ordinary failed record when the run broke around
 * the test (webrun.ts). Name those failures so they are never read as verdicts
 * on the app. `status` is the broker's spec_run status.
 */
function failedRunInfraError(record: RunRecord, status: string | undefined): InfraErrorRecord | null {
  if (record.ok) return null;
  if (record.infraError) return record.infraError;
  const error = record.error ?? '';
  const driver =
    record.failureClass === 'driver' || /playwright reported no test results|playwright driver failed/i.test(error);
  // webrun.ts kills a spec at 180 s. The "timed out" text alone is not enough:
  // a failed Playwright assertion says it too.
  const timedOut =
    status === 'timedOut' ||
    (record.resetReason !== 'project-mode' && (record.durationMs ?? 0) >= 180_000) ||
    (driver && /timed out|timeout.*180|ETIMEDOUT/i.test(error));
  let code: InfraErrorCode;
  if (timedOut) code = 'run_timeout';
  else if (driver) code = 'driver';
  else if (record.failureClass === 'env' || /ECONNREFUSED|ERR_CONNECTION_REFUSED|reset backend/i.test(error)) {
    code = 'server_crash';
  } else return null;
  return {
    code,
    message: firstErrorLine(error) ?? `spec run of ${record.caseId} failed around the test`,
    case_id: record.caseId,
  };
}

/**
 * A reusable broker client for isolated web cases. One instance owns one
 * loopback server and an isolated temporary results directory so reruns and
 * mutation evals never contaminate `<workspaceDir>/results/runs.jsonl`.
 */
export class BrokerCaseRunner {
  private readonly broker: ExecutionBroker;
  private readonly workspaceDir: string;
  private readonly opts: BrokerRunnerOptions;
  private readonly resultsDir: string;
  private address: { port: number; host: string } | null = null;

  constructor(workspaceDir: string, opts: BrokerRunnerOptions = {}) {
    this.workspaceDir = workspaceDir;
    this.opts = opts;
    this.resultsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-isolated-results-'));
    this.broker = new ExecutionBroker({ apiUrl: opts.apiUrl, webUrl: opts.webUrl });
  }

  /** The failed page again, for the prompt of a draft fix. The answer of the broker has no room for it, but this process keeps the evidence of the run. */
  private fixPage(evidenceRefs: readonly string[]): AriaExcerpt | null {
    const secrets = this.opts.profile ? resolveActorEnv(this.opts.profile).secrets : [];
    for (const text of errorContexts(this.resultsDir, evidenceRefs)) {
      const page = fixAriaExcerpt(text, secrets);
      if (page !== null) return page;
    }
    return null;
  }

  async run(caseId: string): Promise<RunRecord> {
    try {
      this.address ??= await this.broker.listen();
      const token = this.broker.registerJobToken({
        jobId: `isolated-${caseId}-${Date.now()}`,
        role: 'automation-web',
        allowedTools: ['spec_run'],
        workspaceDir: this.workspaceDir,
        controlDir: this.opts.controlDir,
        resultsDir: this.resultsDir,
        apiUrl: this.opts.apiUrl,
        webUrl: this.opts.webUrl,
        ...(this.opts.profile ? { profile: this.opts.profile } : {}),
        ...(this.opts.allowRemoteTarget === undefined ? {} : { allowRemoteTarget: this.opts.allowRemoteTarget }),
        ...(this.opts.failureDetails === true ? { failureDetails: true } : {}),
      });
      try {
        const beforeCount = readRunsLines(this.resultsDir).length;
        const structured = await callBrokerTool(
          ['http:', '', `${this.address.host}:${this.address.port}`].join('/'),
          token,
          { flows: [caseId], repeat: 1 },
        ) as { results?: Array<{ case_id?: string; status?: string; error_excerpt?: string; aria_excerpt?: AriaExcerpt; evidence_refs?: string[] }> } | undefined;
        const result = structured?.results?.find((entry) => entry.case_id === caseId) ?? structured?.results?.[0];
        const recorded = latestRunForCaseSince(this.resultsDir, caseId, beforeCount);
        if (recorded) {
          const infraError = failedRunInfraError(recorded, result?.status);
          const page = this.opts.failureDetails === true && !recorded.ok ? result?.aria_excerpt : undefined;
          const more = page?.truncated === true ? this.fixPage(result?.evidence_refs ?? []) : null;
          return { ...recorded, ...(infraError ? { infraError } : {}), ...(page === undefined ? {} : { ariaExcerpt: page }), ...(more === null ? {} : { fixAriaExcerpt: more }) };
        }
        const ok = result?.status === 'passed';
        return {
          caseId,
          ok,
          error: ok ? null : (result?.error_excerpt || `spec_run returned ${result?.status ?? 'no result'}`),
          failureClass: null,
          ...(ok
            ? {}
            : {
                infraError: {
                  code: result?.status === 'timedOut' ? ('run_timeout' as const) : ('driver' as const),
                  message: `spec_run left no run record for ${caseId}: ${result?.error_excerpt || result?.status || 'no result'}`,
                  case_id: caseId,
                },
              }),
        };
      } finally {
        this.broker.revokeJobToken(token);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        caseId,
        ok: false,
        error: message,
        failureClass: null,
        infraError: { code: 'broker', message: `broker run of ${caseId} failed: ${message}`, case_id: caseId },
      };
    }
  }

  async close(): Promise<void> {
    try {
      await this.broker.close();
    } finally {
      this.address = null;
      fs.rmSync(this.resultsDir, { recursive: true, force: true });
    }
  }
}

export async function withBrokerCaseRunner<T>(
  workspaceDir: string,
  fn: (runner: BrokerCaseRunner) => Promise<T>,
  opts: BrokerRunnerOptions = {},
): Promise<T> {
  const runner = new BrokerCaseRunner(workspaceDir, opts);
  try {
    return await fn(runner);
  } finally {
    await runner.close();
  }
}

export async function executeIsolatedWebCase(
  workspaceDir: string,
  caseId: string,
  opts: BrokerRunnerOptions = {},
): Promise<RunRecord> {
  return withBrokerCaseRunner(workspaceDir, (runner) => runner.run(caseId), opts);
}

export async function rerunFailingCases(
  workspaceDir: string,
  failingRecords: RunRecord[],
  opts: {
    executor?: CaseRerunExecutor;
    maxReruns?: number;
    controlDir?: string;
    apiUrl?: string;
    webUrl?: string;
    profile?: TargetProfile;
    allowRemoteTarget?: boolean;
  } = {},
): Promise<Record<string, RerunAttempt[]>> {
  const maxReruns = opts.maxReruns ?? 2;
  if (!Number.isInteger(maxReruns) || maxReruns <= 0) return {};
  const failingIds = [...new Set(failingRecords.filter((record) => !record.ok).map((record) => record.caseId))];
  if (failingIds.length === 0) return {};

  const rerunAll = async (runCase: (caseId: string) => Promise<RunRecord>): Promise<Record<string, RerunAttempt[]>> => {
    const out: Record<string, RerunAttempt[]> = {};
    for (const caseId of failingIds) {
      const attempts: RerunAttempt[] = [];
      for (let i = 0; i < maxReruns; i++) {
        let rerun: RunRecord;
        try {
          rerun = await runCase(caseId);
        } catch (error) {
          // Same contract as BrokerCaseRunner.run: an executor error is a failed attempt, never a crashed stage.
          rerun = {
            caseId,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
            failureClass: null,
            ...(isInfraError(error) ? { infraError: error.record } : {}),
          };
        }
        attempts.push({
          ok: rerun.ok,
          failure_class: rerun.ok ? null : (rerun.failureClass ?? null),
          first_error_line: rerun.ok ? null : firstErrorLine(rerun.error),
          ...(rerun.infraError ? { infraError: rerun.infraError } : {}),
        });
        if (rerun.ok) break;
      }
      out[caseId] = attempts;
    }
    return out;
  };

  const executor = opts.executor;
  if (executor) return rerunAll((caseId) => executor(workspaceDir, caseId));
  return withBrokerCaseRunner(
    workspaceDir,
    (runner) => rerunAll((caseId) => runner.run(caseId)),
    {
      controlDir: opts.controlDir,
      apiUrl: opts.apiUrl,
      webUrl: opts.webUrl,
      profile: opts.profile,
      allowRemoteTarget: opts.allowRemoteTarget,
    },
  );
}

// A full regression suite runs every spec one after another (each spec may
// take up to 180 s in webrun.ts), so it gets far more time than one flow.
export const LIVE_SUITE_TIMEOUT_MS = 900_000;

/**
 * The runner's --reset-plan cases: each case's test data attributes, once per
 * case id. The runner plans the resets itself over the specs it actually runs,
 * so the engine's predicted decisions never stand in for the real order.
 */
export function resetPlanCases(decisions: ReadonlyArray<SpecResetDecision>): Array<{
  caseId: string;
  flow?: string;
  dataKind?: string;
  needsCleanState?: boolean;
}> {
  const byCase = new Map<string, { caseId: string; flow?: string; dataKind?: string; needsCleanState?: boolean }>();
  for (const [index, decision] of decisions.entries()) {
    if (!decision || typeof decision.caseId !== 'string' || decision.caseId.length === 0) {
      throw new Error(`executeLiveWebSuite: resetPlan[${index}] has no caseId`);
    }
    const item = {
      caseId: decision.caseId,
      ...(typeof decision.flow === 'string' ? { flow: decision.flow } : {}),
      ...(typeof decision.dataKind === 'string' ? { dataKind: decision.dataKind } : {}),
      ...(decision.needsCleanState === true ? { needsCleanState: true } : {}),
    };
    const prior = byCase.get(item.caseId);
    if (prior && JSON.stringify(prior) !== JSON.stringify(item)) {
      throw new Error(`executeLiveWebSuite: resetPlan has conflicting attributes for ${item.caseId}`);
    }
    byCase.set(item.caseId, item);
  }
  return [...byCase.values()];
}

/** The --reset-plan file content for a flow-aware live batch. */
export function buildRunnerResetPlan(decisions: ReadonlyArray<SpecResetDecision>): {
  version: 1;
  policy: 'flow-aware';
  cases: ReturnType<typeof resetPlanCases>;
} {
  return { version: 1, policy: 'flow-aware', cases: resetPlanCases(decisions) };
}

/** The TokenMart bench runs through its own runner CLI; every other project runs its specs directly. */
export function usesBenchRunner(profile: TargetProfile): boolean {
  return profile.project === 'tokenmart';
}

// Default live web suite executor: the workspace's copied runner CLI inside
// the runner Seatbelt jail (allowlisted env, private temp, no host secrets).
// Only the records this run appended count, and only a run that exited 0 in
// time: a partial batch would otherwise read as a smaller, greener suite.
export async function executeLiveWebSuite(
  workspaceDir: string,
  opts: {
    controlDir?: string;
    apiUrl?: string;
    webUrl?: string;
    timeoutMs?: number;
    suite?: 'smoke' | 'regression';
    caseIds?: string[];
    allowedCaseIds?: ReadonlySet<string> | string[];
    label?: string;
    resetPolicy?: ResetPolicy;
    resetPlan?: SpecResetDecision[];
    profile?: TargetProfile;
    allowRemoteTarget?: boolean;
  } = {},
): Promise<RunRecord[]> {
  // An explicit case list is an exact subset: an empty one is a caller error,
  // never a silent fallback to the full regression suite.
  if (opts.caseIds !== undefined) {
    if (!Array.isArray(opts.caseIds) || opts.caseIds.length === 0) {
      throw new Error('executeLiveWebSuite: caseIds must be a non-empty list (an empty selection never runs the full suite)');
    }
    for (const id of opts.caseIds) {
      if (typeof id !== 'string' || id.length === 0 || id.trim() !== id || /[,\s\x00-\x1f\x7f]/.test(id)) {
        throw new Error(`executeLiveWebSuite: invalid case id "${String(id)}"`);
      }
    }
    if (opts.suite !== undefined) throw new Error('executeLiveWebSuite: caseIds and suite are mutually exclusive');
  }
  const resultsDir = path.join(workspaceDir, 'results');
  const controlDir = opts.controlDir ?? controlDirFor(workspaceDir);
  // Fail closed: a corrupt or linked effective profile must never fall back
  // to the bench runner (and its lint rules) inside a project workspace.
  const profile = opts.profile ?? loadEffectiveProfile(controlDir) ?? loadBuiltinTokenMartProfile();
  if (!usesBenchRunner(profile)) {
    const allowed = opts.allowedCaseIds === undefined ? undefined : new Set(opts.allowedCaseIds);
    const records = await runProjectSpecs({
      workspaceDir,
      controlDir,
      profile,
      runCommand: (args, envOverrides, o) =>
        runnerCommand(workspaceDir, args, envOverrides, {
          controlDir,
          extraWrite: o.extraWrite,
          timeoutMs: o.timeoutMs,
          profile,
          ...(o.omitEnv ? { omitEnv: o.omitEnv } : {}),
        }),
      specPreflight: (spec) => projectSpecPreflightProblems(workspaceDir, spec.relative, profile),
      ...(opts.caseIds !== undefined ? { caseIds: opts.caseIds } : {}),
      ...(allowed === undefined ? {} : { allowedCaseIds: allowed }),
      apiUrl: opts.apiUrl,
      webUrl: opts.webUrl,
      allowRemoteTarget: opts.allowRemoteTarget,
      label: opts.label ?? opts.suite ?? 'regression',
      artifactsDir: path.join(resultsDir, 'artifacts'),
      runsFile: path.join(resultsDir, 'runs.jsonl'),
      timeoutMs: opts.timeoutMs,
    });
    if (opts.caseIds !== undefined) {
      const selected = new Set(opts.caseIds);
      const seen = new Set(records.map((record) => record.caseId));
      const missing = [...selected].filter((id) => !seen.has(id));
      const extra = [...seen].filter((id) => !selected.has(id));
      if (missing.length > 0 || extra.length > 0) {
        throw new Error(
          `project runner records do not match the selected cases (missing: ${missing.join(', ') || 'none'}; ` +
            `unexpected: ${extra.join(', ') || 'none'}); refusing a partial suite`,
        );
      }
    }
    return records;
  }

  const beforeCount = readRunsLines(resultsDir).length;
  // webrun.ts builds each spec's API_URL/WEB_URL from BE_PORT/WEB_PORT, so
  // the ports must travel with the URLs or the URLs are silently ignored.
  const envOverrides: Record<string, string | undefined> = {
    API_URL: opts.apiUrl,
    BE_PORT: urlPort(opts.apiUrl),
    WEB_URL: opts.webUrl,
    WEB_PORT: urlPort(opts.webUrl),
  };
  const runnerArgs = opts.caseIds !== undefined
    ? [
        'runner/src/cli.ts',
        'run',
        '--surface',
        'web',
        '--cases',
        opts.caseIds.join(','),
        '--label',
        opts.label ?? 'selected',
        '--mode',
        'live',
      ]
    : [
        'runner/src/cli.ts',
        'run',
        '--surface',
        'web',
        '--suite',
        opts.suite ?? 'regression',
        '--mode',
        'live',
      ];
  const resetPolicy = opts.resetPolicy === undefined ? undefined : validateResetPolicy(opts.resetPolicy);
  const runtimeApiUrl = opts.apiUrl ?? process.env.API_URL;
  const runtimeWebUrl = opts.webUrl ?? process.env.WEB_URL;
  const egress = planTargetEgress(profile, {
    allowRemoteTarget: opts.allowRemoteTarget,
    apiUrl: runtimeApiUrl,
    webUrl: runtimeWebUrl,
  });
  if ('errors' in egress) throw new Error(`target egress refused: ${egress.errors.join('; ')}`);
  const actor = resolveActorEnv(profile);
  let secrets = actor.secrets;
  Object.assign(envOverrides, actor.env);
  let resetPlanDir: string | null = null;
  let targetProxy: Awaited<ReturnType<typeof startTargetProxy>> = null;
  let result: Awaited<ReturnType<typeof runnerCommand>>;
  const scrubRunArtifactsOnDisk = (): void => {
    if (secrets.length === 0) return;
    for (const file of walkRegularFiles(workspaceDir, 'results', (name) => name === 'playwright.log' || name === 'error-context.md')) {
      let bytes: Buffer | null;
      try {
        bytes = readOptionalRegularFileBytes(workspaceDir, file.relative, { maxBytes: 16 * 1024 * 1024 });
      } catch {
        continue;
      }
      if (bytes === null) continue;
      const text = bytes.toString('utf8');
      const scrubbed = scrubSecrets(text, secrets);
      if (scrubbed !== text) writeRegularFile(workspaceDir, file.relative, scrubbed);
    }
  };
  try {
    targetProxy = await startTargetProxy(profile, {
      allowRemoteTarget: opts.allowRemoteTarget,
      apiUrl: runtimeApiUrl,
      webUrl: runtimeWebUrl,
      job: `suite-${opts.label ?? opts.suite ?? 'regression'}`,
      ...(fs.existsSync(path.join(controlDir, 'meta.json')) ? { auditLog: path.join(controlDir, 'egress.jsonl') } : {}),
    });
    if (targetProxy?.authToken) secrets = [...secrets, targetProxy.authToken];
    Object.assign(envOverrides, targetProxy?.env ?? {});
    const extraRead: string[] = [];
    if (resetPolicy === 'flow-aware') {
      if (!Array.isArray(opts.resetPlan)) {
        throw new Error('executeLiveWebSuite: flow-aware reset policy requires resetPlan decisions');
      }
      const plan = buildRunnerResetPlan(opts.resetPlan);
      // A dedicated private folder the jail may only read: never the control
      // folder, never the workspace (spec code could rewrite it there).
      resetPlanDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'v2-reset-plan-')));
      const resetPlanFile = path.join(resetPlanDir, 'reset-plan.json');
      fs.writeFileSync(
        resetPlanFile,
        JSON.stringify(plan, null, 2) + '\n',
        { flag: 'wx', mode: 0o600 },
      );
      runnerArgs.push('--reset-policy', 'flow-aware', '--reset-plan', resetPlanFile);
      extraRead.push(resetPlanDir);
    }
    result = await runnerCommand(
      workspaceDir,
      runnerArgs,
      envOverrides,
      {
        controlDir: opts.controlDir,
        timeoutMs: opts.timeoutMs ?? LIVE_SUITE_TIMEOUT_MS,
        profile,
        actorSecrets: secrets,
        ...(extraRead.length > 0 ? { extraRead } : {}),
      },
    );
  } finally {
    await targetProxy?.close();
    if (resetPlanDir) fs.rmSync(resetPlanDir, { recursive: true, force: true });
    scrubRunArtifactsOnDisk();
  }
  const appended = readRunsLines(resultsDir).slice(beforeCount);
  const tail = scrubSecrets((result!.stderr || result!.stdout).trim().slice(-400), secrets);
  if (result!.timedOut || result!.status !== 0) {
    throw new Error(
      `live runner ${result!.timedOut ? 'timed out' : `exited ${result!.status}`} after appending ${appended.length} record(s); ` +
        `refusing a partial suite: ${tail}`,
    );
  }
  if (appended.length === 0) {
    throw new Error(`live runner produced no new records in results/runs.jsonl (exit ${result!.status}): ${tail}`);
  }
  if (secrets.length > 0) {
    // The runner writes results/runs.jsonl itself inside the jail; the report
    // and export bundle read it later, so its copy is scrubbed on disk too.
    const all = readRunsLines(resultsDir);
    const cleaned = all.map((line) => scrubSecrets(line, secrets));
    if (cleaned.some((line, index) => line !== all[index])) {
      writeRegularFile(workspaceDir, 'results/runs.jsonl', `${cleaned.join('\n')}\n`);
    }
  }
  const records: RunRecord[] = [];
  for (const line of appended) {
    try {
      const parsed = scrubSecretsDeep(JSON.parse(line) as RunRecord, secrets);
      const infraError = parsed.infraError ?? failedRunInfraError(parsed, undefined);
      records.push(infraError ? { ...parsed, infraError } : parsed);
    } catch { /* ignore malformed trailing records */ }
  }
  if (records.length === 0) {
    throw new Error(`live runner appended no valid records to results/runs.jsonl (exit ${result.status})`);
  }
  if (opts.caseIds !== undefined) {
    // A selected suite is all of its cases and nothing else.
    const selected = new Set(opts.caseIds);
    const seen = new Set(records.map((record) => record.caseId));
    const missing = [...selected].filter((id) => !seen.has(id));
    const extra = [...seen].filter((id) => !selected.has(id));
    if (missing.length > 0 || extra.length > 0) {
      throw new Error(
        `live runner records do not match the selected cases (missing: ${missing.join(', ') || 'none'}; ` +
          `unexpected: ${extra.join(', ') || 'none'}); refusing a partial suite`,
      );
    }
  }
  return records;
}

export function readLatestBatchRecords(runsFile: string): RunRecord[] {
  if (!fs.existsSync(runsFile)) return [];
  const all = fs
    .readFileSync(runsFile, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as RunRecord);
  if (all.length === 0) return [];
  const lastBatch = all[all.length - 1].batchId;
  if (!lastBatch) return all;
  return all.filter((r) => r.batchId === lastBatch);
}

// Builds self-contained evidence packets for every failing case so the Triage
// agent never wastes tokens hunting through logs or folders.
export function buildEvidencePackets(
  workspaceDir: string,
  records: RunRecord[],
  allCases: TestCase[],
  inventory: StatementEntry[],
  rerunsByCase: Record<string, RerunAttempt[]> = {},
  opts: { executionId?: string; notes?: ReadonlyMap<string, EvidenceNotes> } = {},
): SuiteExecutionResult {
  let actorSecrets: string[] = [];
  try {
    const profile = loadEffectiveProfile(controlDirFor(workspaceDir)) ?? loadBuiltinTokenMartProfile();
    actorSecrets = resolveActorEnv(profile).secrets;
  } catch {
    actorSecrets = [];
  }
  const scrubRecord = (record: RunRecord): RunRecord => scrubSecretsDeep(record, actorSecrets);
  records = records.map(scrubRecord);
  const byCase = new Map(allCases.map((c) => [c.id, c]));
  const byStmt = new Map(inventory.map((s) => [s.id, s.text]));
  const envFile = path.join(workspaceDir, 'inputs', 'environment.json');
  const environmentRaw = fs.existsSync(envFile) ? JSON.parse(fs.readFileSync(envFile, 'utf8')) : null;
  const environment = scrubSecretsDeep(environmentRaw, actorSecrets);

  // Aggregate records per unique caseId so multiple specs sharing one caseId
  // never drop a failure (fail wins over pass) or emit duplicate failingCases.
  const grouped = new Map<string, RunRecord[]>();
  for (const rec of records) {
    const list = grouped.get(rec.caseId) ?? [];
    list.push(rec);
    grouped.set(rec.caseId, list);
  }
  const aggregatedRecords: RunRecord[] = [];
  for (const [caseId, group] of grouped.entries()) {
    const failures = group.filter((r) => !r.ok);
    if (failures.length > 0) {
      const primary = failures[0];
      const mergedErrors = failures
        .map((r) => r.error)
        .filter((e): e is string => typeof e === 'string' && e.trim().length > 0);
      const uniqueErrors = [...new Set(mergedErrors)];
      aggregatedRecords.push({
        ...primary,
        caseId,
        ok: false,
        error: uniqueErrors.length > 1 ? uniqueErrors.join('\n---\n') : primary.error,
      });
    } else {
      const withSnapshot = group.find((r) => r.ariaSnapshot !== undefined && r.ariaSnapshot !== null || r.ariaSnapshotPath || r.contextPath);
      aggregatedRecords.push(withSnapshot ?? group[0]);
    }
  }

  const failing = aggregatedRecords.filter((r) => !r.ok);
  const evidencePackets: Record<string, string> = {};
  const evDir = path.join(workspaceDir, 'work', 'evidence');
  fs.mkdirSync(evDir, { recursive: true });
  const executionId = opts.executionId ?? `exec-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

  for (const rec of aggregatedRecords) {
    const c = byCase.get(rec.caseId) ?? null;
    const citedIds = new Set<string>();
    if (c) {
      for (const s of c.steps) {
        for (const src of s.sources) citedIds.add(src);
      }
    }
    const cited_sources = [...citedIds].map((id) => ({
      id,
      text: byStmt.get(id) ?? '(source text not in statement inventory)',
    }));

    let log_tail: string | null = null;
    if (rec.logPath) {
      const logText = readWorkspaceEvidenceText(workspaceDir, rec.logPath);
      if (logText !== null) {
        const lines = logText.split('\n');
        log_tail = scrubSecrets(lines.slice(-60).join('\n'), actorSecrets);
      }
    }
    let error_context: string | null = null;
    let fullContext: string | null = null;
    if (rec.contextPath) {
      const contextText = readWorkspaceEvidenceText(workspaceDir, rec.contextPath);
      if (contextText !== null) {
        fullContext = scrubSecrets(contextText, actorSecrets);
        error_context = fullContext.slice(0, 4000);
      }
    }
    if (rec.ariaSnapshotPath) {
      const ariaText = readWorkspaceEvidenceText(workspaceDir, rec.ariaSnapshotPath);
      if (ariaText !== null) fullContext = scrubSecrets(ariaText, actorSecrets);
    }
    if (rec.ariaSnapshot !== undefined && rec.ariaSnapshot !== null) fullContext = scrubSecrets(rec.ariaSnapshot, actorSecrets);
    const ariaRef = fullContext !== null
      ? path.join('work', 'evidence', `${rec.caseId}.aria-snapshot.md`)
      : undefined;
    if (ariaRef) fs.writeFileSync(path.join(workspaceDir, ariaRef), fullContext!);

    // Keep packets for failures, and also for successful conditional flows
    // carrying a full snapshot so post-flow testability can cite the same
    // execution without rerunning the case.
    if (rec.ok && fullContext === null) continue;

    const packet: EvidencePacket = scrubSecretsDeep({
      case_id: rec.caseId,
      run_record: rec,
      environment,
      case_definition: c,
      cited_sources,
      log_tail,
      error_context,
      reruns: rerunsByCase[rec.caseId] ?? [],
      reproducibility: deriveReproducibility(rerunsByCase[rec.caseId] ?? []),
      execution_id: executionId,
      error_context_ref: path.join('work', 'evidence', `${rec.caseId}.json`),
      ...(ariaRef ? { aria_snapshot_ref: ariaRef } : {}),
      ...(!rec.ok && opts.notes?.has(rec.caseId) ? { stage5_notes: opts.notes.get(rec.caseId) } : {}),
    } as EvidencePacket, actorSecrets);
    const rel = path.join('work', 'evidence', `${rec.caseId}.json`);
    fs.writeFileSync(path.join(workspaceDir, rel), JSON.stringify(packet, null, 2) + '\n');
    if (!rec.ok) evidencePackets[rec.caseId] = rel;
  }

  return {
    total: aggregatedRecords.length,
    passed: aggregatedRecords.length - failing.length,
    failed: failing.length,
    failingCases: failing.map((r) => r.caseId),
    evidencePackets,
    records: aggregatedRecords,
    executionId,
  };
}
