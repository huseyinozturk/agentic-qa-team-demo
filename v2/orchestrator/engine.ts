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
  validateRolesManifest,
  type BudgetOverride,
  type EffectiveBudget,
  type ProviderId,
  type RoleSpec,
  type RolesManifest,
  resolveRoleReads,
  resolveShardReadScope,
} from '../roles.ts';
import { EMPTY_USAGE, type AdapterRegistry, type AdapterResult, type JobRequest } from '../adapters/index.ts';
import {
  buildWatcherPrompt,
  buildStrategistPrompt,
  buildAnalystPrompt,
  buildTestabilityPrompt,
  buildAutomationPrompt,
  buildTriagePrompt,
  buildAuditorPrompt,
  buildRepairProposalPrompt,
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
import { validateRepairProposalsOutput } from '../schemas.ts';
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
import {
  buildRepairPackets,
  evaluateRepairProposal,
  findCaseSpec,
  ROUTE_FINDING,
  type KillGuardRunner,
  type RepairTrialRunner,
} from './repair.ts';
import {
  buildEvidencePackets,
  executeLiveWebSuite,
  rerunFailingCases,
  type CaseRerunExecutor,
  type EvidencePacket,
  type RerunAttempt,
  type RunRecord,
  type SuiteExecutionResult,
  type SuiteExecutor,
} from './runner.ts';
import { archiveAttempt, snapshotPreAudit } from './archive.ts';
import { readOptionalRegularFileBytes } from './safe-fs.ts';
import { collectCaseItems, hasStepBeforeTestId, writeConsolidatedMapping } from './mapping.ts';
import { buildWatchPacketViaMcp, writeWatchPacket } from './watch-mcp.ts';
import { runnerCommand, acquireNodeModules, releaseNodeModules } from '../broker/tools.ts';
import { controlDirFor } from './workspace.ts';
import { writePrdAnalysis } from '../prd-analysis.ts';
import { writeRunReport } from '../report.ts';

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
  budgetOverride?: BudgetOverride;
  concurrency?: number;
  autoAcceptStrategy?: boolean;
  allowFallback?: boolean;
  suiteExecutor?: SuiteExecutor;
  caseRerunExecutor?: CaseRerunExecutor;
  maxReruns?: number;
  pageTextCollector?: PageTextCollector;
  requireSchemaV2?: boolean;
  /** Trial run of a patched spec copy (D3 step 5); default: an isolated broker run of the case. */
  repairTrialRunner?: RepairTrialRunner;
  /** Kill-guard for a patched copy (D3 check 4); default: the Day 8 kill matrix for that case and bug. */
  repairKillGuard?: KillGuardRunner;
  /** Hard cap on one repair packet's UTF-8 size; default `DEFAULT_REPAIR_PACKET_MAX_BYTES`. */
  maxRepairPacketBytes?: number;
  /**
   * The scenario's live bug flags, hashed into the Stage 6 checkpoint. Default:
   * the backend's /flags for live runs; nothing when a suiteExecutor is injected.
   */
  flagsProvider?: () => unknown | Promise<unknown>;
  /** Explicit application build identifier (e.g. from CLI `--app-build` or `QA_APP_BUILD`). */
  appBuild?: string;
  /** Programmatic application build inputs (deployment/version probes), hashed into the Stage 6 checkpoint. */
  appBuildProvider?: () => unknown | Promise<unknown>;
};

export type EngineOutcome = {
  status: 'completed' | 'awaiting_decision' | 'paused_rate_limit' | 'paused_budget' | 'pending_external' | 'failed';
  stage: RunState['stage'];
  message: string;
  state: RunState;
  pendingExternalJobs?: string[];
};

// Bounded async worker pool
export async function runPool<T, R>(items: T[], concurrency: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const limit = Math.max(1, Math.floor(concurrency));
  const results: R[] = new Array(items.length);
  const settled = new Set<number>();
  let cursor = 0;
  let stopped = false;
  async function next(): Promise<void> {
    while (true) {
      if (stopped) return;
      const idx = cursor++;
      if (idx >= items.length) return;
      const result = await worker(items[idx]);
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
  return results.filter((_result, index) => settled.has(index));
}

function readJson<T>(absPath: string): T {
  return JSON.parse(fs.readFileSync(absPath, 'utf8')) as T;
}

function readJsonOpt<T>(absPath: string): T | null {
  if (!fs.existsSync(absPath)) return null;
  return JSON.parse(fs.readFileSync(absPath, 'utf8')) as T;
}

function declaredContextFiles(
  workspaceDir: string,
  role: RoleSpec,
  ctx: { area?: string; date?: string; scope?: 'area' | 'triage' } = {},
): string[] {
  const reads = resolveRoleReads(role, ctx);
  if (role.id !== 'auditor' || !ctx.area || ctx.area === 'triage') return reads;
  const mapped = resolveShardReadScope(workspaceDir, role, ctx).mappedSpecs;
  return reads.flatMap((read) => (read === 'e2e/web/<specs-from-area-mapping>' ? mapped : [read]));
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

function globalBudgetReason(state: RunState, manifest: RolesManifest, effectiveBudget: EffectiveBudget): string | null {
  // Every job's usage counts, a skipped one's too: a conditional job skipped
  // in this execution may have run (and spent) in an earlier one.
  const apiCappedUsd = Object.values(state.jobs)
    .filter((job) => manifest.roles[job.role]?.billing === 'api-capped')
    .reduce((total, job) => total + job.usage.costUsd, 0);
  if (apiCappedUsd >= effectiveBudget.run_usd_cap) {
    return `run USD cap reached: $${apiCappedUsd.toFixed(4)} >= $${effectiveBudget.run_usd_cap}`;
  }

  for (const [roleId, roleSpec] of Object.entries(manifest.roles)) {
    if (roleSpec.billing !== 'api-capped') continue;
    const roleUsdCap = effectiveBudget.role_usd_caps[roleId];
    if (roleUsdCap === undefined) continue;
    const roleUsd = Object.values(state.jobs)
      .filter((job) => job.role === roleId)
      .reduce((total, job) => total + job.usage.costUsd, 0);
    if (roleUsd >= roleUsdCap) {
      return `role ${roleId} USD cap reached: $${roleUsd.toFixed(4)} >= $${roleUsdCap}`;
    }
  }

  for (const [roleId] of Object.entries(manifest.roles)) {
    const roleTokens = Object.values(state.jobs)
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
    const roleUsd = Object.values(state.jobs)
      .filter((job) => job.role === role.id)
      .reduce((total, job) => total + job.usage.costUsd, 0);
    if (roleUsd >= roleUsdCap) {
      return `role ${role.id} USD cap reached: $${roleUsd.toFixed(4)} >= $${roleUsdCap}`;
    }
  }

  const roleTokens = Object.values(state.jobs)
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
function inputHash(workspaceDir: string, contextFiles: string[], prompt: string): string {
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
  return crypto.createHash('sha256').update(JSON.stringify({ files, prompt: crypto.createHash('sha256').update(prompt).digest('hex') })).digest('hex');
}

/** Every spec and local helper under e2e/web/: what a suite run executes. */
export function hashSpecInputs(workspaceDir: string): string {
  const dir = path.join(workspaceDir, 'e2e', 'web');
  const entries: Array<{ name: string; sha: string }> = [];
  const walk = (current: string): void => {
    if (!fs.existsSync(current)) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === 'node_modules' || entry.name === '.mock-state') continue;
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile() && /\.(?:[cm]?[jt]s|[jt]sx|json)$/.test(entry.name)) {
        entries.push({ name: path.relative(dir, abs).replaceAll(path.sep, '/'), sha: crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex') });
      }
    }
  };
  walk(dir);
  return crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex');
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
  job: { jobId: string; role: string; provider: ProviderId; model: string; outputPath: string; area?: string },
): void {
  const existing = state.jobs[job.jobId];
  state.jobs[job.jobId] = {
    jobId: job.jobId,
    role: job.role,
    ...(job.area ? { area: job.area } : {}),
    status: 'skipped',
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
    gateWarnings: [],
  };
}

async function runJobWithGate(params: {
  jobId: string;
  role: RoleSpec;
  area?: string;
  outputPath: string;
  contextFiles: string[];
  buildPrompt: (priorErrors: string[]) => string;
  gate: (value: unknown, res?: AdapterResult) => GateResult;
  meta: WorkspaceMeta;
  state: RunState;
  adapters: AdapterRegistry;
  allowFallback: boolean;
  defaultTimeoutSeconds: number;
  manifest: RolesManifest;
  effectiveBudget: EffectiveBudget;
  executionId?: string;
  /** Deterministic gate inputs pinned for the role's `validate_output` broker tool. */
  gateContext?: Record<string, unknown>;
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
    manifest,
    effectiveBudget,
    executionId,
    gateContext,
  } = params;

  // Checkpoint hit: skip a job completed cleanly for these exact inputs (and,
  // for execution-dependent jobs, for this execution). The hash uses the
  // retry-free prompt so a job that passed on a retry is still reusable.
  const existing = state.jobs[jobId];
  const absOut = path.join(meta.workspaceDir, outputPath);
  const currentInputHash = inputHash(meta.workspaceDir, contextFiles, buildPrompt([]));
  if (
    existing &&
    existing.status === 'done' &&
    fs.existsSync(absOut) &&
    existing.inputHash === currentInputHash &&
    (executionId === undefined || existing.executionId === executionId)
  ) {
    return { kind: 'done', value: readJson(absOut), reused: true };
  }
  // Reopen a finished or skipped job (or a failed one whose inputs or execution
  // changed) with a fresh attempt budget; usage stays accumulated for the budget caps.
  const inputChanged = existing !== undefined && existing.inputHash !== currentInputHash;
  const executionChanged = existing !== undefined && executionId !== undefined && existing.executionId !== executionId;
  if (existing && (existing.status === 'done' || existing.status === 'skipped' || (existing.status === 'failed' && (inputChanged || executionChanged)))) {
    // D6 counts a finished job that reopens because its inputs or its
    // execution changed. A job skipped from the start never finished; one that
    // ran and was later skipped keeps its input hash and counts. A failed job
    // never finished, and a finished one rerun only because its output file
    // is gone saw no new input: neither is a reopen.
    const finished = existing.status === 'done' || (existing.status === 'skipped' && existing.inputHash !== undefined);
    if (finished && (inputChanged || executionChanged)) {
      existing.reopenCount = (existing.reopenCount ?? 0) + 1;
      existing.lastReopenReason = inputChanged ? 'input-hash' : 'execution-id';
    }
    existing.status = 'pending';
    // The report counts retries across reopens: keep this cycle's before the reset.
    existing.priorRetries = (existing.priorRetries ?? 0) + Math.max(0, existing.attempts - 1);
    existing.attempts = 0;
    existing.gateErrors = [];
    existing.gateWarnings = [];
    existing.lastError = undefined;
    existing.startedAt = undefined;
    existing.finishedAt = undefined;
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
  rec.inputHash = currentInputHash;
  if (executionId) rec.executionId = executionId;

  const maxAttempts = 1 + role.max_retries;
  let priorErrors = [...(rec.gateErrors ?? [])];

  // For automation roles, ensure temporary node_modules link exists while running
  const needsNodeModules = role.id === 'automation-api' || role.id === 'automation-web';
  const nodeModulesLease = needsNodeModules ? acquireNodeModules(meta.workspaceDir) : null;

  try {
    while (rec.attempts < maxAttempts) {
      const beforeAttemptReason = budgetReason(state, manifest, effectiveBudget, role, jobId);
      if (beforeAttemptReason) {
        rec.status = 'paused_budget';
        rec.lastError = beforeAttemptReason;
        state.pausedReason = beforeAttemptReason;
        saveRunState(meta.controlDir, state);
        return { kind: 'paused_budget', reason: beforeAttemptReason };
      }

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
        date: meta.date,
        attempt: rec.attempts,
        workspaceDir: meta.workspaceDir,
        controlDir: meta.controlDir,
        outputPath,
        prompt: buildPrompt(priorErrors),
        contextFiles,
        ...(gateContext === undefined ? {} : { gateContext }),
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

      const afterUsageReason = budgetReason(state, manifest, effectiveBudget, role, jobId);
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
        archiveAttempt({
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
        if (afterUsageReason) {
          rec.attempts -= 1; // preserve retry budget for a resume after raising the cap
          rec.status = 'paused_budget';
          state.pausedReason = afterUsageReason;
          saveRunState(meta.controlDir, state);
          return { kind: 'paused_budget', reason: afterUsageReason };
        }
        saveRunState(meta.controlDir, state);
        continue;
      }

      const g = gate(res.parsed, res);
      // Only the latest attempt's warnings describe the output the job keeps.
      rec.gateWarnings = g.warnings ? [...g.warnings] : [];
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
  const meta = loadWorkspaceMeta(opts.workspaceDir);
  const manifestCandidate = opts.manifest ?? loadRolesManifest();
  const manifestResult = validateRolesManifest(manifestCandidate);
  if (!manifestResult.ok || !manifestResult.manifest) {
    throw new Error(`invalid roles manifest:\n- ${manifestResult.errors.join('\n- ')}`);
  }
  const manifest = manifestResult.manifest;
  // Fail fast, before any model turn: a bad build identifier or a broken
  // inputs/app-build.json would otherwise surface only at Stage 6. Stage 6
  // hashes the file again (with the provider's live value) when it runs.
  if (opts.appBuildProvider !== undefined && typeof opts.appBuildProvider !== 'function') {
    throw new Error('appBuildProvider must be a function');
  }
  const normalizedAppBuild = validateAppBuild(opts.appBuild);
  hashAppBuildInputs(meta.workspaceDir, normalizedAppBuild);
  const effectiveBudget = resolveEffectiveBudget(manifest, meta.controlDir, opts.budgetOverride);
  const state = loadRunState(meta.controlDir);
  state.effectiveBudget = effectiveBudget;
  const startupBudgetReason = globalBudgetReason(state, manifest, effectiveBudget);
  if (startupBudgetReason) {
    state.pausedReason = startupBudgetReason;
    saveRunState(meta.controlDir, state);
    return { status: 'paused_budget', stage: state.stage, message: startupBudgetReason, state };
  }
  const concurrency = Math.max(1, opts.concurrency ?? 2);
  const allowFallback = opts.allowFallback ?? false;

  const inventory = readJson<{ statements: StatementEntry[] }>(path.join(meta.workspaceDir, 'inputs', 'statement-inventory.json')).statements;
  const trackerDoc = readJson<{ active_sprints?: string[]; tickets: TrackerTicket[] }>(
    path.join(meta.workspaceDir, 'inputs', 'tracker', 'all-tickets.json'),
  );
  const allTicketKeys = new Set(trackerDoc.tickets.map((t) => t.key));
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

  // ------------------------------------------------------------------ Stage 1: Watch + Strategy
  state.stage = 'watch_and_strategy';
  state.pausedReason = null;
  saveRunState(meta.controlDir, state);

  // The packet lists every chat channel even on a quiet day; only channels
  // with messages (or an entry in an older flat shape) are watch items.
  const hasWatchItems =
    [...(watchData.tickets ?? []), ...(watchData.changedTickets ?? [])].length > 0 ||
    (watchData.chat ?? []).some((c) => (Array.isArray(c?.messages) ? c.messages.length > 0 : c != null)) ||
    [...(watchData.injectionSuspects ?? []), ...(watchData.suspects ?? [])].length > 0;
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
      contextFiles: declaredContextFiles(meta.workspaceDir, manifest.roles['watcher'], { date: meta.date }),
      buildPrompt: (errs) => buildWatcherPrompt(manifest.roles['watcher'], meta.date, 'work/watch.json', errs),
      gate: (v) => checkWatchGate(v, watchData),
      meta,
      state,
      adapters: opts.adapters,
      allowFallback,
      defaultTimeoutSeconds: manifest.opencode_timeout_seconds,
      manifest,
      effectiveBudget,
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
    contextFiles: declaredContextFiles(meta.workspaceDir, manifest.roles['strategist']),
    buildPrompt: (errs) => buildStrategistPrompt(manifest.roles['strategist'], 'work/strategy.json', errs),
    gate: (v) => checkStrategyGate(v, inventory, trackerDoc.tickets, trackerDoc.active_sprints ?? []),
    meta,
    state,
    adapters: opts.adapters,
    allowFallback,
    defaultTimeoutSeconds: manifest.opencode_timeout_seconds,
    manifest,
    effectiveBudget,
    gateContext: {
      statements: inventory,
      tickets: trackerDoc.tickets,
      active_sprints: trackerDoc.active_sprints ?? [],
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
    // A real model must answer in schema v2; the fake adapter keeps
    // replaying v1 fixtures unless a test asks for v2.
    const requireV2 = opts.requireSchemaV2 ?? opts.adapters[manifest.roles['analyst'].provider]?.id !== 'fake';
    const ticketKeys = [...allTicketKeys];
    const r = await runJobWithGate({
      jobId,
      role: manifest.roles['analyst'],
      area,
      outputPath,
      contextFiles: declaredContextFiles(meta.workspaceDir, manifest.roles['analyst'], { area }),
      buildPrompt: (errs) => buildAnalystPrompt(manifest.roles['analyst'], area, areaGroups, outputPath, errs),
      gate: (v) => checkAreaCasesGate(v, areaGroups, inventory, allTicketKeys, { requireV2 }),
      meta,
      state,
      adapters: opts.adapters,
      allowFallback,
      defaultTimeoutSeconds: manifest.opencode_timeout_seconds,
      manifest,
      effectiveBudget,
      gateContext: {
        groups: areaGroups,
        statements: inventory,
        ticket_keys: ticketKeys,
        require_v2: requireV2,
      },
    });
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
      return { status: 'paused_budget', stage: state.stage, message: budgetPaused.outcome.reason, state };
    }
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
  const missingTestIdCases = new Set(missingIds.flatMap((m) => m.cases));
  const testabilityRole = manifest.roles['testability-judge'];
  const preFlowEvidence = 'work/missing-testids-evidence.json';
  const postFlowEvidence = 'work/missing-testids-post-flow-evidence.json';
  // The judge may write work/testability.json; what it finally holds is the
  // orchestrator's decision. The judge's pre-flow answer is kept in the control folder.
  const preFlowCopy = path.join(meta.controlDir, 'testability', 'pre-flow.json');
  let preFlowOut: TestabilityOutput = { decisions: [] };

  if (missingIds.length === 0) {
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
    const collector = opts.pageTextCollector ?? defaultPageTextCollector;
    const pageTextMap = await collector(meta.workspaceDir, missingIds);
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
      effectiveBudget,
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
      };
    }
    preFlowOut = tRes.reused && fs.existsSync(preFlowCopy)
      ? readJson<TestabilityOutput>(preFlowCopy)
      : (tRes.value as TestabilityOutput);
    writeJsonFile(preFlowCopy, preFlowOut);
  }
  // Until Stage 6b settles them, needs-flow-verification decisions stay in the
  // file: spec_lint exempts exactly those case/test id pairs during Stage 5.
  let testabilityOut: TestabilityOutput = preFlowOut;
  writeJsonFile(path.join(meta.workspaceDir, 'work', 'testability.json'), testabilityOut);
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
    const shardFlow = Object.fromEntries(shard.cases.filter((c) => flowVerification[c.id]).map((c) => [c.id, flowVerification[c.id]]));
    const r = await runJobWithGate({
      jobId,
      role,
      area: shard.area,
      outputPath,
      contextFiles: declaredContextFiles(meta.workspaceDir, role, { area: shard.area }),
      buildPrompt: (errs) => buildAutomationPrompt(role, shard.kind, shard.area, shard.cases, outputPath, errs, shardFlow),
      gate: (v) => checkAutomationAreaGate(v, shard.cases, meta.workspaceDir, shard.allAreaCases, {
        flowVerificationCases: new Set(Object.keys(shardFlow)),
      }),
      meta,
      state,
      adapters: opts.adapters,
      allowFallback,
      defaultTimeoutSeconds: manifest.opencode_timeout_seconds,
      manifest,
      effectiveBudget,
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
      return { status: 'paused_budget', stage: state.stage, message: budgetPaused.outcome.reason, state };
    }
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

  // Checkpoint (Day 10): an execution is reused while the specs, the
  // scenario's flags and the application build are unchanged; otherwise a new
  // execution id runs the suite.
  const specHash = hashSpecInputs(meta.workspaceDir);
  const flagsProvider = opts.flagsProvider ?? (opts.suiteExecutor ? undefined : defaultLiveFlagsProvider);
  const flagsHash = hashFlagInputs(meta.workspaceDir, meta.scenario, flagsProvider ? await flagsProvider() : undefined);
  const providedBuild = opts.appBuildProvider ? await opts.appBuildProvider() : undefined;
  const appBuildHash = hashAppBuildInputs(meta.workspaceDir, normalizedAppBuild, providedBuild);
  const evidenceDir = path.join(meta.workspaceDir, 'work', 'evidence');
  const readPacket = (caseId: string): EvidencePacket | null => {
    try { return readJsonOpt<EvidencePacket>(path.join(evidenceDir, `${caseId}.json`)); } catch { return null; }
  };
  const prior = state.executionSummary;
  const reusable = Boolean(
    prior &&
    prior.executionId &&
    prior.specHash === specHash &&
    prior.flagsHash === flagsHash &&
    typeof prior.appBuildHash === 'string' &&
    prior.appBuildHash.length > 0 &&
    prior.appBuildHash === appBuildHash &&
    prior.caseOutcomes &&
    prior.caseExecutions &&
    prior.failingCases.every((caseId) => readPacket(caseId)?.execution_id === prior.caseExecutions?.[caseId]),
  );
  let execRes: SuiteExecutionResult;
  let caseExecutions: Record<string, string>;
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
    const records = opts.suiteExecutor
      ? await opts.suiteExecutor(meta.workspaceDir)
      : await executeLiveWebSuite(meta.workspaceDir, { controlDir: meta.controlDir });
    let rerunsByCase: Record<string, RerunAttempt[]> = {};
    if (records.some((record) => !record.ok) && (!opts.suiteExecutor || opts.caseRerunExecutor)) {
      // A fake suite executor is used heavily by unit tests. Do not silently
      // start a live broker in those tests unless a fake rerun executor is set.
      rerunsByCase = await rerunFailingCases(meta.workspaceDir, records, {
        executor: opts.caseRerunExecutor,
        maxReruns: opts.maxReruns,
        controlDir: meta.controlDir,
      });
    }
    execRes = buildEvidencePackets(meta.workspaceDir, records, allCases, inventory, rerunsByCase, { executionId: newExecutionId });
    caseExecutions = Object.fromEntries(records.map((record) => [record.caseId, newExecutionId]));
  }
  const executionId = execRes.executionId;
  state.executionSummary = {
    total: execRes.total,
    passed: execRes.passed,
    failed: execRes.failed,
    failingCases: execRes.failingCases,
    executionId,
    specHash,
    flagsHash,
    appBuildHash,
    ...(normalizedAppBuild !== undefined ? { appBuild: normalizedAppBuild } : {}),
    caseOutcomes: Object.fromEntries(execRes.records.map((record) => [record.caseId, record.ok ? 'passed' : 'failed'])),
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
  const caseById = new Map(allCases.map((c) => [c.id, c]));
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
        effectiveBudget,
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
        };
      }
      settledDecisions = (postResult.value as TestabilityOutput).decisions.map((d) => ({ ...d, stage: 'post-flow' as const }));
    }
    // Only settled verdicts go on to triage and the inbox.
    testabilityOut = {
      decisions: [...preFlowOut.decisions.filter((d) => d.verdict !== 'needs-flow-verification'), ...settledDecisions],
    };
    writeJsonFile(path.join(meta.workspaceDir, 'work', 'testability.json'), testabilityOut);
  }

  // ------------------------------------------------------------------ Stage 7: Conditional Triage & Drafter
  state.stage = 'triage';
  saveRunState(meta.controlDir, state);

  const missingFeatureBugs = testabilityOut.decisions.filter((d) => d.verdict === 'missing-feature-bug');
  const needsTriage = execRes.failed > 0 || allClarifications.length > 0 || missingFeatureBugs.length > 0;
  let triageOut: TriageOutput = { findings: [], drafts: [] };

  if (!needsTriage) {
    markJobSkipped(state, {
      jobId: 'triage-drafter',
      role: 'triage-drafter',
      provider: manifest.roles['triage-drafter'].provider,
      model: manifest.roles['triage-drafter'].model,
      outputPath: 'work/triage.json',
    });
    fs.writeFileSync(path.join(meta.workspaceDir, 'work', 'triage.json'), JSON.stringify(triageOut, null, 2) + '\n');
    saveRunState(meta.controlDir, state);
  } else {
    const evidencePaths = Object.values(execRes.evidencePackets);
    const trRes = await runJobWithGate({
      jobId: 'triage-drafter',
      role: manifest.roles['triage-drafter'],
      outputPath: 'work/triage.json',
      contextFiles: [
        ...evidencePaths,
        ...declaredContextFiles(meta.workspaceDir, manifest.roles['triage-drafter']).filter((file) => file !== 'work/evidence/'),
      ],
      buildPrompt: (errs) => buildTriagePrompt(manifest.roles['triage-drafter'], evidencePaths, 'work/triage.json', errs),
      gate: (v) => checkTriageGate(v, execRes.failingCases, meta.workspaceDir, {
        currentExecutionId: executionId,
        caseExecutionIds: caseExecutions,
        caseDefinitions: allCases,
        requireObservedQuote: true,
        statementIds: inventory.map((s) => s.id),
        ticketKeys: allTicketKeys,
        missingTestIdCases,
      }),
      meta,
      state,
      adapters: opts.adapters,
      allowFallback,
      defaultTimeoutSeconds: manifest.opencode_timeout_seconds,
      manifest,
      effectiveBudget,
      executionId,
      gateContext: {
        failed_cases: execRes.failingCases,
        current_execution_id: executionId,
        case_execution_ids: caseExecutions,
        case_definitions: allCases,
        require_observed_quote: true,
        statement_ids: inventory.map((s) => s.id),
        ticket_keys: [...allTicketKeys],
        missing_test_id_cases: [...missingTestIdCases],
      },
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

  // ------------------------------------------------------------------ Stage 7b: Repair proposals, owner-approved (D3)
  state.stage = 'repair';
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
  let repairPending = false;
  state.repairProposals ??= {};
  const repairControl = path.join(meta.controlDir, 'repair');
  // Every findings item this execution raises; Stage 9 supersedes the rest.
  const activeFindingIds = new Set<string>();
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
            ...(caseDef ? { test_ids: caseDef.steps.flatMap((s) => s.ui_testids ?? []) } : {}),
            text: caseDef ? caseDef.steps.map((s) => [s.action, s.expected, ...(s.items ?? []).map((i) => i.text)].join('\n')).join('\n') : '',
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
    const roleJob = await runJobWithGate({
      jobId: `repair-proposer:${area}`,
      role: repairRole,
      area,
      outputPath,
      contextFiles: declaredContextFiles(meta.workspaceDir, repairRole, { area }),
      buildPrompt: (errs) => buildRepairProposalPrompt(repairRole, area, packetPaths, outputPath, errs),
      // Schema only. The D3 checks run below on each patch, so a patch they
      // stop still reaches the owner's inbox with its reasons.
      gate: (value) => {
        const schema = validateRepairProposalsOutput(value);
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
      effectiveBudget,
      executionId,
      gateContext: {
        triage: triageOut,
        allowed_cases: [...packetCases],
        // D3 check 5: a case proposed in an earlier execution of this run.
        proposed_earlier: [...packetCases].filter((caseId) => {
          const earlier = state.repairProposals?.[caseId];
          return earlier !== undefined && earlier.execution_id !== (caseExecutions[caseId] ?? executionId);
        }),
        cases: repairGateCases(packetCases),
        app_test_ids: appTestIds,
        missing_test_ids: missingIds,
        watch: repairWatch,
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
        if (earlier && earlier.execution_id !== caseExecution) proposedThisRun.add(proposal.case_id);
        const evaluated = await evaluateRepairProposal(meta.workspaceDir, proposal, {
          workspaceDir: meta.workspaceDir,
          triage: triageOut,
          proposedThisRun,
          allowedCases: packetCases,
          caseTestIds: caseDef?.steps.flatMap((s) => s.ui_testids ?? []),
          appTestIds,
          caseText: caseDef ? caseDef.steps.map((s) => [s.action, s.expected, ...(s.items ?? []).map((i) => i.text)].join('\n')).join('\n') : '',
          caseItems: caseDef ? collectCaseItems(caseDef) : [],
          missingTestIds: missingIds,
          expectedSpecFile: findCaseSpec(meta.workspaceDir, proposal.case_id),
          watch,
        }, { trialRunner: opts.repairTrialRunner, killGuard: opts.repairKillGuard, controlDir: meta.controlDir });
        patches.push(evaluated);
        if (!earlier) {
          state.repairProposals[proposal.case_id] = { patch_id: evaluated.patch_id, area, execution_id: caseExecution, decision: evaluated.decision ?? 'stopped-by-checks' };
        }
      }
      writeJsonFile(evaluatedCopy, { raw_sha256: rawHash, execution_id: executionId, spec_sha256: specShas, patches });
    }
    writeJsonFile(path.join(meta.workspaceDir, outputPath), {
      schema_version: 1,
      run_id: raw.run_id,
      area,
      patches,
    } satisfies RepairProposalsOutput);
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

  // ------------------------------------------------------------------ Stage 8: Cross-Model Independent Auditor
  state.stage = 'audit';
  saveRunState(meta.controlDir, state);
  const allAutomationOutputs = autoOutcomes.map((x) => (x.outcome as { kind: 'done'; value: AutomationAreaOutput }).value);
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
      const contextFiles = declaredContextFiles(meta.workspaceDir, auditorRole, {
        area: shard,
        scope: isTriage ? 'triage' : 'area',
      });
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
        effectiveBudget,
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
        return { status: 'paused_budget', stage: state.stage, message: budgetPaused.outcome.reason, state };
      }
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
      contextFiles: declaredContextFiles(meta.workspaceDir, auditorRole),
      buildPrompt: (errs) => buildAuditorPrompt(auditorRole, 'work/audit.json', errs),
      gate: (v, res) => checkAuditGate(v, { scope: 'all', workspaceDir: meta.workspaceDir, toolTrace: res?.toolTrace }),
      meta,
      state,
      adapters: opts.adapters,
      allowFallback,
      defaultTimeoutSeconds: manifest.opencode_timeout_seconds,
      manifest,
      effectiveBudget,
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
      };
    }
    auditOut = audRes.value as AuditOutput;
  }

  // ------------------------------------------------------------------ Stage 9: Hard Verify-Gate + Findings Inbox
  state.stage = 'verify';
  saveRunState(meta.controlDir, state);

  // Both reader documents are written before the hard stamp so the stamp
  // describes the same work directory the owner receives. A write that would
  // follow a planted link is refused and stops the run, like any gate.
  try {
    writePrdAnalysis(meta.workspaceDir);
    writeRunReport(meta.workspaceDir);
  } catch (error) {
    state.pausedReason = `report write failed: ${error instanceof Error ? error.message : String(error)}`;
    saveRunState(meta.controlDir, state);
    return { status: 'failed', stage: state.stage, message: state.pausedReason, state };
  }

  const verify = runVerifyGate(meta);
  if (!verify.ok) {
    state.pausedReason = `verify-gate failed: ${verify.errors.join('; ')}`;
    saveRunState(meta.controlDir, state);
    return { status: 'failed', stage: state.stage, message: state.pausedReason, state };
  }
  state.verifyStampPath = path.join(meta.controlDir, 'verify-stamp.json');

  // Populate Decision Inbox with all actionable items for owner (or future policy approver)
  for (const d of triageOut.drafts) {
    activeFindingIds.add(`dec-draft-${d.id}`);
    upsertDecision(meta.controlDir, {
      id: `dec-draft-${d.id}`,
      stage: 'findings',
      kind: d.kind,
      title: d.title,
      payload: d,
    });
  }
  for (const tid of testabilityOut.decisions.filter((x) => x.verdict === 'testid-request')) {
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
    triageOut.drafts.length > 0 ||
    testabilityOut.decisions.some((x) => x.verdict === 'testid-request') ||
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
  };
}
