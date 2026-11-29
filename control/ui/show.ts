// The Watch page's server side: lists and reads the recordings runner/src/show.ts
// writes, and runs the web specs for a demo (no model, no cost).
//
// A demo run works on a temporary copy of the specs, so it never touches the
// workspace's results, score or files. It does use the running app, and the
// runner resets the app's data before each spec, so it takes the same run lock
// as the team's own runs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { ROOT } from '../lib.ts';
import { workspacePath } from '../../scripts/workspace.ts';

export const SHOW_ID_RE = /^\d{8}-\d{6}-[0-9a-f]{4}$/;
export const FRAME_RE = /^[A-Za-z0-9-]+\.jpg$/;
export const SOURCES = ['workspace', 'repository'] as const;
export type Source = (typeof SOURCES)[number];

type Event = { t: number; type: string } & Record<string, unknown>;

// next to the workspace, so a fresh workspace never deletes a recording
export function showDir(): string {
  const raw = (process.env.QA_SHOW_DIR ?? '').trim();
  return raw ? path.resolve(raw) : path.join(path.dirname(workspacePath()), 'recordings');
}

const alive = (pid: unknown): boolean => {
  if (typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

// Only whole lines: the last one may still be being written.
function readEvents(id: string): Event[] | null {
  const file = path.join(showDir(), id, 'events.jsonl');
  if (!SHOW_ID_RE.test(id) || !fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, 'utf8');
  const events: Event[] = [];
  for (const line of text.slice(0, text.lastIndexOf('\n') + 1).split('\n')) {
    if (!line) continue;
    try {
      events.push(JSON.parse(line) as Event);
    } catch {
      /* a damaged line is skipped, the rest still plays */
    }
  }
  return events;
}

// running: no end yet and its runner is alive; interrupted: stopped before its end
function stateOf(events: Event[]): 'running' | 'done' | 'interrupted' {
  if (events.some((e) => e.type === 'batch-end')) return 'done';
  return alive(events[0]?.pid) ? 'running' : 'interrupted';
}

// The page asks for the list every two seconds: a recording that is over is
// read once, until its file changes.
const finished = new Map<string, { mtimeMs: number; row: Record<string, unknown> }>();

export function listShows(limit = 50): Record<string, unknown>[] {
  const dir = showDir();
  if (!fs.existsSync(dir)) return [];
  const out: Record<string, unknown>[] = [];
  for (const id of fs.readdirSync(dir).filter((n) => SHOW_ID_RE.test(n)).sort().reverse()) {
    if (out.length >= limit) break;
    const file = path.join(dir, id, 'events.jsonl');
    const mtimeMs = fs.existsSync(file) ? fs.statSync(file).mtimeMs : 0;
    const cached = finished.get(file);
    if (cached?.mtimeMs === mtimeMs) {
      out.push(cached.row);
      continue;
    }
    const events = readEvents(id);
    const first = events?.[0];
    if (!events || first?.type !== 'batch-begin') continue;
    const ends = events.filter((e) => e.type === 'case-end');
    const row = {
      id,
      label: first.label,
      platform: first.platform,
      source: first.source,
      startedAt: new Date(first.t).toISOString(),
      total: Array.isArray(first.cases) ? first.cases.length : 0,
      passed: ends.filter((e) => e.ok === true).length,
      failed: ends.filter((e) => e.ok !== true).length,
      state: stateOf(events),
    };
    if (row.state !== 'running') finished.set(file, { mtimeMs, row });
    out.push(row);
  }
  return out;
}

export function showEvents(id: string, from: number): { events: Event[]; next: number; state: string } | null {
  const all = readEvents(id);
  if (!all) return null;
  const start = Number.isInteger(from) && from > 0 ? from : 0;
  return { events: all.slice(start), next: all.length, state: stateOf(all) };
}

export function showFrame(id: string, name: string): Buffer | null {
  if (!SHOW_ID_RE.test(id) || !FRAME_RE.test(name)) return null;
  const file = path.join(showDir(), id, 'frames', name);
  return fs.existsSync(file) && fs.lstatSync(file).isFile() ? fs.readFileSync(file) : null;
}

// ---------------------------------------------------------------- the demo run

type Demo = { child: ChildProcess; source: Source; output: string; stopping: boolean };
let demo: Demo | null = null;
let lastError: string | null = null;

export const demoStatus = () => ({ running: demo !== null, stopping: demo?.stopping ?? false, source: demo?.source ?? null, error: lastError });

const specsDir = (source: Source) => path.join(source === 'workspace' ? workspacePath() : ROOT, 'e2e');

export function countSpecs(source: Source): number {
  const dir = path.join(specsDir(source), 'web');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.spec.ts')).length : 0;
}

const lockFile = () => path.join(fs.existsSync(workspacePath()) ? workspacePath() : ROOT, 'docs', 'qa-team', 'run.lock');

export function startDemo(source: Source, ports: Record<string, number>, slow: boolean): { code: number; body: Record<string, unknown> } {
  if (demo) return { code: 409, body: { error: 'a demo run is already going', problems: [] } };
  if (countSpecs(source) === 0) return { code: 400, body: { error: `no web specs in the ${source}`, problems: [] } };
  if (fs.existsSync(lockFile())) return { code: 409, body: { error: 'a test run is already going (the run lock is held)', problems: [] } };

  const stage = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qa-show-')));
  const cleanup = () => fs.rmSync(stage, { recursive: true, force: true });
  try {
    fs.cpSync(path.join(ROOT, 'runner', 'src'), path.join(stage, 'runner', 'src'), { recursive: true });
    fs.cpSync(specsDir(source), path.join(stage, 'e2e'), { recursive: true });
    // the fixed files are always the repository's, as in a workspace refresh: an
    // older workspace's copies cannot record
    for (const f of ['e2e.config.json', 'web/playwright.config.ts', 'web/support.ts']) {
      fs.copyFileSync(path.join(ROOT, 'e2e', f), path.join(stage, 'e2e', f));
    }
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(stage, 'node_modules'), 'dir');
  } catch (e) {
    cleanup();
    return { code: 500, body: { error: `could not prepare the demo run: ${(e as Error).message}`, problems: [] } };
  }

  const port = (name: string, fallback: number) => String(ports[name] ?? fallback);
  const lock = lockFile();
  const child = spawn(process.execPath, ['runner/src/cli.ts', 'run', '--surface', 'web', '--suite', 'regression', '--mode', 'live', '--role', 'demo', '--label', 'demo'], {
    cwd: stage,
    detached: true, // it finishes cleanly even when the panel is closed
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      QA_SHOW_DIR: showDir(),
      QA_SHOW_SOURCE: source,
      QA_SHOW_SLOWMO: slow ? '350' : '',
      MOCK_RESULTS_DIR: path.join(stage, 'results'),
      MOCK_LOCK_FILE: lock,
      E2E_WEB_DIR: path.join(stage, 'e2e', 'web'),
      PW_OUTPUT_DIR: path.join(stage, 'playwright-output'),
      BE_PORT: port('be', 4010),
      PAYMENT_PORT: port('payment', 4021),
      SELLERS_PORT: port('sellers', 4022),
      SHIPPING_PORT: port('shipping', 4023),
      WEB_PORT: port('web', 5173),
    },
  });
  const run: Demo = { child, source, output: '', stopping: false };
  demo = run;
  lastError = null;
  const keep = (d: Buffer) => (run.output = (run.output + String(d)).slice(-2000));
  child.stdout?.on('data', keep);
  child.stderr?.on('data', keep);
  let ended = false;
  const finish = (error: string | null) => {
    if (ended) return;
    ended = true;
    // a runner that crashed cannot release its lock; remove it only when it is ours
    try {
      if ((JSON.parse(fs.readFileSync(lock, 'utf8')) as { pid?: number }).pid === child.pid) fs.rmSync(lock);
    } catch {
      /* released already */
    }
    cleanup();
    lastError = error;
    demo = null;
  };
  child.once('error', (e) => finish(e.message));
  child.once('close', (code) => finish(code ? run.output.trim().split('\n').slice(-3).join('\n') || `the runner exited with ${code}` : null));
  return { code: 202, body: { ok: true, source, specs: countSpecs(source) } };
}

// Only the runner gets the signal: it ends the current spec, restores what the
// spec changed, releases the lock and exits.
export function stopDemo(): boolean {
  if (!demo) return false;
  demo.stopping = true;
  return demo.child.kill('SIGTERM');
}
