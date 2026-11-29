// The persistent workspace (phase 7A): a folder outside the repository with the
// layout of an arena, kept between runs, plus one-role-at-a-time runs inside it.
//
//   node scripts/workspace.ts init --scenario <name>
//   node scripts/workspace.ts refresh [--scenario <name>]
//   node scripts/workspace.ts status [--json]
//   node scripts/workspace.ts run-role <role> [--step strategy] [--auth api|subscription] [--yes] [--run-id <id>]
//   node scripts/workspace.ts reset --yes
//   node scripts/workspace.ts brief-set <role> --file <path>
//   node scripts/workspace.ts brief-reset <role>
//   node scripts/workspace.ts strategy [--json]
//   node scripts/workspace.ts strategy-decide --accept | --file <path>
//   node scripts/workspace.ts app [--json]
//   node scripts/workspace.ts score [--json]
//   node scripts/workspace.ts scores [--json]
//   node scripts/workspace.ts report [--json]
//   node scripts/workspace.ts changes [--json]
//   node scripts/workspace.ts change-apply <scenario>
//   node scripts/workspace.ts change-revert
//   node scripts/workspace.ts path
//
// Phase 7B-2: the lead's strategy step (its own brief and run), the strategy
// view, the owner's decision (accept or edit) and the analyst gate.
//
// QA_WORKSPACE (or ~/qa-workspace/tokenmart) names the folder. It must resolve
// outside the repository. A folder without the .workspace.json marker is
// never touched, deleted or refreshed. The workspace gets exactly what an arena
// gets - no answer key, no registry, no app source. Importing this file has no
// side effects.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ROOT } from '../control/lib.ts';
import { findScenario, listScenarios, loadScenario } from '../control/scenario.ts';
import { redact } from './redact.ts';
import { readTeam, effectiveAuth, effectiveModel } from './team-config.ts';
import { validate } from './strategy.ts';
import { urls, writeFacts } from './app-facts.ts';
import { caseCoverage, coverageLine, type CaseCoverage } from '../runner/src/coverage.ts';

const SELF = fileURLToPath(import.meta.url);
const ROLES = ['watcher', 'analyst', 'automation-engineer', 'runner', 'qa-lead'];
const MARKER = '.workspace.json';
const PROJECT = 'tokenmart';
// The papercut log: one line per thing that slowed a role down or was missing.
// init creates it empty (header only); refresh never resets it.
export const PAPERCUTS = 'docs/qa-team/papercuts.md';
const DENIALS_LOG = 'docs/qa-team/denials.log';
const TOOLS_LOG = 'docs/qa-team/tools.log';
export const PAPERCUTS_HEADER =
  '# Papercuts - append one line per run as `- <YYYY-MM-DD> | <role> | <what slowed you down or was missing> | <what would have helped>`; never remove or rewrite another line (at most three lines per run)';
// A step is not a role: its own brief, its own run, and the role that does it.
// The order here is the order of `status.steps` and the panel.
const STEPS = [
  { name: 'qa-lead-strategy', role: 'qa-lead', step: 'strategy', needsApp: false },
  { name: 'automation-engineer-web', role: 'automation-engineer', step: 'web', needsApp: true },
  { name: 'runner-live', role: 'runner', step: 'live', needsApp: true },
] as const;
export type StepDef = (typeof STEPS)[number];
export { STEPS };
const STRATEGY = 'qa-lead-strategy';
const BRIEFS = [...ROLES, ...STEPS.map((s) => s.name)];
const DEP_ROLES = ['automation-engineer', 'runner'];
// the web spec rules a workspace carries (copies of the repository's files)
const APP_E2E_FILES = [
  'e2e/e2e.config.json',
  'e2e/smoke-allowlist.json',
  'e2e/web/playwright.config.ts',
  'e2e/web/support.ts',
  'e2e/web/README.md',
];

type LogMarks = { papercuts: number; denials: number; tools: number };
type Marker = { project: string; scenario: string; createdAt: string; refreshedAt: string; change?: string; changeAt?: string; logMarks?: LogMarks };
type RunSummary = {
  id: string;
  role: string;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  auth: string;
  model: string;
  usd: number | null;
  turns: number | null;
  durationMs: number | null;
  exitCode: number | null;
  step?: string; // "strategy" for the lead's proposal run; absent otherwise
  costRow?: string | null; // the raw cost.tsv row of the run, for the UI
  denials?: number; // the calls of this run the role settings refused (missing on old records)
};

type Decision = { status: 'accepted' | 'edited'; decidedAt: string; proposalSha: string; groups: unknown[] };


// resolve symlinks as far as the path exists (a workspace may not exist yet)
function realish(p: string): string {
  const abs = path.resolve(p);
  let existing = abs;
  const rest: string[] = [];
  while (!fs.existsSync(existing)) {
    const up = path.dirname(existing);
    if (up === existing) return abs;
    rest.unshift(path.basename(existing));
    existing = up;
  }
  return path.join(fs.realpathSync(existing), ...rest);
}

// QA_WORKSPACE or ~/qa-workspace/tokenmart, resolved to a real path
export function workspacePath(): string {
  const raw = (process.env.QA_WORKSPACE ?? '').trim();
  return realish(raw ? raw : path.join(os.homedir(), 'qa-workspace', 'tokenmart'));
}

const insideRepo = (p: string): boolean => {
  const repo = realish(ROOT);
  return p === repo || p.startsWith(repo + path.sep);
};

// the marker, when the folder really is a workspace
export function readMarker(dir = workspacePath()): Marker | null {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, MARKER), 'utf8')) as Marker;
    if (m && m.project === PROJECT && typeof m.scenario === 'string') return m;
    return null;
  } catch {
    return null;
  }
}

export function writeMarker(m: Marker, dir = workspacePath()): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, MARKER), JSON.stringify(m, null, 2) + '\n');
}

// The papercut log exists from init on, header only, and is never reset.
export function ensurePapercuts(dir: string): void {
  const file = path.join(dir, PAPERCUTS);
  if (fs.existsSync(file)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, PAPERCUTS_HEADER + '\n');
}

// The non-empty lines of a log, or null when the file does not exist. A mark is
// one count of these lines; only the lines written after it belong to the round.
function logLinesOf(dir: string, relPath: string): string[] | null {
  try {
    return fs
      .readFileSync(path.join(dir, relPath), 'utf8')
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l.trim() !== '');
  } catch {
    return null;
  }
}

const logLineCount = (dir: string, relPath: string): number => logLinesOf(dir, relPath)?.length ?? 0;

// The line count of each dated log at refresh/init time. The report shows only
// the lines after these marks, because an agent writes its local date and a
// date filter would show lines of an earlier round.
const currentLogMarks = (dir: string): LogMarks => ({
  papercuts: logLineCount(dir, PAPERCUTS),
  denials: logLineCount(dir, DENIALS_LOG),
  tools: logLineCount(dir, TOOLS_LOG),
});

const validLogMarks = (marks: unknown): marks is LogMarks => {
  if (!marks || typeof marks !== 'object') return false;
  const m = marks as Record<string, unknown>;
  return (['papercuts', 'denials', 'tools'] as const).every((k) => Number.isInteger(m[k]) && (m[k] as number) >= 0);
};

type Papercut = { date: string; role: string; text: string; help: string; line: string };

// The papercut lines of the round: one line is
// `- <YYYY-MM-DD> | <role> | <what slowed you down or was missing> | <what would have helped>`.
// With a mark only the lines after it count (the date is the agent's local one);
// without one an older workspace falls back to the round-start date. Anything
// unreadable is skipped.
export function readPapercuts(dir: string, since: string | null, mark: number | null = null): Papercut[] {
  const all = logLinesOf(dir, PAPERCUTS);
  if (all === null) return [];
  const sinceDate = since ? since.slice(0, 10) : '';
  const out: Papercut[] = [];
  for (const raw of mark === null ? all : all.slice(mark)) {
    const line = raw.trim();
    const m = /^-\s+(\d{4}-\d{2}-\d{2})\s*\|\s*([^|]+?)\s*\|\s*(.*?)\s*\|\s*(.*?)$/.exec(line);
    if (!m) continue;
    if (mark === null && sinceDate && m[1] < sinceDate) continue;
    out.push({ date: m[1], role: m[2], text: m[3], help: m[4], line });
  }
  return out;
}

const nowIso = () => new Date().toISOString();
const rel = (dir: string, p: string) => path.relative(dir, p).split(path.sep).join('/');

// The team settings matter to the workspace only when TEAM_CONFIG names them:
// without it the command line must not read the owner's default state file
// (the phase's rule), and the workspace's own roster is the source.
const configuredTeam = (): { active: boolean; problems: string[]; config: { auth?: string; lockApi?: boolean; models?: Record<string, string> } | null } => {
  if (!(process.env.TEAM_CONFIG ?? '').trim()) return { active: false, problems: [], config: null };
  const settings = readTeam();
  return { active: true, problems: settings.problems, config: settings.config };
};

const newestBrief = (dir: string, role: string): string | null => {
  const tasks = path.join(dir, 'docs', 'qa-team', 'lead', 'tasks');
  if (!fs.existsSync(tasks)) return null;
  const names = fs.readdirSync(tasks).filter((n) => new RegExp(`^\\d{4}-\\d{2}-\\d{2}-bench-${role}\\.md$`).test(n)).sort();
  return names.length ? path.join(tasks, names[names.length - 1]) : null;
};

// the strategy proposal and the owner's decision (phase 7B-2)
const strategyProposalFile = (dir: string) => path.join(dir, 'docs', 'qa-team', 'lead', 'strategy.json');
const strategyDecisionFile = (dir: string) => path.join(dir, 'docs', 'qa-team', 'lead', 'strategy-decision.json');
const sha256 = (text: string) => crypto.createHash('sha256').update(text).digest('hex');

// The three step briefs are not the five role briefs, so the arena does not
// build them: the workspace installs the templates here, dated like the other
// briefs (the scenario clock date). An edited copy is reset.
export function installStepBriefs(dir: string, fromDir = dir): string[] {
  const tasks = path.join(fromDir, 'docs', 'qa-team', 'lead', 'tasks');
  if (!fs.existsSync(tasks)) return [];
  const dated = fs.readdirSync(tasks).find((n) => /^\d{4}-\d{2}-\d{2}-bench-(watcher|analyst|automation-engineer|runner|qa-lead)\.md$/.test(n));
  if (!dated) return [];
  const date = dated.slice(0, 10);
  const written: string[] = [];
  for (const s of STEPS) {
    const text = fs.readFileSync(path.join(ROOT, 'scripts', 'bench', 'briefs', `${s.name}.md`), 'utf8').replaceAll('<date>', date);
    const dest = path.join(dir, 'docs', 'qa-team', 'lead', 'tasks', `${date}-bench-${s.name}.md`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, text);
    fs.rmSync(`${dest}.orig`, { force: true }); // the reset already happened
    written.push(dest);
  }
  return written;
}

// The Lead's review script and its redactor. The Lead's brief tells it to run
// `node scripts/lead-check.ts`, and the script imports the runner's lib, lint
// and report - which installApp copies below, so the imports resolve here.
// This is workspace only: an arena has no runner by gate 7C-1.
const LEAD_SCRIPTS = ['lead-check.ts', 'redact.ts'];

// Team skills: the repository sources live under scripts/bench/skills/<name>/ and
// are installed as .claude/skills/<name>/ in the workspace. An older copy of a
// skill is replaced whole on every init and refresh.
const SKILLS = path.join(ROOT, 'scripts', 'bench', 'skills');

function installSkills(dir: string): void {
  if (!fs.existsSync(SKILLS)) return;
  for (const entry of fs.readdirSync(SKILLS, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dest = path.join(dir, '.claude', 'skills', entry.name);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(path.join(SKILLS, entry.name), dest, { recursive: true });
  }
}

// Install into the workspace what a role needs to drive the app, offline: where
// the app listens, which test ids it has, the runner's source, the Lead's
// review script, the web spec rules and the team's skills - never the app
// source, the answer key, the scorer or the registry. `app-facts/` and
// `runner/` are replaced whole; each skill folder replaces `.claude/skills/<name>/`;
// only the five e2e files are overwritten, so the specs and flows a role wrote
// stay where they are. `init` and `refresh` both call this, and refresh calls
// it after it replaces `scripts/`, so the Lead's script survives a refresh.
export function installApp(dir: string): void {
  fs.rmSync(path.join(dir, 'app-facts'), { recursive: true, force: true });
  writeFacts(path.join(dir, 'app-facts'));
  fs.rmSync(path.join(dir, 'runner'), { recursive: true, force: true });
  const src = path.join(ROOT, 'runner', 'src');
  const dst = path.join(dir, 'runner', 'src');
  fs.mkdirSync(dst, { recursive: true });
  for (const f of fs.readdirSync(src).filter((n) => n.endsWith('.ts'))) fs.copyFileSync(path.join(src, f), path.join(dst, f));
  for (const f of LEAD_SCRIPTS) {
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'scripts', f), path.join(dir, 'scripts', f));
  }
  for (const rel of APP_E2E_FILES) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, rel), path.join(dir, rel));
  }
  installSkills(dir);
}

// ---------------------------------------------------------------- is the app up?

export type AppStatus = { up: boolean; services: { name: string; url: string; up: boolean; needed: boolean }[] };
const APP_ORDER = ['web', 'api', 'payment', 'sellers', 'shipping'] as const;
const NEEDED = ['web', 'api'];

// A synchronous TCP check of the five services on the addresses the stack uses
// now (the environment, not the workspace facts): the needed ones are web and
// api; the other three are reported and never required. One tiny child process
// checks them in parallel, so the call has the same 1.5 s timeout per socket
// from the CLI and from the server.
export function appStatus(): AppStatus {
  const u = urls();
  const code = `
    const net = require('node:net');
    const urls = ${JSON.stringify(u)};
    const timeout = 1500;
    const one = (url) => new Promise((resolve) => {
      const t = new URL(url);
      const s = net.connect({ host: t.hostname, port: Number(t.port) });
      let done = false;
      const end = (up) => { if (done) return; done = true; try { s.destroy(); } catch {} resolve(up); };
      s.setTimeout(timeout);
      s.once('connect', () => end(true));
      s.once('timeout', () => end(false));
      s.once('error', () => end(false));
    });
    Promise.all(Object.entries(urls).map(([k, v]) => one(v).then((up) => [k, up])))
      .then((pairs) => process.stdout.write(JSON.stringify(Object.fromEntries(pairs))));
  `;
  let answers: Record<string, boolean> = {};
  const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', timeout: 6000 });
  try {
    answers = JSON.parse(r.stdout || '{}') as Record<string, boolean>;
  } catch {
    answers = {};
  }
  const services = APP_ORDER.map((name) => ({ name, url: u[name], up: answers[name] === true, needed: NEEDED.includes(name) }));
  return { up: services.filter((s) => s.needed).every((s) => s.up), services };
}

// the sentence the owner reads when a step that needs the app is refused
export function appDownMessage(status: AppStatus): string {
  const down = status.services.filter((s) => s.needed && !s.up);
  const list = (down.length ? down : status.services.filter((s) => !s.up)).map((s) => `${s.name} ${s.url}`).join(', ');
  return `the app is not running (${list}): start the stack (node control/cli.ts stack start, or the Stack button in the control UI) and try again`;
}

// ---------------------------------------------------------------- the change loop (phase 7D-1)

const changeIdsOf = (name: string): string[] => {
  try {
    const { sc } = loadScenario(name);
    return [...new Set(Object.values(sc.surfaces ?? {}).flatMap((s: any) => s?.changes ?? []))].sort();
  } catch {
    return [];
  }
};

// The scenarios that switch at least one change on, sorted by name.
export function listChanges(): { name: string; description: string; ids: string[] }[] {
  const out: { name: string; description: string; ids: string[] }[] = [];
  for (const name of listScenarios()) {
    const ids = changeIdsOf(name);
    if (!ids.length) continue;
    try {
      const { sc } = loadScenario(name);
      out.push({ name, description: String(sc.description ?? ''), ids });
    } catch {
      /* a broken scenario is not a change scenario */
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function appliedChange(dir = workspacePath()): { name: string; at: string } | null {
  const marker = readMarker(dir);
  return marker?.change ? { name: marker.change, at: marker.changeAt ?? '' } : null;
}

// Replace only the workspace's inputs/ from a fresh arena of <scenario>.
function replaceInputs(dir: string, scenario: string): { code: number; message?: string } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-change-'));
  try {
    const built = spawnSync(process.execPath, ['scripts/arena.ts', 'build', '--scenario', scenario, '--out', tmp], {
      cwd: ROOT,
      env: process.env,
      encoding: 'utf8',
      timeout: 120_000,
    });
    if (built.status !== 0) return { code: 2, message: (built.stderr || built.stdout).trim().slice(-600) || 'the arena build failed' };
    replaceFrom(tmp, dir, 'inputs');
    return { code: 0 };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Switch the running app's scenario (the backend reads the state; no backend is fine).
function applyScenarioToApp(scenario: string): { code: number; message?: string } {
  const r = spawnSync(process.execPath, ['control/cli.ts', 'scenario', 'apply', scenario], {
    cwd: ROOT,
    env: process.env,
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (r.status !== 0) return { code: 2, message: (r.stderr || r.stdout).trim().slice(-600) || `could not apply ${scenario} to the app` };
  return { code: 0 };
}

// The files the team may change while working, with their sha, at the moment a
// change is applied: the spec of a case (from its // case: line) and the cases.
function buildChangeBaseline(dir: string, name: string, at: string): { name: string; at: string; files: Record<string, { sha256: string; case: string | null }> } {
  const files: Record<string, { sha256: string; case: string | null }> = {};
  const add = (rel: string) => {
    const abs = path.join(dir, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return;
    const text = fs.readFileSync(abs, 'utf8');
    const hdr = text
      .split('\n')
      .slice(0, 5)
      .map((l) => l.trim())
      .find((l) => /^\/\/ case: [a-z0-9-]+$/.test(l));
    files[rel] = { sha256: sha256(text), case: hdr ? hdr.replace('// case: ', '') : null };
  };
  try {
    for (const f of fs.readdirSync(path.join(dir, 'e2e', 'web')).filter((n) => n.endsWith('.spec.ts'))) add(`e2e/web/${f}`);
  } catch {
    /* no specs yet */
  }
  try {
    for (const f of fs.readdirSync(path.join(dir, 'docs', 'cases')).filter((n) => n.endsWith('.md'))) add(`docs/cases/${f}`);
  } catch {
    /* no cases yet */
  }
  return { name, at, files };
}

// Apply a change scenario to the workspace: only inputs/ (and the marker) change,
// then the app is switched to the scenario so the flags take effect.
export function applyChange(scenario: string): { code: number; message: string; view?: Record<string, unknown> } {
  const dir = workspacePath();
  const marker = readMarker(dir);
  if (!marker) return { code: 2, message: `no workspace at ${dir} - use init first` };
  if (!findScenario(scenario)) return { code: 2, message: `unknown scenario: ${scenario}` };
  if (!changeIdsOf(scenario).length) return { code: 2, message: `not a change scenario: ${scenario}` };
  if (marker.change) return { code: 2, message: `a change is already applied (${marker.change}): revert it first` };
  const scores = scoresDir();
  if (insideRepo(scores)) return { code: 2, message: `refusing ${scores}: the change baseline must not be inside the repository` };
  if (inside(scores, dir)) return { code: 2, message: `refusing ${scores}: the change baseline must not be inside the workspace` };
  const app = applyScenarioToApp(scenario);
  if (app.code !== 0) return { code: app.code, message: app.message ?? 'the app could not be switched' };
  const inputs = replaceInputs(dir, scenario);
  if (inputs.code !== 0) return { code: inputs.code, message: inputs.message ?? 'the inputs could not be replaced' };
  const at = nowIso();
  writeMarker({ ...marker, change: scenario, changeAt: at }, dir);
  fs.mkdirSync(scores, { recursive: true });
  fs.writeFileSync(path.join(scores, 'change-baseline.json'), JSON.stringify(buildChangeBaseline(dir, scenario, at), null, 2) + '\n');
  return { code: 0, message: `change ${scenario} applied to the workspace and applied to the app`, view: statusView(dir) };
}

// Back to the workspace's own scenario: its inputs/ again, the app switched to
// it, and the marker exactly as it was before the change.
export function revertChange(): { code: number; message: string; view?: Record<string, unknown> } {
  const dir = workspacePath();
  const marker = readMarker(dir);
  if (!marker) return { code: 2, message: `no workspace at ${dir} - use init first` };
  if (!marker.change) return { code: 2, message: 'no change is applied' };
  const app = applyScenarioToApp(marker.scenario);
  if (app.code !== 0) return { code: app.code, message: app.message ?? 'the app could not be switched back' };
  const inputs = replaceInputs(dir, marker.scenario);
  if (inputs.code !== 0) return { code: inputs.code, message: inputs.message ?? 'the inputs could not be replaced' };
  const rest: Marker = {
    project: marker.project,
    scenario: marker.scenario,
    createdAt: marker.createdAt,
    refreshedAt: marker.refreshedAt,
    ...(marker.logMarks ? { logMarks: marker.logMarks } : {}),
  };
  writeMarker(rest, dir);
  const scores = scoresDir();
  if (!insideRepo(scores) && !inside(scores, dir)) fs.rmSync(path.join(scores, 'change-baseline.json'), { force: true });
  return { code: 0, message: `change ${marker.change} reverted; ${marker.scenario} applied to the app`, view: statusView(dir) };
}

const listing = (dir: string, relDir: string): string[] => {
  const d = path.join(dir, relDir);
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d).sort().map((n) => `${relDir}/${n}`);
};

// the outputs a role writes, as relative paths that exist
export function roleOutputs(dir: string, role: string): string[] {
  const has = (p: string) => fs.existsSync(path.join(dir, p));
  const out = (rels: string[]) => rels.filter(has);
  if (role === 'watcher') return out(listing(dir, 'docs/qa-team/watch').filter((p) => p.endsWith('.md')));
  if (role === 'analyst') return out(listing(dir, 'docs/cases').filter((p) => p.endsWith('.md')));
  if (role === 'automation-engineer') {
    const flows: string[] = [];
    const walk = (d: string) => {
      if (!fs.existsSync(d)) return;
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else flows.push(rel(dir, p));
      }
    };
    walk(path.join(dir, 'e2e', 'flows'));
    const specs = listing(dir, 'e2e/web').filter((p) => p.endsWith('.spec.ts'));
    const notes = listing(dir, 'docs/qa-team/automation');
    return [...flows.sort(), ...specs, ...notes, ...out(['docs/qa-team/testid-requests.md'])];
  }
  if (role === 'runner') return out(listing(dir, 'docs/qa-team/runs'));
  return [...out(listing(dir, 'docs/qa-team/lead/reviews')), ...out(['docs/qa-team/lead/tickets-to-file.json'])];
};

// the newest run record of one role (or of all roles)
export function readRuns(dir: string): RunSummary[] {
  const d = path.join(dir, '.runs');
  if (!fs.existsSync(d)) return [];
  const runs: RunSummary[] = [];
  for (const n of fs.readdirSync(d).filter((x) => x.endsWith('.json')).sort()) {
    try {
      runs.push(JSON.parse(fs.readFileSync(path.join(d, n), 'utf8')) as RunSummary);
    } catch {
      /* a broken record is skipped */
    }
  }
  return runs.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
}

export function writeRun(dir: string, rec: RunSummary): void {
  const d = path.join(dir, '.runs');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, `${rec.id}.json`), JSON.stringify(rec, null, 2) + '\n');
}

// ---------------------------------------------------------------- the view

export function statusView(dir = workspacePath()): Record<string, unknown> {
  const marker = readMarker(dir);
  if (!marker) return { exists: false, path: dir, roles: [], running: null, strategy: { exists: false }, steps: [], change: null };
  const team = configuredTeam();
  const broken = team.problems.length > 0;
  const runs = readRuns(dir);
  const roles = ROLES.map((role) => {
    const briefFile = newestBrief(dir, role);
    const brief = briefFile
      ? {
          file: rel(dir, briefFile),
          text: fs.readFileSync(briefFile, 'utf8'),
          edited: fs.existsSync(`${briefFile}.orig`),
        }
      : null;
    let model: string;
    if (broken) model = '';
    else if (team.config) model = effectiveModel(role, team.config);
    else {
      try {
        const roster = JSON.parse(fs.readFileSync(path.join(dir, 'docs', 'qa-team', 'roster.json'), 'utf8')) as { roles: Record<string, { model: string }> };
        model = roster.roles[role]?.model ?? '';
      } catch {
        model = '';
      }
    }
    // the role card shows the role's own runs only: a step is not the role's run
    const lastRun = runs.find((r) => r.role === role && !r.step) ?? null;
    return { role, model, brief, outputs: roleOutputs(dir, role), lastRun };
  });
  const steps = STEPS.map((s) => {
    const briefFile = newestBrief(dir, s.name);
    const brief = briefFile
      ? { file: rel(dir, briefFile), text: fs.readFileSync(briefFile, 'utf8'), edited: fs.existsSync(`${briefFile}.orig`) }
      : null;
    const lastRun = runs.find((r) => r.role === s.role && r.step === s.step) ?? null;
    return { name: s.name, role: s.role, step: s.step, needsApp: s.needsApp, brief, lastRun };
  });
  const running = runs.find((r) => r.status === 'running') ?? null;
  return {
    exists: true,
    path: dir,
    scenario: marker.scenario,
    createdAt: marker.createdAt,
    refreshedAt: marker.refreshedAt,
    roles,
    steps,
    running: running ? { id: running.id, role: running.role, ...(running.step ? { step: running.step } : {}) } : null,
    strategy: strategyView(dir),
    change: marker.change ? { name: marker.change, at: marker.changeAt ?? '' } : null,
  };
}

// ---------------------------------------------------------------- init / refresh / reset

export function initWorkspace(scenario: string): { code: number; message: string; path?: string; scenario?: string } {
  const dir = workspacePath();
  if (insideRepo(dir)) return { code: 2, message: `refusing ${dir}: the workspace must be outside the repository` };
  if (!findScenario(scenario)) return { code: 2, message: `unknown scenario: ${scenario}` };
  if (fs.existsSync(dir)) {
    if (!fs.statSync(dir).isDirectory()) return { code: 2, message: `${dir} exists and is not a folder` };
    if (fs.readdirSync(dir).length > 0) return { code: 2, message: `${dir} already exists and is not empty - use refresh` };
  }
  const r = spawnSync(process.execPath, ['scripts/arena.ts', 'build', '--scenario', scenario, '--out', dir], {
    cwd: ROOT,
    env: process.env,
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (r.status !== 0) return { code: 2, message: (r.stderr || r.stdout).trim().slice(-600) || 'the arena build failed' };
  installStepBriefs(dir); // the three step briefs, not the five role briefs
  installApp(dir); // the app facts, the runner and the web spec rules (no app source)
  ensurePapercuts(dir); // the team's papercut log, header only
  const at = nowIso();
  writeMarker({ project: PROJECT, scenario, createdAt: at, refreshedAt: at, logMarks: currentLogMarks(dir) }, dir);
  return { code: 0, message: `workspace created at ${dir} (scenario ${scenario})`, path: dir, scenario };
}

// copy one file/dir from the fresh arena into the workspace (dirs replaced whole)
function replaceFrom(tmp: string, dir: string, relPath: string): void {
  const src = path.join(tmp, relPath);
  const dest = path.join(dir, relPath);
  if (!fs.existsSync(src)) return;
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, { recursive: true });
}

export function refreshWorkspace(scenario?: string): { code: number; message: string; notes: string[]; scenario?: string } {
  const dir = workspacePath();
  if (insideRepo(dir)) return { code: 2, message: `refusing ${dir}: the workspace must be outside the repository`, notes: [] };
  const marker = readMarker(dir);
  if (!marker) return { code: 2, message: `no workspace at ${dir} (missing ${MARKER}) - use init first`, notes: [] };
  const name = scenario ?? marker.scenario;
  if (!findScenario(name)) return { code: 2, message: `unknown scenario: ${name}`, notes: [] };

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-refresh-'));
  try {
    const r = spawnSync(process.execPath, ['scripts/arena.ts', 'build', '--scenario', name, '--out', tmp], {
      cwd: ROOT,
      env: process.env,
      encoding: 'utf8',
      timeout: 120_000,
    });
    if (r.status !== 0) return { code: 1, message: (r.stderr || r.stdout).trim().slice(-600) || 'the arena build failed', notes: [] };

    // the inputs side: replaced
    const notes: string[] = [];
    for (const p of ['inputs', '.claude', 'docs/qa-team/settings', 'scripts']) {
      replaceFrom(tmp, dir, p);
      notes.push(`replaced ${p}/`);
    }
    for (const p of ['docs/qa-team/roster.json', 'docs/qa-team/source-hierarchy.md']) {
      fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
      fs.copyFileSync(path.join(tmp, p), path.join(dir, p));
      notes.push(`replaced ${p}`);
    }
    // results/runs.jsonl: real (live) records are never lost to an input refresh;
    // otherwise the 7A rule stays (the fresh arena's file, or the workspace's)
    const runsFile = path.join(dir, 'results', 'runs.jsonl');
    let liveRecords = false;
    try {
      liveRecords = fs.readFileSync(runsFile, 'utf8').split('\n').filter(Boolean).some((l) => {
        try {
          return (JSON.parse(l) as { mode?: unknown }).mode === 'live';
        } catch {
          return false;
        }
      });
    } catch {
      liveRecords = false;
    }
    if (liveRecords) {
      notes.push('kept results/runs.jsonl (it holds live records)');
    } else if (fs.existsSync(path.join(tmp, 'results', 'runs.jsonl'))) {
      fs.mkdirSync(path.join(dir, 'results'), { recursive: true });
      fs.copyFileSync(path.join(tmp, 'results', 'runs.jsonl'), runsFile);
      notes.push('replaced results/runs.jsonl');
    } else notes.push('kept results/runs.jsonl (the fresh arena has none)');
    // the briefs: same names overwritten, other files kept; an edited brief is reset
    const tasksSrc = path.join(tmp, 'docs', 'qa-team', 'lead', 'tasks');
    const tasksDst = path.join(dir, 'docs', 'qa-team', 'lead', 'tasks');
    fs.mkdirSync(tasksDst, { recursive: true });
    for (const n of fs.readdirSync(tasksSrc).filter((x) => /-bench-[a-z-]+\.md$/.test(x))) {
      fs.copyFileSync(path.join(tasksSrc, n), path.join(tasksDst, n));
      fs.rmSync(path.join(tasksDst, `${n}.orig`), { force: true }); // the reset already happened
      notes.push(`resets the brief docs/qa-team/lead/tasks/${n}`);
    }
    const stepBriefs = installStepBriefs(dir, tmp);
    if (stepBriefs.length) {
      notes.push(
        `installs the step briefs ${stepBriefs.map((f) => rel(dir, f)).join(', ')} (an edited one is reset; the strategy brief is one of them)`,
      );
    }
    installApp(dir);
    notes.push('replaced app-facts/ and runner/, installed the skills, and overwrote the five e2e builder/web rules (the specs you wrote stay)');

    // a refresh never re-applies or reverts the change; it only clears the marker
    const appliedChange = marker.change;
    const updated: Marker = { project: marker.project, scenario: name, createdAt: marker.createdAt, refreshedAt: nowIso(), logMarks: currentLogMarks(dir) };
    writeMarker(updated, dir);
    if (appliedChange) notes.push('the applied change was reset (the app was not touched: use change-revert first next time)');
    return { code: 0, message: `refreshed ${dir} from scenario ${name}`, notes, scenario: name };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export function resetWorkspace(confirm: boolean): { code: number; message: string } {
  const dir = workspacePath();
  if (insideRepo(dir)) return { code: 2, message: `refusing ${dir}: the workspace must be outside the repository` };
  if (!confirm) return { code: 2, message: 'refusing to delete the workspace without --yes' };
  if (!readMarker(dir)) return { code: 2, message: `no workspace at ${dir} (missing ${MARKER}) - nothing was touched` };
  fs.rmSync(dir, { recursive: true, force: true });
  return { code: 0, message: `workspace removed: ${dir}` };
}

// ---------------------------------------------------------------- the briefs

const briefOf = (dir: string, role: string): string | null => {
  if (!BRIEFS.includes(role)) return null;
  return newestBrief(dir, role);
};

export function briefSet(role: string, text: string): { code: number; message: string } {
  if (!BRIEFS.includes(role)) return { code: 2, message: `unknown role: ${role}` };
  const dir = workspacePath();
  if (!readMarker(dir)) return { code: 2, message: 'no workspace - use init first' };
  const file = briefOf(dir, role);
  if (!file) return { code: 2, message: `no brief for ${role} in the workspace - refresh first` };
  if (typeof text !== 'string' || text.length < 1 || text.length > 20_000) return { code: 2, message: 'the brief must be 1 to 20000 characters' };
  // keep the original once - a later edit never overwrites it
  if (!fs.existsSync(`${file}.orig`)) fs.copyFileSync(file, `${file}.orig`);
  fs.writeFileSync(file, text);
  return { code: 0, message: `brief updated: ${rel(dir, file)}` };
}

export function briefReset(role: string): { code: number; message: string } {
  if (!BRIEFS.includes(role)) return { code: 2, message: `unknown role: ${role}` };
  const dir = workspacePath();
  if (!readMarker(dir)) return { code: 2, message: 'no workspace - use init first' };
  const file = briefOf(dir, role);
  if (!file) return { code: 2, message: `no brief for ${role} in the workspace` };
  if (!fs.existsSync(`${file}.orig`)) return { code: 2, message: `the brief of ${role} was not edited` };
  fs.copyFileSync(`${file}.orig`, file);
  fs.rmSync(`${file}.orig`);
  return { code: 0, message: `brief restored: ${rel(dir, file)}` };
}

// ---------------------------------------------------------------- the strategy (phase 7B-2)

// The owner's view of the lead's strategy step: the brief, the proposal, the
// decision and the state they make together. No workspace -> { exists: false }.
export function strategyView(dir = workspacePath()): Record<string, unknown> {
  if (!readMarker(dir)) return { exists: false };
  const briefFile = newestBrief(dir, STRATEGY);
  const brief = briefFile
    ? { file: rel(dir, briefFile), text: fs.readFileSync(briefFile, 'utf8'), edited: fs.existsSync(`${briefFile}.orig`) }
    : null;

  const pFile = strategyProposalFile(dir);
  let proposal: Record<string, unknown>;
  let sha: string | null = null;
  if (!fs.existsSync(pFile)) {
    proposal = { exists: false, valid: false, problems: [], groups: [], sha: null };
  } else {
    const text = fs.readFileSync(pFile, 'utf8');
    sha = sha256(text);
    let doc: unknown = null;
    let problems: string[];
    try {
      doc = JSON.parse(text);
      problems = validate(doc);
    } catch {
      problems = ['strategy.json is not valid JSON'];
    }
    const groups = Array.isArray((doc as { groups?: unknown } | null)?.groups) ? ((doc as { groups: unknown[] }).groups) : [];
    proposal = { exists: true, valid: problems.length === 0, problems, groups, sha };
  }

  let decision: Record<string, unknown> | null = null;
  const dFile = strategyDecisionFile(dir);
  if (fs.existsSync(dFile)) {
    try {
      const raw = JSON.parse(fs.readFileSync(dFile, 'utf8')) as Partial<Decision>;
      if (
        raw &&
        typeof raw === 'object' &&
        (raw.status === 'accepted' || raw.status === 'edited') &&
        typeof raw.decidedAt === 'string' &&
        typeof raw.proposalSha === 'string' &&
        Array.isArray(raw.groups)
      ) {
        decision = {
          status: raw.status,
          decidedAt: raw.decidedAt,
          groups: raw.groups,
          stale: raw.proposalSha !== sha,
        };
      }
    } catch {
      decision = null;
    }
  }

  const state = !proposal.exists
    ? 'none'
    : proposal.valid !== true
      ? 'invalid'
      : decision === null
        ? 'proposed'
        : decision.stale === true
          ? 'stale'
          : (decision.status as string);
  const lastRun = readRuns(dir).find((r) => r.step === 'strategy') ?? null;
  return { exists: true, brief, proposal, decision, state, lastRun };
}

// The analyst may not start while a proposal has no fresh owner decision.
// No proposal: no gate (phase 7A behaviour). No other role is ever gated.
export function strategyGate(dir: string, role: string): string | null {
  if (role !== 'analyst') return null;
  if (!fs.existsSync(strategyProposalFile(dir))) return null;
  const view = strategyView(dir);
  const decision = view.decision as { stale?: boolean } | null;
  if (!decision || decision.stale === true) {
    return `decide the test strategy first: the lead proposed a strategy (docs/qa-team/lead/strategy.json) and there is no current owner decision (docs/qa-team/lead/strategy-decision.json)`;
  }
  return null;
}

export type StrategyDecideInput = { accept: true } | { doc: unknown };

export function strategyDecide(input: StrategyDecideInput): { code: number; message: string; problems: string[]; view?: Record<string, unknown> } {
  const dir = workspacePath();
  if (!readMarker(dir)) return { code: 2, message: 'no workspace - use init first', problems: [] };
  const pFile = strategyProposalFile(dir);
  if (!fs.existsSync(pFile)) {
    return { code: 2, message: 'the strategy was not proposed yet - run the lead strategy step first', problems: [] };
  }
  const proposalText = fs.readFileSync(pFile, 'utf8');
  let proposalDoc: unknown = null;
  let proposalProblems: string[];
  try {
    proposalDoc = JSON.parse(proposalText);
    proposalProblems = validate(proposalDoc);
  } catch {
    proposalProblems = ['strategy.json is not valid JSON'];
  }
  if (proposalProblems.length) {
    return { code: 2, message: `the proposal has problems - nothing was written:\n${proposalProblems.map((p) => `  error: ${p}`).join('\n')}`, problems: proposalProblems };
  }

  let status: 'accepted' | 'edited';
  let groups: unknown[];
  if ('accept' in input) {
    status = 'accepted';
    groups = (proposalDoc as { groups: unknown[] }).groups;
  } else {
    const editProblems = validate(input.doc);
    if (editProblems.length) {
      return { code: 2, message: `the edited strategy has problems - nothing was written:\n${editProblems.map((p) => `  error: ${p}`).join('\n')}`, problems: editProblems };
    }
    status = 'edited';
    groups = (input.doc as { groups: unknown[] }).groups;
  }

  const decision: Decision = { status, decidedAt: nowIso(), proposalSha: sha256(proposalText), groups };
  const dFile = strategyDecisionFile(dir);
  fs.mkdirSync(path.dirname(dFile), { recursive: true });
  fs.writeFileSync(dFile, JSON.stringify(decision, null, 2) + '\n');
  return { code: 0, message: `strategy ${status}`, problems: [], view: strategyView(dir) };
}

// ---------------------------------------------------------------- scoring the workspace (phase 7C-3)

// Where the scorecards live: a sibling of the workspace (the roles must never
// read them), or QA_WORKSPACE_SCORES. Never inside the workspace or the repo.
export function scoresDir(): string {
  const raw = (process.env.QA_WORKSPACE_SCORES ?? '').trim();
  return realish(raw ? raw : `${workspacePath()}.scores`);
}

const inside = (child: string, parent: string): boolean => child === parent || child.startsWith(parent + path.sep);

function newScoreId(): string {
  const now = new Date();
  return `${now.toISOString().slice(0, 10).replace(/-/g, '')}-${now.toISOString().slice(11, 19).replace(/:/g, '')}-${crypto.randomBytes(2).toString('hex')}`;
}

// A workspace is scored exactly as the bench grades a team: collect it like an
// arena into a temporary bundle, score that against the scenario's key, store
// the card next to the workspace. The workspace itself is never written to.
export function scoreWorkspace(): { code: number; message?: string; card?: Record<string, unknown> } {
  const dir = workspacePath();
  const marker = readMarker(dir);
  if (!marker) return { code: 2, message: `no workspace at ${dir} - use init first` };
  const scores = scoresDir();
  if (insideRepo(scores)) return { code: 2, message: `refusing ${scores}: the scorecards must not be inside the repository` };
  if (inside(scores, dir)) return { code: 2, message: `refusing ${scores}: the scorecards must not be inside the workspace (the roles could read them)` };
  const scenario = marker.change ?? marker.scenario;
  const baseline = path.join(scores, 'change-baseline.json');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-score-'));
  try {
    const collectArgs = ['scripts/arena.ts', 'collect', '--arena', dir, '--scenario', scenario, '--out', tmp];
    if (fs.existsSync(baseline)) collectArgs.push('--baseline', baseline);
    const col = spawnSync(process.execPath, collectArgs, {
      cwd: ROOT,
      env: process.env,
      encoding: 'utf8',
      timeout: 300_000,
    });
    if (col.status !== 0) {
      return { code: 2, message: `the workspace could not be collected: ${(col.stderr || col.stdout).trim().slice(-600) || 'collect failed'}` };
    }
    const scored = spawnSync(process.execPath, ['scripts/score.ts', '--scenario', scenario, '--bundle', tmp], {
      cwd: ROOT,
      env: process.env,
      encoding: 'utf8',
      timeout: 300_000,
    });
    if (scored.status !== 0) {
      return { code: 2, message: `the workspace could not be scored: ${(scored.stderr || scored.stdout).trim().slice(-600) || 'score failed'}` };
    }
    const card = JSON.parse(fs.readFileSync(path.join(tmp, 'scorecard.json'), 'utf8')) as Record<string, any>;
    // nothing earned is not a pass: an empty or lazy-with-nothing workspace must
    // never read as one
    const applicable = Object.values(card.checks ?? {}).filter((c: any) => c?.applicable === true);
    const earned = applicable.some((c: any) => Number(c.got) > 0);
    if (applicable.length === 0 || !earned) {
      card.score = 0;
      card.verdict = 'EMPTY';
      card.note = 'nothing the answer key asks for has been earned yet';
    }
    const id = newScoreId();
    // beside the score, never part of it
    const stored = { ...card, id, at: nowIso(), workspaceScenario: marker.scenario, coverage: caseCoverage(dir) };
    fs.mkdirSync(scores, { recursive: true });
    fs.writeFileSync(path.join(scores, `${id}.json`), JSON.stringify(stored, null, 2) + '\n');
    let md = fs.readFileSync(path.join(tmp, 'scorecard.md'), 'utf8');
    if (card.verdict === 'EMPTY') {
      md = md.replace(/Score: \*\*.*?\*\* - Verdict: \*\*.*?\*\*/, 'Score: **0** - Verdict: **EMPTY**');
      md += `\n${card.note}\n`;
    }
    fs.writeFileSync(path.join(scores, `${id}.md`), md);
    return { code: 0, card: stored };
  } catch (e) {
    return { code: 2, message: `scoring failed: ${(e as Error).message}` };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export function listScores(): Record<string, any>[] {
  const d = scoresDir();
  if (insideRepo(d) || !fs.existsSync(d)) return [];
  const out: Record<string, any>[] = [];
  // only scorecards: the round reports and the change baseline share the folder
  for (const f of fs.readdirSync(d).filter((x) => x.endsWith('.json') && !x.startsWith('report-') && x !== 'change-baseline.json')) {
    try {
      const card = JSON.parse(fs.readFileSync(path.join(d, f), 'utf8')) as Record<string, any>;
      if (typeof card.score === 'number') out.push(card);
    } catch {
      /* a broken card is skipped */
    }
  }
  return out.sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')) || String(b.id ?? '').localeCompare(String(a.id ?? '')));
}

// ---------------------------------------------------------------- the round report (phase 7E)

type ReportCheck = { name: string; got: number; of: number };
type ReportRole = {
  role: string;
  run: RunSummary | null; // the newest run of the role in this round
  runs: RunSummary[]; // every run of the role in this round (a step run included), oldest first
  earlier: RunSummary | null; // the newest run before this round, when none is in it
  outputs: string[];
  denials: string[];
  verdict: string | null;
  summary: Record<string, unknown>;
  missing: string[];
};
export type RoundReport = {
  generatedAt: string;
  scenario: string;
  workspace: string;
  score: { id: string; score: number; verdict: string; at: string; checks: ReportCheck[] } | null;
  round: { since: string; logFilter: 'marks' | 'date'; logMarks: LogMarks | null };
  totals: { durationMs: number; usd: number; wallMs: number | null; from: string | null; to: string | null };
  review: { file: string | null; verdicts: Record<string, string> };
  roles: ReportRole[];
  papercuts: { since: string; total: number; counts: Record<string, number>; byRole: Record<string, string[]>; lines: string[] };
  tools: Record<string, { counts: Record<string, number>; skills: string[] }>;
  denialLog: { exists: boolean; dated: boolean; lines: string[]; note: string | null };
  denials: string[];
  missing: string[];
};

const fmtDuration = (ms: number): string => (ms >= 60_000 ? `${(ms / 60_000).toFixed(1)} min` : `${(ms / 1000).toFixed(1)} s`);
const fmtUsd = (n: number): string => `$${n.toFixed(2)}`;

// The newest scorecard in scoresDir(); a report JSON and the change baseline
// share the folder but carry no score, verdict or checks, so they are skipped.
function newestScorecard(): Record<string, any> | null {
  for (const card of listScores()) {
    if (card && typeof card.score === 'number' && typeof card.verdict === 'string' && card.checks && typeof card.checks === 'object') return card;
  }
  return null;
}

// The lead's Review Summary table: one row per handoff, columns Handoff | Verdict.
const REVIEW_ROLES: [string, RegExp][] = [
  ['watcher', /watcher/i],
  ['analyst', /analyst/i],
  ['automation-engineer', /automation/i],
  ['runner', /runner/i],
];

function readReview(dir: string): { file: string | null; verdicts: Record<string, string> } {
  const relDir = 'docs/qa-team/lead/reviews';
  const verdicts: Record<string, string> = {};
  const d = path.join(dir, relDir);
  if (!fs.existsSync(d)) return { file: null, verdicts };
  const files = fs.readdirSync(d).filter((n) => n.endsWith('.md')).sort();
  if (!files.length) return { file: null, verdicts };
  const file = path.join(d, files[files.length - 1]);
  let lines: string[];
  try {
    lines = fs.readFileSync(file, 'utf8').split('\n');
  } catch {
    return { file: null, verdicts };
  }
  // The table wins when both layouts exist; with no table the layout the lead
  // writes now is read: `## Watcher: <what was reviewed>: accepted`.
  const tableVerdicts = (): Record<string, string> | null => {
    const summary = lines.findIndex((l) => /^##\s+Summary\s*$/i.test(l.trim()));
    if (summary < 0) return null;
    let headerAt = -1;
    for (let i = summary + 1; i < lines.length; i++) {
      if (/^##\s+/.test(lines[i].trim())) break;
      if (lines[i].trim().startsWith('|')) {
        headerAt = i;
        break;
      }
    }
    if (headerAt < 0) return null;
    const cellsOf = (line: string) =>
      line
        .trim()
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split('|')
        .map((c) => c.trim());
    const header = cellsOf(lines[headerAt]).map((c) => c.toLowerCase());
    const hi = header.indexOf('handoff');
    const vi = header.indexOf('verdict');
    if (hi < 0 || vi < 0) return null;
    const rows: { handoff: string; verdict: string }[] = [];
    for (let i = headerAt + 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line.startsWith('|')) break;
      const cells = cellsOf(line);
      if (cells.every((c) => /^:?-{3,}:?$/.test(c))) continue;
      const handoff = cells[hi] ?? '';
      const verdict = cells[vi] ?? '';
      if (handoff) rows.push({ handoff, verdict });
    }
    const parsed: Record<string, string> = {};
    for (const [role, re] of REVIEW_ROLES) {
      const matched = rows.filter((r) => re.test(r.handoff));
      if (!matched.length) continue;
      parsed[role] = matched
        .map((r) => (matched.length > 1 ? `${r.verdict || '?'} (${r.handoff})` : r.verdict || '?'))
        .join('; ');
    }
    return parsed;
  };
  const fromTable = tableVerdicts();
  if (fromTable) return { file: rel(dir, file), verdicts: fromTable };

  const HEADING_ROLES: [string, RegExp][] = [
    ['watcher', /^watcher\b/i],
    ['analyst', /^analyst\b/i],
    ['automation-engineer', /^automation(?:[-\s]+engineer)?\b/i],
    ['runner', /^runner\b/i],
  ];
  const headingVerdicts: Record<string, string[]> = {};
  for (const line of lines) {
    const m = /^##\s+(.+?)\s*$/.exec(line.trim());
    if (!m) continue;
    const heading = m[1].trim();
    // the lead dresses the verdict in markdown: `**rejected**`, `` `status: rejected` ``
    const v = /\b(accepted|rejected)\b[`*_\s]*$/i.exec(heading);
    if (!v) continue;
    const role = HEADING_ROLES.find(([, re]) => re.test(heading))?.[0];
    if (!role) continue;
    (headingVerdicts[role] ??= []).push(v[1].toLowerCase());
  }
  for (const [role, list] of Object.entries(headingVerdicts)) verdicts[role] = list.join('; ');
  return { file: rel(dir, file), verdicts };
}

// The analyst's cases: per file, the case count and the ready/blocked split.
function analystSummary(dir: string): { files: { file: string; cases: number; ready: number; blocked: number }[]; clarifications: number | null; missing: string[] } {
  const missing: string[] = [];
  const relDir = 'docs/cases';
  const d = path.join(dir, relDir);
  const files: { file: string; cases: number; ready: number; blocked: number }[] = [];
  if (!fs.existsSync(d)) missing.push(relDir);
  else {
    for (const name of fs.readdirSync(d).filter((n) => n.endsWith('.md') && n !== 'clarifications.md').sort()) {
      let text = '';
      try {
        text = fs.readFileSync(path.join(d, name), 'utf8');
      } catch {
        missing.push(`${relDir}/${name}`);
        continue;
      }
      const lines = text.split('\n');
      let cases = 0;
      let ready = 0;
      let blocked = 0;
      for (let i = 0; i < lines.length; i++) {
        if (!/^##\s+\S/.test(lines[i])) continue;
        cases += 1;
        for (let j = i + 1; j < lines.length && !/^##\s+\S/.test(lines[j]); j++) {
          const m = /status:\s*(ready|blocked)\b/i.exec(lines[j]);
          if (m) {
            if (m[1].toLowerCase() === 'ready') ready += 1;
            else blocked += 1;
            break;
          }
        }
      }
      files.push({ file: `${relDir}/${name}`, cases, ready, blocked });
    }
  }
  const clar = path.join(d, 'clarifications.md');
  let clarifications: number | null = null;
  if (!fs.existsSync(clar)) missing.push(`${relDir}/clarifications.md`);
  else {
    try {
      clarifications = fs.readFileSync(clar, 'utf8').split('\n').filter((l) => /^##\s+\S/.test(l)).length;
    } catch {
      missing.push(`${relDir}/clarifications.md`);
    }
  }
  return { files, clarifications, missing };
}

function automationSummary(dir: string): { specs: string[]; testidRequests: boolean; missing: string[] } {
  const missing: string[] = [];
  const specs: string[] = [];
  const d = path.join(dir, 'e2e', 'web');
  if (!fs.existsSync(d)) missing.push('e2e/web');
  else {
    try {
      for (const name of fs.readdirSync(d).filter((n) => n.endsWith('.spec.ts')).sort()) specs.push(`e2e/web/${name}`);
    } catch {
      missing.push('e2e/web');
    }
  }
  const testidRequests = fs.existsSync(path.join(dir, 'docs', 'qa-team', 'testid-requests.md'));
  return { specs, testidRequests, missing };
}

// The batch of a run record: the record's batchId when it has one, else the
// first part of runId (the timestamp the runner stamps every run of a batch
// with), else none (then the last record per case decides).
function batchOfRecord(rec: Record<string, unknown>): string | null {
  if (typeof rec.batchId === 'string' && rec.batchId.trim()) return rec.batchId.trim();
  if (typeof rec.runId === 'string' && rec.runId.trim()) {
    const id = rec.runId.trim();
    const parts = id.split('_');
    return parts.length > 1 ? parts[0] : id;
  }
  return null;
}

function runnerSummary(dir: string): {
  batch: string | null;
  passed: number;
  failed: number;
  total: number;
  failedCases: string[];
  classes: Record<string, unknown> | null;
  missing: string[];
} {
  const missing: string[] = [];
  const file = path.join(dir, 'results', 'runs.jsonl');
  const records: Record<string, unknown>[] = [];
  if (!fs.existsSync(file)) missing.push('results/runs.jsonl');
  else {
    let bad = false;
    try {
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line) as unknown;
          if (rec && typeof rec === 'object' && !Array.isArray(rec)) records.push(rec as Record<string, unknown>);
          else bad = true;
        } catch {
          bad = true;
        }
      }
    } catch {
      bad = true;
    }
    if (bad && !records.length) missing.push('results/runs.jsonl');
    else if (bad) missing.push('results/runs.jsonl (unreadable records skipped)');
  }
  const groups = new Map<string, { id: string | null; rows: { rec: Record<string, unknown>; at: number; startedAt: string }[] }>();
  records.forEach((rec, at) => {
    const id = batchOfRecord(rec);
    const key = id ?? '\u0000none';
    const g = groups.get(key) ?? { id, rows: [] };
    g.rows.push({ rec, at, startedAt: typeof rec.startedAt === 'string' ? rec.startedAt : '' });
    groups.set(key, g);
  });
  let chosen: { id: string | null; rows: { rec: Record<string, unknown>; at: number; startedAt: string }[] } | null = null;
  for (const g of groups.values()) {
    if (!chosen) {
      chosen = g;
      continue;
    }
    const gStart = g.rows.reduce((m, r) => (r.startedAt > m ? r.startedAt : m), '');
    const cStart = chosen.rows.reduce((m, r) => (r.startedAt > m ? r.startedAt : m), '');
    const gLast = Math.max(...g.rows.map((r) => r.at));
    const cLast = Math.max(...chosen.rows.map((r) => r.at));
    if (gStart > cStart || (gStart === cStart && gLast > cLast)) chosen = g;
  }
  const lastPerCase = new Map<string, Record<string, unknown>>();
  for (const { rec } of chosen?.rows ?? []) {
    const caseId = typeof rec.caseId === 'string' ? rec.caseId : '';
    if (!caseId) continue;
    lastPerCase.set(caseId, rec);
  }
  let passed = 0;
  let failed = 0;
  const failedCases: string[] = [];
  for (const [caseId, rec] of lastPerCase) {
    if (rec.ok === true) passed += 1;
    else if (rec.ok === false) {
      failed += 1;
      failedCases.push(caseId);
    }
  }
  let classes: Record<string, unknown> | null = null;
  const classesFile = path.join(dir, 'docs', 'qa-team', 'runs', 'classes.json');
  if (!fs.existsSync(classesFile)) missing.push('docs/qa-team/runs/classes.json');
  else {
    try {
      const parsed = JSON.parse(fs.readFileSync(classesFile, 'utf8')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) classes = parsed as Record<string, unknown>;
      else missing.push('docs/qa-team/runs/classes.json');
    } catch {
      missing.push('docs/qa-team/runs/classes.json');
    }
  }
  return { batch: chosen?.id ?? null, passed, failed, total: passed + failed, failedCases, classes, missing };
}

function leadSummary(dir: string): { drafts: { id: string; kind: string; about: string; title: string }[]; missing: string[] } {
  const missing: string[] = [];
  const relFile = 'docs/qa-team/lead/tickets-to-file.json';
  const file = path.join(dir, relFile);
  if (!fs.existsSync(file)) return { drafts: [], missing: [relFile] };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { drafts?: unknown };
    if (!parsed || !Array.isArray(parsed.drafts)) return { drafts: [], missing: [relFile] };
    const drafts = parsed.drafts
      .filter((d): d is Record<string, unknown> => Boolean(d) && typeof d === 'object')
      .map((d) => ({
        id: String(d.id ?? ''),
        kind: String(d.kind ?? ''),
        about: String(d.about ?? ''),
        title: String(d.title ?? ''),
      }));
    return { drafts, missing };
  } catch {
    return { drafts: [], missing: [relFile] };
  }
}

function deniedLinesOf(dir: string, id: string): string[] {
  try {
    return fs
      .readFileSync(path.join(dir, '.runs', `${id}.log`), 'utf8')
      .split('\n')
      .filter((l) => l.startsWith('run-agent: denied '))
      .map((l) => l.trim());
  } catch {
    return [];
  }
}

// docs/qa-team/denials.log: one tab-separated record per refused call, its first
// cell a date (date, role, task, tool, input). With a mark only the lines after
// it count; an older workspace falls back to the date filter. Lines without a
// date fall back to the last 20, and the report says so.
function readDenialLog(dir: string, since: string, mark: number | null): { exists: boolean; dated: boolean; lines: string[]; note: string | null } {
  const all = logLinesOf(dir, DENIALS_LOG);
  if (all === null) return { exists: false, dated: false, lines: [], note: null };
  if (!all.length) return { exists: true, dated: false, lines: [], note: null };
  const dateRe = /^(\d{4}-\d{2}-\d{2})\t/;
  const dated = all.length > 0 && all.every((l) => dateRe.test(l));
  if (mark !== null) return { exists: true, dated, lines: all.slice(mark), note: null };
  if (dated) {
    const sinceDate = since.slice(0, 10);
    const lines = all.filter((l) => (dateRe.exec(l) as RegExpExecArray)[1] >= sinceDate);
    return { exists: true, dated: true, lines, note: null };
  }
  return { exists: true, dated: false, lines: all.slice(-20), note: 'the lines do not all carry a date: the last 20 lines are shown' };
}

type ToolLogLine = { date: string; role: string; task: string; seq: string; tool: string; summary: string };

const parseToolLine = (line: string): ToolLogLine | null => {
  const cells = line.split('\t');
  if (cells.length < 6) return null;
  const [date, role, task, seq, tool, ...rest] = cells;
  return { date, role, task, seq, tool, summary: rest.join('\t') };
};

// docs/qa-team/tools.log: date, role, task, sequence, tool, short input. With a
// mark only the lines after it count; an older workspace falls back to the date
// in the first cell. A missing file means the run had no trace at all.
function readToolLog(dir: string, since: string, mark: number | null): { exists: boolean; lines: string[]; note: string | null } {
  const all = logLinesOf(dir, TOOLS_LOG);
  if (all === null) return { exists: false, lines: [], note: null };
  if (!all.length) return { exists: true, lines: [], note: null };
  if (mark !== null) return { exists: true, lines: all.slice(mark), note: null };
  const dateRe = /^(\d{4}-\d{2}-\d{2})\t/;
  if (all.every((l) => dateRe.test(l))) {
    const sinceDate = since.slice(0, 10);
    return { exists: true, lines: all.filter((l) => (dateRe.exec(l) as RegExpExecArray)[1] >= sinceDate), note: null };
  }
  return { exists: true, lines: all.slice(-20), note: 'the tool lines do not all carry a date: the last 20 lines are shown' };
}

// The round is every run since the last refresh (refresh resets the briefs);
// a step run (the lead's strategy, the engineer's web, the runner's live) counts.
const inRound = (r: RunSummary, since: string) => String(r.startedAt ?? '') >= since;

// Build the round report from the workspace as it is now. Writes the markdown
// and the JSON next to the scorecards (never inside the workspace or repo).
export function buildRoundReport(dir = workspacePath()): {
  code: number;
  message?: string;
  md?: string;
  json?: RoundReport;
  path?: string;
  jsonPath?: string;
} {
  const marker = readMarker(dir);
  if (!marker) return { code: 2, message: `no workspace at ${dir} - use init first` };
  const scores = scoresDir();
  if (insideRepo(scores)) return { code: 2, message: `refusing ${scores}: the report must not be inside the repository` };
  if (inside(scores, dir)) return { code: 2, message: `refusing ${scores}: the report must not be inside the workspace (the roles could read it)` };

  const generatedAt = nowIso();
  const runs = readRuns(dir);
  const review = readReview(dir);
  const since = marker.refreshedAt || marker.createdAt;
  // the log line marks of this round; an older workspace has none and falls
  // back to the date filter in every log
  const marks = validLogMarks(marker.logMarks) ? marker.logMarks : null;
  const roundRuns = runs.filter((r) => inRound(r, since)); // newest first
  const roleRuns = new Map<string, RunSummary[]>(ROLES.map((role) => [role, roundRuns.filter((r) => r.role === role).reverse()]));

  let durationMs = 0;
  let usd = 0;
  const starts: string[] = [];
  const finishes: string[] = [];
  for (const run of roundRuns) {
    if (typeof run.durationMs === 'number' && Number.isFinite(run.durationMs)) durationMs += run.durationMs;
    if (typeof run.usd === 'number' && Number.isFinite(run.usd)) usd += run.usd;
    if (run.startedAt) starts.push(run.startedAt);
    if (run.finishedAt) finishes.push(run.finishedAt);
  }
  starts.sort();
  finishes.sort();
  const from = starts.length ? starts[0] : null;
  const to = finishes.length ? finishes[finishes.length - 1] : null;
  const wallMs = from && to ? Math.max(0, Date.parse(to) - Date.parse(from)) : null;

  const card = newestScorecard();
  const checks: ReportCheck[] = card
    ? Object.entries((card.checks ?? {}) as Record<string, any>)
        .filter(([, c]) => c && c.applicable === true)
        .map(([name, c]) => ({ name, got: Number(c.got) || 0, of: Number(c.of) || 0 }))
    : [];
  const score: RoundReport['score'] = card
    ? { id: String(card.id ?? ''), score: Number(card.score) || 0, verdict: String(card.verdict), at: String(card.at ?? ''), checks }
    : null;

  const missingAll: string[] = [];
  const roles: ReportRole[] = [];
  for (const role of ROLES) {
    const list = roleRuns.get(role) ?? [];
    const run = list.length ? list[list.length - 1] : null;
    const summary: Record<string, unknown> = {};
    const roleMissing: string[] = [];
    if (role === 'analyst') {
      const s = analystSummary(dir);
      summary.files = s.files;
      summary.clarifications = s.clarifications;
      roleMissing.push(...s.missing);
    } else if (role === 'automation-engineer') {
      const s = automationSummary(dir);
      summary.specs = s.specs;
      summary.testidRequests = s.testidRequests;
      roleMissing.push(...s.missing);
    } else if (role === 'runner') {
      const s = runnerSummary(dir);
      summary.batch = s.batch;
      summary.passed = s.passed;
      summary.failed = s.failed;
      summary.total = s.total;
      summary.failedCases = s.failedCases;
      summary.classes = s.classes;
      roleMissing.push(...s.missing);
    } else if (role === 'qa-lead') {
      const s = leadSummary(dir);
      summary.drafts = s.drafts;
      roleMissing.push(...s.missing);
    }
    missingAll.push(...roleMissing);
    roles.push({
      role,
      run,
      runs: list,
      earlier: run ? null : runs.find((r) => r.role === role && !inRound(r, since)) ?? null,
      outputs: roleOutputs(dir, role),
      denials: list.flatMap((x) => deniedLinesOf(dir, x.id)),
      verdict: role === 'qa-lead' ? null : review.verdicts[role] ?? null,
      summary,
      missing: roleMissing,
    });
  }

  const papercutItems = readPapercuts(dir, since, marks ? marks.papercuts : null);
  const papercutCounts: Record<string, number> = {};
  const papercutByRole: Record<string, string[]> = {};
  for (const p of papercutItems) {
    papercutCounts[p.role] = (papercutCounts[p.role] ?? 0) + 1;
    (papercutByRole[p.role] ??= []).push(p.line);
  }
  const denialLog = readDenialLog(dir, since, marks ? marks.denials : null);
  const toolLog = readToolLog(dir, since, marks ? marks.tools : null);
  const tools: RoundReport['tools'] = {};
  for (const line of toolLog.lines) {
    const call = parseToolLine(line);
    if (!call) continue;
    const entry = (tools[call.role] ??= { counts: {}, skills: [] });
    entry.counts[call.tool] = (entry.counts[call.tool] ?? 0) + 1;
    if (call.tool === 'Skill') entry.skills.push(call.summary);
  }

  const report: RoundReport = {
    generatedAt,
    scenario: marker.scenario,
    workspace: dir,
    score,
    round: { since, logFilter: marks ? 'marks' : 'date', logMarks: marks },
    totals: { durationMs, usd, wallMs, from, to },
    review,
    roles,
    papercuts: {
      since: since.slice(0, 10),
      total: papercutItems.length,
      counts: papercutCounts,
      byRole: papercutByRole,
      lines: papercutItems.map((p) => p.line),
    },
    tools,
    denialLog,
    denials: denialLog.lines,
    missing: [...new Set(missingAll)],
  };

  // ---- markdown, in the documented order
  const L: string[] = ['# Round report', ''];
  L.push(`- scenario: ${marker.scenario}`);
  L.push(`- workspace: ${dir}`);
  L.push(`- generated: ${generatedAt}`);
  L.push(`- round: the runs since the last refresh (${since})`);
  L.push(
    marks
      ? `- logs: only the lines after the last refresh (papercuts ${marks.papercuts}, denials ${marks.denials}, tools ${marks.tools})`
      : '- logs: the marker has no log marks (older workspace), so the date filter is used',
  );
  L.push('');
  L.push('## Score', '');
  if (score) {
    L.push(`Score: ${score.score} / 100 - ${score.verdict} (${score.id})`, '');
    const coverage = caseCoverage(dir);
    if (coverage) L.push(`The score does not count cases that were not run; ${coverageLine(coverage)}.`, '');
    if (score.checks.length) {
      L.push('| Check | Got | Of |', '| --- | --- | --- |');
      for (const c of score.checks) L.push(`| ${c.name} | ${c.got} | ${c.of} |`);
    } else L.push('No applicable checks.');
  } else L.push('not scored yet');
  L.push('');
  L.push('## Totals', '');
  L.push(`- time: ${fmtDuration(durationMs)}`);
  L.push(`- usd: ${fmtUsd(usd)}`);
  L.push(`- wall time: ${wallMs === null ? 'missing (no finished run yet)' : `${fmtDuration(wallMs)} (${from} -> ${to})`}`);
  L.push('');
  L.push('## Roles', '');
  for (const r of roles) {
    L.push(`### ${r.role}`, '');
    if (!r.runs.length) {
      L.push(r.earlier ? `not run this round (last run ${r.earlier.startedAt})` : 'not run', '');
    }
    for (const run of r.runs) {
      if (r.runs.length > 1) L.push(`#### ${run.step ? `step ${run.step}` : 'run'} (${run.startedAt})`, '');
      else if (run.step) L.push(`- step: ${run.step}`);
      L.push(`- model: ${run.model || '(none)'}`);
      L.push(`- auth: ${run.auth || '(none)'}`);
      L.push(`- status: ${run.status}`);
      L.push(`- exit code: ${run.exitCode === null || run.exitCode === undefined ? '-' : run.exitCode}`);
      L.push(`- duration: ${typeof run.durationMs === 'number' ? fmtDuration(run.durationMs) : '-'}`);
      L.push(`- turns: ${run.turns ?? '-'}`);
      L.push(`- usd: ${typeof run.usd === 'number' ? fmtUsd(run.usd) : '-'}`);
      const lines = deniedLinesOf(dir, run.id);
      L.push(`- denials: ${typeof run.denials === 'number' ? run.denials : lines.length}`);
      for (const line of lines) L.push(`  - \`${line}\``);
      L.push('');
    }
    L.push('Outputs:', '');
    if (r.outputs.length) for (const o of r.outputs) L.push(`- ${o}`);
    else L.push('- none');
    L.push('');
    if (r.role === 'analyst') {
      const files = r.summary.files as { file: string; cases: number; ready: number; blocked: number }[];
      L.push('Cases:', '');
      if (files.length) for (const f of files) L.push(`- ${f.file}: ${f.cases} cases (${f.ready} ready, ${f.blocked} blocked)`);
      else L.push('- no case files yet');
      const clar = r.summary.clarifications as number | null;
      L.push(`- clarifications: ${clar === null ? 'missing' : `${clar} block(s)`}`);
    } else if (r.role === 'automation-engineer') {
      L.push('Specs:', '');
      const specs = r.summary.specs as string[];
      L.push(`- specs: ${specs.length ? specs.join(', ') : 'none yet'}`);
      L.push(`- testid-requests.md: ${r.summary.testidRequests === true ? 'yes' : 'no'}`);
    } else if (r.role === 'runner') {
      L.push('Newest batch:', '');
      const batch = r.summary.batch as string | null;
      L.push(`- batch: ${batch ?? '(no batch ids)'}`);
      L.push(`- result: ${r.summary.passed} passed, ${r.summary.failed} failed (of ${r.summary.total})`);
      const failedCases = r.summary.failedCases as string[];
      if (failedCases.length) L.push(`- failed cases: ${failedCases.join(', ')}`);
      const classes = r.summary.classes as Record<string, unknown> | null;
      L.push('- classes:');
      L.push('```json');
      L.push(classes ? JSON.stringify(classes, null, 2) : 'missing (docs/qa-team/runs/classes.json)');
      L.push('```');
    } else if (r.role === 'qa-lead') {
      L.push('Drafts:', '');
      const drafts = r.summary.drafts as { id: string; kind: string; about: string; title: string }[];
      L.push(`- drafts: ${drafts.length}`, '');
      if (drafts.length) {
        L.push('| Id | Kind | About | Title |', '| --- | --- | --- | --- |');
        for (const d of drafts) L.push(`| ${d.id} | ${d.kind} | ${d.about} | ${d.title} |`);
      } else L.push('no drafts');
      L.push('');
    }
    if (r.role !== 'qa-lead') {
      if (L[L.length - 1] !== '') L.push('');
      L.push(`Lead verdict: ${r.verdict ?? 'no review yet'}`);
      L.push('');
    }
    if (r.missing.length) {
      L.push(`Missing: ${[...new Set(r.missing)].join(', ')}`);
      L.push('');
    }
  }

  L.push('## Tool calls', '');
  L.push('From `docs/qa-team/tools.log`.', '');
  if (!toolLog.exists) L.push('no trace', '');
  else if (!Object.keys(tools).length) L.push('no tool calls this round', '');
  else {
    const order = [
      ...ROLES.filter((role) => tools[role]),
      ...Object.keys(tools).filter((role) => !ROLES.includes(role)).sort(),
    ];
    for (const role of order) {
      const entry = tools[role];
      L.push(`### ${role}`, '');
      const counts = Object.entries(entry.counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      for (const [name, count] of counts) L.push(`- ${name}: ${count}`);
      L.push('');
      L.push(`Skill calls (in order): ${entry.skills.length ? entry.skills.join(', ') : 'none'}`);
      L.push('');
    }
  }
  if (toolLog.note) L.push(toolLog.note, '');

  L.push('## Papercuts', '');
  if (!papercutItems.length) L.push('no papercuts this round', '');
  else {
    const order = [
      ...ROLES.filter((role) => papercutByRole[role]),
      ...Object.keys(papercutByRole).filter((role) => !ROLES.includes(role)).sort(),
    ];
    for (const role of order) {
      const list = papercutByRole[role];
      L.push(`### ${role} (${list.length})`, '');
      for (const line of list) L.push(line);
      L.push('');
    }
  }

  if (denialLog.exists) {
    L.push('## Denials', '');
    L.push('From `docs/qa-team/denials.log`.', '');
    if (!denialLog.lines.length) L.push(denialLog.dated ? 'none in this round' : 'none', '');
    else for (const line of denialLog.lines) L.push(`- \`${line}\``);
    if (denialLog.note) L.push('', denialLog.note);
    L.push('');
  }

  const md = L.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
  const stamp = generatedAt.replace(/[-:]/g, '').replace('.', '');
  const base = path.join(scores, `report-${stamp}`);
  fs.mkdirSync(scores, { recursive: true });
  fs.writeFileSync(`${base}.md`, md);
  fs.writeFileSync(`${base}.json`, JSON.stringify(report, null, 2) + '\n');
  return { code: 0, md, json: report, path: `${base}.md`, jsonPath: `${base}.json` };
}

// A text file from inside the workspace only. Absolute paths, "..", symlinks
// that leave the workspace, folders and files over 1 MB are refused.
export function readWorkspaceFile(requested: string, dir = workspacePath()): { code: number; message?: string; text?: string; file?: string } {
  if (typeof requested !== 'string' || !requested.trim()) return { code: 400, message: 'the body needs "path"' };
  if (requested.includes('\0')) return { code: 400, message: 'the path has a NUL byte' };
  if (path.isAbsolute(requested) || /^[A-Za-z]:[\\/]/.test(requested)) return { code: 403, message: 'absolute paths are refused' };
  const parts = requested.replace(/\\/g, '/').split('/').filter((p) => p !== '' && p !== '.');
  if (parts.includes('..')) return { code: 403, message: 'the path must stay inside the workspace' };
  if (!readMarker(dir)) return { code: 404, message: `no workspace at ${dir}` };
  const root = path.resolve(dir);
  const abs = path.resolve(root, ...parts);
  if (!inside(abs, root)) return { code: 403, message: 'the path must stay inside the workspace' };
  let realFile: string;
  try {
    realFile = fs.realpathSync(abs);
  } catch {
    return { code: 404, message: `no such file: ${requested}` };
  }
  const realRoot = fs.realpathSync(root);
  if (!inside(realFile, realRoot)) return { code: 403, message: 'the file resolves outside the workspace' };
  let st: fs.Stats;
  try {
    st = fs.statSync(realFile);
  } catch {
    return { code: 404, message: `no such file: ${requested}` };
  }
  if (!st.isFile()) return { code: 404, message: `not a file: ${requested}` };
  if (st.size > 1_000_000) return { code: 413, message: 'the file is larger than 1 MB' };
  try {
    return { code: 0, text: fs.readFileSync(realFile, 'utf8'), file: rel(realRoot, realFile) };
  } catch {
    return { code: 404, message: `the file could not be read: ${requested}` };
  }
}

// ---------------------------------------------------------------- run-role

const RUN_ID_RE = /^\d{8}-\d{6}-[0-9a-f]{4}$/;
const newRunId = () => {
  const now = new Date();
  return `${now.toISOString().slice(0, 10).replace(/-/g, '')}-${now.toISOString().slice(11, 19).replace(/:/g, '')}-${crypto.randomBytes(2).toString('hex')}`;
};

const roleBudget = (role: string): { budget: number } => {
  try {
    const roster = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'qa-team', 'roster.json'), 'utf8')) as { roles: Record<string, { budgetUsd: number }> };
    return { budget: roster.roles[role]?.budgetUsd ?? 0 };
  } catch {
    return { budget: 0 };
  }
};

// the auth a run would use, and why it may be refused - shared by the CLI and the server
export function resolveRoleAuth(requested?: string, locked?: boolean): { auth: string; error?: string } {
  const team = configuredTeam();
  if (team.problems.length) return { auth: '', error: `the team settings cannot be read: ${team.problems.join('; ')}` };
  const auth = requested ?? process.env.QA_AUTH ?? (team.active ? effectiveAuth(team.config) : 'api');
  if (auth !== 'api' && auth !== 'subscription') return { auth: '', error: `the auth mode must be api or subscription, not "${auth}"` };
  const isLocked = locked ?? team.config?.lockApi === true;
  if (isLocked && auth === 'api') return { auth, error: 'api is locked - this team runs on the Claude login only (turn the lock off in the Team tab)' };
  return { auth };
}

// write the current effective model into the workspace's two copies (roster and
// the agent file), so a model changed in the Team tab applies to the next run
export function applyEffectiveModel(dir: string, role: string): { model: string; error?: string } {
  const team = configuredTeam();
  if (team.problems.length) return { model: '', error: team.problems.join('; ') };
  if (!team.config) return { model: '' }; // no settings: the workspace roster is the source
  const model = effectiveModel(role, team.config);
  try {
    const rosterPath = path.join(dir, 'docs', 'qa-team', 'roster.json');
    const roster = JSON.parse(fs.readFileSync(rosterPath, 'utf8')) as { roles: Record<string, { model: string }> };
    if (roster.roles[role] && roster.roles[role].model !== model) {
      roster.roles[role].model = model;
      fs.writeFileSync(rosterPath, JSON.stringify(roster, null, 2) + '\n');
    }
    const agentFile = path.join(dir, '.claude', 'agents', `${role}.md`);
    if (fs.existsSync(agentFile)) {
      const text = fs.readFileSync(agentFile, 'utf8');
      const next = text.replace(/^model:.*$/m, `model: ${model}`);
      if (next !== text) fs.writeFileSync(agentFile, next);
    }
    return { model };
  } catch (e) {
    return { model: '', error: `the workspace roster could not be updated: ${(e as Error).message}` };
  }
}

// read the cost row run-agent.sh appended during this run (usd col 6, turns
// col 11, duration col 10); the raw row is kept for the UI's costRow
function costOfRun(dir: string, before: number): { usd: number | null; turns: number | null; durationMs: number | null; raw: string | null } {
  try {
    const lines = fs.readFileSync(path.join(dir, 'docs', 'qa-team', 'cost.tsv'), 'utf8').split('\n').filter(Boolean);
    if (lines.length <= before) return { usd: null, turns: null, durationMs: null, raw: null };
    const head = lines[0].split('\t');
    const row = lines[lines.length - 1].split('\t');
    const col = (n: string) => {
      const i = head.indexOf(n);
      return i >= 0 ? row[i] : '';
    };
    const num = (v: string) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
    return { usd: num(col('usd')), turns: num(col('turns')), durationMs: num(col('duration_ms')), raw: lines[lines.length - 1] };
  } catch {
    return { usd: null, turns: null, durationMs: null, raw: null };
  }
}

// the denied calls run-agent.sh printed into this run's own log, one line each
function countDenials(logFile: string): number {
  try {
    return fs.readFileSync(logFile, 'utf8').split('\n').filter((l) => l.startsWith('run-agent: denied ')).length;
  } catch {
    return 0;
  }
}

export type RunRoleOptions = { auth?: string; yes?: boolean; runId?: string; step?: string };

// run one role inside the workspace, synchronously (the server starts this in a
// detached child process; the CLI runs it in the foreground)
export function runRole(role: string, opts: RunRoleOptions = {}): { code: number; message: string; id?: string } {
  if (!ROLES.includes(role)) return { code: 2, message: `unknown role: ${role} (watcher, analyst, automation-engineer, runner, qa-lead)` };
  const stepDef = opts.step === undefined ? null : (STEPS.find((s) => s.step === opts.step) ?? null);
  if (opts.step !== undefined && (!stepDef || stepDef.role !== role)) {
    return {
      code: 2,
      message: `--step ${opts.step} is not for ${role} (the steps are ${STEPS.map((s) => `${s.role}/${s.step}`).join(', ')})`,
    };
  }
  const dir = workspacePath();
  if (insideRepo(dir)) return { code: 2, message: `refusing ${dir}: the workspace must be outside the repository` };
  const marker = readMarker(dir);
  if (!marker) return { code: 2, message: `no workspace at ${dir} - use init first` };
  // a step that needs the app is refused before the brief, a record, a process or a call
  if (stepDef?.needsApp) {
    const status = appStatus();
    if (!status.up) return { code: 2, message: appDownMessage(status) };
  }
  const brief = newestBrief(dir, stepDef ? stepDef.name : role);
  if (!brief) {
    return {
      code: 2,
      message: stepDef ? `no ${stepDef.name} brief in the workspace - refresh first` : `no brief for ${role} in the workspace - refresh first`,
    };
  }

  // the owner decides the strategy before the analyst may start
  const gate = strategyGate(dir, role);
  if (gate) return { code: 2, message: gate };

  const team = configuredTeam();
  if (team.problems.length) return { code: 2, message: `the team settings cannot be read: ${team.problems.join('; ')}` };
  const locked = team.config?.lockApi === true;
  const resolved = resolveRoleAuth(opts.auth, locked);
  if (resolved.error) return { code: 2, message: resolved.error };
  const auth = resolved.auth;
  if (auth === 'api' && !opts.yes) {
    const { budget } = roleBudget(role);
    return { code: 2, message: `the real agents cost money: the ${role} budget cap is $${budget} - add --yes (or use the Claude login)` };
  }
  const id = opts.runId ?? newRunId();
  if (!RUN_ID_RE.test(id)) return { code: 2, message: `invalid run id: ${id} (YYYYMMDD-HHMMSS-<4 hex>)` };

  // the model of this run: the current effective one, written into both copies first
  const applied = applyEffectiveModel(dir, role);
  if (applied.error) return { code: 2, message: applied.error };
  let model = applied.model;
  if (!model) {
    try {
      const roster = JSON.parse(fs.readFileSync(path.join(dir, 'docs', 'qa-team', 'roster.json'), 'utf8')) as { roles: Record<string, { model: string }> };
      model = roster.roles[role]?.model ?? '';
    } catch {
      model = '';
    }
  }

  const tasksRel = rel(dir, brief);
  let prompt = `Work your brief: ${tasksRel}. Read exactly what it names, write exactly what and where it says, in the formats it defines, and follow its rules.`;
  if (role === 'analyst' && fs.existsSync(strategyProposalFile(dir))) {
    // the gate above guaranteed a fresh decision
    prompt +=
      ' The owner decided the test strategy in docs/qa-team/lead/strategy-decision.json: write cases only for the test types decided there, and put the type (smoke, regression or api) in each case header.';
  }
  // the dependencies the engineer and the runner need: a link only while the
  // call runs; never created over something that already has that name, and
  // removed only when we made it (and only if it is still a symlink)
  const depLink = path.join(dir, 'node_modules');
  let madeLink = false;
  if (DEP_ROLES.includes(role)) {
    let exists = true;
    try { fs.lstatSync(depLink); } catch { exists = false; }
    if (!exists) {
      try {
        fs.symlinkSync(path.join(ROOT, 'node_modules'), depLink, 'dir');
        madeLink = true;
      } catch (e) {
        return { code: 2, message: `could not link the dependencies (node_modules): ${(e as Error).message}` };
      }
    }
  }

  const startedAt = nowIso();
  const rec: RunSummary = {
    id,
    role,
    status: 'running',
    startedAt,
    finishedAt: null,
    auth,
    model,
    usd: null,
    turns: null,
    durationMs: null,
    exitCode: null,
    ...(opts.step ? { step: opts.step } : {}),
  };
  writeRun(dir, rec);
  const runsDir = path.join(dir, '.runs');
  fs.mkdirSync(runsDir, { recursive: true });
  const logFile = path.join(runsDir, `${id}.log`);
  const logFd = fs.openSync(logFile, 'a');

  // the cost.tsv row count before the call, to find what this run appended
  let before = 0;
  try {
    before = fs.readFileSync(path.join(dir, 'docs', 'qa-team', 'cost.tsv'), 'utf8').split('\n').filter(Boolean).length;
  } catch {
    before = 0;
  }

  const env = {
    ...process.env,
    QA_AUTH: auth,
    QA_TRACE: '1', // workspace role runs record their tool calls in docs/qa-team/tools.log
    ...(locked ? { QA_API_LOCK: '1' } : {}),
    ...(process.env.TEAM_CONFIG ? { TEAM_CONFIG: process.env.TEAM_CONFIG } : {}),
  };
  let childStatus: number | null = null;
  try {
    childStatus = spawnSync('scripts/run-agent.sh', [role, path.basename(brief, '.md'), prompt], {
      cwd: dir,
      env,
      stdio: ['ignore', logFd, logFd],
      timeout: 3_600_000,
    }).status;
  } finally {
    try { fs.closeSync(logFd); } catch { /* closed */ }
    if (madeLink) {
      // the link was ours: remove it, but never a real folder that replaced it
      try {
        if (fs.lstatSync(depLink).isSymbolicLink()) fs.unlinkSync(depLink);
      } catch {
        /* already gone */
      }
    }
  }

  const cost = costOfRun(dir, before);
  const exitCode = childStatus ?? 1;
  const status = exitCode === 0 ? 'done' : 'failed';
  // the denials are already in this run's log; the record keeps only the count
  writeRun(dir, { ...rec, status, finishedAt: nowIso(), exitCode, usd: cost.usd, turns: cost.turns, durationMs: cost.durationMs, costRow: cost.raw, denials: countDenials(logFile) });
  return { code: exitCode === 0 ? 0 : 1, message: `role ${role} ${status} (run ${id})${exitCode === 0 ? '' : failureReason(logFile)}`, id };
}

// the line run-agent prints after "claude exited non-zero": claude's own reason
// (already redacted there), e.g. a plan limit; empty when there is none
function failureReason(logFile: string): string {
  try {
    const lines = fs.readFileSync(logFile, 'utf8').split('\n');
    const at = lines.findLastIndex((l) => l.startsWith('run-agent: claude exited non-zero'));
    const next = at >= 0 ? (lines[at + 1] ?? '').trim() : '';
    if (!next || next.startsWith('{')) return '';
    return `: ${redact(next).text.slice(0, 200)}`;
  } catch {
    return '';
  }
}

// a run record plus what the UI shows: the log tail (redacted) and the cost row
export function runDetail(dir: string, id: string): Record<string, unknown> | null {
  if (!RUN_ID_RE.test(id)) return null;
  const file = path.join(dir, '.runs', `${id}.json`);
  if (!fs.existsSync(file)) return null;
  let rec: RunSummary;
  try {
    rec = JSON.parse(fs.readFileSync(file, 'utf8')) as RunSummary;
  } catch {
    return null;
  }
  let log: string | null = null;
  const logFile = path.join(dir, '.runs', `${id}.log`);
  if (fs.existsSync(logFile)) {
    const raw = fs.readFileSync(logFile, 'utf8').split('\n').slice(-200).join('\n');
    // the same redaction the bench log already uses
    log = redact(raw).text;
  }
  return { ...rec, log };
}

// ---------------------------------------------------------------- the CLI

const argv = process.argv.slice(2);
const isMain = process.argv[1] !== undefined && realish(process.argv[1]) === realish(SELF);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const fail = (msg: string): never => {
  console.error(msg);
  process.exit(2);
};

export function cli(args: string[]): number {
  const [cmd, ...rest] = args;
  const cmdFlag = (name: string) => {
    const i = rest.indexOf(`--${name}`);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  if (cmd === 'path') {
    console.log(workspacePath());
    return 0;
  }
  if (cmd === 'init') {
    const scenario = cmdFlag('scenario');
    if (!scenario) fail('usage: node scripts/workspace.ts init --scenario <name>');
    const r = initWorkspace(scenario);
    if (r.code !== 0) fail(r.message);
    console.log(r.message);
    return 0;
  }
  if (cmd === 'refresh') {
    const r = refreshWorkspace(cmdFlag('scenario'));
    if (r.code !== 0) fail(r.message);
    console.log(r.message);
    for (const n of r.notes) console.log(`  ${n}`);
    console.log('note: a refresh resets the briefs of the five roles (their text comes from the scenario again)');
    return 0;
  }
  if (cmd === 'status') {
    const view = statusView();
    if (rest.includes('--json')) {
      console.log(JSON.stringify(view, null, 2));
      return 0;
    }
    if (!view.exists) {
      console.log(`no workspace yet at ${view.path} (use init)`);
      return 0;
    }
    console.log(`workspace ${view.path}   scenario=${view.scenario}   created=${view.createdAt}   refreshed=${view.refreshedAt}`);
    for (const r of view.roles as { role: string; model: string; brief: { file: string; edited: boolean } | null; outputs: string[]; lastRun: RunSummary | null }[]) {
      const last = r.lastRun ? `${r.lastRun.status} ${r.lastRun.startedAt}${r.lastRun.usd !== null ? ` usd=${r.lastRun.usd}` : ''}` : 'no run yet';
      console.log(`${r.role.padEnd(21)} model=${String(r.model).padEnd(16)} brief=${r.brief ? r.brief.file + (r.brief.edited ? ' (edited)' : '') : '-'}  outputs=${r.outputs.length}  last=${last}`);
    }
    if (view.running) console.log(`running: ${(view.running as { id: string }).id} (${(view.running as { role: string }).role})`);
    for (const s of view.steps as { name: string; role: string; step: string; needsApp: boolean; lastRun: RunSummary | null }[]) {
      const last = s.lastRun ? `${s.lastRun.status} ${s.lastRun.startedAt}` : 'no run yet';
      console.log(`step ${s.name.padEnd(26)} role=${s.role.padEnd(21)} app=${s.needsApp ? 'yes' : 'no '}  last=${last}`);
    }
    return 0;
  }
  if (cmd === 'run-role') {
    const role = rest[0];
    if (!role || role.startsWith('--')) fail('usage: node scripts/workspace.ts run-role <role> [--step strategy|web|live] [--auth api|subscription] [--yes] [--run-id <id>]');
    const auth = cmdFlag('auth');
    if (auth !== undefined && auth !== 'api' && auth !== 'subscription') fail(`the auth mode must be api or subscription, not "${auth}"`);
    const runId = cmdFlag('run-id');
    const step = cmdFlag('step');
    const r = runRole(role, { auth, yes: rest.includes('--yes'), runId, step });
    if (r.code === 2) fail(r.message);
    console.log(r.message);
    return r.code;
  }
  if (cmd === 'app') {
    const status = appStatus();
    if (rest.includes('--json')) console.log(JSON.stringify(status, null, 2));
    else console.log(status.up ? 'app: up' : appDownMessage(status));
    return 0;
  }
  if (cmd === 'strategy') {
    const view = strategyView();
    if (rest.includes('--json')) {
      console.log(JSON.stringify(view, null, 2));
      return 0;
    }
    console.log(`strategy: ${view.exists ? String(view.state) : 'none'}`);
    return 0;
  }
  if (cmd === 'strategy-decide') {
    const accept = rest.includes('--accept');
    const file = cmdFlag('file');
    if (accept === Boolean(file)) fail('usage: node scripts/workspace.ts strategy-decide --accept | --file <path>');
    if (accept) {
      const r = strategyDecide({ accept: true });
      if (r.code !== 0) fail(r.message);
      console.log(r.message);
      return 0;
    }
    let doc: unknown = undefined;
    try {
      doc = JSON.parse(fs.readFileSync(path.resolve(file as string), 'utf8'));
    } catch (e) {
      fail(`cannot read ${file} as JSON: ${(e as Error).message}`);
    }
    const r = strategyDecide({ doc });
    if (r.code !== 0) fail(r.message);
    console.log(r.message);
    return 0;
  }
  if (cmd === 'score') {
    const r = scoreWorkspace();
    if (r.code !== 0) fail(r.message ?? 'scoring failed');
    if (rest.includes('--json')) console.log(JSON.stringify(r.card, null, 2));
    else {
      if (r.card!.coverage) console.log(coverageLine(r.card!.coverage as CaseCoverage));
      console.log(`scored: ${r.card!.score} ${r.card!.verdict} (${r.card!.id})`);
    }
    return 0;
  }
  if (cmd === 'scores') {
    const dir = workspacePath();
    if (!readMarker(dir)) fail(`no workspace at ${dir} - use init first`);
    const list = listScores();
    if (rest.includes('--json')) console.log(JSON.stringify(list, null, 2));
    else for (const c of list) console.log(`${c.id}  ${c.score}  ${c.verdict}  ${c.scenario ?? c.workspaceScenario}`);
    return 0;
  }
  if (cmd === 'report') {
    const r = buildRoundReport();
    if (r.code !== 0) fail(r.message ?? 'the report could not be built');
    if (rest.includes('--json')) console.log(JSON.stringify(r.json, null, 2));
    console.log(`report: ${r.path}`);
    return 0;
  }
  if (cmd === 'changes') {
    const dir = workspacePath();
    if (!readMarker(dir)) fail(`no workspace at ${dir} - use init first`);
    const list = listChanges();
    const applied = appliedChange(dir);
    if (rest.includes('--json')) console.log(JSON.stringify({ changes: list, applied }, null, 2));
    else {
      for (const c of list) console.log(`${c.name}  ${c.ids.join(',')}`);
      console.log(`applied: ${applied ? `${applied.name} (${applied.at})` : 'no change applied'}`);
    }
    return 0;
  }
  if (cmd === 'change-apply') {
    const scenario = rest[0];
    if (!scenario || scenario.startsWith('--')) fail('usage: node scripts/workspace.ts change-apply <scenario>');
    const r = applyChange(scenario);
    if (r.code !== 0) fail(r.message);
    console.log(r.message);
    return 0;
  }
  if (cmd === 'change-revert') {
    const r = revertChange();
    if (r.code !== 0) fail(r.message);
    console.log(r.message);
    return 0;
  }
  if (cmd === 'reset') {
    const r = resetWorkspace(rest.includes('--yes'));
    if (r.code !== 0) fail(r.message);
    console.log(r.message);
    return 0;
  }
  if (cmd === 'brief-set') {
    const role = rest[0];
    const file = cmdFlag('file');
    if (!role || !file) fail('usage: node scripts/workspace.ts brief-set <role> --file <path>');
    let text: string;
    try {
      text = fs.readFileSync(path.resolve(file), 'utf8');
    } catch (e) {
      fail(`cannot read ${file}: ${(e as Error).message}`);
    }
    const r = briefSet(role, text);
    if (r.code !== 0) fail(r.message);
    console.log(r.message);
    return 0;
  }
  if (cmd === 'brief-reset') {
    const role = rest[0];
    if (!role) fail('usage: node scripts/workspace.ts brief-reset <role>');
    const r = briefReset(role);
    if (r.code !== 0) fail(r.message);
    console.log(r.message);
    return 0;
  }
  fail('usage: node scripts/workspace.ts init --scenario <name> | refresh [--scenario <name>] | status [--json] | run-role <role> [--step strategy|web|live] [--auth api|subscription] [--yes] [--run-id <id>] | reset --yes | brief-set <role> --file <path> | brief-reset <role> | strategy [--json] | strategy-decide --accept | --file <path> | app [--json] | score [--json] | scores [--json] | report [--json] | changes [--json] | change-apply <scenario> | change-revert | path');
}

if (isMain) process.exit(cli(argv));
