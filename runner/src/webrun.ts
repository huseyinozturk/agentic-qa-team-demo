// `run --surface web`: executes a suite or one web spec.
//   live      one `npx playwright test <spec> --reporter=json` per spec against a running stack
//   recorded  replays a recording file, like the Maestro recorded mode
// Either way it takes the run lock first (the browser and the devices share one
// machine) and appends one JSON line per case to $MOCK_RESULTS_DIR/runs.jsonl.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, RESULTS_DIR, appendRun, readJson, walk, arg, BUILD_ID, type RunRecord, type HostMetrics, type IntegrationModes } from './lib.ts';
import { classify } from './classify.ts';
import { cpuTimes, sampleHost } from './host.ts';
import { acquire, release } from './lock.ts';
import { startShow, freePort, type Show } from './show.ts';
import { loadWebFlows, suiteWebFlows, webDir, type WebFlow } from './webflows.ts';

type Recording = {
  startedAt: string;
  platform: string;
  host?: HostMetrics;
  flows: Record<string, { ok: boolean; durationMs: number; error?: string }>;
};

const stamp = (iso: string) => iso.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');

// Test data reset policy for a web batch. The values mirror
// v2/orchestrator/test-data.ts; a workspace runner carries no v2 sources.
export const RUNNER_RESET_POLICIES = ['per-spec', 'flow-aware'] as const;
export type RunnerResetPolicy = (typeof RUNNER_RESET_POLICIES)[number];
export const RUNNER_DATA_KINDS = ['reusable', 'ephemeral', 'created-and-kept'] as const;
export type RunnerDataKind = (typeof RUNNER_DATA_KINDS)[number];

export type RunnerResetDecision = {
  caseId: string;
  resetBefore: boolean;
  dataKind?: RunnerDataKind | null;
  reason?: string;
};

export type RunnerResetSpec = {
  caseId: string;
  flow?: string;
  dataKind?: RunnerDataKind;
  needsCleanState?: boolean;
};

// A --reset-plan file carries each case's test data attributes, never
// precomputed decisions: the runner plans over the specs it actually runs (in
// its own order, every spec of a duplicated case id included), so a plan made
// for another order or another spec set can never skip a needed reset.
type ResetPlanFile = {
  version: 1;
  policy: RunnerResetPolicy;
  cases: RunnerResetSpec[];
};

const MAX_RESET_PLAN_BYTES = 256 * 1024;
const RUNNER_RESET_POLICY_SET = new Set<string>(RUNNER_RESET_POLICIES);
const RUNNER_DATA_KIND_SET = new Set<string>(RUNNER_DATA_KINDS);
const RUNNER_PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function validateRunnerResetPolicy(raw: unknown): RunnerResetPolicy {
  if (raw === undefined) return 'per-spec';
  if (typeof raw !== 'string' || !RUNNER_RESET_POLICY_SET.has(raw)) {
    let label: string;
    try {
      label = typeof raw === 'string' ? raw : String(raw);
    } catch {
      label = Object.prototype.toString.call(raw);
    }
    throw new Error(`invalid reset policy "${label}" (allowed: ${RUNNER_RESET_POLICIES.join(', ')})`);
  }
  return raw as RunnerResetPolicy;
}

export function shouldResetBeforeSpec(decision: RunnerResetDecision | null | undefined): boolean {
  return decision?.resetBefore !== false;
}

function planRunnerResets(
  specs: ReadonlyArray<RunnerResetSpec>,
  policy: RunnerResetPolicy,
): RunnerResetDecision[] {
  const effectivePolicy = validateRunnerResetPolicy(policy);
  if (effectivePolicy === 'per-spec') {
    return specs.map((spec) => ({
      caseId: spec.caseId,
      resetBefore: true,
      reason: 'per-spec',
      ...(spec.dataKind !== undefined ? { dataKind: spec.dataKind } : {}),
    }));
  }
  const decisions: RunnerResetDecision[] = [];
  let dirtySinceReset = false;
  let prevDirtyReason: 'prior-created-and-kept' | 'prior-unclassified-case' = 'prior-unclassified-case';
  let prevFlow: string | null = null;
  for (const [index, spec] of specs.entries()) {
    let resetBefore: boolean;
    let reason: string;
    if (index === 0) {
      resetBefore = true;
      reason = 'batch-start';
      dirtySinceReset = false;
    } else if (spec.needsCleanState === true) {
      resetBefore = true;
      reason = 'needs-clean-state';
      dirtySinceReset = false;
    } else if (spec.flow !== undefined && spec.flow === prevFlow) {
      resetBefore = false;
      reason = 'shared-flow-state';
    } else if (dirtySinceReset) {
      resetBefore = true;
      reason = prevDirtyReason;
      dirtySinceReset = false;
    } else if (spec.dataKind === undefined) {
      resetBefore = true;
      reason = 'unclassified-case';
      dirtySinceReset = false;
    } else {
      resetBefore = false;
      reason = 'clean-state-reused';
    }
    decisions.push({
      caseId: spec.caseId,
      resetBefore,
      reason,
      ...(spec.dataKind !== undefined ? { dataKind: spec.dataKind } : { dataKind: null }),
    });
    if (spec.dataKind === 'created-and-kept') {
      dirtySinceReset = true;
      prevDirtyReason = 'prior-created-and-kept';
    } else if (spec.dataKind === undefined) {
      dirtySinceReset = true;
      prevDirtyReason = 'prior-unclassified-case';
    }
    prevFlow = spec.flow ?? null;
  }
  return decisions;
}

export function resolveRunnerResetDecisions(
  specs: ReadonlyArray<RunnerResetSpec>,
  policy: RunnerResetPolicy,
  planCases?: ReadonlyArray<RunnerResetSpec> | null,
): RunnerResetDecision[] {
  const effectivePolicy = validateRunnerResetPolicy(policy);
  if (!planCases) return planRunnerResets(specs, effectivePolicy);
  // A plan's attributes replace the spec header comments: a header planted in
  // agent-written spec code can never widen what the plan allows.
  const byCase = new Map<string, RunnerResetSpec>();
  for (const item of planCases) {
    if (!item || typeof item.caseId !== 'string' || item.caseId.length === 0) {
      throw new Error('reset plan case has no caseId');
    }
    if (byCase.has(item.caseId)) throw new Error(`reset plan has duplicate case ${item.caseId}`);
    byCase.set(item.caseId, item);
  }
  const missing = [...new Set(specs.map((spec) => spec.caseId).filter((caseId) => !byCase.has(caseId)))];
  if (missing.length > 0) throw new Error(`reset plan is missing case(s): ${missing.join(', ')}`);
  return planRunnerResets(
    specs.map((spec) => {
      const item = byCase.get(spec.caseId)!;
      return {
        caseId: spec.caseId,
        ...(item.flow !== undefined ? { flow: item.flow } : {}),
        ...(item.dataKind !== undefined ? { dataKind: item.dataKind } : {}),
        ...(item.needsCleanState !== undefined ? { needsCleanState: item.needsCleanState } : {}),
      };
    }),
    effectivePolicy,
  );
}

/**
 * The reset actually applied before a spec. A spec that failed may have
 * stopped before its own clean-up, so any later spec resets once the flow
 * boundary is crossed (`failedSinceReset` persists until a reset actually
 * occurs; a later step in the same flow keeps `shared-flow-state` because a
 * reset would not restore the earlier step's state either).
 */
export function effectiveResetBefore(
  decision: RunnerResetDecision | null | undefined,
  failedSinceReset: boolean,
): { resetBefore: boolean; reason: string } {
  if (shouldResetBeforeSpec(decision)) {
    return { resetBefore: true, reason: decision?.reason ?? 'no-decision' };
  }
  const reason = decision?.reason ?? 'no-decision';
  if (failedSinceReset && reason !== 'shared-flow-state') {
    return { resetBefore: true, reason: 'prior-spec-failed' };
  }
  return { resetBefore: false, reason };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function rejectPrototypeKeys(record: Record<string, unknown>, label: string): void {
  for (const key of Object.keys(record)) {
    if (RUNNER_PROTOTYPE_KEYS.has(key)) {
      throw new Error(`${label} contains a forbidden prototype key "${key}"`);
    }
  }
}

const RUNNER_FLOW_RE = /^[a-z0-9][a-z0-9-]*$/;

function validateResetPlanValue(value: unknown, source: string): ResetPlanFile {
  const fail = (message: string): never => {
    throw new Error(`reset plan ${source}: ${message}`);
  };
  if (!isPlainObject(value)) return fail('root must be a JSON object');
  rejectPrototypeKeys(value, `reset plan ${source}`);
  for (const key of Object.keys(value)) {
    if (!['version', 'policy', 'cases'].includes(key)) fail(`unknown field "${key}"`);
  }
  if (value.version !== 1) fail('version must be 1');
  if (typeof value.policy !== 'string' || !RUNNER_RESET_POLICY_SET.has(value.policy)) {
    fail(`policy must be one of ${RUNNER_RESET_POLICIES.join(', ')}`);
  }
  if (!Array.isArray(value.cases)) fail('cases must be an array');
  const seen = new Set<string>();
  const cases: RunnerResetSpec[] = [];
  for (const [index, raw] of (value.cases as unknown[]).entries()) {
    const label = `cases[${index}]`;
    if (!isPlainObject(raw)) fail(`${label} must be an object`);
    rejectPrototypeKeys(raw as Record<string, unknown>, `${label} in ${source}`);
    const item = raw as Record<string, unknown>;
    for (const key of Object.keys(item)) {
      if (!['caseId', 'flow', 'dataKind', 'needsCleanState'].includes(key)) fail(`${label} has unknown field "${key}"`);
    }
    if (
      typeof item.caseId !== 'string' ||
      item.caseId.trim() === '' ||
      item.caseId !== item.caseId.trim() ||
      /[\x00-\x1f\x7f]/.test(item.caseId)
    ) {
      fail(`${label}.caseId must be a non-empty string`);
    }
    if (seen.has(item.caseId as string)) fail(`duplicate case "${item.caseId}"`);
    seen.add(item.caseId as string);
    let flow: string | undefined;
    if (Object.prototype.hasOwnProperty.call(item, 'flow') && item.flow !== null) {
      if (typeof item.flow !== 'string' || !RUNNER_FLOW_RE.test(item.flow)) fail(`${label}.flow must be lowercase kebab-case or null`);
      flow = item.flow as string;
    }
    let dataKind: RunnerDataKind | undefined;
    if (Object.prototype.hasOwnProperty.call(item, 'dataKind') && item.dataKind !== null) {
      if (typeof item.dataKind !== 'string' || !RUNNER_DATA_KIND_SET.has(item.dataKind)) fail(`${label}.dataKind invalid`);
      dataKind = item.dataKind as RunnerDataKind;
    }
    let needsCleanState: boolean | undefined;
    if (Object.prototype.hasOwnProperty.call(item, 'needsCleanState')) {
      if (typeof item.needsCleanState !== 'boolean') fail(`${label}.needsCleanState must be boolean`);
      needsCleanState = item.needsCleanState as boolean;
    }
    cases.push({
      caseId: item.caseId as string,
      ...(flow !== undefined ? { flow } : {}),
      ...(dataKind !== undefined ? { dataKind } : {}),
      ...(needsCleanState !== undefined ? { needsCleanState } : {}),
    });
  }
  return { version: 1, policy: value.policy as RunnerResetPolicy, cases };
}

function rejectSymlinkParentSegments(rawPath: string, abs: string): void {
  // Reject symlinks along relative path segments supplied by the caller.
  if (!path.isAbsolute(rawPath)) {
    const parts = rawPath.split(/[\\/]+/).filter((part) => part !== '' && part !== '.');
    let cur = process.cwd();
    for (let i = 0; i < parts.length - 1; i += 1) {
      cur = path.join(cur, parts[i]);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(cur);
      } catch (error) {
        throw new Error(`reset plan parent not readable: ${rawPath} (${(error as Error).message})`);
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`reset plan path traverses a symlink or non-directory (refused): ${rawPath}`);
      }
    }
  }
  // Reject symlinks on any intermediate segment under ROOT when the file sits inside ROOT.
  const rootAbs = path.resolve(ROOT);
  const relFromRoot = path.relative(rootAbs, abs);
  if (relFromRoot !== '' && !relFromRoot.startsWith('..') && !path.isAbsolute(relFromRoot)) {
    const parts = relFromRoot.split(path.sep).filter(Boolean);
    let cur = rootAbs;
    for (let i = 0; i < parts.length - 1; i += 1) {
      cur = path.join(cur, parts[i]);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(cur);
      } catch (error) {
        throw new Error(`reset plan parent not readable: ${rawPath} (${(error as Error).message})`);
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`reset plan path traverses a symlink or non-directory under ROOT (refused): ${rawPath}`);
      }
    }
  }
}

function loadResetPlanFile(rawPath: string): ResetPlanFile {
  const abs = path.resolve(rawPath);
  rejectSymlinkParentSegments(rawPath, abs);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(abs);
  } catch (error) {
    throw new Error(`reset plan file not readable: ${rawPath} (${(error as Error).message})`);
  }
  if (stat.isSymbolicLink()) throw new Error(`reset plan file is a symlink (refused): ${rawPath}`);
  if (!stat.isFile()) throw new Error(`reset plan is not a regular file: ${rawPath}`);
  if (stat.size > MAX_RESET_PLAN_BYTES) throw new Error(`reset plan exceeds ${MAX_RESET_PLAN_BYTES} byte limit`);
  let fd: number;
  try {
    fd = fs.openSync(
      abs,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    throw new Error(`reset plan file not readable: ${rawPath} (${(error as Error).message})`);
  }
  let bytes: Buffer;
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) {
      throw new Error(`reset plan changed while it was read: ${rawPath}`);
    }
    if (opened.size > MAX_RESET_PLAN_BYTES) {
      throw new Error(`reset plan exceeds ${MAX_RESET_PLAN_BYTES} byte limit`);
    }
    const buf = Buffer.allocUnsafe(MAX_RESET_PLAN_BYTES + 1);
    let total = 0;
    while (total <= MAX_RESET_PLAN_BYTES) {
      const n = fs.readSync(fd, buf, total, buf.byteLength - total, null);
      if (n === 0) break;
      total += n;
    }
    if (total > MAX_RESET_PLAN_BYTES) {
      throw new Error(`reset plan exceeds ${MAX_RESET_PLAN_BYTES} byte limit`);
    }
    bytes = buf.subarray(0, total);
  } finally {
    fs.closeSync(fd);
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    throw new Error(`reset plan ${rawPath}: not valid UTF-8 JSON (${(error as Error).message})`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`reset plan ${rawPath}: not valid UTF-8 JSON (${(error as Error).message})`);
  }
  return validateResetPlanValue(parsed, rawPath);
}

// Where Playwright writes its artifacts: PW_OUTPUT_DIR, or the config default.
// A relative value resolves from the config file's folder, as Playwright does.
export function playwrightOutputDir(): string {
  const raw = process.env.PW_OUTPUT_DIR ?? '.mock-state/playwright-output';
  return path.isAbsolute(raw) ? raw : path.join(webDir(), raw);
}

// The newest error-context.md (a page snapshot) Playwright wrote since a spec
// started; none when the folder has no fresh one.
export function findErrorContext(outputDir: string, sinceMs: number): string | null {
  const found = walk(outputDir)
    .filter((p) => path.basename(p) === 'error-context.md')
    .map((p) => ({ p, mtime: fs.statSync(p).mtimeMs }))
    .filter((x) => x.mtime >= sinceMs)
    .sort((a, b) => b.mtime - a.mtime);
  return found[0]?.p ?? null;
}

// Copy a failing case's snapshot next to its log and return the record fields.
export function copyErrorContext(runId: string, source: string): { contextPath: string; pageText: string } {
  const dir = path.join(RESULTS_DIR, 'artifacts', runId);
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, 'error-context.md');
  fs.copyFileSync(source, dest);
  return { contextPath: path.relative(ROOT, dest), pageText: fs.readFileSync(dest, 'utf8').slice(0, 400) };
}

// The integration URLs: an explicit port wins, then the workspace's app facts,
// then the stack's default port (the same places the runner already uses).
export function integrationUrls(): { payment: string; sellers: string; shipping: string } {
  const at = (port: string) => `http://127.0.0.1:${port}`;
  let facts: { payment?: unknown; sellers?: unknown; shipping?: unknown } = {};
  const file = path.join(ROOT, 'app-facts', 'urls.json');
  if (fs.existsSync(file)) {
    try {
      facts = readJson<typeof facts>(file);
    } catch {
      facts = {};
    }
  }
  const pick = (name: 'payment' | 'sellers' | 'shipping', envName: string, fallback: string): string => {
    const port = process.env[envName];
    if (port !== undefined) return at(port);
    const fromFacts = facts[name];
    return typeof fromFacts === 'string' && fromFacts ? fromFacts : at(fallback);
  };
  return {
    payment: pick('payment', 'PAYMENT_PORT', '4021'),
    sellers: pick('sellers', 'SELLERS_PORT', '4022'),
    shipping: pick('shipping', 'SHIPPING_PORT', '4023'),
  };
}

async function readMode(base: string): Promise<string> {
  try {
    const res = await fetch(`${base}/admin/state`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return 'unknown';
    const body = (await res.json()) as { mode?: unknown };
    return typeof body.mode === 'string' ? body.mode : 'unknown';
  } catch {
    return 'unknown';
  }
}

// The three modes at the start of a live batch; a silent service is "unknown"
// and never fails the batch.
export async function readIntegrationModes(
  urls: { payment: string; sellers: string; shipping: string } = integrationUrls(),
): Promise<IntegrationModes> {
  const [payment, sellers, shipping] = await Promise.all([
    readMode(urls.payment),
    readMode(urls.sellers),
    readMode(urls.shipping),
  ]);
  return { payment, sellers, shipping };
}

// Each live spec starts from the scenario's fresh example data, never from an
// earlier run's purchases: /admin/reset reloads the data and the flags, and the
// catalog sync puts back the third-party seller products the reset drops. The
// integration modes are not touched, so the scenario's outage stays in effect.
// A backend that cannot be reached is reported like the mobile path does.
async function resetBackendForSpec(base: string): Promise<string | null> {
  // the reset also puts the flags back to the scenario defaults; a flag switched
  // on at runtime (POST /admin/flags) is part of the test setup, so it is read
  // first and restored after the reset: only the data is fresh
  let flags: Record<string, boolean> | null = null;
  try {
    const r = await fetch(`${base}/flags`, { signal: AbortSignal.timeout(1500) });
    if (r.ok) flags = ((await r.json()) as { flags?: Record<string, boolean> }).flags ?? null;
  } catch {
    /* unreachable: the reset below reports it */
  }
  try {
    await fetch(`${base}/admin/reset`, { method: 'POST', signal: AbortSignal.timeout(1500) });
  } catch {
    return `backend unreachable at ${base} (ECONNREFUSED)`;
  }
  if (flags && Object.keys(flags).length) {
    const on = Object.keys(flags).filter((k) => flags![k] === true);
    const off = Object.keys(flags).filter((k) => flags![k] !== true);
    try {
      await fetch(`${base}/admin/flags`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ on, off }),
        signal: AbortSignal.timeout(1500),
      });
    } catch {
      return `backend unreachable at ${base} (ECONNREFUSED)`;
    }
  }
  // A refused sync (sellers outage or a stale feed) is not fatal: the seeded
  // catalog is what a fresh stack has in that scenario too.
  try {
    await fetch(`${base}/admin/sync`, { method: 'POST', signal: AbortSignal.timeout(10_000) });
  } catch {
    /* the catalog sync is best effort, like stack start */
  }
  return null;
}

// The backend's service addresses. A spec may make one unreachable
// (withPaymentUnreachable); a spec stopped halfway never restores it, so the
// runner puts back what it read before the spec.
type ServiceUrls = { paymentUrl: string; shippingUrl: string; sellersUrl: string };
async function readServiceUrls(base: string): Promise<ServiceUrls | null> {
  try {
    const res = await fetch(`${base}/admin/config`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const { paymentUrl, shippingUrl, sellersUrl } = (await res.json()) as Record<string, unknown>;
    return typeof paymentUrl === 'string' && typeof shippingUrl === 'string' && typeof sellersUrl === 'string' ? { paymentUrl, shippingUrl, sellersUrl } : null;
  } catch {
    return null;
  }
}
// Order ids start again after every backend reset, so the carrier must forget its
// shipments too: it answers for a known order id with the old shipment, which an
// earlier spec may have delivered. The payment service drops its late approvals
// and webhooks, which would reach a new order with an old id; this must happen
// before the backend reset. The modes are kept.
async function clearService(base: string): Promise<void> {
  try {
    await fetch(`${base}/admin/clear`, { method: 'POST', signal: AbortSignal.timeout(1500) });
  } catch {
    /* a silent service is an environment fact: the spec reports it */
  }
}

// A spec stopped halfway leaves its mode behind: put back what was there before.
async function restoreModes(before: IntegrationModes): Promise<void> {
  const urls = integrationUrls();
  const now = await readIntegrationModes(urls);
  for (const name of ['payment', 'sellers', 'shipping'] as const) {
    if (before[name] === 'unknown' || now[name] === 'unknown' || now[name] === before[name]) continue;
    try {
      const res = await fetch(`${urls[name]}/admin/mode`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: before[name] }),
        signal: AbortSignal.timeout(1500),
      });
      if (!res.ok) console.error(`warning: the ${name} mode was not restored (HTTP ${res.status})`);
    } catch (e) {
      console.error(`warning: the ${name} mode was not restored (${(e as Error).message})`);
    }
  }
}

async function restoreServiceUrls(base: string, urls: ServiceUrls): Promise<void> {
  try {
    const res = await fetch(`${base}/admin/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(urls),
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) console.error(`warning: the service addresses were not restored (HTTP ${res.status})`);
  } catch (e) {
    console.error(`warning: the service addresses were not restored (${(e as Error).message})`);
  }
}

export async function runWeb(args: string[]): Promise<number> {
  const hasFlag = (name: string): boolean => args.includes(`--${name}`);
  const suite = arg(args, 'suite');
  const flowName = arg(args, 'flow');
  const casesFlag = hasFlag('cases');
  const casesArg = arg(args, 'cases');
  const mode = (arg(args, 'mode') ?? 'live') as 'recorded' | 'live';
  const role = arg(args, 'role') ?? 'runner';
  const platform = arg(args, 'platform') ?? 'web-chromium';
  const env = arg(args, 'env') ?? 'local';
  const label = arg(args, 'label') ?? suite ?? 'adhoc';

  let flows: WebFlow[];
  if (casesFlag) {
    if (hasFlag('suite') || hasFlag('flow')) {
      console.error('run --surface web: --cases cannot be combined with --suite or --flow');
      return 2;
    }
    if (casesArg === undefined || casesArg.trim() === '') {
      console.error('--cases requires a non-empty comma-separated list of case ids');
      return 2;
    }
    const ids = casesArg.split(',').map((id) => id.trim());
    if (ids.some((id) => id.length === 0)) {
      console.error('--cases contains an empty case id');
      return 2;
    }
    const duplicates = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
    if (duplicates.length > 0) {
      console.error(`--cases contains duplicate case id(s): ${duplicates.join(', ')}`);
      return 2;
    }
    // Every spec carrying a selected id runs, in the given order, exactly as
    // --flow and --suite run every matching spec: none is dropped silently.
    const allFlows = loadWebFlows();
    const byCaseId = new Map<string, WebFlow[]>();
    for (const flow of allFlows) byCaseId.set(flow.caseId, [...(byCaseId.get(flow.caseId) ?? []), flow]);
    const unknown = ids.filter((id) => !byCaseId.has(id));
    if (unknown.length > 0) {
      console.error(`--cases contains unknown case id(s): ${unknown.join(', ')}`);
      return 2;
    }
    flows = ids.flatMap((id) => byCaseId.get(id)!);
  } else {
    if (!suite && !flowName) {
      console.error('usage: run --surface web --suite <name> | --flow <case-id> | --cases <id1,id2,...> [--mode live|recorded] [--recording file] [--save-recording file]');
      return 2;
    }
    flows = flowName ? loadWebFlows().filter((f) => f.caseId === flowName) : suiteWebFlows(suite!);
    if (!flows.length) {
      console.error(`no web specs found for ${flowName ?? suite}`);
      return 2;
    }
  }

  let explicitResetPolicy: RunnerResetPolicy | undefined;
  if (hasFlag('reset-policy')) {
    const raw = arg(args, 'reset-policy');
    if (raw === undefined) {
      console.error('--reset-policy requires a value (per-spec|flow-aware)');
      return 2;
    }
    try {
      explicitResetPolicy = validateRunnerResetPolicy(raw);
    } catch (error) {
      console.error(`run --surface web: ${(error as Error).message}`);
      return 2;
    }
  }
  let resetPlan: ResetPlanFile | null = null;
  if (hasFlag('reset-plan')) {
    const raw = arg(args, 'reset-plan');
    if (raw === undefined || raw.trim() === '') {
      console.error('--reset-plan requires a file path');
      return 2;
    }
    try {
      resetPlan = loadResetPlanFile(raw);
    } catch (error) {
      console.error(`run --surface web: ${(error as Error).message}`);
      return 2;
    }
  }
  const effectiveResetPolicy: RunnerResetPolicy = explicitResetPolicy ?? resetPlan?.policy ?? 'per-spec';
  if (resetPlan && explicitResetPolicy && resetPlan.policy !== explicitResetPolicy) {
    console.error(
      `run --surface web: --reset-plan policy "${resetPlan.policy}" does not match --reset-policy "${explicitResetPolicy}"`,
    );
    return 2;
  }
  if (!resetPlan && effectiveResetPolicy === 'flow-aware') {
    for (const f of flows) {
      if (f.flow !== undefined && !RUNNER_FLOW_RE.test(f.flow)) {
        console.error(`run --surface web: spec ${f.file} has invalid // flow header "${f.flow}" (must be lowercase kebab-case)`);
        return 2;
      }
      if (f.dataKind !== undefined && !RUNNER_DATA_KIND_SET.has(f.dataKind)) {
        console.error(`run --surface web: spec ${f.file} has invalid // data-kind header "${f.dataKind}"`);
        return 2;
      }
      if (f.needsCleanStateRaw !== undefined && f.needsCleanStateRaw !== 'true' && f.needsCleanStateRaw !== 'false') {
        console.error(`run --surface web: spec ${f.file} has invalid // needs-clean-state header "${f.needsCleanStateRaw}" (must be true or false)`);
        return 2;
      }
    }
  }
  let resetDecisions: RunnerResetDecision[];
  try {
    resetDecisions = resolveRunnerResetDecisions(
      flows.map((f) => ({
        caseId: f.caseId,
        ...(f.flow !== undefined ? { flow: f.flow } : {}),
        ...(f.dataKind !== undefined && RUNNER_DATA_KIND_SET.has(f.dataKind)
          ? { dataKind: f.dataKind as RunnerDataKind }
          : {}),
        ...(f.needsCleanState !== undefined ? { needsCleanState: f.needsCleanState } : {}),
      })),
      effectiveResetPolicy,
      resetPlan?.cases ?? null,
    );
  } catch (error) {
    console.error(`run --surface web: ${(error as Error).message}`);
    return 2;
  }

  const lock = acquire(role, process.pid);
  if (!lock.ok) {
    const reason = 'reason' in lock ? lock.reason : 'run lock is held';
    console.error(`REFUSED: ${reason}\nOne device, one driver: wait or ask the lock owner.`);
    return 3;
  }

  try {
    let rec: Recording | null = null;
    if (mode === 'recorded') {
      const recFile = arg(args, 'recording');
      if (!recFile) {
        console.error('recorded mode needs --recording <file>');
        return 2;
      }
      rec = readJson<Recording>(path.resolve(recFile));
    }
    const saveRecording = arg(args, 'save-recording');
    const startedAt = rec?.startedAt ?? new Date().toISOString();
    const batchId = `${stamp(startedAt)}_${label}_${platform}`;
    console.log(`environment: ${env}, platform: ${platform}, ${flows.length} web specs`);
    const saved: Recording = { startedAt, platform, flows: {} };
    let failed = 0;
    // A live batch records the environment it ran under, once for all its cases.
    const integrationModes = rec ? null : await readIntegrationModes();
    if (integrationModes)
      console.log(`integration modes: payment ${integrationModes.payment}, sellers ${integrationModes.sellers}, shipping ${integrationModes.shipping}`);

    // null unless QA_SHOW_DIR is set: the watchable recording of a live batch
    const show = rec ? null : startShow(label, platform, flows.map(({ caseId, name, tags }) => ({ caseId, name, tags })));
    if (show) console.log(`recording: ${show.dir}`);
    // A demo run from the panel is stopped between two specs, never inside one:
    // the spec's own clean-up, the restores below and the lock release all happen.
    let stopping = false;
    let ran = 0;
    if (show && process.env.QA_SHOW_SOURCE) process.on('SIGTERM', () => (stopping = true));

    const caseIdTotals = new Map<string, number>();
    for (const f of flows) caseIdTotals.set(f.caseId, (caseIdTotals.get(f.caseId) ?? 0) + 1);
    const caseIdSeen = new Map<string, number>();

    let failedSinceReset = false;
    for (const [flowIndex, f] of flows.entries()) {
      if (stopping) break;
      ran++;
      const decision = resetDecisions[flowIndex];
      const { resetBefore, reason: resetReason } = effectiveResetBefore(decision, failedSinceReset);
      if (resetBefore) failedSinceReset = false;
      const dataKind = decision && typeof decision.dataKind === 'string' ? decision.dataKind : undefined;
      const occurrence = (caseIdSeen.get(f.caseId) ?? 0) + 1;
      caseIdSeen.set(f.caseId, occurrence);
      const disambiguator = (caseIdTotals.get(f.caseId) ?? 1) > 1 ? `_s${occurrence}` : '';
      const runId = `${stamp(startedAt)}_${f.caseId}${disambiguator}_${platform}`;
      let ok: boolean, durationMs: number, error: string | null = null;
      let context: { contextPath: string; pageText: string } | null = null;
      let errors: string[] = [];
      let host: HostMetrics | undefined = rec?.host;
      if (rec) {
        const r = rec.flows[f.caseId];
        if (!r) {
          console.error(`recording has no entry for ${f.caseId}`);
          return 2;
        }
        ({ ok, durationMs } = r);
        error = r.error ?? null;
      } else {
        const cpuBefore = cpuTimes();
        show?.write('case-begin', { caseId: f.caseId });
        const res = await runSpecLive(f, show, { resetBefore });
        host = sampleHost(cpuBefore, ROOT);
        ok = res.ok;
        error = res.error;
        errors = res.errors ?? [];
        durationMs = res.durationMs;
        show?.write('case-end', { caseId: f.caseId, ok, durationMs, error: error ? error.slice(0, 600) : null });
        if (!ok && res.errorContext) context = copyErrorContext(runId, res.errorContext);
        saved.flows[f.caseId] = ok ? { ok, durationMs } : { ok, durationMs, error: error ?? undefined };
      }
      const failureClass = ok ? null : classify(error ?? '', {});
      const dir = path.join(RESULTS_DIR, 'artifacts', runId);
      fs.mkdirSync(dir, { recursive: true });
      const logPath = path.relative(ROOT, path.join(dir, 'playwright.log'));
      // every error goes to the log (a soft assertion can fail several checks),
      // numbered when there are more than one
      const logErrors = errors.length > 1 ? errors.map((e, i) => `error ${i + 1} of ${errors.length}: ${e}\n`).join('') : error ? `error: ${error}\n` : '';
      fs.writeFileSync(path.join(ROOT, logPath), `spec: ${f.file}\nresult: ${ok ? 'PASSED' : 'FAILED'}\n${logErrors}`);
      const record: RunRecord = {
        runId, batchId, startedAt, suite: label, caseId: f.caseId, flow: path.basename(f.file), platform,
        surface: 'web', build: BUILD_ID,
        ok, durationMs, failureClass, error, logPath, backendMode: 'none', mode, env, host,
        resetBefore,
        resetReason,
        ...(dataKind !== undefined ? { dataKind } : {}),
        ...(integrationModes ? { integrationModes } : {}),
        ...(context ?? {}),
      };
      appendRun(record);
      if (!ok) {
        failedSinceReset = true;
        failed++;
      }
      const short = error ? `${error.split('\n')[0].slice(0, 160)}` : '';
      const more = errors.length > 1 ? ` (+${errors.length - 1} more)` : '';
      console.log(`${ok ? 'PASS' : 'FAIL'}  ${f.caseId.padEnd(14)} ${(durationMs / 1000).toFixed(1).padStart(5)}s${ok ? '' : `  [${failureClass}] ${short}${more}\n      details: ${path.dirname(logPath)}/ (playwright.log${context ? ', error-context.md' : ''})`}`);
    }

    show?.write('batch-end', { passed: ran - failed, failed, stopped: stopping });

    // a live run can be turned into a recording for the recorded mode
    if (!rec && saveRecording) fs.writeFileSync(path.resolve(saveRecording), JSON.stringify(saved, null, 2) + '\n');

    console.log(`\nbatch ${batchId}: ${ran - failed} passed, ${failed} failed (${mode})`);
    return 0; // a failing spec is a result, not a runner error
  } finally {
    release(role);
  }
}

// One spec, one `npx playwright test` with the JSON reporter.
async function runSpecLive(
  f: WebFlow,
  show: Show | null,
  opts: { resetBefore: boolean },
): Promise<{ ok: boolean; error: string | null; durationMs: number; errorContext: string | null; errors?: string[] }> {
  const be = process.env.BE_PORT ?? '4010';
  const payment = process.env.PAYMENT_PORT ?? '4021';
  const sellers = process.env.SELLERS_PORT ?? '4022';
  const shipping = process.env.SHIPPING_PORT ?? '4023';
  const web = process.env.WEB_PORT ?? '5173';
  const t0 = Date.now();
  if (opts.resetBefore) {
    await clearService(integrationUrls().payment);
    const unavailable = await resetBackendForSpec(`http://127.0.0.1:${be}`);
    if (unavailable) return { ok: false, error: unavailable, durationMs: Date.now() - t0, errorContext: null };
    await clearService(integrationUrls().shipping);
  }
  const serviceUrls = await readServiceUrls(`http://127.0.0.1:${be}`);
  const modes = await readIntegrationModes();
  const outFile = path.join(os.tmpdir(), `pw-${f.caseId}-${Date.now()}.json`);
  const screenPort = show ? await freePort() : null;
  const showEnv = show ? { QA_SHOW_RUN: show.dir, QA_SHOW_CASE: f.caseId, ...(screenPort ? { QA_SHOW_PORT: String(screenPort) } : {}) } : {};
  const reporter = show ? `json,${path.join(ROOT, 'runner', 'src', 'showreporter.ts')}` : 'json';
  const res = spawnSync(
    'npx',
    ['playwright', 'test', path.join(ROOT, f.file), '--config', path.join(webDir(), 'playwright.config.ts'), `--reporter=${reporter}`],
    { cwd: ROOT, encoding: 'utf8', timeout: 180_000, env: { ...process.env, ...showEnv, WEB_URL: `http://127.0.0.1:${web}`, API_URL: `http://127.0.0.1:${be}`, PAYMENT_URL: `http://127.0.0.1:${payment}`, SELLERS_URL: `http://127.0.0.1:${sellers}`, SHIPPING_URL: `http://127.0.0.1:${shipping}`, PLAYWRIGHT_JSON_OUTPUT_NAME: outFile } },
  );
  const durationMs = Date.now() - t0;
  if (serviceUrls) await restoreServiceUrls(`http://127.0.0.1:${be}`, serviceUrls);
  await restoreModes(modes);

  // A fresh page snapshot from this spec; older ones belong to earlier cases.
  const errorContext = () => findErrorContext(playwrightOutputDir(), t0);

  if (!fs.existsSync(outFile)) {
    const tail = ((res.stderr ?? '') + (res.stdout ?? '')).slice(-300).trim();
    return {
      ok: false,
      error: `playwright driver failed: ${stripAnsi(tail) || `npx playwright test exited with ${res.status}`}`,
      durationMs,
      errorContext: errorContext(),
    };
  }
  try {
    const j = JSON.parse(fs.readFileSync(outFile, 'utf8')) as {
      suites?: {
        specs?: { tests?: { results?: { status?: string; error?: { message?: string }; errors?: { message?: string }[] }[] }[] }[];
        suites?: unknown[];
      }[];
    };
    let count = 0;
    let allOk = true;
    let firstError: string | null = null;
    // every error of every failed test (soft assertions give several), in order
    const errors: string[] = [];
    const walkSuites = (suites: typeof j.suites) => {
      for (const s of suites ?? []) {
        for (const spec of s?.specs ?? []) {
          for (const t of spec.tests ?? []) {
            const r = t.results?.[0];
            if (!r) continue;
            count += 1;
            if (r.status !== 'passed') {
              allOk = false;
              if (!firstError && r.error?.message) firstError = stripAnsi(String(r.error.message));
              const all = r.errors?.length ? r.errors : r.error ? [r.error] : [];
              for (const e of all) if (e?.message) errors.push(stripAnsi(String(e.message)));
            }
          }
        }
        walkSuites(s?.suites as typeof j.suites);
      }
    };
    walkSuites(j.suites);
    fs.rmSync(outFile, { force: true });
    if (count === 0)
      return { ok: false, error: 'playwright reported no test results for this spec', durationMs, errorContext: errorContext() };
    return {
      ok: allOk,
      error: allOk ? null : firstError ?? 'playwright exited non-zero',
      durationMs,
      errorContext: allOk ? null : errorContext(),
      errors: allOk ? [] : errors,
    };
  } catch (e) {
    return {
      ok: false,
      error: `playwright driver failed: ${stripAnsi(String((e as Error).message))}`,
      durationMs,
      errorContext: errorContext(),
    };
  }
}
