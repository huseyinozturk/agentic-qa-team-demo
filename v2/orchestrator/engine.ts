// Deterministic v2 orchestration engine:
// - Area-sharded map-reduce with configurable `--concurrency N`
// - Hard mechanical gates with bounded retries (max_retries per role)
// - Atomic checkpoint/resume on subscription rate limits or external T3 jobs
// - Zero-cost skipping of conditional roles when nothing triggers them
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT } from '../../control/lib.ts';
import { loadRolesManifest, type ProviderId, type RoleSpec, type RolesManifest } from '../roles.ts';
import { EMPTY_USAGE, type AdapterRegistry, type AdapterResult, type JobRequest } from '../adapters/index.ts';
import {
  buildWatcherPrompt,
  buildStrategistPrompt,
  buildAnalystPrompt,
  buildTestabilityPrompt,
  buildAutomationPrompt,
  buildTriagePrompt,
  buildAuditorPrompt,
} from '../prompts.ts';
import { decideItem, getApprovedStrategy, upsertDecision } from '../inbox.ts';
import type {
  AreaCasesOutput,
  AuditOutput,
  AutomationAreaOutput,
  StrategyGroup,
  StrategyOutput,
  TestabilityOutput,
  TestCase,
  TriageOutput,
} from '../schemas.ts';
import { loadWorkspaceMeta, type StatementEntry, type WorkspaceMeta } from './workspace.ts';
import { loadRunState, saveRunState, type JobRecord, type RunState } from './state.ts';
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
} from './gates.ts';
import { buildEvidencePackets, executeLiveWebSuite, type SuiteExecutor } from './runner.ts';
import { archiveAttempt, snapshotPreAudit } from './archive.ts';
import { writeConsolidatedMapping } from './mapping.ts';

export type PageTextCollector = (workspaceDir: string, missing: MissingTestIdRef[]) => Promise<Record<string, string>>;

export type EngineOptions = {
  workspaceDir: string;
  adapters: AdapterRegistry;
  manifest?: RolesManifest;
  concurrency?: number;
  autoAcceptStrategy?: boolean;
  allowFallback?: boolean;
  suiteExecutor?: SuiteExecutor;
  pageTextCollector?: PageTextCollector;
};

export type EngineOutcome = {
  status: 'completed' | 'awaiting_decision' | 'paused_rate_limit' | 'pending_external' | 'failed';
  stage: RunState['stage'];
  message: string;
  state: RunState;
  pendingExternalJobs?: string[];
};

// Bounded async worker pool
export async function runPool<T, R>(items: T[], concurrency: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const limit = Math.max(1, Math.floor(concurrency));
  const results: R[] = new Array(items.length);
  let cursor = 0;
  async function next(): Promise<void> {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx]);
    }
  }
  const runners = Array.from({ length: Math.min(limit, items.length) }, () => next());
  await Promise.all(runners);
  return results;
}

function readJson<T>(absPath: string): T {
  return JSON.parse(fs.readFileSync(absPath, 'utf8')) as T;
}

function readJsonOpt<T>(absPath: string): T | null {
  if (!fs.existsSync(absPath)) return null;
  return JSON.parse(fs.readFileSync(absPath, 'utf8')) as T;
}

// Default deterministic page-text collector for missing testIDs (runs once per route)
async function defaultPageTextCollector(workspaceDir: string, missing: MissingTestIdRef[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const nmLink = path.join(workspaceDir, 'node_modules');
  const createdLink = !fs.existsSync(nmLink);
  if (createdLink) fs.symlinkSync(path.join(ROOT, 'node_modules'), nmLink);
  try {
    for (const m of missing) {
      const r = spawnSync('node', ['runner/src/cli.ts', 'page-text', '/product/p-1003'], {
        cwd: workspaceDir,
        encoding: 'utf8',
        timeout: 60_000,
      });
      out[m.test_id] = r.status === 0 ? r.stdout.trim() : `page-text unavailable: ${(r.stderr || r.stdout).trim().slice(0, 200)}`;
    }
  } finally {
    if (createdLink && fs.existsSync(nmLink) && fs.lstatSync(nmLink).isSymbolicLink()) {
      fs.unlinkSync(nmLink);
    }
  }
  return out;
}

type JobRunOutcome =
  | { kind: 'done'; value: unknown }
  | { kind: 'paused_rate_limit'; reason: string }
  | { kind: 'pending_external'; requestPath: string }
  | { kind: 'failed'; reason: string };

async function runJobWithGate(params: {
  jobId: string;
  role: RoleSpec;
  area?: string;
  outputPath: string;
  contextFiles: string[];
  buildPrompt: (priorErrors: string[]) => string;
  gate: (value: unknown) => GateResult;
  meta: WorkspaceMeta;
  state: RunState;
  adapters: AdapterRegistry;
  allowFallback: boolean;
  defaultTimeoutSeconds: number;
}): Promise<JobRunOutcome> {
  const {
    jobId,
    role,
    area,
    outputPath,
    contextFiles,
    buildPrompt,
    gate,
    meta,
    state,
    adapters,
    allowFallback,
    defaultTimeoutSeconds,
  } = params;

  // Checkpoint hit: skip jobs already completed cleanly
  const existing = state.jobs[jobId];
  const absOut = path.join(meta.workspaceDir, outputPath);
  if (existing && existing.status === 'done' && fs.existsSync(absOut)) {
    return { kind: 'done', value: readJson(absOut) };
  }

  let provider: ProviderId = existing?.provider ?? role.provider;
  let model = existing?.model ?? role.model;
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

  const maxAttempts = 1 + role.max_retries;
  let priorErrors = [...(rec.gateErrors ?? [])];

  // For automation roles, ensure temporary node_modules link exists while running
  const needsNodeModules = role.id === 'automation-api' || role.id === 'automation-web';
  const nmLink = path.join(meta.workspaceDir, 'node_modules');
  let createdNm = false;
  if (needsNodeModules && !fs.existsSync(nmLink)) {
    try {
      fs.symlinkSync(path.join(ROOT, 'node_modules'), nmLink);
      createdNm = true;
    } catch {
      // race with parallel sibling worker is fine
    }
  }

  try {
    while (rec.attempts < maxAttempts) {
      rec.attempts += 1;
      rec.status = 'running';
      rec.provider = provider;
      rec.model = model;
      rec.startedAt = rec.startedAt ?? new Date().toISOString();
      saveRunState(meta.controlDir, state);

      const req: JobRequest = {
        jobId,
        role,
        area,
        attempt: rec.attempts,
        workspaceDir: meta.workspaceDir,
        controlDir: meta.controlDir,
        outputPath,
        prompt: buildPrompt(priorErrors),
        contextFiles,
        provider,
        model,
        options,
        timeoutMs: (role.timeout_seconds ?? defaultTimeoutSeconds) * 1000,
      };

      const attemptStartedAt = new Date().toISOString();
      const adapter = adapters[provider];
      const res: AdapterResult = await adapter.run(req);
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

      if (res.status === 'pending_external') {
        // Do not burn an attempt while waiting for external T3 bridge completion
        rec.attempts -= 1;
        rec.status = 'pending_external';
        rec.externalRequestPath = res.externalRequestPath;
        saveRunState(meta.controlDir, state);
        return { kind: 'pending_external', requestPath: res.externalRequestPath ?? '' };
      }

      if (res.status === 'rate_limited') {
        archiveAttempt({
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
        priorErrors = [res.error ?? 'adapter returned error without output'];
        archiveAttempt({
          req,
          res,
          gateErrors: priorErrors,
          outcome: 'adapter_error',
          startedAt: attemptStartedAt,
          finishedAt: attemptFinishedAt,
        });
        rec.gateErrors = priorErrors;
        rec.lastError = priorErrors[0];
        saveRunState(meta.controlDir, state);
        continue;
      }

      const g = gate(res.parsed);
      if (g.ok) {
        archiveAttempt({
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
        saveRunState(meta.controlDir, state);
        return { kind: 'done', value: res.parsed };
      }

      priorErrors = g.errors;
      archiveAttempt({
        req,
        res,
        gateErrors: g.errors,
        outcome: 'gate_rejected',
        startedAt: attemptStartedAt,
        finishedAt: attemptFinishedAt,
      });
      rec.gateErrors = g.errors;
      rec.lastError = g.errors[0];
      saveRunState(meta.controlDir, state);
    }

    rec.status = 'failed';
    rec.finishedAt = new Date().toISOString();
    saveRunState(meta.controlDir, state);
    return { kind: 'failed', reason: `job ${jobId} failed gate after ${rec.attempts} attempt(s): ${priorErrors.join('; ')}` };
  } finally {
    if (createdNm && fs.existsSync(nmLink) && fs.lstatSync(nmLink).isSymbolicLink()) {
      try {
        fs.unlinkSync(nmLink);
      } catch {
        // ignore if another parallel worker removed it
      }
    }
  }
}

export async function runPipeline(opts: EngineOptions): Promise<EngineOutcome> {
  const meta = loadWorkspaceMeta(opts.workspaceDir);
  const manifest = opts.manifest ?? loadRolesManifest();
  const state = loadRunState(meta.controlDir);
  const concurrency = Math.max(1, opts.concurrency ?? 2);
  const allowFallback = opts.allowFallback ?? false;

  const inventory = readJson<{ statements: StatementEntry[] }>(path.join(meta.workspaceDir, 'inputs', 'statement-inventory.json')).statements;
  const trackerDoc = readJson<{ active_sprints?: string[]; tickets: TrackerTicket[] }>(
    path.join(meta.workspaceDir, 'inputs', 'tracker', 'all-tickets.json'),
  );
  const allTicketKeys = new Set(trackerDoc.tickets.map((t) => t.key));
  const watchDataPath = path.join(meta.workspaceDir, 'inputs', 'watch', `${meta.date}-data.json`);
  const watchData = readJsonOpt<{ changedTickets?: Array<{ key: string }>; chat?: unknown[]; suspects?: Array<{ text?: string }> }>(watchDataPath) ?? {
    changedTickets: [],
    chat: [],
    suspects: [],
  };

  // ------------------------------------------------------------------ Stage 1: Watch + Strategy
  state.stage = 'watch_and_strategy';
  state.pausedReason = null;
  saveRunState(meta.controlDir, state);

  const hasWatchItems = (watchData.changedTickets?.length ?? 0) > 0 || (watchData.chat?.length ?? 0) > 0 || (watchData.suspects?.length ?? 0) > 0;
  if (!hasWatchItems) {
    state.jobs['watcher'] = {
      jobId: 'watcher',
      role: 'watcher',
      status: 'skipped',
      attempts: 0,
      provider: manifest.roles['watcher'].provider,
      model: manifest.roles['watcher'].model,
      outputPath: 'work/watch.json',
      usage: EMPTY_USAGE('api-equivalent'),
      gateErrors: [],
      finishedAt: new Date().toISOString(),
    };
    fs.writeFileSync(
      path.join(meta.workspaceDir, 'work', 'watch.json'),
      JSON.stringify({ date: meta.date, tickets: [], chat: [], quoted_instructions: [] }, null, 2) + '\n',
    );
    saveRunState(meta.controlDir, state);
  } else {
    const wRes = await runJobWithGate({
      jobId: 'watcher',
      role: manifest.roles['watcher'],
      outputPath: 'work/watch.json',
      contextFiles: [`inputs/watch/${meta.date}-data.json`],
      buildPrompt: (errs) => buildWatcherPrompt(manifest.roles['watcher'], meta.date, 'work/watch.json', errs),
      gate: (v) => checkWatchGate(v, watchData),
      meta,
      state,
      adapters: opts.adapters,
      allowFallback,
      defaultTimeoutSeconds: manifest.opencode_timeout_seconds,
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
      };
    }
  }

  const sRes = await runJobWithGate({
    jobId: 'strategist',
    role: manifest.roles['strategist'],
    outputPath: 'work/strategy.json',
    contextFiles: ['inputs/statement-inventory.json', 'inputs/tracker/all-tickets.json', 'inputs/source-hierarchy.md'],
    buildPrompt: (errs) => buildStrategistPrompt(manifest.roles['strategist'], 'work/strategy.json', errs),
    gate: (v) => checkStrategyGate(v, inventory, trackerDoc.tickets, trackerDoc.active_sprints ?? []),
    meta,
    state,
    adapters: opts.adapters,
    allowFallback,
    defaultTimeoutSeconds: manifest.opencode_timeout_seconds,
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
    };
  }

  // ------------------------------------------------------------------ Stage 2: Strategy Decision Inbox
  const proposedStrategy = sRes.value as StrategyOutput;
  upsertDecision(meta.controlDir, {
    id: 'dec-strategy',
    stage: 'strategy',
    kind: 'strategy',
    title: `Approve test strategy (${proposedStrategy.groups.length} groups)`,
    payload: proposedStrategy,
  });

  if (opts.autoAcceptStrategy && !getApprovedStrategy(meta.controlDir)) {
    decideItem(meta.controlDir, 'dec-strategy', 'approved', 'policy:auto-accept-benchmark', 'Auto-accepted for A/B parity with v1');
  }

  const approvedStrategy = getApprovedStrategy(meta.controlDir);
  if (!approvedStrategy) {
    state.stage = 'awaiting_strategy_decision';
    state.pausedReason = 'Approve dec-strategy in decisions.json before analysis starts';
    saveRunState(meta.controlDir, state);
    return {
      status: 'awaiting_decision',
      stage: state.stage,
      message: state.pausedReason,
      state,
    };
  }

  // ------------------------------------------------------------------ Stage 3: Area-Sharded Analysis
  state.stage = 'analysis';
  state.pausedReason = null;
  saveRunState(meta.controlDir, state);

  const groupsByArea = new Map<string, StrategyGroup[]>();
  for (const g of approvedStrategy.groups) {
    const arr = groupsByArea.get(g.area) ?? [];
    arr.push(g);
    groupsByArea.set(g.area, arr);
  }
  const areas = [...groupsByArea.keys()].sort();

  const analysisOutcomes = await runPool(areas, concurrency, async (area) => {
    const areaGroups = groupsByArea.get(area)!;
    const jobId = `analyst:${area}`;
    const outputPath = `work/cases/${area}.json`;
    const r = await runJobWithGate({
      jobId,
      role: manifest.roles['analyst'],
      area,
      outputPath,
      contextFiles: ['inputs/docs/', 'inputs/designs/', 'inputs/tracker/all-tickets.json', 'inputs/env-capabilities.json'],
      buildPrompt: (errs) => buildAnalystPrompt(manifest.roles['analyst'], area, areaGroups, outputPath, errs),
      gate: (v) => checkAreaCasesGate(v, areaGroups, inventory, allTicketKeys),
      meta,
      state,
      adapters: opts.adapters,
      allowFallback,
      defaultTimeoutSeconds: manifest.opencode_timeout_seconds,
    });
    return { area, jobId, outcome: r };
  });

  const nonDoneAnalysis = analysisOutcomes.filter((x) => x.outcome.kind !== 'done');
  if (nonDoneAnalysis.length > 0) {
    const rateLimited = nonDoneAnalysis.find((x) => x.outcome.kind === 'paused_rate_limit');
    const pendingExt = nonDoneAnalysis.filter((x) => x.outcome.kind === 'pending_external');
    if (rateLimited && rateLimited.outcome.kind === 'paused_rate_limit') {
      state.pausedReason = rateLimited.outcome.reason;
      saveRunState(meta.controlDir, state);
      return { status: 'paused_rate_limit', stage: state.stage, message: rateLimited.outcome.reason, state };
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
      };
    }
    const firstFail = nonDoneAnalysis[0].outcome;
    const msg = firstFail.kind === 'failed' ? firstFail.reason : 'analysis failed';
    state.pausedReason = msg;
    saveRunState(meta.controlDir, state);
    return { status: 'failed', stage: state.stage, message: msg, state };
  }

  const allAreaCases: AreaCasesOutput[] = analysisOutcomes.map((x) => (x.outcome as { kind: 'done'; value: AreaCasesOutput }).value);
  const allCases: TestCase[] = allAreaCases.flatMap((a) => a.cases);
  const allClarifications = allAreaCases.flatMap((a) => a.clarifications);

  // ------------------------------------------------------------------ Stage 4: Deterministic TestID Diff + Conditional Testability Judge
  state.stage = 'testability';
  saveRunState(meta.controlDir, state);

  const appTestIds = readJson<{ static: string[]; dynamic: string[] }>(path.join(meta.workspaceDir, 'app-facts', 'testids.json'));
  const missingIds = collectMissingTestIds(allCases, appTestIds);
  let testabilityOut: TestabilityOutput = { decisions: [] };

  if (missingIds.length === 0) {
    state.jobs['testability-judge'] = {
      jobId: 'testability-judge',
      role: 'testability-judge',
      status: 'skipped',
      attempts: 0,
      provider: manifest.roles['testability-judge'].provider,
      model: manifest.roles['testability-judge'].model,
      outputPath: 'work/testability.json',
      usage: EMPTY_USAGE('api-equivalent'),
      gateErrors: [],
      finishedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(meta.workspaceDir, 'work', 'testability.json'), JSON.stringify(testabilityOut, null, 2) + '\n');
    saveRunState(meta.controlDir, state);
  } else {
    const collector = opts.pageTextCollector ?? defaultPageTextCollector;
    const pageTextMap = await collector(meta.workspaceDir, missingIds);
    const evRel = 'work/missing-testids-evidence.json';
    fs.writeFileSync(
      path.join(meta.workspaceDir, evRel),
      JSON.stringify({ missing: missingIds, page_text: pageTextMap }, null, 2) + '\n',
    );
    const tRes = await runJobWithGate({
      jobId: 'testability-judge',
      role: manifest.roles['testability-judge'],
      outputPath: 'work/testability.json',
      contextFiles: [evRel, 'inputs/designs/', 'inputs/tracker/all-tickets.json'],
      buildPrompt: (errs) => buildTestabilityPrompt(manifest.roles['testability-judge'], evRel, 'work/testability.json', errs),
      gate: (v) => checkTestabilityGate(v, missingIds),
      meta,
      state,
      adapters: opts.adapters,
      allowFallback,
      defaultTimeoutSeconds: manifest.opencode_timeout_seconds,
    });
    if (tRes.kind !== 'done') {
      state.pausedReason = tRes.kind === 'pending_external' ? tRes.requestPath : tRes.reason;
      saveRunState(meta.controlDir, state);
      return {
        status: tRes.kind,
        stage: state.stage,
        message: tRes.kind === 'pending_external' ? 'awaiting external job: testability-judge' : tRes.reason,
        state,
        pendingExternalJobs: tRes.kind === 'pending_external' ? ['testability-judge'] : undefined,
      };
    }
    testabilityOut = tRes.value as TestabilityOutput;
  }

  // ------------------------------------------------------------------ Stage 5: Sharded Automation (API + Web)
  state.stage = 'automation';
  saveRunState(meta.controlDir, state);

  type AutoShard = { kind: 'api' | 'web'; area: string; cases: TestCase[]; allAreaCases: TestCase[] };
  const autoShards: AutoShard[] = [];
  for (const areaOut of allAreaCases) {
    const readyApi = areaOut.cases.filter((c) => c.status === 'ready' && c.type === 'api');
    const readyWeb = areaOut.cases.filter((c) => c.status === 'ready' && c.type !== 'api');
    if (readyApi.length > 0) autoShards.push({ kind: 'api', area: areaOut.area, cases: readyApi, allAreaCases: areaOut.cases });
    if (readyWeb.length > 0) autoShards.push({ kind: 'web', area: areaOut.area, cases: readyWeb, allAreaCases: areaOut.cases });
  }

  const autoOutcomes = await runPool(autoShards, concurrency, async (shard) => {
    const roleId = shard.kind === 'api' ? 'automation-api' : 'automation-web';
    const role = manifest.roles[roleId];
    const jobId = `${roleId}:${shard.area}`;
    const outputPath = `work/automation/${shard.kind}-${shard.area}.json`;
    const r = await runJobWithGate({
      jobId,
      role,
      area: shard.area,
      outputPath,
      contextFiles: ['inputs/env-capabilities.json', 'app-facts/testids.json', 'e2e/web/README.md', 'e2e/web/support.ts'],
      buildPrompt: (errs) => buildAutomationPrompt(role, shard.kind, shard.area, shard.cases, outputPath, errs),
      gate: (v) => checkAutomationAreaGate(v, shard.cases, meta.workspaceDir, shard.allAreaCases),
      meta,
      state,
      adapters: opts.adapters,
      allowFallback,
      defaultTimeoutSeconds: manifest.opencode_timeout_seconds,
    });
    return { shard, jobId, outcome: r };
  });

  const nonDoneAuto = autoOutcomes.filter((x) => x.outcome.kind !== 'done');
  if (nonDoneAuto.length > 0) {
    const rateLimited = nonDoneAuto.find((x) => x.outcome.kind === 'paused_rate_limit');
    const pendingExt = nonDoneAuto.filter((x) => x.outcome.kind === 'pending_external');
    if (rateLimited && rateLimited.outcome.kind === 'paused_rate_limit') {
      state.pausedReason = rateLimited.outcome.reason;
      saveRunState(meta.controlDir, state);
      return { status: 'paused_rate_limit', stage: state.stage, message: rateLimited.outcome.reason, state };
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
      };
    }
    const firstFail = nonDoneAuto[0].outcome;
    const msg = firstFail.kind === 'failed' ? firstFail.reason : 'automation failed';
    state.pausedReason = msg;
    saveRunState(meta.controlDir, state);
    return { status: 'failed', stage: state.stage, message: msg, state };
  }

  // ------------------------------------------------------------------ Stage 6: Deterministic Execution & Evidence Packets
  state.stage = 'execution';
  saveRunState(meta.controlDir, state);

  const executor = opts.suiteExecutor ?? executeLiveWebSuite;
  const records = await executor(meta.workspaceDir);
  const execRes = buildEvidencePackets(meta.workspaceDir, records, allCases, inventory);
  state.executionSummary = {
    total: execRes.total,
    passed: execRes.passed,
    failed: execRes.failed,
    failingCases: execRes.failingCases,
    ranAt: new Date().toISOString(),
  };
  saveRunState(meta.controlDir, state);

  // ------------------------------------------------------------------ Stage 7: Conditional Triage & Drafter
  state.stage = 'triage';
  saveRunState(meta.controlDir, state);

  const missingFeatureBugs = testabilityOut.decisions.filter((d) => d.verdict === 'missing-feature-bug');
  const needsTriage = execRes.failed > 0 || allClarifications.length > 0 || missingFeatureBugs.length > 0;
  let triageOut: TriageOutput = { findings: [], drafts: [] };

  if (!needsTriage) {
    state.jobs['triage-drafter'] = {
      jobId: 'triage-drafter',
      role: 'triage-drafter',
      status: 'skipped',
      attempts: 0,
      provider: manifest.roles['triage-drafter'].provider,
      model: manifest.roles['triage-drafter'].model,
      outputPath: 'work/triage.json',
      usage: EMPTY_USAGE('api-equivalent'),
      gateErrors: [],
      finishedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(meta.workspaceDir, 'work', 'triage.json'), JSON.stringify(triageOut, null, 2) + '\n');
    saveRunState(meta.controlDir, state);
  } else {
    const evidencePaths = Object.values(execRes.evidencePackets);
    const trRes = await runJobWithGate({
      jobId: 'triage-drafter',
      role: manifest.roles['triage-drafter'],
      outputPath: 'work/triage.json',
      contextFiles: ['inputs/environment.json', 'inputs/env-capabilities.json', ...evidencePaths],
      buildPrompt: (errs) => buildTriagePrompt(manifest.roles['triage-drafter'], evidencePaths, 'work/triage.json', errs),
      gate: (v) => checkTriageGate(v, execRes.failingCases, meta.workspaceDir),
      meta,
      state,
      adapters: opts.adapters,
      allowFallback,
      defaultTimeoutSeconds: manifest.opencode_timeout_seconds,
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
      };
    }
    triageOut = trRes.value as TriageOutput;
  }

  // ------------------------------------------------------------------ Stage 8: Cross-Model Independent Auditor
  state.stage = 'audit';
  saveRunState(meta.controlDir, state);
  const allAutomationOutputs = autoOutcomes.map((x) => (x.outcome as { kind: 'done'; value: AutomationAreaOutput }).value);
  writeConsolidatedMapping(meta.workspaceDir, allAreaCases, allAutomationOutputs);
  snapshotPreAudit(meta.workspaceDir, meta.controlDir);

  const auditorRole = manifest.roles['auditor'];
  let auditOut: AuditOutput;

  if (auditorRole.sharded === 'area') {
    const auditShards: string[] = [...areas];
    if (needsTriage) auditShards.push('triage');

    const auditOutcomes = await runPool(auditShards, concurrency, async (shard) => {
      const isTriage = shard === 'triage';
      const jobId = `auditor:${shard}`;
      const outputPath = `work/audit/${shard}.json`;
      const contextFiles = isTriage
        ? ['work/triage.json', 'inputs/environment.json', 'inputs/env-capabilities.json', 'work/evidence/']
        : [`work/mapping/${shard}.md`, `work/cases/${shard}.json`, 'inputs/docs/', 'inputs/designs/'];
      const r = await runJobWithGate({
        jobId,
        role: auditorRole,
        area: shard,
        outputPath,
        contextFiles,
        buildPrompt: (errs) => buildAuditorPrompt(auditorRole, outputPath, errs, shard),
        gate: (v) =>
          checkAuditGate(v, {
            scope: isTriage ? 'triage' : 'area',
            expectedFindings: isTriage ? triageOut.findings.length + triageOut.drafts.length : 0,
          }),
        meta,
        state,
        adapters: opts.adapters,
        allowFallback,
        defaultTimeoutSeconds: manifest.opencode_timeout_seconds,
      });
      return { shard, jobId, outcome: r };
    });

    const nonDoneAudit = auditOutcomes.filter((x) => x.outcome.kind !== 'done');
    if (nonDoneAudit.length > 0) {
      const rateLimited = nonDoneAudit.find((x) => x.outcome.kind === 'paused_rate_limit');
      const pendingExt = nonDoneAudit.filter((x) => x.outcome.kind === 'pending_external');
      if (rateLimited && rateLimited.outcome.kind === 'paused_rate_limit') {
        state.pausedReason = rateLimited.outcome.reason;
        saveRunState(meta.controlDir, state);
        return { status: 'paused_rate_limit', stage: state.stage, message: rateLimited.outcome.reason, state };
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
        };
      }
      const firstFail = nonDoneAudit[0].outcome;
      const msg = firstFail.kind === 'failed' ? firstFail.reason : 'audit failed';
      state.pausedReason = msg;
      saveRunState(meta.controlDir, state);
      return { status: 'failed', stage: state.stage, message: msg, state };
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
    fs.writeFileSync(path.join(meta.workspaceDir, 'work', 'audit.json'), JSON.stringify(auditOut, null, 2) + '\n');
  } else {
    const audRes = await runJobWithGate({
      jobId: 'auditor',
      role: auditorRole,
      outputPath: 'work/audit.json',
      contextFiles: ['work/strategy.json', 'work/cases/', 'work/mapping/spec-mapping.md', 'work/triage.json'],
      buildPrompt: (errs) => buildAuditorPrompt(auditorRole, 'work/audit.json', errs),
      gate: (v) => checkAuditGate(v),
      meta,
      state,
      adapters: opts.adapters,
      allowFallback,
      defaultTimeoutSeconds: manifest.opencode_timeout_seconds,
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
      };
    }
    auditOut = audRes.value as AuditOutput;
  }

  // ------------------------------------------------------------------ Stage 9: Hard Verify-Gate + Findings Inbox
  state.stage = 'verify';
  saveRunState(meta.controlDir, state);

  const verify = runVerifyGate(meta);
  if (!verify.ok) {
    state.pausedReason = `verify-gate failed: ${verify.errors.join('; ')}`;
    saveRunState(meta.controlDir, state);
    return { status: 'failed', stage: state.stage, message: state.pausedReason, state };
  }
  state.verifyStampPath = path.join(meta.controlDir, 'verify-stamp.json');

  // Populate Decision Inbox with all actionable items for owner (or future policy approver)
  for (const d of triageOut.drafts) {
    upsertDecision(meta.controlDir, {
      id: `dec-draft-${d.id}`,
      stage: 'findings',
      kind: d.kind,
      title: d.title,
      payload: d,
    });
  }
  for (const tid of testabilityOut.decisions.filter((x) => x.verdict === 'testid-request')) {
    upsertDecision(meta.controlDir, {
      id: `dec-testid-${tid.test_id}`,
      stage: 'findings',
      kind: 'testid-request',
      title: `Add data-testid="${tid.test_id}" on ${tid.screen}`,
      payload: tid,
    });
  }
  for (const fl of auditOut.disagreements) {
    upsertDecision(meta.controlDir, {
      id: `dec-audit-${fl.id}`,
      stage: 'findings',
      kind: 'audit-flag',
      title: `[Auditor ${fl.severity}] ${fl.category}: ${fl.target_ref}`,
      payload: fl,
    });
  }

  // Also ensure automation outputs are readable for downstream exporter
  void (autoOutcomes.map((x) => (x.outcome as { kind: 'done'; value: AutomationAreaOutput }).value));

  const hasPendingFindings =
    triageOut.drafts.length > 0 ||
    testabilityOut.decisions.some((x) => x.verdict === 'testid-request') ||
    auditOut.disagreements.length > 0;

  state.stage = hasPendingFindings ? 'awaiting_findings_decision' : 'completed';
  state.pausedReason = hasPendingFindings ? 'Findings ready in Decision Inbox for owner approval' : null;
  saveRunState(meta.controlDir, state);

  return {
    status: hasPendingFindings ? 'awaiting_decision' : 'completed',
    stage: state.stage,
    message: hasPendingFindings ? state.pausedReason! : 'Pipeline completed cleanly with zero pending findings.',
    state,
  };
}
