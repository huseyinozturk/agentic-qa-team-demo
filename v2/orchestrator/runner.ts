// Deterministic test suite execution & per-failure Evidence Packet builder.
// Replaces the v1 Runner LLM's execution duties with zero-token code.
// When zero failures occur, the Triage agent never wakes up ($0).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import type { TestCase } from '../schemas.ts';
import type { SuiteMode } from './suite-selection.ts';
import type { ResetPolicy, SpecResetDecision } from './test-data.ts';
import { validateResetPolicy } from './test-data.ts';
import type { StatementEntry } from './workspace.ts';
import { ExecutionBroker } from '../broker/server.ts';
import { runnerCommand, urlPort } from '../broker/tools.ts';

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
};

export type RerunAttempt = {
  ok: boolean;
  failure_class: string | null;
  first_error_line: string | null;
};

export type Reproducibility = 'persistent' | 'intermittent';

export type CaseRerunExecutor = (workspaceDir: string, caseId: string) => Promise<RunRecord>;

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

function readRunsLines(resultsDir: string): string[] {
  const runsFile = path.join(resultsDir, 'runs.jsonl');
  if (!fs.existsSync(runsFile)) return [];
  return fs.readFileSync(runsFile, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

function latestRunForCaseSince(resultsDir: string, caseId: string, startIndex: number): RunRecord | null {
  const lines = readRunsLines(resultsDir).slice(startIndex);
  let match: RunRecord | null = null;
  for (const line of lines) {
    try {
      const record = JSON.parse(line) as RunRecord;
      if (record.caseId === caseId) match = record;
    } catch { /* ignore malformed trailing line */ }
  }
  return match;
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
      });
      try {
        const beforeCount = readRunsLines(this.resultsDir).length;
        const structured = await callBrokerTool(
          ['http:', '', `${this.address.host}:${this.address.port}`].join('/'),
          token,
          { flows: [caseId], repeat: 1 },
        ) as { results?: Array<{ case_id?: string; status?: string; error_excerpt?: string }> } | undefined;
        const result = structured?.results?.find((entry) => entry.case_id === caseId) ?? structured?.results?.[0];
        const recorded = latestRunForCaseSince(this.resultsDir, caseId, beforeCount);
        if (recorded) return { ...recorded };
        const ok = result?.status === 'passed';
        return {
          caseId,
          ok,
          error: ok ? null : (result?.error_excerpt || `spec_run returned ${result?.status ?? 'no result'}`),
          failureClass: null,
        };
      } finally {
        this.broker.revokeJobToken(token);
      }
    } catch (error) {
      return {
        caseId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        failureClass: null,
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
  opts: { executor?: CaseRerunExecutor; maxReruns?: number; controlDir?: string; apiUrl?: string; webUrl?: string } = {},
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
          rerun = { caseId, ok: false, error: error instanceof Error ? error.message : String(error), failureClass: null };
        }
        attempts.push({
          ok: rerun.ok,
          failure_class: rerun.ok ? null : (rerun.failureClass ?? null),
          first_error_line: rerun.ok ? null : firstErrorLine(rerun.error),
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
    { controlDir: opts.controlDir, apiUrl: opts.apiUrl, webUrl: opts.webUrl },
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
    label?: string;
    resetPolicy?: ResetPolicy;
    resetPlan?: SpecResetDecision[];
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
  let resetPlanDir: string | null = null;
  let result: Awaited<ReturnType<typeof runnerCommand>>;
  try {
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
        ...(extraRead.length > 0 ? { extraRead } : {}),
      },
    );
  } finally {
    if (resetPlanDir) fs.rmSync(resetPlanDir, { recursive: true, force: true });
  }
  const appended = readRunsLines(resultsDir).slice(beforeCount);
  const tail = (result.stderr || result.stdout).trim().slice(-400);
  if (result.timedOut || result.status !== 0) {
    throw new Error(
      `live runner ${result.timedOut ? 'timed out' : `exited ${result.status}`} after appending ${appended.length} record(s); ` +
        `refusing a partial suite: ${tail}`,
    );
  }
  if (appended.length === 0) {
    throw new Error(`live runner produced no new records in results/runs.jsonl (exit ${result.status}): ${tail}`);
  }
  const records: RunRecord[] = [];
  for (const line of appended) {
    try { records.push(JSON.parse(line) as RunRecord); } catch { /* ignore malformed trailing records */ }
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
  opts: { executionId?: string } = {},
): SuiteExecutionResult {
  const byCase = new Map(allCases.map((c) => [c.id, c]));
  const byStmt = new Map(inventory.map((s) => [s.id, s.text]));
  const envFile = path.join(workspaceDir, 'inputs', 'environment.json');
  const environment = fs.existsSync(envFile) ? JSON.parse(fs.readFileSync(envFile, 'utf8')) : null;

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
      const absLog = path.isAbsolute(rec.logPath) ? rec.logPath : path.join(workspaceDir, rec.logPath);
      if (fs.existsSync(absLog)) {
        const lines = fs.readFileSync(absLog, 'utf8').split('\n');
        log_tail = lines.slice(-60).join('\n');
      }
    }
    let error_context: string | null = null;
    let fullContext: string | null = null;
    if (rec.contextPath) {
      const absCtx = path.isAbsolute(rec.contextPath) ? rec.contextPath : path.join(workspaceDir, rec.contextPath);
      if (fs.existsSync(absCtx)) {
        fullContext = fs.readFileSync(absCtx, 'utf8');
        error_context = fullContext.slice(0, 4000);
      }
    }
    if (rec.ariaSnapshotPath) {
      const absAria = path.isAbsolute(rec.ariaSnapshotPath) ? rec.ariaSnapshotPath : path.join(workspaceDir, rec.ariaSnapshotPath);
      if (fs.existsSync(absAria)) fullContext = fs.readFileSync(absAria, 'utf8');
    }
    if (rec.ariaSnapshot !== undefined && rec.ariaSnapshot !== null) fullContext = rec.ariaSnapshot;
    const ariaRef = fullContext !== null
      ? path.join('work', 'evidence', `${rec.caseId}.aria-snapshot.md`)
      : undefined;
    if (ariaRef) fs.writeFileSync(path.join(workspaceDir, ariaRef), fullContext!);

    // Keep packets for failures, and also for successful conditional flows
    // carrying a full snapshot so post-flow testability can cite the same
    // execution without rerunning the case.
    if (rec.ok && fullContext === null) continue;

    const packet: EvidencePacket = {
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
    };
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
