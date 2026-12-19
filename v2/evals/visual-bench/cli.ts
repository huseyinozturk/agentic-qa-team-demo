// The end-to-end visual bench CLI (bench-only, `$0`).
//
//   node v2/evals/visual-bench/cli.ts serve --scenario <id> [--port 5174]
//   node v2/evals/visual-bench/cli.ts setup --workspace <dir> [--port 0]
//   node v2/evals/visual-bench/cli.ts run --workspace <dir> (--scenario <id> | --all) [--json]
//
// `serve` starts the bench server for one scenario (for a person or a manual
// `visual-check`). `setup` captures the four Golden Design PNGs from an
// ephemeral clean server through the same jailed capture as `visual-check`
// and writes `inputs/visual-refs/` into an external workspace. `run` starts
// an ephemeral server per scenario, proves the scenario did not change
// during the capture, runs `runVisualCheck` with Step 2 on the deterministic
// fake comparer, and grades the result with `scoreVisualBenchRun`.
//
// Nothing here calls a paid or external model: the comparer is always the
// in-memory fake, so the Step 2 numbers test the bench harness only. Live
// Step 2 detection on this bench is `[not measured: pending owner approval]`.
//
// Exit codes: 0 every scenario passed, 1 a scenario did not meet its
// expectations, 3 invalid input or an infrastructure error.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { EXIT_CODES } from '../../exit-codes.ts';
import { readOptionalRegularFileBytes, writeRegularFile } from '../../orchestrator/safe-fs.ts';
import {
  VISUAL_REFS_DIR,
  VISUAL_SCREENS_FILE,
  VisualCheckError,
  assertVisualWorkspace,
  captureScreenInJail,
  evaluateSanityChecks,
  inspectPng,
  loadVisualRefs,
  resolveScreenUrl,
  runVisualCheck,
  type CaptureScreenFn,
  type VisualCheckReport,
} from '../../visual-check.ts';
import { createFakeVisualComparer } from '../../visual-compare.ts';
import {
  VISUAL_BENCH_SCENARIO_IDS,
  VISUAL_BENCH_SCREENS,
  VISUAL_BENCH_SCREENS_JSON,
  VisualBenchError,
  getVisualBenchScenario,
  scoreVisualBenchRun,
  type VisualBenchRunScore,
} from './registry.ts';
import {
  DEFAULT_VISUAL_BENCH_PORT,
  fetchVisualBenchState,
  startVisualBenchServer,
  type VisualBenchState,
} from './server.ts';

export const VISUAL_BENCH_CLEAN_SCENARIO = 'visual-clean';

const USAGE = [
  'usage:',
  '  node v2/evals/visual-bench/cli.ts serve --scenario <id> [--port 5174]',
  '  node v2/evals/visual-bench/cli.ts setup --workspace <dir> [--port 0]',
  '  node v2/evals/visual-bench/cli.ts run --workspace <dir> (--scenario <id> | --all) [--json]',
  `scenarios: ${VISUAL_BENCH_SCENARIO_IDS.join(', ')}`,
].join('\n');

function benchFail(message: string): never {
  throw new VisualBenchError(`visual bench refused: ${message}`);
}

function sha256Hex(bytes: Buffer | string): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sameState(a: VisualBenchState, b: VisualBenchState): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Read the server state and prove it is the scenario this server was started with. */
async function verifiedState(url: string, expected: VisualBenchState, when: string): Promise<VisualBenchState> {
  let state: VisualBenchState;
  try {
    state = await fetchVisualBenchState(url);
  } catch (error) {
    benchFail(`could not read the bench state ${when}: ${errorMessage(error)}`);
  }
  if (!sameState(state, expected)) benchFail(`the bench state changed ${when}: ${JSON.stringify(state)} (expected ${JSON.stringify(expected)})`);
  return state;
}

/** Assert a target file under `ws`, if it exists, is a single-link regular file (never a symlink, hardlink or special file). */
function assertReplaceableRefFile(ws: string, relative: string): void {
  const target = path.join(ws, relative);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink > 1) {
    benchFail(`${relative} must be a regular file, not a symlink, hardlink or special file (refused)`);
  }
}

/** `inputs/`, `inputs/visual-refs/`, and any existing target files must be real and unlinked (refused before any capture). */
function assertRefsDirectories(ws: string): void {
  let current = ws;
  for (const segment of VISUAL_REFS_DIR.split('/')) {
    current = path.join(current, segment);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) benchFail(`${path.relative(ws, current)} must be a real directory, not a symlink`);
  }
  assertReplaceableRefFile(ws, VISUAL_SCREENS_FILE);
  for (const screen of VISUAL_BENCH_SCREENS) {
    assertReplaceableRefFile(ws, `${VISUAL_REFS_DIR}/${screen.design_ref}`);
  }
}

/** Write a workspace file through a temporary sibling and a rename; refuses symlinks, hardlinks and special files. */
function atomicWrite(ws: string, relative: string, content: string | Buffer): void {
  const dir = path.posix.dirname(relative);
  const tmpRelative = `${dir}/.${path.posix.basename(relative)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  let wroteTmp = false;
  try {
    writeRegularFile(ws, tmpRelative, content);
    wroteTmp = true;
    assertReplaceableRefFile(ws, relative);
    fs.renameSync(path.join(ws, tmpRelative), path.join(ws, relative));
    wroteTmp = false;
  } catch (error) {
    if (wroteTmp) {
      try {
        fs.unlinkSync(path.join(ws, tmpRelative));
      } catch {
        // Ignore cleanup failure; the original error is the one to report.
      }
    }
    throw error;
  }
}

// ---------------------------------------------------------------- setup

export type VisualBenchSetupOptions = {
  workspaceDir: string;
  /** Port of the temporary clean server; defaults to 0 (ephemeral). */
  port?: number;
  /** Injected capture (tests); defaults to the jailed Playwright worker of `visual-check`. */
  captureScreen?: CaptureScreenFn;
};

export type VisualBenchSetupResult = {
  bench_only: true;
  workspace: string;
  state: VisualBenchState;
  screens: Array<{ screen_id: string; design_ref: string; width: number; height: number; sha256: string }>;
};

/**
 * Capture the Golden Design: start a clean server, capture every bench screen
 * through `captureScreenInJail` (or the injected capture), require zero sanity
 * findings, and only then write `inputs/visual-refs/<screen_id>.png` and
 * `screens.json`. Nothing is written when a capture fails.
 */
export async function setupVisualBench(opts: VisualBenchSetupOptions): Promise<VisualBenchSetupResult> {
  const ws = assertVisualWorkspace(opts.workspaceDir);
  assertRefsDirectories(ws);
  const capture = opts.captureScreen ?? captureScreenInJail;
  const server = await startVisualBenchServer({ scenario: VISUAL_BENCH_CLEAN_SCENARIO, port: opts.port ?? 0 });
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-visual-bench-'));
  let captured: Array<{ screen_id: string; design_ref: string; bytes: Buffer; width: number; height: number; sha256: string }>;
  let state: VisualBenchState;
  try {
    state = await verifiedState(server.url, server.state, 'before the capture');
    const serverOrigin = new URL(server.url).origin;
    captured = [];
    // Capture sequentially (matching runVisualCheck) so CI never spikes 4 concurrent Chromium trees.
    for (const screen of VISUAL_BENCH_SCREENS) {
      const outDir = fs.mkdtempSync(path.join(tmpRoot, `${screen.screen_id}-`));
      try {
        const screenshotPath = path.join(outDir, `${screen.screen_id}.png`);
        const raw = await capture({
          workspaceDir: ws,
          webUrl: server.url,
          targetUrl: resolveScreenUrl(server.url, screen.route),
          screen: { ...screen, viewport: { ...screen.viewport }, mask_selectors: [...screen.mask_selectors] },
          outDir,
          screenshotPath,
        });
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) benchFail(`capture of ${screen.screen_id} returned no result object`);
        const finalUrl = (raw as Record<string, unknown>).final_url;
        let actualOrigin: string | null = null;
        if (typeof finalUrl === 'string') {
          try {
            actualOrigin = new URL(finalUrl).origin;
          } catch {
            actualOrigin = null;
          }
        }
        if (actualOrigin !== serverOrigin) {
          benchFail(`capture of ${screen.screen_id} did not stay on the bench origin`);
        }
        const { findings } = evaluateSanityChecks((raw as Record<string, unknown>).telemetry);
        if (findings.length > 0) {
          benchFail(`the Golden Design of ${screen.screen_id} fails a sanity check: ${findings.map((finding) => finding.check).join(', ')}`);
        }
        const bytes = readOptionalRegularFileBytes(outDir, `${screen.screen_id}.png`, { maxBytes: 10 * 1024 * 1024 });
        if (bytes === null) benchFail(`capture of ${screen.screen_id} produced no screenshot`);
        if (fs.lstatSync(screenshotPath).nlink !== 1) benchFail(`the screenshot of ${screen.screen_id} is hard-linked (refused)`);
        const info = inspectPng(bytes, `Golden Design of ${screen.screen_id}`);
        if (info.width !== screen.viewport.width || info.height !== screen.viewport.height) {
          benchFail(`Golden Design of ${screen.screen_id} is ${info.width}x${info.height}, expected ${screen.viewport.width}x${screen.viewport.height}`);
        }
        captured.push({ screen_id: screen.screen_id, design_ref: screen.design_ref, bytes, width: info.width, height: info.height, sha256: info.sha256 });
      } finally {
        fs.rmSync(outDir, { recursive: true, force: true });
      }
    }
    await verifiedState(server.url, server.state, 'after the capture');
  } finally {
    await server.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  for (const shot of captured) atomicWrite(ws, `${VISUAL_REFS_DIR}/${shot.design_ref}`, shot.bytes);
  atomicWrite(ws, VISUAL_SCREENS_FILE, VISUAL_BENCH_SCREENS_JSON);

  const loaded = loadVisualRefs(ws);
  if (loaded.status !== 'loaded') benchFail('the written visual references did not load');
  for (const shot of captured) {
    const screen = loaded.screens.find((entry) => entry.screen_id === shot.screen_id);
    if (!screen || screen.design.sha256 !== shot.sha256) benchFail(`${shot.screen_id}: the written design PNG does not match the capture`);
  }
  return {
    bench_only: true,
    workspace: ws,
    state,
    screens: captured.map(({ bytes: _bytes, ...rest }) => rest),
  };
}

// ---------------------------------------------------------------- run

export type VisualBenchRunOptions = {
  workspaceDir: string;
  scenario: string;
  captureScreen?: CaptureScreenFn;
};

export type VisualBenchScenarioResult = {
  scenario_id: string;
  passed: boolean;
  problems: string[];
  state: { before: VisualBenchState; after: VisualBenchState; verified: true };
  adapter_calls: number;
  report_status: VisualCheckReport['status'];
  score: VisualBenchRunScore;
};

/** The workspace must hold exactly the bench's `screens.json` and four viewport-matched design PNGs (from `setup`). */
function assertBenchRefs(ws: string): void {
  const loaded = loadVisualRefs(ws);
  if (loaded.status !== 'loaded') benchFail(`the workspace has no visual references: run "setup --workspace ${ws}" first`);
  const bytes = readOptionalRegularFileBytes(ws, VISUAL_SCREENS_FILE, { maxBytes: 64 * 1024 });
  if (bytes === null || sha256Hex(bytes) !== sha256Hex(VISUAL_BENCH_SCREENS_JSON)) {
    benchFail(`${VISUAL_SCREENS_FILE} is not the bench screens.json: run setup again`);
  }
  for (const screen of loaded.screens) {
    if (screen.design.width !== screen.viewport.width || screen.design.height !== screen.viewport.height) {
      benchFail(
        `design PNG of ${screen.screen_id} is ${screen.design.width}x${screen.design.height}, expected ${screen.viewport.width}x${screen.viewport.height}: run setup again`,
      );
    }
  }
}

/**
 * Run one scenario end to end: an ephemeral server fixed to the scenario,
 * the state read before and after, `runVisualCheck` with Step 2 on the fake
 * comparer, and the bench score. Throws on invalid input or infrastructure
 * trouble; a scenario that misses its expectations returns `passed: false`.
 */
export async function runVisualBenchScenario(opts: VisualBenchRunOptions): Promise<VisualBenchScenarioResult> {
  const ws = assertVisualWorkspace(opts.workspaceDir);
  const scenario = getVisualBenchScenario(opts.scenario);
  assertBenchRefs(ws);
  const comparer = createFakeVisualComparer();
  const server = await startVisualBenchServer({ scenario: scenario.id, port: 0 });
  let before: VisualBenchState;
  let after: VisualBenchState;
  let report: VisualCheckReport;
  try {
    before = await verifiedState(server.url, server.state, 'before the capture');
    const result = await runVisualCheck({
      workspaceDir: ws,
      webUrl: server.url,
      ...(opts.captureScreen ? { captureScreen: opts.captureScreen } : {}),
      compare: { adapter: comparer, budget: { maxScreens: VISUAL_BENCH_SCREENS.length } },
    });
    report = result.report;
    after = await verifiedState(server.url, server.state, 'after the capture');
  } finally {
    await server.close();
  }
  const score = scoreVisualBenchRun(scenario, report);
  const problems = [...score.problems];
  const reportedCalls = report.comparison?.usage.adapter_calls ?? 0;
  if (comparer.calls.length !== reportedCalls) problems.push(`the comparer saw ${comparer.calls.length} call(s) but the report counts ${reportedCalls}`);
  return {
    scenario_id: scenario.id,
    passed: problems.length === 0,
    problems,
    state: { before, after, verified: true },
    adapter_calls: comparer.calls.length,
    report_status: report.status,
    score,
  };
}

export type VisualBenchSummary = {
  bench_only: true;
  measurement: 'deterministic-fake';
  note: string;
  passed: boolean;
  scenarios: VisualBenchScenarioResult[];
};

export async function runVisualBench(opts: { workspaceDir: string; scenarios: readonly string[]; captureScreen?: CaptureScreenFn }): Promise<VisualBenchSummary> {
  if (!Array.isArray(opts.scenarios) || opts.scenarios.length === 0) benchFail('name at least one scenario');
  for (const id of opts.scenarios) getVisualBenchScenario(id);
  const scenarios: VisualBenchScenarioResult[] = [];
  for (const id of opts.scenarios) {
    scenarios.push(await runVisualBenchScenario({ workspaceDir: opts.workspaceDir, scenario: id, captureScreen: opts.captureScreen }));
  }
  return {
    bench_only: true,
    measurement: 'deterministic-fake',
    note: 'Jailed capture and exact Step 1 grading; Step 2 ran on the deterministic fake comparer, so its numbers test the bench harness, not a model. Live Step 2 detection: [not measured: pending owner approval].',
    passed: scenarios.every((scenario) => scenario.passed),
    scenarios,
  };
}

function renderSummary(summary: VisualBenchSummary): string {
  const lines = ['visual bench (bench-only, $0: jailed capture + deterministic fake comparer)'];
  for (const result of summary.scenarios) {
    const counts = result.score.screens
      .map((screen) => {
        const actual = screen.step1_actual;
        const shown = actual ? `${actual.broken_images}/${actual.horizontal_overflow}/${actual.blank_page}` : 'missing';
        return `${screen.screen_id}=${shown}${screen.comparison_status === 'skipped_identical' ? ' (identical)' : ''}`;
      })
      .join(', ');
    lines.push(`${result.passed ? 'PASS' : 'FAIL'}  ${result.scenario_id}: Step 1 broken/overflow/blank ${counts}; comparer calls ${result.adapter_calls}; state verified`);
    for (const problem of result.problems) lines.push(`      - ${problem}`);
  }
  lines.push(summary.passed ? 'visual bench: all scenarios passed' : 'visual bench: FAILED', summary.note);
  return lines.join('\n');
}

// ---------------------------------------------------------------- argument parsing

export type VisualBenchCommand =
  | { command: 'serve'; scenario: string; port: number }
  | { command: 'setup'; workspace: string; port: number }
  | { command: 'run'; workspace: string; scenarios: string[]; json: boolean };

function parsePort(raw: string | undefined): number {
  if (raw === undefined || !/^\d{1,5}$/.test(raw) || Number(raw) > 65_535) benchFail(`--port must be an integer in 0..65535 (got ${JSON.stringify(raw)})`);
  return Number(raw);
}

export function parseVisualBenchArgs(argv: readonly string[]): VisualBenchCommand {
  const [command, ...rest] = argv;
  const values = new Map<string, string>();
  const switches = new Set<string>();
  const allowed: Record<string, { values: string[]; switches: string[] }> = {
    serve: { values: ['--scenario', '--port'], switches: [] },
    setup: { values: ['--workspace', '--port'], switches: [] },
    run: { values: ['--workspace', '--scenario'], switches: ['--all', '--json'] },
  };
  const spec = command ? allowed[command] : undefined;
  if (!spec) benchFail(`unknown command ${JSON.stringify(command ?? '')}\n${USAGE}`);
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (spec.switches.includes(arg)) {
      if (switches.has(arg)) benchFail(`${arg} is given twice`);
      switches.add(arg);
    } else if (spec.values.includes(arg)) {
      const value = rest[i + 1];
      if (value === undefined || value.startsWith('--')) benchFail(`${arg} needs a value`);
      if (values.has(arg)) benchFail(`${arg} is given twice`);
      values.set(arg, value);
      i += 1;
    } else {
      benchFail(`unknown argument ${JSON.stringify(arg)} for ${command}\n${USAGE}`);
    }
  }
  if (command === 'serve') {
    const scenario = values.get('--scenario');
    if (!scenario) benchFail('serve needs --scenario <id>');
    getVisualBenchScenario(scenario);
    return { command, scenario, port: values.has('--port') ? parsePort(values.get('--port')) : DEFAULT_VISUAL_BENCH_PORT };
  }
  const workspace = values.get('--workspace');
  if (!workspace) benchFail(`${command} needs --workspace <dir>`);
  if (command === 'setup') return { command, workspace, port: values.has('--port') ? parsePort(values.get('--port')) : 0 };
  const scenario = values.get('--scenario');
  const all = switches.has('--all');
  if ((scenario === undefined) === !all) benchFail('run needs exactly one of --scenario <id> or --all');
  if (scenario !== undefined) getVisualBenchScenario(scenario);
  return { command: 'run', workspace, scenarios: all ? [...VISUAL_BENCH_SCENARIO_IDS] : [scenario as string], json: switches.has('--json') };
}

// ---------------------------------------------------------------- main

export type VisualBenchIo = { stdout: (text: string) => void; stderr: (text: string) => void };

const defaultIo: VisualBenchIo = {
  stdout: (text) => process.stdout.write(text.endsWith('\n') ? text : `${text}\n`),
  stderr: (text) => process.stderr.write(text.endsWith('\n') ? text : `${text}\n`),
};

/** Run `setup` or `run` and return the exit code (`serve` is handled by the entry point). */
export async function visualBenchMain(argv: readonly string[], io: VisualBenchIo = defaultIo, deps: { captureScreen?: CaptureScreenFn } = {}): Promise<number> {
  let parsed: VisualBenchCommand;
  try {
    parsed = parseVisualBenchArgs(argv);
  } catch (error) {
    io.stderr(errorMessage(error));
    return EXIT_CODES.INFRA_OR_PAUSED;
  }
  try {
    if (parsed.command === 'serve') {
      io.stderr('serve runs until interrupted; start it from the command line');
      return EXIT_CODES.INFRA_OR_PAUSED;
    }
    if (parsed.command === 'setup') {
      const result = await setupVisualBench({ workspaceDir: parsed.workspace, port: parsed.port, captureScreen: deps.captureScreen });
      io.stdout(
        [
          `visual bench setup: wrote ${result.screens.length} Golden Design PNGs and ${VISUAL_SCREENS_FILE} into ${result.workspace}`,
          ...result.screens.map((screen) => `  ${screen.screen_id}: ${screen.width}x${screen.height} sha256 ${screen.sha256}`),
        ].join('\n'),
      );
      return EXIT_CODES.GREEN;
    }
    const summary = await runVisualBench({ workspaceDir: parsed.workspace, scenarios: parsed.scenarios, captureScreen: deps.captureScreen });
    io.stdout(parsed.json ? JSON.stringify(summary, null, 2) : renderSummary(summary));
    return summary.passed ? EXIT_CODES.GREEN : EXIT_CODES.FAILURE;
  } catch (error) {
    io.stderr(error instanceof VisualCheckError || error instanceof VisualBenchError ? error.message : `visual bench error: ${errorMessage(error)}`);
    return EXIT_CODES.INFRA_OR_PAUSED;
  }
}

async function serveForever(scenario: string, port: number): Promise<void> {
  const server = await startVisualBenchServer({ scenario, port });
  defaultIo.stdout(
    [
      `visual bench server (bench-only) on ${server.url}`,
      `  scenario ${server.state.scenario} (fixed for the life of this server)`,
      `  routes: ${server.url}/  ${server.url}/product/desk-lamp  ${server.url}/cart`,
      '  press Ctrl+C to stop',
    ].join('\n'),
  );
  await new Promise<void>((resolve) => {
    const stop = (): void => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      void server.close().then(resolve);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2);
  if (argv[0] === 'serve') {
    try {
      const parsed = parseVisualBenchArgs(argv);
      if (parsed.command !== 'serve') throw new Error('unreachable');
      await serveForever(parsed.scenario, parsed.port);
    } catch (error) {
      process.stderr.write(`${errorMessage(error)}\n`);
      process.exitCode = EXIT_CODES.INFRA_OR_PAUSED;
    }
  } else {
    process.exitCode = await visualBenchMain(argv);
  }
}
