// ClearLedger kill matrix (bench-only): which seeded bugs do the generated specs
// of one workspace notice? Costs no model call.
//
//   --mode validity --out-dir <dir>
//       Checks the seeded bugs against ClearLedger's own tests (see validity.ts).
//   --mode specs --workspace <dir> --out-dir <dir> [--repeat-clean N]
//                [--bug <id> ...] [--case <id> ...] [--json]
//       Runs the workspace's specs against a clean copy and against each bug.
//
// Every run of a case gets its own server and data. A kill is only counted when
// a stable case fails in its test while the server is still healthy. Anything
// that breaks around the test, also a request without an answer on the clean
// copy, is an `infra_error`: it voids the whole run, which then leaves
// `kill-matrix.invalid.json` and no kill rate.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, stripVTControlCharacters } from 'node:util';
import { projectSpecPreflightProblems, runnerCommand } from '../../broker/tools.ts';
import { scrubSecrets } from '../../orchestrator/actor-env.ts';
import { InfraError, isInfraError, type InfraErrorRecord } from '../../orchestrator/infra-error.ts';
import { checkApiAlive, preflightError, runPreflight } from '../../orchestrator/preflight.ts';
import { listProjectSpecs, runProjectSpecs } from '../../orchestrator/project-runner.ts';
import { firstErrorLine, type RunRecord } from '../../orchestrator/runner.ts';
import { readJsonFile, readRegularFile, walkRegularFiles } from '../../orchestrator/safe-fs.ts';
import { heldBackSpecs } from '../../orchestrator/stage5/unverified.ts';
import { controlDirFor } from '../../orchestrator/workspace.ts';
import { loadEffectiveProfile, loadTargetProfile, type TargetProfile } from '../../profile.ts';
import { startAppServer } from './app-server.ts';
import { appTreeSha256, patchMatches, withOverlay } from './overlay.ts';
import { cell, errorText, gitState, isInside, prepareOutDir, realPathOf, refuseLinks, reportLine, sha256, toJson, writeOutput } from './outputs.ts';
import { APP_DIR, BUG_SURFACES, loadSeededBugs, type BugSurface, type SeededBug, type SeededBugRegistry } from './registry.ts';
import { runValidity, VALIDITY_FILES } from './validity.ts';
import { ROOT } from '../../../control/lib.ts';

const PROFILE_FILE = path.join(APP_DIR, 'qa-project.yaml');
const MATRIX_FILES = ['kill-matrix.json', 'kill-matrix.md'] as const;
const INVALID_FILE = 'kill-matrix.invalid.json';
const DEFAULT_REPEAT_CLEAN = 3;
const NOTE = 'Detection of seeded ClearLedger bugs by the generated specs of one workspace.';

/** The seeded test accounts, one actor per line, as documented in demo-app/README.md.
 * No real person has them. */
const DEMO_ACCOUNTS = {
  QA_TEST_CRED_EMPLOYEE_USER: 'alice@example.test', QA_TEST_CRED_EMPLOYEE_PASS: 'EmployeePass123!',
  QA_TEST_CRED_MANAGER_USER: 'bob@example.test', QA_TEST_CRED_MANAGER_PASS: 'ManagerPass123!',
  QA_TEST_CRED_MANAGER_SECOND_USER: 'noah@example.test', QA_TEST_CRED_MANAGER_SECOND_PASS: 'EngineeringPass123!',
  QA_TEST_CRED_MANAGER_OPERATIONS_USER: 'nadia@example.test', QA_TEST_CRED_MANAGER_OPERATIONS_PASS: 'OperationsPass123!',
  QA_TEST_CRED_FINANCE_USER: 'carol@example.test', QA_TEST_CRED_FINANCE_PASS: 'FinancePass123!',
} as const;

/** The request never got an answer. That is no assertion about the application. */
const CONNECTION_ERROR_RE = /\b(?:ECONNREFUSED|ECONNRESET|EPIPE|ERR_CONNECTION_[A-Z_]+|ERR_EMPTY_RESPONSE|socket hang up|fetch failed)\b/;

export type WorkspaceRef = { name: string; sha256: string };
export type FlakyCase = {
  case_id: string;
  reason: string;
  pass_count: number;
  fail_count: number;
  first_error_line: string | null;
};
export type SurfaceScore = { killed: number; total: number; kill_rate: number | null };
export type MatrixRow = {
  bug_id: string;
  surface: BugSurface;
  killed_by: string[];
  kills: Array<{ case_id: string; first_error_line: string | null }>;
};
type Provenance = {
  generated_at: string;
  git_commit: string | null;
  git_dirty: boolean | null;
  registry_sha256: string;
  profile_sha256: string;
  app_sha256: string;
};
export type ClearLedgerKillMatrix = Provenance & {
  kind: 'clearledger-kill-matrix';
  label: 'bench-only';
  status: 'valid';
  note: string;
  workspace: WorkspaceRef;
  /** True when --bug or --case left something out: not a score of the whole set. */
  partial: boolean;
  repeat_clean: number;
  total_cases: number;
  /** Cases whose draft never passed its checks. They are no part of the suite and did not run. Only when there are some. */
  unverified_excluded?: string[];
  stable_cases: string[];
  flaky_excluded: FlakyCase[];
  /** Specs without a `// case:` header cannot be selected and did not run. */
  specs_without_case: string[];
  registry_total_bugs: number;
  total_bugs: number;
  killed_bugs: number;
  kill_rate: number;
  per_surface: Record<BugSurface, SurfaceScore>;
  rows: MatrixRow[];
  /** Always empty here: one infrastructure error voids the run. */
  infra_errors: InfraErrorRecord[];
};
/** What a run that measured nothing leaves behind. It never holds a kill rate. */
export type ClearLedgerKillMatrixInvalid = {
  kind: 'clearledger-kill-matrix';
  label: 'bench-only';
  status: 'invalid';
  generated_at: string;
  workspace: WorkspaceRef | null;
  error: string;
  infra_error?: InfraErrorRecord;
  flaky_excluded?: FlakyCase[];
};

export type KillMatrixOptions = {
  workspaceDir: string;
  outDir: string;
  repeatClean?: number;
  bugIds?: readonly string[];
  caseIds?: readonly string[];
  registry?: SeededBugRegistry;
  caseTimeoutMs?: number;
  onProgress?: (message: string) => void;
};

/** The run ended without one case that passes every time on the clean application. */
class NoStableCaseError extends Error {
  readonly flaky: FlakyCase[];
  constructor(flaky: FlakyCase[]) {
    super(`no stable case: ${flaky.map((entry) => `${entry.case_id} ${entry.reason}`).join('; ')}`);
    this.name = 'NoStableCaseError';
    this.flaky = flaky;
  }
}

// ------------------------------------------------------------------ the input

/**
 * The real path of the workspace. Neither it nor its control folder may lie
 * behind a symlink, in the repository or around it.
 */
function openWorkspace(dir: string): string {
  const repoReal = realPathOf(ROOT);
  for (const [what, folder] of [['--workspace', path.resolve(dir)], ['the control folder of --workspace', controlDirFor(dir)]] as const) {
    refuseLinks(folder, what);
    const real = realPathOf(folder);
    if (isInside(repoReal, real) || isInside(real, repoReal)) throw new Error(`${what} must be outside the repository and must not contain it`);
  }
  const workspaceDir = realPathOf(dir);
  if (!fs.lstatSync(workspaceDir, { throwIfNoEntry: false })?.isDirectory()) throw new Error('--workspace must be an existing folder');
  return workspaceDir;
}

/**
 * Refuses a workspace that is not known to be one of this project, before any of
 * its specs runs. `initProjectWorkspace` writes all three marks; a TokenMart
 * bench workspace has no `mode: "project"` and no profile, and a missing or
 * unreadable mark counts as a foreign one.
 */
function assertOwnWorkspace(workspaceDir: string, controlDir: string, project: string): void {
  const mode = readJsonFile<{ mode?: unknown }>(controlDir, 'meta.json')?.mode;
  if (mode !== 'project') throw new Error(`the workspace is no project workspace (mode: ${mode === undefined ? 'none' : JSON.stringify(mode)}), so it is not one of "${project}"`);
  const marks: Array<[string, unknown]> = [
    ['stored profile', loadEffectiveProfile(controlDir)?.project],
    ['inputs/env-capabilities.json', readJsonFile<{ project?: unknown }>(workspaceDir, 'inputs/env-capabilities.json')?.project],
  ];
  for (const [mark, found] of marks) {
    if (found !== project) throw new Error(`the workspace is not one of "${project}": its ${mark} names ${found === undefined ? 'no project' : JSON.stringify(found)}`);
  }
}

/** SHA-256 over the names and contents of the workspace's own test code. */
function specTreeSha256(workspaceDir: string): string {
  const files = walkRegularFiles(workspaceDir, 'e2e/web')
    .filter((file) => !file.relative.split('/').some((segment) => segment === 'node_modules' || segment === '.mock-state'));
  return sha256(files.map((file) => `${JSON.stringify([file.relative, sha256(fs.readFileSync(file.abs))])}\n`).join(''));
}

function select<T>(all: readonly T[], idOf: (item: T) => string, wanted: readonly string[] | undefined, what: string): T[] {
  if (!wanted) return [...all];
  const unknown = wanted.filter((id) => !all.some((item) => idOf(item) === id));
  if (unknown.length > 0) throw new Error(`unknown ${what} id(s): ${unknown.join(', ')}`);
  return all.filter((item) => wanted.includes(idOf(item)));
}

// ------------------------------------------------------------------ one case

type Where = { stage: 'clean' | 'bug'; bug_id?: string; case_id: string };
type CaseResult = { ok: true } | { ok: false; error: string | null };
type Bench = { workspaceDir: string; profile: TargetProfile; caseTimeoutMs?: number };

/** One case against one fresh server. Throws an InfraError when the result says nothing about the application. */
async function runCase(bench: Bench, appDir: string, where: Where): Promise<CaseResult> {
  const { workspaceDir, profile } = bench;
  const infra = (record: InfraErrorRecord, cause?: unknown): InfraError => new InfraError({ ...record, ...where }, { cause });
  const controlDir = controlDirFor(workspaceDir);
  let server: Awaited<ReturnType<typeof startAppServer>>;
  try {
    server = await startAppServer({ appDir });
  } catch (error) {
    throw infra(isInfraError(error) ? error.record : { code: 'server_start', message: errorText(error) }, error);
  }
  const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-run-'));
  try {
    const target = { apiUrl: server.url, webUrl: server.url };
    const preflight = await runPreflight({ profile, ...target, env: {}, log: () => {} });
    if (!preflight.ok) throw infra(preflightError(preflight).record);
    if (preflight.mode !== 'same-origin') {
      throw infra({ code: 'preflight_failed', message: `pre-flight ran in ${preflight.mode} mode, not in same-origin mode` });
    }

    let records: RunRecord[] = [];
    let runError: unknown = null;
    try {
      // Not through the broker's case runner: it returns only the last record of
      // a case, which would hide a failure when a case has several specs.
      records = await runProjectSpecs({
        workspaceDir,
        controlDir,
        profile,
        ...target,
        caseIds: [where.case_id],
        specPreflight: (spec) => projectSpecPreflightProblems(workspaceDir, spec.relative, profile),
        runCommand: (args, env, opts) => runnerCommand(workspaceDir, args, env, { ...opts, controlDir, profile }),
        label: 'kill-matrix',
        artifactsDir: path.join(artifacts, 'artifacts'),
        runsFile: null,
        ...(bench.caseTimeoutMs === undefined ? {} : { timeoutMs: bench.caseTimeoutMs }),
      });
    } catch (error) {
      runError = error;
    }

    // First of all: a server that is gone explains every other failure.
    const ended = server.ended();
    if (ended !== null) throw infra({ code: 'server_crash', message: `ClearLedger ${ended} during the run` }, runError);
    const down = await checkApiAlive(server.url, profile.surfaces.api.health_path, where);
    if (down) throw infra(down, runError);
    if (runError !== null) {
      throw infra(isInfraError(runError) ? runError.record : { code: 'driver', message: errorText(runError) }, runError);
    }
    const broken = records.find((record) => record.infraError);
    if (broken?.infraError) throw infra(broken.infraError);
    if (records.length === 0) throw infra({ code: 'driver', message: 'no spec of the case ran' });

    const failed = records.filter((record) => !record.ok);
    if (failed.length === 0) return { ok: true };
    // Every failed spec, on the clean copy too: a failed assertion must not hide
    // that another request got no answer. A record has only the first error of its
    // spec; the log has all of them.
    for (const { error, logPath } of failed) {
      const log = logPath ? readRegularFile(artifacts, path.relative(artifacts, logPath)) : null;
      const unanswered = `${error ?? ''}\n${log ?? ''}`.split('\n').find((text) => CONNECTION_ERROR_RE.test(text));
      if (unanswered !== undefined) {
        throw infra({ code: 'server_crash', message: `a request got no answer, which is no verdict on the application: ${unanswered.trim()}` });
      }
    }
    return { ok: false, error: firstErrorLine(failed[0].error) };
  } finally {
    await server.stop();
    fs.rmSync(artifacts, { recursive: true, force: true });
  }
}

/** The runner reads the test accounts from the environment; what was there comes back afterwards. */
async function withDemoAccounts<T>(run: () => Promise<T>): Promise<T> {
  const before = Object.keys(DEMO_ACCOUNTS).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, DEMO_ACCOUNTS);
  try {
    return await run();
  } finally {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

// ------------------------------------------------------------------ the matrix

async function measure(
  bench: Bench,
  cases: readonly string[],
  bugs: readonly SeededBug[],
  repeatClean: number,
  line: (text: string | null) => string | null,
  progress: (message: string) => void,
): Promise<Pick<ClearLedgerKillMatrix, 'stable_cases' | 'flaky_excluded' | 'rows'>> {
  const flaky: FlakyCase[] = [];
  await withOverlay({ links: false }, async ({ appDir }) => {
    for (const caseId of cases) {
      const errors: Array<string | null> = [];
      for (let pass = 1; pass <= repeatClean; pass++) {
        const result = await runCase(bench, appDir, { stage: 'clean', case_id: caseId });
        progress(`clean ${caseId} ${pass}/${repeatClean}: ${result.ok ? 'passed' : 'FAILED'}`);
        if (result.ok === false) errors.push(line(result.error));
      }
      if (errors.length === 0) continue;
      const first = errors.find((error) => error !== null) ?? null;
      flaky.push({
        case_id: caseId,
        reason: `failed ${errors.length} of ${repeatClean} runs on the clean application`,
        pass_count: repeatClean - errors.length,
        fail_count: errors.length,
        first_error_line: first,
      });
    }
  });
  const stable = cases.filter((caseId) => !flaky.some((entry) => entry.case_id === caseId));
  if (stable.length === 0) throw new NoStableCaseError(flaky);

  const rows: MatrixRow[] = [];
  for (const bug of bugs) {
    const kills: MatrixRow['kills'] = [];
    await withOverlay({ bug, links: false }, async ({ appDir }) => {
      for (const caseId of stable) {
        const result = await runCase(bench, appDir, { stage: 'bug', bug_id: bug.id, case_id: caseId });
        if (result.ok === false) kills.push({ case_id: caseId, first_error_line: line(result.error) });
      }
    });
    rows.push({ bug_id: bug.id, surface: bug.surface, killed_by: kills.map((kill) => kill.case_id), kills });
    progress(`bug ${rows.length}/${bugs.length} ${bug.id}: ${kills.length > 0 ? `killed by ${kills.length} case(s)` : 'survived'}`);
  }
  return { stable_cases: stable, flaky_excluded: flaky, rows };
}

function score(rows: readonly MatrixRow[]): SurfaceScore {
  const killed = rows.filter((row) => row.kills.length > 0).length;
  return { killed, total: rows.length, kill_rate: rows.length === 0 ? null : killed / rows.length };
}

const percent = (rate: number | null): string => (rate === null ? 'n/a' : `${(rate * 100).toFixed(1)}%`);

export function killMatrixMarkdown(report: ClearLedgerKillMatrix): string {
  const kills = report.rows.flatMap((row) => row.kills.map((kill) => ({ bug: row.bug_id, ...kill })));
  return [
    '# ClearLedger kill matrix (bench-only)',
    '',
    NOTE,
    ...(report.partial ? ['', '**PARTIAL: only some bugs or cases were selected. This is no score of the whole set.**'] : []),
    '',
    `- Workspace: ${cell(report.workspace.name)} (SHA-256 of its test code: ${report.workspace.sha256})`,
    `- Generated: ${report.generated_at}`,
    `- Commit: ${report.git_commit ?? 'unknown'}${report.git_dirty ? ' with uncommitted changes' : ''}`,
    `- Registry SHA-256: ${report.registry_sha256}`,
    `- Profile SHA-256: ${report.profile_sha256}`,
    `- Application SHA-256: ${report.app_sha256}`,
    `- Cases: ${report.total_cases}, stable over ${report.repeat_clean} clean run(s): ${report.stable_cases.length}, excluded: ${report.flaky_excluded.length}`,
    ...(report.unverified_excluded ? [`- Unverified drafts, not part of the suite and not run: ${cell(report.unverified_excluded.join(', '))}`] : []),
    ...(report.specs_without_case.length > 0 ? [`- Specs without a case id, not run: ${cell(report.specs_without_case.join(', '))}`] : []),
    '',
    '## Killed bugs',
    '',
    '| Surface | Killed | Bugs | Kill rate |',
    '| --- | ---: | ---: | ---: |',
    ...BUG_SURFACES.map((surface) => {
      const { killed, total, kill_rate } = report.per_surface[surface];
      return `| ${surface} | ${killed} | ${total} | ${percent(kill_rate)} |`;
    }),
    `| total | ${report.killed_bugs} | ${report.total_bugs} | ${percent(report.kill_rate)} |`,
    '',
    '## Bug x case',
    '',
    `| Bug | Surface | ${report.stable_cases.map(cell).join(' | ')} |`,
    `| --- | --- | ${report.stable_cases.map(() => ':---:').join(' | ')} |`,
    ...report.rows.map((row) =>
      `| ${row.bug_id} | ${row.surface} | ${report.stable_cases.map((id) => (row.killed_by.includes(id) ? 'killed' : '-')).join(' | ')} |`),
    '',
    '## Kills',
    '',
    ...(kills.length === 0
      ? ['None.']
      : ['| Bug | Case | First error line |', '| --- | --- | --- |',
          ...kills.map((kill) => `| ${kill.bug} | ${cell(kill.case_id)} | ${cell(kill.first_error_line ?? '')} |`)]),
    '',
    '## Excluded cases',
    '',
    ...(report.flaky_excluded.length === 0
      ? ['None.']
      : ['| Case | Reason | First error line |', '| --- | --- | --- |',
          ...report.flaky_excluded.map((entry) => `| ${cell(entry.case_id)} | ${cell(entry.reason)} | ${cell(entry.first_error_line ?? '')} |`)]),
    '',
    '## Infrastructure errors',
    '',
    'None. One such error voids the run.',
    '',
  ].join('\n');
}

export async function runClearLedgerKillMatrix(opts: KillMatrixOptions): Promise<ClearLedgerKillMatrix> {
  const workspaceDir = openWorkspace(opts.workspaceDir);
  const controlDir = controlDirFor(workspaceDir);
  // A result of an earlier run must never be read as this run's.
  const outDir = prepareOutDir(opts.outDir, [...MATRIX_FILES, INVALID_FILE], [['workspace', workspaceDir], ['control folder', controlDir]]);
  const folders = { [workspaceDir]: '<workspace>', [controlDir]: '<control>', [opts.outDir]: '<out>', [outDir]: '<out>' };
  // Colors first: a test report may color a part of a password.
  const line = (text: string | null): string | null =>
    text === null ? null : reportLine(scrubSecrets(stripVTControlCharacters(text), Object.values(DEMO_ACCOUNTS)), folders);
  let workspace: WorkspaceRef | null = null;
  try {
    const repeatClean = opts.repeatClean ?? DEFAULT_REPEAT_CLEAN;
    if (!Number.isInteger(repeatClean) || repeatClean < 1) throw new Error('--repeat-clean must be a positive integer');
    const registry = opts.registry ?? loadSeededBugs();
    const profile = loadTargetProfile(PROFILE_FILE);
    assertOwnWorkspace(workspaceDir, controlDir, profile.project);
    const { case_ids: unverified, holds } = heldBackSpecs(workspaceDir);
    const specs = listProjectSpecs(workspaceDir).filter((spec) => !holds(spec.relative, readRegularFile(workspaceDir, spec.relative) ?? ''));
    const allCases = [...new Set(specs.map((spec) => spec.caseId).filter(Boolean))].sort();
    const leftOut = unverified.length > 0 ? ` (left out as unverified: ${unverified.join(', ')})` : '';
    if (allCases.length === 0) throw new Error(`the workspace has no spec with a case id in e2e/web${leftOut}`);
    const asked = unverified.filter((id) => opts.caseIds?.includes(id));
    if (asked.length > 0) throw new Error(`these cases are unverified, so their drafts are not measured: ${asked.join(', ')}`);
    const cases = select(allCases, (id) => id, opts.caseIds, 'case');
    const bugs = select(registry.bugs, (bug) => bug.id, opts.bugIds, 'bug');
    if (cases.length === 0 || bugs.length === 0) throw new Error('at least one case and one bug must be selected');
    // Known now rather than after an hour of runs.
    const unfit = bugs.filter((bug) => patchMatches(bug.patch) !== 1).map((bug) => bug.id);
    if (unfit.length > 0) throw new Error(`the clean text of these bugs does not occur exactly once: ${unfit.join(', ')}`);

    workspace = { name: path.basename(workspaceDir), sha256: specTreeSha256(workspaceDir) };
    const provenance = {
      ...gitState(),
      registry_sha256: registry.sha256,
      profile_sha256: sha256(fs.readFileSync(PROFILE_FILE)),
      app_sha256: appTreeSha256(),
    };
    const bench: Bench = { workspaceDir, profile, ...(opts.caseTimeoutMs === undefined ? {} : { caseTimeoutMs: opts.caseTimeoutMs }) };
    const measured = await withDemoAccounts(() => measure(bench, cases, bugs, repeatClean, line, opts.onProgress ?? (() => {})));
    if (specTreeSha256(workspaceDir) !== workspace.sha256) throw new Error('the test code of the workspace changed during the run');

    const total = score(measured.rows);
    const report: ClearLedgerKillMatrix = {
      kind: 'clearledger-kill-matrix',
      label: 'bench-only',
      status: 'valid',
      note: NOTE,
      generated_at: new Date().toISOString(),
      workspace,
      ...provenance,
      partial: cases.length < allCases.length || bugs.length < registry.bugs.length,
      repeat_clean: repeatClean,
      total_cases: cases.length,
      ...(unverified.length > 0 ? { unverified_excluded: unverified } : {}),
      stable_cases: measured.stable_cases,
      flaky_excluded: measured.flaky_excluded,
      specs_without_case: specs.filter((spec) => !spec.caseId).map((spec) => spec.relative),
      registry_total_bugs: registry.bugs.length,
      total_bugs: total.total,
      killed_bugs: total.killed,
      kill_rate: total.killed / total.total,
      per_surface: {
        api: score(measured.rows.filter((row) => row.surface === 'api')),
        web: score(measured.rows.filter((row) => row.surface === 'web')),
      },
      rows: measured.rows,
      infra_errors: [],
    };
    writeOutput(outDir, 'kill-matrix.json', toJson(report));
    writeOutput(outDir, 'kill-matrix.md', killMatrixMarkdown(report));
    return report;
  } catch (error) {
    for (const name of MATRIX_FILES) fs.rmSync(path.join(outDir, name), { force: true });
    const invalid: ClearLedgerKillMatrixInvalid = {
      kind: 'clearledger-kill-matrix',
      label: 'bench-only',
      status: 'invalid',
      generated_at: new Date().toISOString(),
      workspace,
      error: line(errorText(error))!,
      ...(isInfraError(error) ? { infra_error: cleanRecord(error.record, (text) => line(text)!) } : {}),
      ...(error instanceof NoStableCaseError ? { flaky_excluded: error.flaky } : {}),
    };
    writeOutput(outDir, INVALID_FILE, toJson(invalid));
    throw error;
  }
}

/** The record without its free-form details, which may hold paths of this machine. */
function cleanRecord({ details: _details, ...record }: InfraErrorRecord, line: (text: string) => string): InfraErrorRecord {
  return {
    ...record,
    message: line(record.message),
    ...(record.expected === undefined ? {} : { expected: line(record.expected) }),
    ...(record.found === undefined ? {} : { found: line(record.found) }),
  };
}

// ------------------------------------------------------------------ the command

export type KillMatrixCommand =
  | { mode: 'validity'; outDir: string; json: boolean }
  | { mode: 'specs'; workspaceDir: string; outDir: string; repeatClean: number; bugIds?: string[]; caseIds?: string[]; json: boolean };

const USAGE = [
  'usage: kill-matrix.ts --mode validity --out-dir <dir> [--json]',
  '       kill-matrix.ts --mode specs --workspace <dir> --out-dir <dir> [--repeat-clean N] [--bug <id> ...] [--case <id> ...] [--json]',
].join('\n');

export function parseKillMatrixArgs(args: string[]): KillMatrixCommand {
  const usage = (problem: string): never => {
    throw new Error(`${problem}\n${USAGE}`);
  };
  const { values, tokens } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    tokens: true,
    options: {
      mode: { type: 'string' },
      workspace: { type: 'string' },
      'out-dir': { type: 'string' },
      'repeat-clean': { type: 'string' },
      bug: { type: 'string', multiple: true },
      case: { type: 'string', multiple: true },
      json: { type: 'boolean', default: false },
    },
  });
  // `--bug a b` means the same as `--bug a --bug b`.
  const lists: Record<string, string[] | undefined> = { bug: values.bug?.slice(0, 0), case: values.case?.slice(0, 0) };
  let list: string[] | undefined;
  for (const token of tokens) {
    if (token.kind === 'option') {
      list = lists[token.name];
      if (list && token.value !== undefined) list.push(token.value);
    } else if (token.kind === 'positional') {
      if (!list) usage(`unexpected argument: ${token.value}`);
      else list.push(token.value);
    }
  }
  const outDir = values['out-dir'] ?? usage('--out-dir is required');
  if (values.mode === 'validity') {
    const extra = (['workspace', 'repeat-clean', 'bug', 'case'] as const).filter((name) => values[name] !== undefined);
    if (extra.length > 0) usage(`--mode validity always checks every bug and takes no --${extra.join(', --')}`);
    return { mode: 'validity', outDir, json: values.json };
  }
  if (values.mode !== 'specs') usage('--mode must be "validity" or "specs"');
  const repeat = values['repeat-clean'];
  if (repeat !== undefined && !/^[1-9]\d{0,2}$/.test(repeat)) usage('--repeat-clean must be a positive integer below 1000');
  return {
    mode: 'specs',
    workspaceDir: values.workspace ?? usage('--mode specs needs --workspace'),
    outDir,
    repeatClean: repeat === undefined ? DEFAULT_REPEAT_CLEAN : Number(repeat),
    ...(lists.bug ? { bugIds: lists.bug } : {}),
    ...(lists.case ? { caseIds: lists.case } : {}),
    json: values.json,
  };
}

async function main(): Promise<void> {
  const command = parseKillMatrixArgs(process.argv.slice(2));
  const onProgress = (message: string): void => console.error(`[clearledger] ${message}`);
  if (command.mode === 'validity') {
    const report = await runValidity({ outDir: command.outDir, onProgress });
    if (command.json) console.log(toJson(report).trimEnd());
    else {
      console.log(`bug-registry validity (bench-only, not a detection score): ${report.valid_bugs}/${report.total_bugs} bugs valid, clean copy ${report.clean.every((entry) => entry.passed) ? 'passed' : 'FAILED'}`);
      console.log(`wrote ${VALIDITY_FILES.join(' and ')} to ${path.resolve(command.outDir)}`);
    }
    if (!report.valid) process.exitCode = 1;
    return;
  }
  const report = await runClearLedgerKillMatrix({ ...command, onProgress });
  if (command.json) console.log(toJson(report).trimEnd());
  else {
    const { api, web } = report.per_surface;
    console.log(`kill matrix (bench-only${report.partial ? ', PARTIAL' : ''}): ${report.killed_bugs}/${report.total_bugs} bugs killed (${percent(report.kill_rate)}); api ${api.killed}/${api.total}, web ${web.killed}/${web.total}`);
    console.log(`wrote ${MATRIX_FILES.join(' and ')} to ${path.resolve(command.outDir)}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  // `process.exit` runs the exit handlers that stop every server and remove every copy.
  process.once('SIGINT', () => process.exit(130));
  process.once('SIGTERM', () => process.exit(143));
  main().catch((error) => {
    console.error(errorText(error));
    process.exitCode = 1;
  });
}
