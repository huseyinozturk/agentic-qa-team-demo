// Bench-only: run the bug-kill matrix of a finished TokenMart series again, on
// copies of its workspaces and against a stack that is verified for every run.
//
// The specs, the bugs and the kill definition stay those of the first
// measurement; only the stack differs. Nothing here calls a model ($0). The
// result is a new, separate measurement: it never overwrites the first one and
// is not a new live series.
//
//   node v2/evals/remeasure-heldout.ts --series <dir> --runs <a,b,...> --out-dir <dir>            prints the plan
//   node v2/evals/remeasure-heldout.ts --series <dir> --runs <a,b,...> --out-dir <dir> --confirm  runs it (hours)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { portInUse, ROOT } from '../../control/lib.ts';
import { killProcessTree } from '../adapters/sandbox-backend.ts';
import { listRegularFiles, readJsonFile, readJsonLines } from '../orchestrator/safe-fs.ts';
import { errorText, gitState, prepareOutDir, reportLine, toJson, writeOutput } from './clearledger/outputs.ts';
import { allowedPath, assertRunName, refuseProtectedName } from './held-out-guard.ts';
import type { KillMatrixReport } from './kill-matrix.ts';

export type RemeasureRun = {
  run: string;
  scenario: string;
  specs: number;
  /** Specs may name these addresses, so the stack must use the ports the workspace was made for. */
  ports: Record<'BE_PORT' | 'PAYMENT_PORT' | 'SELLERS_PORT' | 'SHIPPING_PORT' | 'WEB_PORT', string>;
};

export type RemeasurePlan = { series: string; outDir: string; repeatClean: number; confirmKills: number; runs: RemeasureRun[] };

export type RemeasureResult = {
  run: string;
  status: 'measured' | 'invalid';
  reason?: string;
  bundle_hash?: string;
  killed?: number;
  total?: number;
  per_surface?: KillMatrixReport['per_surface'];
  /** Kills that also held up when the bug was switched off and on again. */
  confirmed?: number;
  unconfirmed_bugs?: string[];
};

export type ExecResult = { status: number | null; stdout: string };
/** Runs one command of this repository to its end; an aborted signal stops it early. */
export type Exec = (args: string[], env: Record<string, string>, signal?: AbortSignal) => ExecResult | Promise<ExecResult>;
/** Whether something already holds a loopback port. */
export type PortProbe = (port: number) => boolean | Promise<boolean>;

/** The series was told to stop. Thrown only after the active run was cleaned up. */
export class Interrupted extends Error {
  readonly signal: NodeJS.Signals;
  constructor(signal: NodeJS.Signals) {
    super(`interrupted by ${signal}`);
    this.signal = signal;
  }
}

const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
const STOP_GRACE_MS = 10_000;
/** Made by a run and no part of its input: earlier results, and a link into this repository. */
const NOT_COPIED = new Set(['results', 'node_modules']);

function portOf(url: unknown, what: string): string {
  let parsed: URL;
  try {
    parsed = new URL(String(url));
  } catch {
    throw new Error(`${what} is not a URL`);
  }
  if (parsed.hostname !== '127.0.0.1' || !parsed.port) throw new Error(`${what} must be a 127.0.0.1 address with a port`);
  return parsed.port;
}

export function planRemeasure(opts: { series: string; runs: readonly string[]; outDir: string; repeatClean?: number; confirmKills?: number }): RemeasurePlan {
  const series = allowedPath(opts.series, '--series');
  if (opts.runs.length === 0) throw new Error('--runs names no run');
  if (new Set(opts.runs).size !== opts.runs.length) throw new Error('--runs names a run twice');
  opts.runs.forEach(assertRunName);
  const ledger = new Map(readJsonLines(series, 'run-ledger.jsonl').map((entry) => [entry.run_id, entry.scenario]));
  const runs = opts.runs.map((run): RemeasureRun => {
    const scenario = ledger.get(run);
    if (typeof scenario !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(scenario)) throw new Error(`run ${run} has no scenario in run-ledger.jsonl`);
    refuseProtectedName(scenario, `the scenario of run ${run}`);
    allowedPath(path.join(series, run), `the workspace of run ${run}`);
    const urls = readJsonFile<Record<string, unknown>>(series, `${run}/app-facts/urls.json`);
    if (!urls) throw new Error(`run ${run} has no app-facts/urls.json`);
    const specs = listRegularFiles(series, `${run}/e2e/web`, '.spec.ts').length;
    if (specs === 0) throw new Error(`run ${run} has no specs`);
    return {
      run,
      scenario,
      specs,
      ports: {
        BE_PORT: portOf(urls.api, `${run}: api`),
        PAYMENT_PORT: portOf(urls.payment, `${run}: payment`),
        SELLERS_PORT: portOf(urls.sellers, `${run}: sellers`),
        SHIPPING_PORT: portOf(urls.shipping, `${run}: shipping`),
        WEB_PORT: portOf(urls.web, `${run}: web`),
      },
    };
  });
  return { series, outDir: allowedPath(opts.outDir, '--out-dir'), repeatClean: opts.repeatClean ?? 3, confirmKills: opts.confirmKills ?? 2, runs };
}

export const nodeExec: Exec = (args, env, signal) => new Promise<ExecResult>((resolve, reject) => {
  // In a process group of its own: Ctrl+C then reaches this process only, which
  // stops the whole group and can still run `stack stop` afterwards.
  const child = spawn(process.execPath, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'inherit'], detached: true });
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
  let killer: NodeJS.Timeout | undefined;
  const kill = (name: NodeJS.Signals): void => {
    try { killProcessTree(child, name); } catch { /* already gone */ }
  };
  const stop = (): void => {
    kill('SIGTERM');
    killer = setTimeout(() => kill('SIGKILL'), STOP_GRACE_MS);
  };
  const settle = (done: () => void): void => {
    clearTimeout(killer);
    signal?.removeEventListener('abort', stop);
    child.stdout.destroy();
    done();
  };
  child.once('error', (error) => settle(() => reject(error)));
  child.once('close', (status) => settle(() => resolve({ status, stdout })));
  // Something the child left behind can hold the pipe open; the output of a stopped command is not worth the wait.
  child.once('exit', (status) => { if (signal?.aborted) settle(() => resolve({ status, stdout })); });
  if (signal?.aborted) stop();
  else signal?.addEventListener('abort', stop, { once: true });
});

/** The hash of the served web build, or an error when the stack does not serve the build it made. */
function servedBundle({ status, stdout }: ExecResult): string {
  const state = JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}') as {
    running?: boolean;
    web?: { status?: string; expectedBundleHash?: string; servedBundleHash?: string };
  };
  const web = state.web;
  if (status !== 0 || state.running !== true || web?.status !== 'ok' || !web.servedBundleHash || web.expectedBundleHash !== web.servedBundleHash) {
    throw new Error(`the stack does not serve its own web build (status ${web?.status ?? 'unknown'})`);
  }
  return web.servedBundleHash;
}

/** The folder for the matrix of one run: new or empty, so no result of another measurement is replaced. */
function prepareRunOutDir(plan: RemeasurePlan, run: string): string {
  const dir = prepareOutDir(path.join(plan.outDir, run), [], [['series folder', plan.series]]);
  if (fs.readdirSync(dir).length > 0) throw new Error(`--out-dir already holds a folder with content for run ${run}; choose a new one`);
  return dir;
}

/** The first measurement stays as it is: only this copy is ever run. A link could lead out of it, so none is copied. */
function copyWorkspace(source: string, target: string): void {
  fs.cpSync(allowedPath(source, 'the workspace'), target, {
    recursive: true,
    filter: (from) => {
      const relative = path.relative(source, from);
      if (NOT_COPIED.has(relative)) return false;
      if (fs.lstatSync(from).isSymbolicLink()) throw new Error(`the workspace holds a symlink: ${relative}`);
      return true;
    },
  });
}

async function remeasureRun(plan: RemeasurePlan, item: RemeasureRun, out: string, exec: Exec, isPortInUse: PortProbe, signal: AbortSignal): Promise<RemeasureResult> {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'remeasure-'));
  const workspace = path.join(temp, 'ws');
  const env = {
    ...item.ports,
    // An address from the caller's shell would point the matrix at another stack.
    API_URL: `http://127.0.0.1:${item.ports.BE_PORT}`,
    WEB_URL: `http://127.0.0.1:${item.ports.WEB_PORT}`,
    MOCK_STATE_DIR: path.join(temp, 'state'),
  };
  const call = async (args: string[]): Promise<ExecResult> => {
    signal.throwIfAborted();
    const result = await exec(args, env, signal);
    signal.throwIfAborted(); // a command that was stopped has no result
    return result;
  };
  const must = async (what: string, args: string[]): Promise<void> => {
    const { status } = await call(args);
    if (status !== 0) throw new Error(`${what} failed with exit code ${status}`);
  };
  const stackStatus = ['control/cli.ts', 'stack', 'status'];
  let started = false;
  try {
    fs.mkdirSync(env.MOCK_STATE_DIR);
    copyWorkspace(path.join(plan.series, item.run), workspace);
    // Before the first request: `scenario apply` already resets whatever backend answers on the port.
    const taken: string[] = [];
    for (const [name, port] of Object.entries(item.ports)) if (await isPortInUse(Number(port))) taken.push(`${name}=${port}`);
    if (taken.length > 0) throw new Error(`port(s) already in use: ${taken.join(', ')}; nothing was started or changed there`);
    await must('scenario apply', ['control/cli.ts', 'scenario', 'apply', item.scenario]);
    started = true;
    await must('stack start', ['control/cli.ts', 'stack', 'start']);
    const before = servedBundle(await call(stackStatus));
    await must('kill matrix', [
      'v2/evals/kill-matrix.ts', '--workspace', workspace, '--surfaces', 'be,web',
      '--repeat-clean', String(plan.repeatClean), '--confirm-kills', String(plan.confirmKills), '--out-dir', out,
    ]);
    if (servedBundle(await call(stackStatus)) !== before) throw new Error('the web build changed while the matrix ran');
    const matrix = readJsonFile<KillMatrixReport>(out, 'kill-matrix.json');
    if (!matrix || !Array.isArray(matrix.rows)) throw new Error('the kill matrix wrote no result');
    return {
      run: item.run,
      status: 'measured',
      bundle_hash: before,
      killed: matrix.killed_bugs,
      total: matrix.total_bugs,
      per_surface: matrix.per_surface,
      ...(matrix.confirmation ? { confirmed: matrix.confirmation.confirmed_bugs, unconfirmed_bugs: matrix.confirmation.unconfirmed_bugs } : {}),
    };
  } catch (error) {
    return { run: item.run, status: 'invalid', reason: reportLine(errorText(error), { [temp]: '<copy>', [plan.series]: '<series>' }) };
  } finally {
    try {
      // Without the signal: this command has to finish, above all after an interrupt.
      if (started) await exec(['control/cli.ts', 'stack', 'stop'], env);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
    }
  }
}

/**
 * Runs are strictly one after another: the ports and the bug switches are
 * shared. SIGINT, SIGTERM and SIGHUP end the active command and not this
 * process, so every way out of a run goes through the same cleanup.
 */
export async function runRemeasure(plan: RemeasurePlan, exec: Exec = nodeExec, isPortInUse: PortProbe = portInUse): Promise<RemeasureResult[]> {
  // Every folder is checked before the first run, which takes hours, and before an earlier summary is removed.
  const outDirs = new Map(plan.runs.map(({ run }) => [run, prepareRunOutDir(plan, run)]));
  prepareOutDir(plan.outDir, ['remeasure.json'], [['series folder', plan.series]]);
  const interrupt = new AbortController();
  const onSignal = (signal: NodeJS.Signals): void => {
    if (interrupt.signal.aborted) return;
    console.error(`${signal}: stopping the active run, its stack and its temporary files`);
    interrupt.abort(new Interrupted(signal));
  };
  for (const signal of STOP_SIGNALS) process.on(signal, onSignal);
  try {
    const results: RemeasureResult[] = [];
    for (const item of plan.runs) {
      results.push(await remeasureRun(plan, item, outDirs.get(item.run)!, exec, isPortInUse, interrupt.signal));
      writeOutput(plan.outDir, 'remeasure.json', toJson({
        bench_only: true,
        kind: 'matrix re-measurement on workspace copies; not a live series',
        paid_model_calls: 0,
        ...gitState(),
        planned_runs: plan.runs.map(({ run }) => run),
        repeat_clean: plan.repeatClean,
        confirm_kills: plan.confirmKills,
        results,
      }));
      interrupt.signal.throwIfAborted();
    }
    return results;
  } finally {
    for (const signal of STOP_SIGNALS) process.removeListener(signal, onSignal);
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    strict: true,
    allowPositionals: false,
    options: {
      series: { type: 'string' },
      runs: { type: 'string' },
      'out-dir': { type: 'string' },
      'repeat-clean': { type: 'string', default: '3' },
      'confirm-kills': { type: 'string', default: '2' },
      confirm: { type: 'boolean', default: false },
    },
  });
  if (!values.series || !values.runs || !values['out-dir']) {
    throw new Error('usage: remeasure-heldout.ts --series <dir> --runs <a,b,...> --out-dir <dir> [--repeat-clean 3] [--confirm-kills 2] [--confirm]');
  }
  if (!/^[1-9]\d*$/.test(values['repeat-clean']) || !/^\d+$/.test(values['confirm-kills'])) {
    throw new Error('--repeat-clean must be a positive integer and --confirm-kills zero or a positive integer');
  }
  const plan = planRemeasure({
    series: values.series,
    runs: values.runs.split(',').map((run) => run.trim()).filter(Boolean),
    outDir: values['out-dir'],
    repeatClean: Number(values['repeat-clean']),
    confirmKills: Number(values['confirm-kills']),
  });
  for (const run of plan.runs) console.log(`${run.run}: scenario ${run.scenario}, ${run.specs} spec file(s), web port ${run.ports.WEB_PORT}, API port ${run.ports.BE_PORT}`);
  if (!values.confirm) {
    console.log('plan only: nothing was started. Add --confirm to run it; the runs take hours, use no model and need these ports free.');
    return;
  }
  const results = await runRemeasure(plan);
  for (const r of results) {
    console.log(r.status === 'measured' ? `${r.run}: killed ${r.killed}/${r.total}, confirmed ${r.confirmed ?? '-'}/${r.total}` : `${r.run}: invalid (${r.reason})`);
  }
  if (results.some((r) => r.status === 'invalid')) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(errorText(error));
    process.exitCode = error instanceof Interrupted ? 128 + os.constants.signals[error.signal] : 1;
  });
}
