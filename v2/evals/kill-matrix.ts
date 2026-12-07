import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { parseSpecHeader } from '../../runner/src/webflows.ts';
import { loadRegistry, SURFACES, type RegistryEntry } from '../../control/registry.ts';
import { controlDirFor } from '../orchestrator/workspace.ts';
import {
  firstErrorLine,
  withBrokerCaseRunner,
  type RunRecord,
} from '../orchestrator/runner.ts';

export const FROZEN_BENCHMARK_BUGS = new Set(['BE-order-visible-to-others']);

export type KillMatrixRow = {
  bug_id: string;
  surface: string;
  killed_by: string[];
  flaky_excluded: string[];
};

export type KillMatrixReport = {
  generated_at: string;
  workspace: string;
  surfaces: string[];
  repeat_clean: number;
  total_cases: number;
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
        let response: Response;
        try {
          response = await fetch(`${urls[name]}/admin/mode`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode }),
            signal: AbortSignal.timeout(1500),
          });
        } catch {
          continue; // service not running; skip
        }
        // A running service that rejects the mode must not pass silently:
        // the stack would stay in a mode the run did not intend.
        if (!response.ok) rejected.push(`${name}=${mode} (HTTP ${response.status})`);
      }
      if (rejected.length > 0) throw new Error(`POST /admin/mode failed: ${rejected.join(', ')}`);
    },
  };
}

function defaultFlagController(apiUrl: string): FlagController {
  return {
    async getFlags() {
      const response = await fetch(`${apiUrl}/flags`);
      if (!response.ok) throw new Error(`GET /flags failed with HTTP ${response.status}`);
      const body = await response.json() as { flags?: Record<string, boolean> };
      if (!body.flags || typeof body.flags !== 'object') throw new Error('GET /flags returned no flags');
      return body.flags;
    },
    async setFlags(on, off) {
      const response = await fetch(`${apiUrl}/admin/flags`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ on, off }),
      });
      if (!response.ok) {
        const text = await response.text();
        throw new Error(`POST /admin/flags failed with HTTP ${response.status}: ${text}`);
      }
    },
  };
}

function discoverCases(workspaceDir: string, requested: string[] | undefined): string[] {
  const dir = path.join(workspaceDir, 'e2e', 'web');
  const requestedSet = requested ? new Set(requested) : null;
  if (!fs.existsSync(dir)) throw new Error(`no web specs found in ${dir}`);
  const cases = new Set<string>();
  for (const file of fs.readdirSync(dir).filter((entry) => /^[a-z0-9-]+\.spec\.ts$/.test(entry)).sort()) {
    const header = parseSpecHeader(fs.readFileSync(path.join(dir, file), 'utf8'));
    if (header.caseId && (!requestedSet || requestedSet.has(header.caseId))) cases.add(header.caseId);
  }
  const result = [...cases].sort();
  if (result.length === 0) throw new Error('no web specs found matching the requested cases');
  return result;
}

function validateOptions(opts: KillMatrixOptions): { surfaces: string[]; repeatClean: number } {
  const surfaces = [...new Set(opts.surfaces)];
  if (surfaces.length === 0 || surfaces.some((surface) => !SURFACES.includes(surface))) {
    throw new Error(`invalid surface; expected one of: ${SURFACES.join(', ')}`);
  }
  const repeatClean = opts.repeatClean ?? 3;
  if (!Number.isInteger(repeatClean) || repeatClean < 1) {
    throw new Error('--repeat-clean must be a positive integer');
  }
  return { surfaces, repeatClean };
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
    `Overall kill rate: ${report.killed_bugs}/${report.total_bugs} (${report.kill_rate})`,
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
  const { surfaces, repeatClean } = validateOptions(opts);
  const workspaceDir = path.resolve(opts.workspaceDir);
  const caseList = discoverCases(workspaceDir, opts.caseIds);
  const requestedBugIds = opts.bugIds ? new Set(opts.bugIds) : null;
  const sourceRegistry = opts.registry ?? loadRegistry();
  const registry = sourceRegistry
    .filter((entry) => entry.kind === 'bug' && surfaces.includes(entry.surface))
    .filter((entry) => opts.includeBenchmarkBug === true || !FROZEN_BENCHMARK_BUGS.has(entry.id))
    .filter((entry) => !requestedBugIds || requestedBugIds.has(entry.id));
  const apiUrl = opts.apiUrl ?? defaultApiUrl();
  const flags = opts.flagController ?? defaultFlagController(apiUrl);
  const modeCtrl = opts.modeController ?? (!opts.caseRunner && !opts.flagController ? defaultModeController() : null);
  const originalFlags = await flags.getFlags();
  const originalModes = modeCtrl ? await modeCtrl.getModes() : null;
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

  const runWith = async (caseRunner: (caseId: string) => Promise<RunRecord>): Promise<KillMatrixReport> => {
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
          stats.first_error_line ??= firstErrorLine(result.error);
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
      await flags.setFlags([bug.id], allFlagIds.filter((id) => id !== bug.id));
      const killedBy = new Set<string>();
      for (const caseId of stableCases) {
        const result = await caseRunner(caseId);
        if (!result.ok) killedBy.add(caseId);
      }
      rows.push({
        bug_id: bug.id,
        surface: bug.surface,
        killed_by: [...killedBy].sort(),
        flaky_excluded: [...flakyExcluded].sort(),
      });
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
      stable_cases: stableCases,
      flaky_excluded: [...flakyExcluded].sort(),
      clean_failures: cleanFailures,
      total_bugs: totalBugs,
      killed_bugs: killedBugs,
      kill_rate: totalBugs ? killedBugs / totalBugs : 0,
      per_surface: perSurface,
      rows,
    };
    const outDir = path.resolve(opts.outDir ?? path.join(workspaceDir, 'work', 'eval'));
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'kill-matrix.json'), JSON.stringify(report, null, 2) + '\n');
    fs.writeFileSync(path.join(outDir, 'kill-matrix.md'), markdown(report));
    return report;
  };

  const detectedControl = opts.controlDir ?? (fs.existsSync(controlDirFor(workspaceDir)) ? controlDirFor(workspaceDir) : undefined);

  let runError: { error: unknown } | null = null;
  try {
    if (opts.caseRunner) return await runWith(opts.caseRunner);
    return await withBrokerCaseRunner(
      workspaceDir,
      (runner) => runWith((caseId) => runner.run(caseId)),
      { apiUrl, webUrl: opts.webUrl, controlDir: detectedControl },
    );
  } catch (error) {
    runError = { error };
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
      const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
      const parts = [`kill matrix could not restore the stack: ${restoreErrors.map(message).join('; ')}`];
      if (runError) parts.push(`run failed first: ${message(runError.error)}`);
      throw new AggregateError(runError ? [runError.error, ...restoreErrors] : restoreErrors, parts.join('; '));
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
      'api-url': { type: 'string' },
      'web-url': { type: 'string' },
      'out-dir': { type: 'string' },
      bugs: { type: 'string' },
      cases: { type: 'string' },
      'include-benchmark-bug': { type: 'boolean', default: false },
    },
  });
  if (!values.workspace) {
    throw new Error('usage: kill-matrix.ts --workspace <dir> [--surfaces be,web] [--repeat-clean 3]');
  }
  const rawRepeat = values['repeat-clean'];
  if (rawRepeat !== undefined && !/^[1-9][0-9]*$/.test(rawRepeat)) {
    throw new Error('--repeat-clean must be a positive integer');
  }
  const repeatClean = rawRepeat === undefined ? 3 : Number(rawRepeat);
  const surfaces = parseCsv(values.surfaces) ?? ['be', 'web'];
  return {
    workspaceDir: values.workspace,
    surfaces,
    repeatClean,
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
