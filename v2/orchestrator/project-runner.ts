// Project-mode Playwright execution.
//
// A project workspace runs its own spec files directly through the Playwright
// CLI against `e2e/web/playwright.config.mjs` inside the runner jail. It never
// calls TokenMart's `runner/src/webrun.ts` and never touches `/admin/reset`,
// `/admin/flags` or mock payment/shipping/sellers services. The runner jail
// receives the project's resolved `QA_ACTOR_*` test accounts and, for an
// allowlisted https staging target, a per-run loopback EgressProxy.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseSpecHeader } from '../../runner/src/webflows.ts';
import { resolveActorEnv, scrubSecrets, scrubSecretsDeep } from './actor-env.ts';
import { startTargetProxy, assertTargetEgress } from './target-egress.ts';
import {
  appendRegularFile,
  ensureRegularDirectory,
  readJsonFile,
  readOptionalRegularFileBytes,
  removeRegularFileIfPresent,
  resolveRegularFile,
  walkRegularFiles,
  writeRegularFile,
} from './safe-fs.ts';
import type { TargetProfile } from '../profile.ts';
import type { RunRecord } from './runner.ts';
import type { InfraErrorCode } from './infra-error.ts';

export type ProjectRunnerCommandResult = {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
};

export type ProjectRunnerCommand = (
  args: string[],
  envOverrides: Record<string, string | null | undefined>,
  opts: { controlDir?: string; extraWrite?: string[]; timeoutMs?: number; omitEnv?: string[] },
) => Promise<ProjectRunnerCommandResult>;

export type ProjectSpec = {
  relative: string;
  caseId: string;
  name: string;
};

export type ProjectRunnerOptions = {
  workspaceDir: string;
  controlDir?: string;
  profile: TargetProfile;
  runCommand: ProjectRunnerCommand;
  caseIds?: string[];
  allowedCaseIds?: ReadonlySet<string>;
  /**
   * Pre-run gate for each selected spec: a non-empty list of reasons refuses
   * the spec without running it (a failed record carries the reasons). The
   * runner jail holds runner-only test accounts, so callers must pass a check
   * that refuses specs reading the runner environment.
   */
  specPreflight: (spec: ProjectSpec) => string[];
  apiUrl?: string;
  webUrl?: string;
  allowRemoteTarget?: boolean;
  label?: string;
  artifactsDir: string;
  runsFile?: string | null;
  timeoutMs?: number;
  /** Keeps every error of a failed spec with its line in the record (`RunRecord.errors`), not only the first text. */
  failureDetails?: boolean;
};

const stamp = (iso: string): string => iso.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const stripAnsi = (value: string): string => value.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');

/** Every spec file under e2e/web with a parsed header, sorted in code-unit order. */
export function listProjectSpecs(workspaceDir: string): ProjectSpec[] {
  return walkRegularFiles(workspaceDir, 'e2e/web', (name) => name.endsWith('.spec.ts'))
    .filter((file) => !file.relative.split('/').some((segment) => segment === 'node_modules' || segment === '.mock-state'))
    .sort((a, b) => (a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0))
    .map((file) => {
      const header = parseSpecHeader(fs.readFileSync(file.abs, 'utf8'));
      return { relative: file.relative, caseId: header.caseId, name: header.name };
    });
}

/** Case types from the workspace's saved area cases (fail-closed: unknown cases are kept). */
function loadCaseTypes(workspaceDir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const file of walkRegularFiles(workspaceDir, 'work/cases', (name) => name.endsWith('.json'))) {
    const parsed = readJsonFile<{ cases?: Array<{ id?: unknown; type?: unknown }> }>(workspaceDir, file.relative);
    if (!parsed || !Array.isArray(parsed.cases)) continue;
    for (const entry of parsed.cases) {
      if (entry && typeof entry.id === 'string' && typeof entry.type === 'string') out.set(entry.id, entry.type);
    }
  }
  return out;
}

function findErrorContext(dir: string): string | null {
  try {
    const rootStat = fs.lstatSync(dir);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
  } catch {
    return null;
  }
  const stack = [dir];
  const found: Array<{ path: string; mtime: number }> = [];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const abs = path.join(current, entry.name);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(abs);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) stack.push(abs);
      else if (stat.isFile() && entry.name === 'error-context.md') found.push({ path: abs, mtime: stat.mtimeMs });
    }
  }
  found.sort((a, b) => b.mtime - a.mtime);
  return found[0]?.path ?? null;
}

type PlaywrightError = { message?: string; stack?: unknown; location?: { file?: unknown; line?: unknown } };
type PlaywrightReport = {
  suites?: unknown[];
  errors?: PlaywrightError[];
};

/**
 * The line of the spec an error points to. For one that a helper threw, it is the line
 * from which the spec called the helper, as the stack says; null when neither names one.
 */
function lineInSpec(error: PlaywrightError, specName: string): number | null {
  const isLine = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
  const { file, line } = error.location ?? {};
  if (typeof file === 'string' && path.basename(file) === specName) return isLine(line) ? line : null;
  if (typeof error.stack !== 'string') return null;
  for (const frame of stripAnsi(error.stack).split('\n')) {
    // `at open (/work/e2e/web/support.ts:12:9)`, `at /work/e2e/web/jobs-001.spec.ts:18:3`
    const at = /^\s*at (?:.*\()?([^()]+):(\d+):\d+\)?\s*$/.exec(frame);
    if (at && path.basename(at[1]) === specName && isLine(Number(at[2]))) return Number(at[2]);
  }
  return null;
}

/** Whether the code of the spec itself called something that is no function: the first frame of the stack is in the spec, and not in a helper, a library or the page. */
function isThrownInSpec(error: PlaywrightError, specName: string): boolean {
  if (!/^TypeError: [^\n]* is not a function(?:\n|$)/.test(stripAnsi(String(error.message)))) return false;
  if (typeof error.stack !== 'string') return typeof error.location?.file === 'string' && path.basename(error.location.file) === specName;
  const top = stripAnsi(error.stack).split('\n').find((line) => /^\s*at /.test(line)) ?? '';
  return path.basename(/^\s*at (?:.*\()?([^()]+):\d+:\d+\)?\s*$/.exec(top)?.[1] ?? '') === specName;
}

function summarizePlaywrightReport(report: PlaywrightReport, specName: string): {
  count: number;
  ok: boolean;
  errors: string[];
  /** For each of `errors`, the line of the spec. */
  lines: Array<number | null>;
  /** For each of `errors`, whether `isThrownInSpec`. */
  thrown: boolean[];
} {
  let count = 0;
  let ok = true;
  const errors: string[] = [];
  const lines: Array<number | null> = [];
  const thrown: boolean[] = [];
  const visit = (suites: unknown): void => {
    if (!Array.isArray(suites)) return;
    for (const rawSuite of suites) {
      if (!rawSuite || typeof rawSuite !== 'object') continue;
      const suite = rawSuite as {
        specs?: Array<{ tests?: Array<{ results?: Array<{ status?: string; error?: PlaywrightError; errors?: PlaywrightError[] }> }> }>;
        suites?: unknown[];
      };
      for (const spec of suite.specs ?? []) {
        for (const test of spec.tests ?? []) {
          const result = test.results?.[0];
          if (!result) continue;
          count += 1;
          if (result.status !== 'passed') {
            ok = false;
            const all = result.errors?.length ? result.errors : result.error ? [result.error] : [];
            for (const error of all) {
              if (!error?.message) continue;
              errors.push(stripAnsi(String(error.message)));
              lines.push(lineInSpec(error, specName));
              thrown.push(isThrownInSpec(error, specName));
            }
            if (all.length === 0 && result.status) {
              errors.push(`test ${result.status}`);
              lines.push(null);
              thrown.push(false);
            }
          }
        }
      }
      visit(suite.suites);
    }
  };
  visit(report.suites);
  for (const error of report.errors ?? []) {
    if (!error?.message) continue;
    errors.push(stripAnsi(String(error.message)));
    lines.push(lineInSpec(error, specName));
    thrown.push(isThrownInSpec(error, specName));
  }
  return { count, ok, errors, lines, thrown };
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

const toPosix = (value: string): string => value.split(path.sep).join('/');

/**
 * Run the selected project specs inside the runner jail and return one
 * standard RunRecord per spec file. The runtime URLs, runner-only actor
 * credentials and any remote-target proxy environment are passed only to the
 * jailed Playwright process; all returned output is scrubbed of actor values.
 *
 * The runner jail can write its output folder, so every host-side read,
 * write and removal there goes through safe-fs: a link planted by spec code
 * is never followed out of the folder (no host file is read into evidence or
 * overwritten by a log), and each spec passes `specPreflight` before it runs.
 */
export async function runProjectSpecs(opts: ProjectRunnerOptions): Promise<RunRecord[]> {
  const profile = opts.profile;
  if (typeof opts.specPreflight !== 'function') {
    throw new Error('runProjectSpecs requires a specPreflight check before any spec runs');
  }
  const workspaceDir = path.resolve(opts.workspaceDir);
  const apiUrl = profile.surfaces.api.enabled
    ? (opts.apiUrl ?? process.env.API_URL ?? profile.surfaces.api.base_url)
    : undefined;
  const webUrl = profile.surfaces.web.enabled
    ? (opts.webUrl ?? process.env.WEB_URL ?? profile.surfaces.web.base_url)
    : undefined;
  // Fail-closed target check before any spec starts, even when no spec runs.
  assertTargetEgress(profile, {
    allowRemoteTarget: opts.allowRemoteTarget,
    ...(apiUrl !== undefined ? { apiUrl } : {}),
    ...(webUrl !== undefined ? { webUrl } : {}),
  });
  const actor = resolveActorEnv(profile);
  let secrets = actor.secrets;
  const artifactsDir = path.resolve(opts.artifactsDir);
  // Host-side file operations are confined below this root: the workspace
  // when the output folder lives in it, otherwise the output folder's parent
  // (a private temp folder the jail cannot replace).
  const safeRoot = isInside(workspaceDir, artifactsDir) && artifactsDir !== workspaceDir
    ? workspaceDir
    : path.dirname(artifactsDir);
  const relToRoot = (abs: string): string => {
    const relative = path.relative(safeRoot, abs);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error(`project runner output path escapes its root: ${abs}`);
    }
    return toPosix(relative);
  };
  const runsFile = opts.runsFile ? path.resolve(opts.runsFile) : null;
  if (runsFile) relToRoot(runsFile);
  ensureRegularDirectory(safeRoot, relToRoot(artifactsDir));

  const configRel = resolveRegularFile(workspaceDir, 'e2e/web/playwright.config.mjs')
    ? 'e2e/web/playwright.config.mjs'
    : resolveRegularFile(workspaceDir, 'e2e/web/playwright.config.ts')
      ? 'e2e/web/playwright.config.ts'
      : null;
  if (!configRel) {
    throw new Error(`project web runner requires a regular non-symlink e2e/web/playwright.config.mjs or .ts in ${workspaceDir}`);
  }
  const configPath = path.join(workspaceDir, ...configRel.split('/'));
  const cliPath = path.join(workspaceDir, 'node_modules', '@playwright', 'test', 'cli.js');

  const allSpecs = listProjectSpecs(workspaceDir);
  const caseTypes = loadCaseTypes(workspaceDir);
  const surfaceAllows = (caseId: string): boolean => {
    const type = caseTypes.get(caseId);
    if (type === undefined) return true;
    return type === 'api' ? profile.surfaces.api.enabled : profile.surfaces.web.enabled;
  };
  let specs: ProjectSpec[];
  if (opts.caseIds !== undefined) {
    specs = [];
    for (const caseId of opts.caseIds) {
      for (const spec of allSpecs) if (spec.caseId === caseId && surfaceAllows(caseId)) specs.push(spec);
    }
  } else {
    specs = allSpecs.filter(
      (spec) => surfaceAllows(spec.caseId) && (!opts.allowedCaseIds || opts.allowedCaseIds.has(spec.caseId)),
    );
  }

  let proxy: Awaited<ReturnType<typeof startTargetProxy>> = null;
  try {
    proxy = await startTargetProxy(profile, {
      allowRemoteTarget: opts.allowRemoteTarget,
      ...(apiUrl !== undefined ? { apiUrl } : {}),
      ...(webUrl !== undefined ? { webUrl } : {}),
      job: `project-runner-${opts.label ?? 'suite'}`,
      ...(opts.controlDir ? { auditLog: path.join(opts.controlDir, 'egress.jsonl') } : {}),
    });
    if (proxy?.authToken) secrets = [...secrets, proxy.authToken];
    const baseEnv: Record<string, string | null | undefined> = {
      ...actor.env,
      ...(proxy?.env ?? {}),
      ...(apiUrl !== undefined ? { API_URL: apiUrl } : {}),
      ...(webUrl !== undefined ? { WEB_URL: webUrl } : {}),
    };
    const omittedEnv = [
      ...(apiUrl === undefined ? ['API_URL'] : []),
      ...(webUrl === undefined ? ['WEB_URL'] : []),
    ];
    const batchStartedAt = new Date().toISOString();
    const batchId = `${stamp(batchStartedAt)}_${opts.label ?? 'project'}_web-chromium`;
    const records: RunRecord[] = [];
    const seenByCase = new Map<string, number>();
    for (const spec of specs) {
      const caseId = spec.caseId || path.basename(spec.relative, '.spec.ts');
      const occurrence = (seenByCase.get(caseId) ?? 0) + 1;
      seenByCase.set(caseId, occurrence);
      const runId = `${stamp(batchStartedAt)}_${caseId}_${occurrence}_web-chromium`;
      const outDir = path.join(artifactsDir, runId);
      // Playwright deletes and recreates its outputDir; keep it a child of the
      // writable mount so Linux bwrap/container jails do not fail rmdir with EROFS.
      const pwOutRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-pw-output-'));
      const pwOutDir = path.join(pwOutRoot, 'output');
      try {
        const reportFile = path.join(outDir, 'playwright-report.json');
        const startedAt = new Date().toISOString();
        const startedMs = Date.now();
        let result: ProjectRunnerCommandResult;
        let refusal: string[] = [];
        // Failures around the test are marked; a failed assertion never is.
        let infraCode: InfraErrorCode | null = null;
        try {
          refusal = opts.specPreflight(spec);
        } catch (error) {
          refusal = [`spec preflight failed: ${error instanceof Error ? error.message : String(error)}`];
        }
        if (refusal.length > 0) {
          result = { status: null, stdout: '', stderr: '', timedOut: false };
        } else {
          try {
            result = await opts.runCommand(
              [
                cliPath,
                'test',
                path.join(workspaceDir, spec.relative),
                '--config',
                configPath,
                '--reporter=json',
              ],
              {
                ...baseEnv,
                PW_OUTPUT_DIR: pwOutDir,
                PLAYWRIGHT_JSON_OUTPUT_NAME: reportFile,
              },
              {
                ...(opts.controlDir ? { controlDir: opts.controlDir } : {}),
                extraWrite: [artifactsDir, pwOutRoot],
                timeoutMs: opts.timeoutMs ?? 180_000,
                ...(omittedEnv.length > 0 ? { omitEnv: omittedEnv } : {}),
              },
            );
          } catch (error) {
            infraCode = 'driver';
            result = {
              status: null,
              stdout: '',
              stderr: error instanceof Error ? error.message : String(error),
              timedOut: false,
            };
          }
        }
        const durationMs = Date.now() - startedMs;
        let ok = false;
        let errors: string[] = [];
        let errorLines: Array<number | null> = [];
        let errorsThrownInSpec: boolean[] = [];
        let reportBytes: Buffer | null = null;
        let reportError: string | null = null;
        if (refusal.length === 0) {
          try {
            reportBytes = readOptionalRegularFileBytes(safeRoot, relToRoot(reportFile), { maxBytes: 32 * 1024 * 1024 });
          } catch (error) {
            reportError = `playwright report is not a readable regular file: ${(error as Error).message}`;
          }
        }
        if (refusal.length > 0) {
          infraCode = 'spec_refused';
          errors = [`spec refused before execution: ${refusal.join('; ')}`];
        } else if (reportError !== null) {
          infraCode = 'driver';
          errors = [reportError];
        } else if (reportBytes !== null) {
          try {
            const report = JSON.parse(reportBytes.toString('utf8')) as PlaywrightReport;
            const summary = summarizePlaywrightReport(report, path.basename(spec.relative));
            errorLines = summary.lines;
            errorsThrownInSpec = summary.thrown;
            if (summary.count === 0) {
              infraCode = 'driver';
              errors = summary.errors.length > 0
                ? summary.errors
                : ['playwright reported no test results for this spec'];
              ok = false;
            } else {
              ok = summary.ok && result.status === 0 && !result.timedOut;
              errors = summary.errors;
              // Every test passed but the process did not: not a verdict on the app.
              if (summary.ok && result.status !== 0) infraCode = 'driver';
            }
          } catch (error) {
            infraCode = 'driver';
            errors = [`playwright driver wrote an invalid JSON report: ${(error as Error).message}`];
          }
        } else {
          infraCode = 'driver';
          const tail = stripAnsi(`${result.stderr}\n${result.stdout}`).trim().slice(-1500);
          errors = [
            result.timedOut
              ? `playwright timed out after ${Date.now() - startedMs}ms${tail ? `: ${tail}` : ''}`
              : `playwright driver failed: ${tail || `exited with ${result.status}`}`,
          ];
        }
        // A killed process is a timeout even when it left a report behind.
        if (result.timedOut) {
          infraCode = 'run_timeout';
          ok = false;
        }
        removeRegularFileIfPresent(safeRoot, relToRoot(reportFile));
        const scrubbedErrors = errors.map((error) => scrubSecrets(error, secrets));
        const errorMessage = ok ? null : scrubbedErrors[0] ?? scrubSecrets(`playwright exited with ${result.status}`, secrets);
        const logLines = [
          `spec: ${spec.relative}`,
          `result: ${ok ? 'PASSED' : 'FAILED'}`,
          ...scrubbedErrors.map((error, errorIndex) =>
            scrubbedErrors.length > 1 ? `error ${errorIndex + 1} of ${scrubbedErrors.length}: ${error}` : `error: ${error}`,
          ),
        ];
        const logAbs = path.join(outDir, 'playwright.log');
        writeRegularFile(safeRoot, relToRoot(logAbs), `${scrubSecrets(logLines.join('\n'), secrets)}\n`);

        const contextSource = ok || refusal.length > 0 ? null : findErrorContext(pwOutDir);
        let contextAbs: string | null = null;
        let pageText: string | null = null;
        if (contextSource) {
          let contextBytes: Buffer | null = null;
          try {
            const pwRelative = toPosix(path.relative(pwOutRoot, contextSource));
            contextBytes = readOptionalRegularFileBytes(pwOutRoot, pwRelative, { maxBytes: 4 * 1024 * 1024 });
          } catch {
            contextBytes = null;
          }
          if (contextBytes !== null) {
            contextAbs = path.join(outDir, 'error-context.md');
            const text = scrubSecrets(contextBytes.toString('utf8'), secrets);
            writeRegularFile(safeRoot, relToRoot(contextAbs), text);
            pageText = text.slice(0, 400);
          }
        }
        const relToWorkspace = (abs: string): string => {
          const relative = path.relative(workspaceDir, abs);
          return relative && !relative.startsWith('..') && !path.isAbsolute(relative)
            ? toPosix(relative)
            : abs;
        };
        const record = scrubSecretsDeep(
          {
            runId,
            batchId,
            startedAt,
            suite: opts.label ?? 'project',
            caseId,
            flow: path.basename(spec.relative),
            platform: 'web-chromium',
            surface: 'web',
            build: process.env.BUILD_ID ?? 'dev',
            ok,
            error: errorMessage,
            logPath: relToWorkspace(logAbs),
            failureClass: null,
            durationMs,
            ...(contextAbs ? { contextPath: relToWorkspace(contextAbs), pageText } : {}),
            backendMode: 'none',
            mode: 'live',
            env: 'local',
            resetBefore: false,
            resetReason: 'project-mode',
            ...(opts.failureDetails === true && !ok
              ? { errors: scrubbedErrors.map((message, index) => ({ message, line: errorLines[index] ?? null, ...(errorsThrownInSpec[index] === true ? { thrown_in_spec: true as const } : {}) })) }
              : {}),
            ...(infraCode && !ok
              ? {
                  infraError: {
                    code: infraCode,
                    message: errorMessage ?? `${spec.relative} did not run`,
                    case_id: caseId,
                  },
                }
              : {}),
          } as RunRecord,
          secrets,
        );
        records.push(record);
        if (runsFile) appendRegularFile(safeRoot, relToRoot(runsFile), `${JSON.stringify(record)}\n`);
      } finally {
        fs.rmSync(pwOutRoot, { recursive: true, force: true });
      }
    }
    return records;
  } finally {
    await proxy?.close();
  }
}
