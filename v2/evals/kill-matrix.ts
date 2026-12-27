import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, stripVTControlCharacters } from 'node:util';
import { parseSpecHeader } from '../../runner/src/webflows.ts';
import { loadRegistry, SURFACES, type RegistryEntry } from '../../control/registry.ts';
import { controlDirFor } from '../orchestrator/workspace.ts';
import {
  firstErrorLine,
  withBrokerCaseRunner,
  type RunRecord,
} from '../orchestrator/runner.ts';
import { InfraError, isInfraError, type InfraErrorRecord } from '../orchestrator/infra-error.ts';
import {
  checkApiAlive,
  checkBundleDrift,
  preflightError,
  runPreflight,
  type PreflightResult,
  type PreflightRunner,
} from '../orchestrator/preflight.ts';
import { heldBackSpecs } from '../orchestrator/stage5/unverified.ts';
import { loadBuiltinTokenMartProfile, loadEffectiveProfile, type TargetProfile } from '../profile.ts';
import { reportLine } from './clearledger/outputs.ts';

export const FROZEN_BENCHMARK_BUGS = new Set(['BE-order-visible-to-others']);

export type KillMatrixRow = {
  bug_id: string;
  surface: string;
  killed_by: string[];
  flaky_excluded: string[];
  /** First error line of each kill: what failed, so a kill can be judged later. */
  kill_errors: Record<string, string | null>;
  /** Killers that failed again with the bug on and passed again with it off (only with confirmKills). */
  confirmed_by?: string[];
};

export type KillMatrixReport = {
  generated_at: string;
  workspace: string;
  surfaces: string[];
  repeat_clean: number;
  total_cases: number;
  /** Cases whose draft never passed its checks. They are no part of the suite and did not run. Only when there are some. */
  unverified_excluded?: string[];
  stable_cases: string[];
  flaky_excluded: string[];
  clean_failures: Record<string, {
    pass_count: number;
    fail_count: number;
    first_error_line: string | null;
  }>;
  total_bugs: number;
  killed_bugs: number;
  kill_rate: number;
  per_surface: Record<string, { total: number; killed: number; kill_rate: number }>;
  rows: KillMatrixRow[];
  /** Reported beside the kill rate and never part of it: the kill definition stays the same. */
  confirmation?: { repeats: number; confirmed_bugs: number; unconfirmed_bugs: string[] };
};

export type FlagController = {
  getFlags: () => Promise<Record<string, boolean>> | Record<string, boolean>;
  setFlags: (on: string[], off: string[]) => Promise<unknown> | unknown;
};

export type IntegrationModeMap = Partial<Record<'payment' | 'sellers' | 'shipping', string>>;

export type IntegrationModeController = {
  getModes: () => Promise<IntegrationModeMap> | IntegrationModeMap;
  setModes: (modes: IntegrationModeMap) => Promise<unknown> | unknown;
};

export type KillMatrixOptions = {
  workspaceDir: string;
  surfaces: string[];
  repeatClean?: number;
  /** Re-run every killer this many times with the bug on and again with it off. 0 (default): off. */
  confirmKills?: number;
  outDir?: string;
  apiUrl?: string;
  webUrl?: string;
  controlDir?: string;
  bugIds?: string[];
  caseIds?: string[];
  includeBenchmarkBug?: boolean;
  flagController?: FlagController;
  modeController?: IntegrationModeController;
  caseRunner?: (caseId: string) => Promise<RunRecord>;
  registry?: RegistryEntry[];
  onProgress?: (message: string) => void;
  /**
   * Target pre-flight and bundle drift checks. Default: the live
   * `runPreflight`; off when a caseRunner is injected (no live target).
   */
  preflight?: PreflightRunner | false;
  /** Target profile for pre-flight; default: the control folder's, then the built-in profile. */
  profile?: TargetProfile;
};

/** What a run that could not judge the application leaves behind: no kill rate. */
export type KillMatrixInvalid = {
  status: 'invalid';
  generated_at: string;
  workspace: string;
  surfaces: string[];
  infra_error: InfraErrorRecord;
};

function defaultApiUrl(): string {
  return process.env.API_URL ?? ['http:', '', `127.0.0.1:${process.env.BE_PORT ?? '4010'}`].join('/');
}

function defaultIntegrationUrls(): Record<'payment' | 'sellers' | 'shipping', string> {
  return {
    payment: ['http:', '', `127.0.0.1:${process.env.PAYMENT_PORT ?? '4021'}`].join('/'),
    sellers: ['http:', '', `127.0.0.1:${process.env.SELLERS_PORT ?? '4022'}`].join('/'),
    shipping: ['http:', '', `127.0.0.1:${process.env.SHIPPING_PORT ?? '4023'}`].join('/'),
  };
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A stack that cannot be read or switched voids the run: no result is a kill. */
const stackError = (message: string, cause?: unknown): InfraError =>
  new InfraError({ code: 'server_crash', message, stage: 'kill-matrix' }, { cause });

async function stackCall<T>(label: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (isInfraError(error)) throw error;
    throw stackError(`${label} failed: ${errorText(error)}`, error);
  }
}

function defaultModeController(): IntegrationModeController {
  const urls = defaultIntegrationUrls();
  const names: Array<'payment' | 'sellers' | 'shipping'> = ['payment', 'sellers', 'shipping'];
  return {
    async getModes() {
      const out: IntegrationModeMap = {};
      for (const name of names) {
        try {
          const res = await fetch(`${urls[name]}/admin/state`, { signal: AbortSignal.timeout(1500) });
          if (!res.ok) continue;
          const body = (await res.json()) as { mode?: unknown };
          if (typeof body.mode === 'string') out[name] = body.mode;
        } catch {
          /* service not running; skip */
        }
      }
      return out;
    },
    async setModes(modes) {
      const rejected: string[] = [];
      for (const name of names) {
        const mode = modes[name];
        if (!mode) continue;
        // Every name asked for here answered getModes, so a network failure
        // means the service died during the run.
        const response = await stackCall(`POST /admin/mode (${name})`, () =>
          fetch(`${urls[name]}/admin/mode`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode }),
            signal: AbortSignal.timeout(1500),
          }));
        // A running service that rejects the mode must not pass silently:
        // the stack would stay in a mode the run did not intend.
        if (!response.ok) rejected.push(`${name}=${mode} (HTTP ${response.status})`);
      }
      if (rejected.length > 0) throw stackError(`POST /admin/mode failed: ${rejected.join(', ')}`);
    },
  };
}

function defaultFlagController(apiUrl: string): FlagController {
  return {
    async getFlags() {
      return stackCall('GET /flags', async () => {
        const response = await fetch(`${apiUrl}/flags`);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const body = await response.json() as { flags?: Record<string, boolean> };
        if (!body.flags || typeof body.flags !== 'object') throw new Error('the response carries no flags');
        return body.flags;
      });
    },
    async setFlags(on, off) {
      await stackCall('POST /admin/flags', async () => {
        const response = await fetch(`${apiUrl}/admin/flags`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ on, off }),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
      });
    },
  };
}

/** The cases to run and the ones left out because their draft never passed its checks. Throws when nobody can say which those are. */
function discoverCases(workspaceDir: string, requested: string[] | undefined): { cases: string[]; unverified: string[] } {
  const dir = path.join(workspaceDir, 'e2e', 'web');
  const requestedSet = requested ? new Set(requested) : null;
  if (!fs.existsSync(dir)) throw new Error(`no web specs found in ${dir}`);
  const held = heldBackSpecs(workspaceDir);
  const cases = new Set<string>();
  for (const file of fs.readdirSync(dir).filter((entry) => /^[a-z0-9-]+\.spec\.ts$/.test(entry)).sort()) {
    const source = fs.readFileSync(path.join(dir, file), 'utf8');
    const header = parseSpecHeader(source);
    if (held.holds(`e2e/web/${file}`, source)) continue;
    if (header.caseId && (!requestedSet || requestedSet.has(header.caseId))) cases.add(header.caseId);
  }
  const unverified = held.case_ids.filter((id) => !requestedSet || requestedSet.has(id));
  if (cases.size === 0) throw new Error(`no web specs found matching the requested cases${unverified.length > 0 ? ` (left out as unverified: ${unverified.join(', ')})` : ''}`);
  return { cases: [...cases].sort(), unverified };
}

function validateOptions(opts: KillMatrixOptions): { surfaces: string[]; repeatClean: number; confirmKills: number } {
  const surfaces = [...new Set(opts.surfaces)];
  if (surfaces.length === 0 || surfaces.some((surface) => !SURFACES.includes(surface))) {
    throw new Error(`invalid surface; expected one of: ${SURFACES.join(', ')}`);
  }
  const repeatClean = opts.repeatClean ?? 3;
  if (!Number.isInteger(repeatClean) || repeatClean < 1) {
    throw new Error('--repeat-clean must be a positive integer');
  }
  const confirmKills = opts.confirmKills ?? 0;
  if (!Number.isInteger(confirmKills) || confirmKills < 0) {
    throw new Error('--confirm-kills must be zero or a positive integer');
  }
  return { surfaces, repeatClean, confirmKills };
}

function escapeCell(value: string): string {
  return value.replaceAll('|', '\\|').replace(/\r?\n/g, ' ');
}

function markdown(report: KillMatrixReport): string {
  const lines = [
    '# Bug-kill matrix',
    '',
    `Generated: ${report.generated_at}`,
    `Cases: ${report.total_cases}; stable: ${report.stable_cases.length}; flaky excluded: ${report.flaky_excluded.length}`,
    ...(report.unverified_excluded ? [`Unverified drafts, not part of the suite and not run: ${report.unverified_excluded.join(', ')}`] : []),
    `Overall kill rate: ${report.killed_bugs}/${report.total_bugs} (${report.kill_rate})`,
    ...(report.confirmation
      ? [`Confirmed kills (${report.confirmation.repeats} repeat(s) with the bug on and off): ${report.confirmation.confirmed_bugs}/${report.total_bugs}; unconfirmed: ${report.confirmation.unconfirmed_bugs.join(', ') || 'none'}`]
      : []),
    '',
    '## Per surface',
    '',
    '| Surface | Bugs | Killed | Kill rate |',
    '| --- | ---: | ---: | ---: |',
    ...Object.entries(report.per_surface).map(([surface, value]) =>
      `| ${escapeCell(surface)} | ${value.total} | ${value.killed} | ${value.kill_rate} |`),
    '',
    '## Noise floor',
    '',
    ...(report.flaky_excluded.length ? report.flaky_excluded.map((id) => `- ${id}`) : ['None']),
    '',
    '## Clean failures',
    '',
    '| Case | Passes | Failures | First error line |',
    '| --- | ---: | ---: | --- |',
    ...Object.entries(report.clean_failures).map(([id, value]) =>
      `| ${escapeCell(id)} | ${value.pass_count} | ${value.fail_count} | ${escapeCell(value.first_error_line ?? '')} |`),
    '',
    '## Per-bug matrix',
    '',
    '| Bug | Surface | Killed by | Flaky excluded |',
    '| --- | --- | --- | --- |',
    ...report.rows.map((row) =>
      `| ${escapeCell(row.bug_id)} | ${escapeCell(row.surface)} | ${escapeCell(row.killed_by.join(', ') || 'none')} | ${escapeCell(row.flaky_excluded.join(', ') || 'none')} |`),
    '',
  ];
  return lines.join('\n');
}

export async function runKillMatrix(opts: KillMatrixOptions): Promise<KillMatrixReport> {
  const { surfaces, repeatClean, confirmKills } = validateOptions(opts);
  const workspaceDir = path.resolve(opts.workspaceDir);
  const requestedBugIds = opts.bugIds ? new Set(opts.bugIds) : null;
  const sourceRegistry = opts.registry ?? loadRegistry();
  const registry = sourceRegistry
    .filter((entry) => entry.kind === 'bug' && surfaces.includes(entry.surface))
    .filter((entry) => opts.includeBenchmarkBug === true || !FROZEN_BENCHMARK_BUGS.has(entry.id))
    .filter((entry) => !requestedBugIds || requestedBugIds.has(entry.id));
  const outDir = path.resolve(opts.outDir ?? path.join(workspaceDir, 'work', 'eval'));
  const outputFile = (name: string): string => path.join(outDir, name);
  // What a spec prints is not trusted: it can hold a folder of this machine or a
  // secret, also one that color codes take apart.
  const safeErrorLine = (error?: string | null): string | null => {
    const line = firstErrorLine(error);
    return line === null ? null : reportLine(stripVTControlCharacters(line), { [workspaceDir]: '<workspace>', [outDir]: '<out>' });
  };
  const removeOutputs = (...names: string[]): void => {
    for (const name of names) fs.rmSync(outputFile(name), { force: true });
  };
  // A result of an earlier run must never be read as this run's.
  removeOutputs('kill-matrix.json', 'kill-matrix.md', 'kill-matrix.invalid.json');
  const { cases: caseList, unverified } = discoverCases(workspaceDir, opts.caseIds);
  const invalidate = (record: InfraErrorRecord): void => {
    removeOutputs('kill-matrix.json', 'kill-matrix.md');
    const invalid: KillMatrixInvalid = {
      status: 'invalid',
      generated_at: new Date().toISOString(),
      workspace: workspaceDir,
      surfaces,
      infra_error: record,
    };
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(outputFile('kill-matrix.invalid.json'), JSON.stringify(invalid, null, 2) + '\n');
  };
  const detectedControl = opts.controlDir ?? (fs.existsSync(controlDirFor(workspaceDir)) ? controlDirFor(workspaceDir) : undefined);

  const preflightRunner = opts.preflight ?? (opts.caseRunner ? false : runPreflight);
  let preflight: PreflightResult | null = null;
  let healthPath: string | undefined;
  if (preflightRunner !== false) {
    const profile = opts.profile ??
      (detectedControl ? loadEffectiveProfile(detectedControl) : null) ??
      loadBuiltinTokenMartProfile();
    healthPath = profile.surfaces.api.health_path;
    // Only explicit overrides: pre-flight resolves the rest itself, so a
    // defaulted URL never hides a port split or the profile's base_url.
    preflight = await preflightRunner({
      profile,
      ...(opts.apiUrl ? { apiUrl: opts.apiUrl } : {}),
      ...(opts.webUrl ? { webUrl: opts.webUrl } : {}),
    });
    if (!preflight.ok) {
      const failure = preflightError(preflight);
      invalidate(failure.record);
      throw failure;
    }
  }
  const apiUrl = preflight?.api_url ?? opts.apiUrl ?? defaultApiUrl();
  // The live API the results depend on: the pre-flighted one, else the one the
  // default flag controller switches.
  const liveApiUrl = preflight?.api_url ?? (opts.flagController || opts.caseRunner ? null : apiUrl);
  const assertNoBundleDrift = async (stage: string, bugId?: string): Promise<void> => {
    if (!preflight?.bundle_hash || !preflight.web_url) return;
    const drift = await checkBundleDrift(preflight.bundle_hash, preflight.web_url, {
      stage,
      ...(bugId ? { bug_id: bugId } : {}),
    });
    if (drift) throw new InfraError(drift);
  };
  const flags = opts.flagController ?? defaultFlagController(apiUrl);
  const modeCtrl = opts.modeController ?? (!opts.caseRunner && !opts.flagController ? defaultModeController() : null);
  const readStack = async (): Promise<{ originalFlags: Record<string, boolean>; originalModes: IntegrationModeMap | null }> => {
    try {
      return { originalFlags: await flags.getFlags(), originalModes: modeCtrl ? await modeCtrl.getModes() : null };
    } catch (error) {
      if (isInfraError(error)) invalidate(error.record);
      throw error;
    }
  };
  const { originalFlags, originalModes } = await readStack();
  const knownFlagIds = Object.keys(originalFlags).sort();
  const allFlagIds = knownFlagIds.length > 0 ? knownFlagIds : [...new Set(registry.map((entry) => entry.id))].sort();
  const knownFlagSet = new Set(knownFlagIds);
  if (knownFlagSet.size > 0) {
    const unknown = registry.map((entry) => entry.id).filter((id) => !knownFlagSet.has(id));
    if (unknown.length > 0) {
      throw new Error(`backend /flags does not recognize bug id(s): ${unknown.join(', ')}`);
    }
  }
  const flakyExcluded = new Set<string>();
  const cleanFailures: KillMatrixReport['clean_failures'] = {};

  const runWith = async (runCase: (caseId: string) => Promise<RunRecord>): Promise<KillMatrixReport> => {
    // A scratch or empty spec file (zero tests, or a header whose flow name the
    // runner refuses) is a defective spec, not a stack failure: in the clean
    // pass exclude that single case instead of voiding the rest of the suite.
    // Real infra errors (server_crash, timeout, bundle_drift, driver crash) and
    // any infra error during a bug/confirmation pass still void fail-closed.
    const isDefectiveSpecInCleanPass = (record: InfraErrorRecord): boolean =>
      (record.code === 'driver' && /playwright reported no test results/i.test(record.message)) ||
      (record.code === 'broker' && /invalid flow:/i.test(record.message));
    // A run that failed around the test is neither a clean failure nor a kill.
    const caseRunner = async (caseId: string, bugId?: string): Promise<RunRecord> => {
      const result = await runCase(caseId);
      if (result.infraError) {
        if (bugId === undefined && isDefectiveSpecInCleanPass(result.infraError)) {
          return { ...result, ok: false, error: result.error ?? result.infraError.message, infraError: undefined };
        }
        throw new InfraError({
          ...result.infraError,
          case_id: result.infraError.case_id ?? caseId,
          stage: result.infraError.stage ?? 'kill-matrix',
          ...(bugId ? { bug_id: bugId } : {}),
        });
      }
      return result;
    };
    await assertNoBundleDrift('kill-matrix');
    const clean = new Map<string, { pass_count: number; fail_count: number; first_error_line: string | null }>();
    if (modeCtrl && originalModes) {
      const resetModes: IntegrationModeMap = {};
      for (const [k, v] of Object.entries(originalModes)) {
        if (v && v !== 'none') resetModes[k as keyof IntegrationModeMap] = 'none';
      }
      if (Object.keys(resetModes).length > 0) await modeCtrl.setModes(resetModes);
    }
    await flags.setFlags([], allFlagIds);
    for (let pass = 0; pass < repeatClean; pass++) {
      opts.onProgress?.(`clean pass ${pass + 1}/${repeatClean} (${caseList.length} cases)`);
      for (const caseId of caseList) {
        const result = await caseRunner(caseId);
        const stats = clean.get(caseId) ?? { pass_count: 0, fail_count: 0, first_error_line: null };
        if (result.ok) stats.pass_count++;
        else {
          stats.fail_count++;
          stats.first_error_line ??= safeErrorLine(result.error);
          flakyExcluded.add(caseId);
        }
        clean.set(caseId, stats);
      }
    }
    for (const [caseId, stats] of clean) if (stats.fail_count > 0) cleanFailures[caseId] = stats;
    const stableCases = caseList.filter((caseId) => !flakyExcluded.has(caseId));
    const rows: KillMatrixRow[] = [];
    for (const [idx, bug] of registry.entries()) {
      opts.onProgress?.(`bug ${idx + 1}/${registry.length}: ${bug.id} (${stableCases.length} stable cases)`);
      await assertNoBundleDrift('kill-matrix', bug.id);
      await flags.setFlags([bug.id], allFlagIds.filter((id) => id !== bug.id));
      const killErrors = new Map<string, string | null>();
      for (const caseId of stableCases) {
        const result = await caseRunner(caseId, bug.id);
        if (!result.ok) killErrors.set(caseId, safeErrorLine(result.error));
      }
      const killedBy = [...killErrors.keys()].sort();
      // An intermittent case that happened to pass every clean run can fail
      // here for a reason of its own; only on/off repeats tell the two apart.
      const confirmed = new Set(killedBy);
      if (confirmKills > 0 && killedBy.length > 0) {
        const repeat = async (wantOk: boolean): Promise<void> => {
          for (const caseId of killedBy) {
            for (let i = 0; i < confirmKills && confirmed.has(caseId); i++) {
              if ((await caseRunner(caseId, bug.id)).ok !== wantOk) confirmed.delete(caseId);
            }
          }
        };
        await repeat(false);
        await flags.setFlags([], allFlagIds);
        await repeat(true);
      }
      rows.push({
        bug_id: bug.id,
        surface: bug.surface,
        killed_by: killedBy,
        flaky_excluded: [...flakyExcluded].sort(),
        kill_errors: Object.fromEntries(killedBy.map((caseId) => [caseId, killErrors.get(caseId) ?? null])),
        ...(confirmKills > 0 ? { confirmed_by: [...confirmed].sort() } : {}),
      });
    }
    const lastBugId = rows[rows.length - 1]?.bug_id;
    await assertNoBundleDrift('kill-matrix', lastBugId);
    // Nothing runs after the last bug to notice a crash during it.
    if (liveApiUrl) {
      const down = await checkApiAlive(liveApiUrl, healthPath, {
        stage: 'kill-matrix',
        ...(lastBugId ? { bug_id: lastBugId } : {}),
      });
      if (down) throw new InfraError(down);
    }
    rows.sort((a, b) => a.bug_id.localeCompare(b.bug_id));
    const totalBugs = rows.length;
    const killedBugs = rows.filter((row) => row.killed_by.length > 0).length;
    const perSurface: KillMatrixReport['per_surface'] = {};
    for (const surface of surfaces) {
      const surfaceRows = rows.filter((row) => row.surface === surface);
      const killed = surfaceRows.filter((row) => row.killed_by.length > 0).length;
      perSurface[surface] = {
        total: surfaceRows.length,
        killed,
        kill_rate: surfaceRows.length ? killed / surfaceRows.length : 0,
      };
    }
    const report: KillMatrixReport = {
      generated_at: new Date().toISOString(),
      workspace: workspaceDir,
      surfaces,
      repeat_clean: repeatClean,
      total_cases: caseList.length,
      ...(unverified.length > 0 ? { unverified_excluded: unverified } : {}),
      stable_cases: stableCases,
      flaky_excluded: [...flakyExcluded].sort(),
      clean_failures: cleanFailures,
      total_bugs: totalBugs,
      killed_bugs: killedBugs,
      kill_rate: totalBugs ? killedBugs / totalBugs : 0,
      per_surface: perSurface,
      rows,
      ...(confirmKills > 0
        ? {
            confirmation: {
              repeats: confirmKills,
              confirmed_bugs: rows.filter((row) => (row.confirmed_by ?? []).length > 0).length,
              unconfirmed_bugs: rows.filter((row) => row.killed_by.length > 0 && row.confirmed_by?.length === 0).map((row) => row.bug_id),
            },
          }
        : {}),
    };
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(outputFile('kill-matrix.json'), JSON.stringify(report, null, 2) + '\n');
    fs.writeFileSync(outputFile('kill-matrix.md'), markdown(report));
    return report;
  };

  let runError: { error: unknown } | null = null;
  try {
    if (opts.caseRunner) return await runWith(opts.caseRunner);
    return await withBrokerCaseRunner(
      workspaceDir,
      (runner) => runWith((caseId) => runner.run(caseId)),
      {
        apiUrl,
        webUrl: preflight?.web_url ?? opts.webUrl,
        controlDir: detectedControl,
        ...(opts.profile ? { profile: opts.profile } : {}),
      },
    );
  } catch (error) {
    runError = { error };
    // Written before the restore: a dead target can fail that too.
    if (isInfraError(error)) invalidate(error.record);
    throw error;
  } finally {
    // Restore flags and integration modes independently: a failed flag
    // restore must not leave the integrations in the reset mode, and a
    // restore failure must not hide the error that ended the run.
    const restoreErrors: unknown[] = [];
    const on = Object.entries(originalFlags).filter(([, enabled]) => enabled).map(([id]) => id);
    const off = Object.entries(originalFlags).filter(([, enabled]) => !enabled).map(([id]) => id);
    try {
      await flags.setFlags(on, off);
    } catch (error) {
      restoreErrors.push(error);
    }
    if (modeCtrl && originalModes && Object.keys(originalModes).length > 0) {
      try {
        await modeCtrl.setModes(originalModes);
      } catch (error) {
        restoreErrors.push(error);
      }
    }
    if (restoreErrors.length > 0) {
      const parts = [`kill matrix could not restore the stack: ${restoreErrors.map(errorText).join('; ')}`];
      if (runError) parts.push(`run failed first: ${errorText(runError.error)}`);
      const combined = new AggregateError(runError ? [runError.error, ...restoreErrors] : restoreErrors, parts.join('; '));
      // An infrastructure failure stays one, with the restore failure on it.
      if (runError && isInfraError(runError.error)) {
        const { record } = runError.error;
        const wrapped = new InfraError(
          {
            ...record,
            message: parts.join('; '),
            details: { ...record.details, restore_errors: restoreErrors.map(errorText) },
          },
          { cause: combined },
        );
        invalidate(wrapped.record);
        throw wrapped;
      }
      throw combined;
    }
  }
}

function parseCsv(value: string | undefined): string[] | undefined {
  return value === undefined ? undefined : value.split(',').map((item) => item.trim()).filter(Boolean);
}

export function parseKillMatrixArgs(args: string[]): KillMatrixOptions {
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      workspace: { type: 'string' },
      surfaces: { type: 'string' },
      'repeat-clean': { type: 'string' },
      'confirm-kills': { type: 'string' },
      'api-url': { type: 'string' },
      'web-url': { type: 'string' },
      'out-dir': { type: 'string' },
      bugs: { type: 'string' },
      cases: { type: 'string' },
      'include-benchmark-bug': { type: 'boolean', default: false },
    },
  });
  if (!values.workspace) {
    throw new Error('usage: kill-matrix.ts --workspace <dir> [--surfaces be,web] [--repeat-clean 3] [--confirm-kills 2]');
  }
  const rawRepeat = values['repeat-clean'];
  if (rawRepeat !== undefined && !/^[1-9][0-9]*$/.test(rawRepeat)) {
    throw new Error('--repeat-clean must be a positive integer');
  }
  const repeatClean = rawRepeat === undefined ? 3 : Number(rawRepeat);
  const rawConfirm = values['confirm-kills'];
  if (rawConfirm !== undefined && !/^[0-9]+$/.test(rawConfirm)) {
    throw new Error('--confirm-kills must be zero or a positive integer');
  }
  const surfaces = parseCsv(values.surfaces) ?? ['be', 'web'];
  return {
    workspaceDir: values.workspace,
    surfaces,
    repeatClean,
    ...(rawConfirm === undefined ? {} : { confirmKills: Number(rawConfirm) }),
    apiUrl: values['api-url'],
    webUrl: values['web-url'],
    outDir: values['out-dir'],
    bugIds: parseCsv(values.bugs),
    caseIds: parseCsv(values.cases),
    includeBenchmarkBug: values['include-benchmark-bug'] === true,
  };
}

async function main(): Promise<void> {
  const parsed = parseKillMatrixArgs(process.argv.slice(2));
  const report = await runKillMatrix({
    ...parsed,
    onProgress: (msg) => console.error(`[kill-matrix] ${msg}`),
  });
  const outDir = path.resolve(parsed.outDir ?? path.join(parsed.workspaceDir, 'work', 'eval'));
  console.log(`kill rate: ${report.killed_bugs}/${report.total_bugs} (${report.kill_rate})`);
  console.log(`wrote ${path.join(outDir, 'kill-matrix.json')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
