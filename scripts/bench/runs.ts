// scripts/bench/runs.ts (phase 5B): the run results of the bench's agents mode.
//
//   node scripts/bench/runs.ts --scenario <name> --mode recorded|live --out <file>
//
// recorded: the records of record-perfect's runs.jsonl for the scenario.
// live: the web regression suite run live, exactly as observe.ts runs it
// (the code is shared with observe.ts, not copied): its own isolated state,
// results and lock in one temp folder, the stack stopped on every exit path.
// Exit codes: 0 written; 2 bad usage; 1 the run could not happen; 3 a shared
// port is busy (live only, nothing started).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensurePortsFree, runOne } from '../observe.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const argv = process.argv.slice(2);
const opt = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const name = opt('scenario');
const mode = opt('mode');
const out = opt('out');

if (!name || !out || !mode || argv.length !== 6 || !['recorded', 'live'].includes(mode)) {
  console.error('usage: node scripts/bench/runs.ts --scenario <name> --mode recorded|live --out <file>');
  process.exit(2);
}

async function main(): Promise<number> {
  fs.mkdirSync(path.dirname(out), { recursive: true });

  if (mode === 'recorded') {
    // the records of the perfect bundle's runs.jsonl (the answer-key-derived
    // records; the narration labels them recorded)
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-runs-'));
    try {
      const dir = path.join(tmp, 'b');
      const r = spawnSync('node', ['scripts/record-perfect.ts', name, '--out', dir], { cwd: ROOT, encoding: 'utf8', timeout: 300_000 });
      if (r.status !== 0) {
        console.error(`the recorded runs could not be written: ${(r.stderr || r.stdout).trim().slice(-400)}`);
        return 1;
      }
      const src = path.join(dir, 'runs.jsonl');
      if (!fs.existsSync(src)) {
        console.error('record-perfect wrote no runs.jsonl');
        return 1;
      }
      fs.copyFileSync(src, out);
      console.log(`runs (recorded): ${out}`);
      return 0;
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // live: share observe.ts's isolated live run (own state, results and lock;
  // the stack is ALWAYS stopped, also when the suite itself fails)
  const busy = await ensurePortsFree();
  if (busy) {
    console.error(busy);
    return 3;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-live-'));
  try {
    const { obs, problem } = runOne(name, tmp);
    if (problem) {
      console.error(`${name}: ${problem}`);
      return 1;
    }
    if (!obs) {
      console.error(`${name}: no observation`);
      return 1;
    }
    const src = path.join(tmp, 'results', name, 'runs.jsonl');
    if (!fs.existsSync(src)) {
      console.error('the live run wrote no runs.jsonl');
      return 1;
    }
    fs.copyFileSync(src, out);
    console.log(`runs (live): ${out} failing=${Object.keys(obs.failing).length} passed=${obs.passed.length}`);
    return 0;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().then((code) => process.exit(code));
