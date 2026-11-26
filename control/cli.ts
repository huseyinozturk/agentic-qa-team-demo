// The control-plane CLI: simulated clock, scenarios, effective tracker view, registry check, sources.
//   node control/cli.ts clock set <iso> | clock now | clock advance <n><m|h|d>
//   node control/cli.ts scenario list | apply <name> | status | reset
//   node control/cli.ts tracker validate | tracker effective --json
//   node control/cli.ts registry validate
//   node control/cli.ts sources check | sources effective <scenario> --out <dir>
import path from 'node:path';
import { readState, writeState, now, parseDuration, isDate, loadYaml } from './lib.ts';
import { loadRegistry, validateRegistry } from './registry.ts';
import { loadTracker, validateTracker, mergeOverlay, viewAt } from './tracker.ts';
import { listScenarios, loadScenario, applyScenario, scenarioDir } from './scenario.ts';
import { stackStart, stackStatus, stackStop, applyScenarioToRunningStack } from './stack.ts';
import { sourcesCheck, sourcesEffective } from './sources.ts';
import { expectedCheck, expectedCheckAll } from './expected.ts';

const [cmd, ...rest] = process.argv.slice(2);
const fail = (msg: string): never => {
  console.error(msg);
  process.exit(1);
};

if (cmd === 'clock') {
  const sub = rest[0];
  if (sub === 'set') {
    const iso = rest[1];
    if (!iso || !isDate(iso)) fail(`invalid date: ${iso ?? '(missing)'}`);
    const normalized = new Date(iso).toISOString();
    writeState({ ...readState(), clock: normalized });
    console.log(`clock set to ${normalized}`);
  } else if (sub === 'now') {
    console.log(now().toISOString());
  } else if (sub === 'advance') {
    let ms: number;
    try {
      ms = parseDuration(rest[1]);
    } catch (e) {
      fail((e as Error).message);
    }
    const s = readState();
    const base = s.clock ? new Date(s.clock) : new Date(); // no clock set yet: start from real now
    const normalized = new Date(base.getTime() + ms).toISOString();
    writeState({ ...s, clock: normalized });
    console.log(`clock now ${normalized}`);
  } else {
    fail('usage: control/cli.ts clock set <iso> | clock now | clock advance <n><m|h|d>');
  }
} else if (cmd === 'scenario') {
  // A running backend reads the scenario at start-up only; ask it to reload (data and flags
  // go back to the scenario defaults). No backend running is fine: it reads it when it starts.
  async function refreshBackend(): Promise<void> {
    const url = `http://127.0.0.1:${process.env.BE_PORT ?? '4010'}/admin/reset`;
    try {
      const r = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(1500) });
      if (r.ok) console.log('running backend reloaded the scenario');
    } catch {
      /* no backend running */
    }
  }
  const sub = rest[0];
  if (sub === 'list') {
    for (const n of listScenarios()) console.log(n);
  } else if (sub === 'path') {
    // the folder a scenario lives in (repository first, then the custom folder);
    // shell scripts use this to find a scenario's files, keys included
    const name = rest[1];
    if (!name) fail('usage: control/cli.ts scenario path <name>');
    try {
      console.log(scenarioDir(name));
    } catch (e) {
      fail((e as Error).message);
    }
  } else if (sub === 'apply') {
    const name = rest[1];
    if (!name) fail('usage: control/cli.ts scenario apply <name>');
    try {
      const clock = applyScenario(name); // validates against the registry; throws with all problems
      writeState({ scenario: name, clock });
      console.log(`applied ${name}`);
      // a running stack reloads its data, then gets the scenario's integration
      // modes and a fresh catalog sync; without a stack only a bare backend resets
      if (!(await applyScenarioToRunningStack())) await refreshBackend();
    } catch (e) {
      fail((e as Error).message);
    }
  } else if (sub === 'status') {
    console.log(JSON.stringify(readState()));
  } else if (sub === 'reset') {
    writeState({ scenario: null, clock: null });
    console.log('reset');
    if (!(await applyScenarioToRunningStack())) await refreshBackend();
  } else {
    fail('usage: control/cli.ts scenario list | path <name> | apply <name> | status | reset');
  }
} else if (cmd === 'stack') {
  const sub = rest[0];
  if (sub === 'start') process.exit(await stackStart());
  else if (sub === 'status') process.exit(await stackStatus());
  else if (sub === 'stop') process.exit(await stackStop());
  else fail('usage: control/cli.ts stack start | status | stop');
} else if (cmd === 'ui') {
  // the control UI (phase 6A): a local page for the owner. Its first stdout
  // line is the URL; it stays in the foreground until SIGINT/SIGTERM.
  const portIdx = rest.indexOf('--port');
  const port = portIdx >= 0 ? Number(rest[portIdx + 1]) : 4030;
  if (rest.length > 2 || (portIdx >= 0 && (!Number.isInteger(port) || port < 0 || port > 65535))) {
    fail('usage: control/cli.ts ui [--port <n>]   (default 4030; --port 0 picks a free port)');
  }
  const { startUi } = await import('./ui/server.ts');
  process.exit(await startUi(port));
} else if (cmd === 'sources') {
  const sub = rest[0];
  if (sub === 'check') {
    const r = sourcesCheck();
    for (const p of r.problems) console.error(p);
    if (r.problems.length) process.exit(1);
    console.log(r.out);
  } else if (sub === 'effective') {
    const name = rest[1];
    const outIdx = rest.indexOf('--out');
    const out = outIdx >= 0 ? rest[outIdx + 1] : undefined;
    if (!name || !out) {
      fail('usage: control/cli.ts sources effective <scenario> --out <dir>');
    }
    const { problems } = sourcesEffective(name, path.resolve(out));
    if (problems.length) {
      for (const p of problems) console.error(p);
      process.exit(1);
    }
    console.log(`sources written: ${path.resolve(out)}`);
  } else {
    fail('usage: control/cli.ts sources check | sources effective <scenario> --out <dir>');
  }
} else if (cmd === 'expected') {
  const sub = rest[0];
  const name = rest[1];
  if (sub === 'check') {
    if (name === '--all' || name === undefined) {
      const { problems, checked } = expectedCheckAll();
      for (const p of problems) console.error(p);
      if (problems.length) {
        console.error(`expected check: ${problems.length} problem(s) in ${checked} scenario(s)`);
        process.exit(1);
      }
      console.log(`expected ok: all ${checked} scenarios`);
    } else {
      const { problems } = expectedCheck(name);
      for (const p of problems) console.error(p);
      if (problems.length) process.exit(1);
      console.log(`expected ok: ${name}`);
    }
  } else {
    fail('usage: control/cli.ts expected check <scenario> | expected check --all');
  }
} else if (cmd === 'tracker') {
  const sub = rest[0];
  if (sub === 'validate') {
    const t = loadTracker();
    const problems = validateTracker(t);
    if (problems.length) {
      for (const p of problems) console.error(p);
      process.exit(1);
    }
    console.log(`tracker OK: ${t.tickets.length} tickets, ${(t.sprints ?? []).length} sprints`);
  } else if (sub === 'effective') {
    const state = readState();
    let t = loadTracker();
    if (state.scenario) {
      // the active scenario's overlay is merged over the base tracker
      const { file, sc } = loadScenario(state.scenario);
      if (sc.tracker) t = mergeOverlay(t, loadYaml(path.join(path.dirname(file), sc.tracker)));
    }
    const view = viewAt(t, now().getTime());
    console.log(JSON.stringify({ tickets: view.tickets }, null, 2));
  } else {
    fail('usage: control/cli.ts tracker validate | tracker effective --json');
  }
} else if (cmd === 'registry') {
  const entries = loadRegistry();
  const problems = validateRegistry(entries);
  if (problems.length) {
    for (const p of problems) console.error(p);
    process.exit(1);
  }
  console.log(`registry OK: ${entries.length} entries`);
} else {
  fail('usage: control/cli.ts <clock|scenario|stack|tracker|registry|sources|expected|ui> ...');
}
