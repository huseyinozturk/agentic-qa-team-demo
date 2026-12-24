// Validity of the ClearLedger seeded bugs (bench-only): does ClearLedger's own
// test suite pass on a clean copy, and does each bug make exactly the named test
// fail, for the expected reason and as the first one?
//
// This says that the registry is fit to measure with. It is NOT a detection
// score of Entologiq: no generated test and no model is involved.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { withOverlay, appTreeSha256, type Overlay } from './overlay.ts';
import { cell, errorText, gitState, prepareOutDir, reportLine, toJson, writeOutput } from './outputs.ts';
import { loadSeededBugs, type BugSurface, type SeededBug, type SeededBugRegistry } from './registry.ts';

export const VALIDITY_FILES = ['validity.json', 'validity.md'] as const;
export const CLEAN_TEST_FILES = ['test/smoke.test.ts', 'test/adversarial.test.ts', 'test/ui.e2e.test.ts'] as const;
const TEST_FILE_TIMEOUT_MS = 10 * 60_000;
const GRACE_MS = 5_000;
const MAX_OUTPUT_CHARS = 16 * 1024 * 1024;
const NOTE = 'Bug-registry validity: ClearLedger\'s own tests notice every seeded bug. This is NOT Entologiq\'s detection score.';

export type TapTest = { name: string; ok: boolean; skipped: boolean; error: string };
export type TapResult = {
  tests: TapTest[];
  /** How many top-level tests the run says it had, printed after the last one as `1..N`; null when that line is missing. */
  plan: number | null;
};
/** `status` is null when a signal ended the run. */
export type TestFileRun = TapResult & { status: number | null; timedOut: boolean; output: string };

export type CleanFileResult = { file: string; passed: boolean; tests: number; reason: string | null };
export type BugValidity = {
  id: string;
  surface: BugSurface;
  target_tests: SeededBug['target_tests'];
  valid: boolean;
  /** Why the bug is not valid; null for a valid one. */
  reason: string | null;
  /** First line of the error the target test failed with. */
  error: string | null;
  duration_ms: number;
};
export type ValidityReport = {
  kind: 'clearledger-bug-registry-validity';
  label: 'bench-only';
  note: string;
  generated_at: string;
  node: string;
  platform: string;
  git_commit: string | null;
  git_dirty: boolean | null;
  registry_sha256: string;
  app_sha256: string;
  valid: boolean;
  registry_total_bugs: number;
  total_bugs: number;
  valid_bugs: number;
  clean: CleanFileResult[];
  /** Empty when the clean copy already failed: nothing could be concluded from a bug then. */
  bugs: BugValidity[];
};

export type ValidityOptions = {
  /** Without it, nothing is written. */
  outDir?: string;
  registry?: SeededBugRegistry;
  /** Only these bugs, for a quick check of the runner itself. */
  bugIds?: readonly string[];
  cleanFiles?: readonly string[];
  concurrency?: number;
  timeoutMs?: number;
  onProgress?: (message: string) => void;
};

// ------------------------------------------------------------------ the TAP

const unescapeTap = (text: string): string => text.replace(/\\([\\#])/g, '$1');

/** The `error:` of one diagnostic block: a quoted line, or a YAML block such as `|-` or `>`. */
function errorOf(block: readonly string[]): string {
  const start = block.findIndex((line) => line.startsWith('  error: '));
  if (start === -1) return '';
  const value = block[start].slice('  error: '.length);
  if (!/^[|>][-+]?$/.test(value)) return value.replace(/^(['"`])([\s\S]*)\1$/, '$2').replace(/\\(['"`\\])/g, '$1');
  const lines: string[] = [];
  for (const line of block.slice(start + 1)) {
    if (line.trim() !== '' && !line.startsWith('    ')) break;
    lines.push(line.slice(4));
  }
  return lines.join('\n').trim();
}

/** The top-level tests of a `node --test --test-reporter=tap` run, in the order they ran, and its plan. */
export function parseTap(output: string): TapResult {
  const lines = output.split(/\r?\n/);
  const tests: TapTest[] = [];
  let plan: number | null = null;
  for (let index = 0; index < lines.length; index++) {
    const planned = /^1\.\.(\d+)$/.exec(lines[index]);
    if (planned) plan = Number(planned[1]);
    const result = /^(not )?ok \d+ - (.*?)( # (?:SKIP|TODO)\b.*)?$/.exec(lines[index]);
    if (!result) continue;
    let block: string[] = [];
    if (lines[index + 1] === '  ---') {
      const end = lines.indexOf('  ...', index + 2);
      block = lines.slice(index + 2, end === -1 ? lines.length : end);
      index = end === -1 ? lines.length : end;
    }
    tests.push({ name: unescapeTap(result[2]), ok: !result[1], skipped: result[3] !== undefined, error: errorOf(block) });
  }
  return { tests, plan };
}

/** Null when the run ended by itself and its output is complete: a part of the results proves nothing. */
function unfinished(run: TestFileRun): string | null {
  if (run.timedOut) return 'the test file did not finish in time';
  if (run.status === null) return 'a signal ended the test run';
  if (run.tests.length === 0) return `no test ran: ${run.output.slice(-400) || 'no output'}`;
  if (run.plan === null) return 'the test output is cut off: its plan is missing';
  if (run.plan !== run.tests.length) return `the test output is not complete: ${run.tests.length} results, but a plan of ${run.plan}`;
  return null;
}

/** Null when the bug shows as documented; else why the run proves nothing. */
export function targetProblem(run: TestFileRun, targets: readonly string[], expectedFailure: string): string | null {
  const incomplete = unfinished(run);
  if (incomplete !== null) return incomplete;
  for (const target of targets) {
    const at = run.tests.findIndex((entry) => entry.name === target);
    if (at === -1) return `the target test did not run: ${target}`;
    const before = run.tests.slice(0, at).find((entry) => (!entry.ok || entry.skipped) && !targets.includes(entry.name));
    if (before) return `an earlier test did not pass: ${before.name}`;
    const { ok, skipped, error } = run.tests[at];
    if (skipped) return `the target test was skipped: ${target}`;
    if (ok) return `the bug survived the target test: ${target}`;
    if (!new RegExp(expectedFailure).test(error)) return `the target test failed for another reason: ${error || 'no error was reported'}`;
  }
  return null;
}

/** Null when every test of the file ran and passed. */
export function cleanProblem(run: TestFileRun): string | null {
  const incomplete = unfinished(run);
  if (incomplete !== null) return incomplete;
  const bad = run.tests.find((entry) => !entry.ok || entry.skipped);
  if (bad) return `${bad.skipped ? 'skipped' : 'failed'}: ${bad.name}${bad.error ? `: ${bad.error}` : ''}`;
  return run.status === 0 ? null : `every test passed but the run ended with ${run.status}`;
}

// ------------------------------------------------------------------ one run

/** Enough to find Node's and Playwright's own files; no credential and no setting of a local ClearLedger. */
const ENV_KEYS = ['PATH', 'HOME', 'LANG', 'CI', 'PLAYWRIGHT_BROWSERS_PATH', 'XDG_CACHE_HOME'] as const;

/** The test file, its server and its browser are one process group, so that they end together. */
function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    if (child.pid !== undefined) process.kill(-child.pid, signal);
  } catch {
    // The group is already gone.
  }
}

const live = new Set<ChildProcess>();
function killLive(): void {
  for (const child of live) signalGroup(child, 'SIGKILL');
}

async function runTestFile(overlay: Overlay, file: string, timeoutMs: number): Promise<TestFileRun> {
  const tmp = fs.mkdtempSync(path.join(overlay.root, 'tmp-'));
  const env: NodeJS.ProcessEnv = { TMPDIR: tmp };
  for (const key of ENV_KEYS) if (process.env[key] !== undefined) env[key] = process.env[key];
  const child = spawn(process.execPath, ['--test', '--test-reporter=tap', path.join('demo-app', file)], {
    cwd: overlay.root,
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // Before the hook that removes the copy these processes still write to.
  if (live.size === 0) process.prependListener('exit', killLive);
  live.add(child);
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    if (stdout.length < MAX_OUTPUT_CHARS) stdout += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-4_000);
  });
  let timedOut = false;
  const timers = [setTimeout(() => {
    timedOut = true;
    signalGroup(child, 'SIGTERM');
    timers.push(setTimeout(() => signalGroup(child, 'SIGKILL'), GRACE_MS));
  }, timeoutMs)];
  try {
    const status = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve(code));
    });
    return { status, timedOut, ...parseTap(stdout), output: `${stdout.slice(-4_000)}\n${stderr}`.trim() };
  } finally {
    for (const timer of timers) clearTimeout(timer);
    signalGroup(child, 'SIGKILL');
    if (live.delete(child) && live.size === 0) process.off('exit', killLive);
  }
}

/** Runs the jobs side by side and keeps their order. */
async function pool<T, R>(items: readonly T[], size: number, job: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await job(items[index]);
    }
  }));
  return results;
}

async function checkBug(bug: SeededBug, timeoutMs: number): Promise<BugValidity> {
  const started = Date.now();
  let problem: string | null = null;
  let error: string | null = null;
  try {
    await withOverlay({ bug }, async (overlay) => {
      for (const file of new Set(bug.target_tests.map((target) => target.file))) {
        const run = await runTestFile(overlay, file, timeoutMs);
        const targets = bug.target_tests.filter((target) => target.file === file).map((target) => target.name);
        error ??= run.tests.find((entry) => entry.name === targets[0])?.error || null;
        problem ??= targetProblem(run, targets, bug.expected_failure);
      }
    });
  } catch (cause) {
    problem = `the run failed: ${errorText(cause)}`;
  }
  return {
    id: bug.id,
    surface: bug.surface,
    target_tests: bug.target_tests,
    valid: problem === null,
    reason: problem === null ? null : reportLine(problem),
    error: error === null ? null : reportLine(error),
    duration_ms: Date.now() - started,
  };
}

// ------------------------------------------------------------------ the report

export function validityMarkdown(report: ValidityReport): string {
  return [
    '# ClearLedger bug-registry validity (bench-only)',
    '',
    `**${NOTE}**`,
    '',
    `- Result: ${report.valid ? 'VALID' : 'NOT VALID'}, ${report.valid_bugs}/${report.total_bugs} bugs valid (registry: ${report.registry_total_bugs})`,
    `- Generated: ${report.generated_at}, Node ${report.node} on ${report.platform}`,
    `- Commit: ${report.git_commit ?? 'unknown'}${report.git_dirty ? ' with uncommitted changes' : ''}`,
    `- Registry SHA-256: ${report.registry_sha256}`,
    `- Application SHA-256: ${report.app_sha256}`,
    '',
    '## Clean copy',
    '',
    '| Test file | Tests | Result |',
    '| --- | ---: | --- |',
    ...report.clean.map((entry) => `| ${cell(entry.file)} | ${entry.tests} | ${entry.passed ? 'passed' : cell(entry.reason ?? 'failed')} |`),
    '',
    '## Seeded bugs',
    '',
    ...(report.bugs.length === 0
      ? ['Not run: the clean copy did not pass.']
      : [
          '| Bug | Surface | Target test | Valid | Error of the target test, or why not valid |',
          '| --- | --- | --- | --- | --- |',
          ...report.bugs.map((bug) =>
            `| ${bug.id} | ${bug.surface} | ${cell(bug.target_tests.map((target) => `${target.file}: ${target.name}`).join('; '))} | ${bug.valid ? 'yes' : 'NO'} | ${cell(bug.reason ?? bug.error ?? '')} |`),
        ]),
    '',
  ].join('\n');
}

export async function runValidity(opts: ValidityOptions = {}): Promise<ValidityReport> {
  const outDir = opts.outDir === undefined ? null : prepareOutDir(opts.outDir, VALIDITY_FILES);
  const registry = opts.registry ?? loadSeededBugs();
  const unknown = (opts.bugIds ?? []).filter((id) => !registry.bugs.some((bug) => bug.id === id));
  if (unknown.length > 0) throw new Error(`unknown bug id(s): ${unknown.join(', ')}`);
  const bugs = registry.bugs.filter((bug) => !opts.bugIds || opts.bugIds.includes(bug.id));
  if (bugs.length === 0) throw new Error('no bug to check');
  const timeoutMs = opts.timeoutMs ?? TEST_FILE_TIMEOUT_MS;
  // Browser runs starve each other on a small machine, and a starved run looks like an invalid bug.
  const concurrency = opts.concurrency ?? Math.max(1, Math.min(4, Math.floor(os.availableParallelism() / 2)));
  const progress = opts.onProgress ?? (() => {});
  const source = { app_sha256: appTreeSha256(), ...gitState() };

  progress('clean copy');
  const clean = await withOverlay({}, (overlay) =>
    pool(opts.cleanFiles ?? CLEAN_TEST_FILES, concurrency, async (file): Promise<CleanFileResult> => {
      const run = await runTestFile(overlay, file, timeoutMs);
      const problem = cleanProblem(run);
      progress(`clean copy: ${file}: ${problem === null ? `${run.tests.length} tests passed` : 'FAILED'}`);
      return { file, passed: problem === null, tests: run.tests.length, reason: problem === null ? null : reportLine(problem) };
    }));
  const cleanPassed = clean.length > 0 && clean.every((entry) => entry.passed);

  const results = cleanPassed
    ? await pool(bugs, concurrency, async (bug) => {
        const result = await checkBug(bug, timeoutMs);
        progress(`${bug.id}: ${result.valid ? 'valid' : `NOT VALID: ${result.reason}`}`);
        return result;
      })
    : [];
  const validBugs = results.filter((result) => result.valid).length;
  const report: ValidityReport = {
    kind: 'clearledger-bug-registry-validity',
    label: 'bench-only',
    note: NOTE,
    generated_at: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    ...source,
    registry_sha256: registry.sha256,
    valid: cleanPassed && validBugs === bugs.length,
    registry_total_bugs: registry.bugs.length,
    total_bugs: bugs.length,
    valid_bugs: validBugs,
    clean,
    bugs: results,
  };
  if (outDir !== null) {
    writeOutput(outDir, 'validity.json', toJson(report));
    writeOutput(outDir, 'validity.md', validityMarkdown(report));
  }
  return report;
}
