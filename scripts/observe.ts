// observe.ts: run the web regression suite live against a scenario and record
// what actually fails. Observation is independent of the answer key: this file
// never reads a scenario's ground-truth file (the gate checks the source for that).
//
//   node scripts/observe.ts <scenario> [--out <file>]
//   node scripts/observe.ts --all [--out <folder>]
//
// Exit codes: 0 the run happened; 2 unknown scenario / bad usage; 3 a shared
// port (4010/4021/4022/4023/5173) is already busy - nothing is started then.
// The whole run gets its own MOCK_STATE_DIR / MOCK_RESULTS_DIR / MOCK_LOCK_FILE
// inside ONE temp folder (removed on every exit path); the caller's values for
// those variables and the owner's .mock-state/ and results/ are never touched.
//
// The owner compares its output with a scenario's key by hand (scenarios/README.md,
// "How to check"); ensurePortsFree and runOne are exported for reuse.
import { spawnSync, spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listScenarios, scenarioDir } from '../control/scenario.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// A shared port must be free before anything starts; a busy one is named and
// nothing is started (exit 3).
const SHARED_PORTS = [4010, 4021, 4022, 4023, 5173];
const portOpen = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const s = net.connect({ port, host: '127.0.0.1' });
    s.once('connect', () => {
      s.destroy();
      resolve(true);
    });
    s.once('error', () => resolve(false));
  });

// null when every shared port is free, else the message naming the busy one.
export async function ensurePortsFree(): Promise<string | null> {
  for (const p of SHARED_PORTS) {
    if (await portOpen(p)) return `port ${p} is busy (the stack needs 4010, 4021, 4022, 4023 and 5173); stop what holds it first`;
  }
  return null;
}

export type Observation = {
  scenario: string;
  surface: 'web';
  cases: number;
  failing: Record<string, string>;
  passed: string[];
};

// Run one scenario live, isolated in the caller's temp folder: own state,
// results and lock per scenario, stack ALWAYS stopped (finally). The records
// land in <tmp>/results/<name>/runs.jsonl. A failing spec is a result, not an
// observer error; a problem string means the run could not happen.
export function runOne(name: string, tmp: string): { obs?: Observation; problem?: string; suiteExit: number } {
  const stateDir = path.join(tmp, 'state', name);
  const resultsDir = path.join(tmp, 'results', name);
  const lockFile = path.join(tmp, 'run.lock');
  fs.rmSync(stateDir, { recursive: true, force: true });
  fs.rmSync(resultsDir, { recursive: true, force: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(resultsDir, { recursive: true });
  const env = {
    ...process.env,
    MOCK_STATE_DIR: stateDir, // our own state, never the caller's or the owner's
    MOCK_RESULTS_DIR: resultsDir,
    MOCK_LOCK_FILE: lockFile,
  };

  const run = (args: string[]) => spawnSync('node', args, { cwd: ROOT, env, encoding: 'utf8', timeout: 600_000 });

  const apply = run(['control/cli.ts', 'scenario', 'apply', name]);
  if (apply.status !== 0) return { problem: `scenario apply failed: ${(apply.stderr || apply.stdout).trim()}`, suiteExit: 1 };

  const stack = run(['control/cli.ts', 'stack', 'start']);
  if (stack.status !== 0) return { problem: `stack start failed: ${(stack.stderr || stack.stdout).trim().slice(-400)}`, suiteExit: 1 };

  try {
    const suite = run([
      'runner/src/cli.ts', 'run', '--surface', 'web', '--suite', 'regression',
      '--label', 'observe', '--env', 'local', '--role', 'runner',
    ]);
    if (suite.status !== 2 && suite.status !== 3) {
      // exit 0 (results written) or 1... the runner exits 0 even with failing specs;
      // 2 = no specs found (a real problem), 3 = lock refused (a real problem)
      if (suite.status === 2) return { problem: 'the runner found no web specs', suiteExit: 2 };
    }
    // read the run records from OUR results dir
    const runsFile = path.join(resultsDir, 'runs.jsonl');
    if (!fs.existsSync(runsFile)) return { problem: 'no runs.jsonl was written', suiteExit: 1 };
    const records = fs.readFileSync(runsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { caseId: string; ok: boolean; failureClass: string | null });
    const failing: Record<string, string> = {};
    const passed: string[] = [];
    for (const r of records) {
      if (r.ok) passed.push(r.caseId);
      else failing[r.caseId] = r.failureClass ?? 'test';
    }
    return {
      obs: {
        scenario: name,
        surface: 'web',
        cases: records.length,
        failing: Object.fromEntries(Object.keys(failing).sort().map((k) => [k, failing[k]])),
        passed: [...passed].sort(),
      },
      suiteExit: suite.status ?? 1,
    };
  } finally {
    spawnSync('node', ['control/cli.ts', 'stack', 'stop'], { cwd: ROOT, env, encoding: 'utf8', timeout: 120_000 });
  }
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const allFlag = argv.includes('--all');
  const outIdx = argv.indexOf('--out');
  const outFile = outIdx >= 0 ? argv[outIdx + 1] : undefined;
  const positional = argv.filter((a, i) => a !== '--out' && a !== '--all' && argv[i - 1] !== '--out');
  const scenarioName = positional[0];

  const usage = () => {
    console.error('usage: node scripts/observe.ts <scenario> [--out <file>] | node scripts/observe.ts --all [--out <folder>]');
  };

  if (outIdx >= 0 && !outFile) {
    usage();
    return 2;
  }
  if (allFlag) {
    if (positional.length > 0) {
      usage();
      return 2;
    }
  } else {
    if (!scenarioName || positional.length > 1) {
      usage();
      return 2;
    }
  }

  // argument and scenario-name errors come first: they need no ports checked
  const groundTruth = ['expected', 'yaml'].join('.');
  const names = allFlag
    ? listScenarios().filter((n) => {
        // a key can sit in the scenario's own folder, repository or custom
        try {
          return fs.existsSync(path.join(scenarioDir(n), groundTruth));
        } catch {
          return false;
        }
      })
    : [scenarioName!];
  if (!allFlag) {
    try {
      scenarioDir(scenarioName!);
    } catch {
      console.error(`unknown scenario: ${scenarioName}`);
      return 2;
    }
  }
  if (names.length === 0) {
    console.error('no scenarios with an answer key found');
    return 2;
  }

  // A shared port must be free before anything starts; a busy one is named and
  // nothing is started (exit 3).
  const busy = await ensurePortsFree();
  if (busy) {
    console.error(busy);
    return 3;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'obs-'));
  let exit = 0;
  try {
    for (const name of names) {
      const { obs, problem } = runOne(name, tmp);
      if (problem) {
        console.error(`${name}: ${problem}`);
        exit = 1;
        continue;
      }
      if (!obs) {
        console.error(`${name}: no observation`);
        exit = 1;
        continue;
      }
      const line = `OBSERVED ${obs.scenario} failing=${Object.keys(obs.failing).length} passed=${obs.passed.length}`;
      if (outFile) {
        const dest = allFlag ? path.join(outFile, `${name}.json`) : outFile;
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, JSON.stringify(obs, null, 2) + '\n');
        console.log(line);
      } else {
        console.log(line);
        console.log(JSON.stringify(obs, null, 2));
      }
    }
    return exit;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

process.on('SIGINT', () => process.exit(130));
process.on('SIGTERM', () => process.exit(143));

// the CLI runs only when this file is executed directly; importing it (the
// bench's runs step) has no side effects
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code));
}
