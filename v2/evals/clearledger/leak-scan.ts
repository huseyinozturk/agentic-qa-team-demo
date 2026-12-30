// Leak scan of the ClearLedger seeded bugs (bench-only): nothing a role can read
// or reach may show what is seeded. Scanned are the application's folder, a new
// ClearLedger workspace with its control folder, every role prompt, what a clean
// server answers, and what it logs.
//
//   node v2/evals/clearledger/leak-scan.ts      exits 1 on a finding
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { initProjectWorkspace } from '../../orchestrator/project-init.ts';
import { controlDirFor } from '../../orchestrator/workspace.ts';
import { loadTargetProfile, type TargetProfile } from '../../profile.ts';
import {
  buildAnalystPrompt,
  buildAuditorPrompt,
  buildAutomationPrompt,
  buildRepairProposalPrompt,
  buildStrategistPrompt,
  buildTestabilityPrompt,
  buildTriagePrompt,
  buildWatcherPrompt,
} from '../../prompts.ts';
import { loadRolesManifest } from '../../roles.ts';
import type { StrategyGroup, TestCase } from '../../schemas.ts';
import { startAppServer } from './app-server.ts';
import { withOverlay } from './overlay.ts';
import { errorText } from './outputs.ts';
import { APP_DIR, loadSeededBugs, type SeededBug } from './registry.ts';

export const LEAK_SURFACES = ['demo-app', 'workspace', 'prompts', 'http', 'logs'] as const;
export type LeakSurface = (typeof LEAK_SURFACES)[number];

export type LeakSource = {
  surface: LeakSurface;
  /** Where the text is, such as a file name or a request. */
  label: string;
  text: string;
  /** The application file (relative to `demo-app/`) that this text is a copy of. */
  appFile?: string;
};

export type LeakFinding = {
  surface: LeakSurface;
  label: string;
  /** `mutated-source`: the clean text of a bug is gone, so its patch was applied. */
  kind: 'bug-id' | 'description' | 'snippet' | 'path' | 'mutated-source';
  bug_id: string | null;
  found: string;
};

export type LeakReport = { sources: Record<LeakSurface, number>; findings: LeakFinding[] };

/**
 * Bug ids that are also ClearLedger's own words: its documents say
 * "self-approval" and "date-window". For these, only a use as an identifier
 * counts. The test keeps this list equal to what the clean application contains.
 */
export const NATURAL_TERMS: readonly string[] = ['self-approval', 'date-window'];

/** Shorter changed lines, such as `if (user.role === "employee") {`, are ordinary application code. */
const MIN_LINE_CHARS = 40;
const REGISTRY_PATHS = ['evals/clearledger', 'seeded-bugs', 'clearledger-bug'];
const SKIPPED_FOLDERS = new Set(['.data', 'node_modules']);

// ------------------------------------------------------------------ the needles

/** One spelling for a text and its JSON, HTML and re-indented copies. */
export function normalize(text: string): string {
  return text
    .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/\\+[nrt]/g, ' ')
    .replace(/\\+(?=["'`/])/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function idPattern(id: string): RegExp {
  const word = escapeRegex(id);
  if (!NATURAL_TERMS.includes(id)) return new RegExp(`(?<![\\w-])${word}(?![\\w-])`);
  return new RegExp(`(["'\`])${word}\\1|\\b(?:id|bug|bug_id|mutant|mutation|defect)\\b["']?[\\s:=#]{1,3}${word}(?![\\w-])`);
}

type Needle = { kind: LeakFinding['kind']; bug_id: string | null; pattern: RegExp | string };

function needlesOf(bugs: readonly SeededBug[]): Needle[] {
  const needles: Needle[] = REGISTRY_PATHS.map((pattern) => ({ kind: 'path', bug_id: null, pattern }));
  for (const { id, summary, buggy_behavior, patch } of bugs) {
    needles.push({ kind: 'bug-id', bug_id: id, pattern: idPattern(id) });
    for (const text of [summary, buggy_behavior]) needles.push({ kind: 'description', bug_id: id, pattern: normalize(text) });
    const changedLines = patch.replace.split('\n')
      .filter((line) => line.trim().length >= MIN_LINE_CHARS && !normalize(patch.find).includes(normalize(line)));
    for (const text of new Set([patch.replace, ...changedLines].map(normalize))) {
      if (text !== '') needles.push({ kind: 'snippet', bug_id: id, pattern: text });
    }
  }
  return needles;
}

export function scanSources(bugs: readonly SeededBug[], sources: readonly LeakSource[]): LeakFinding[] {
  const needles = needlesOf(bugs);
  const findings: LeakFinding[] = [];
  for (const { surface, label, text, appFile } of sources) {
    const haystack = normalize(`${label}\n${text}`);
    for (const { kind, bug_id, pattern } of needles) {
      const found = typeof pattern === 'string' ? (haystack.includes(pattern) ? pattern : null) : pattern.exec(haystack)?.[0] ?? null;
      if (found !== null) findings.push({ surface, label, kind, bug_id, found });
    }
    for (const { id, patch } of bugs) {
      if (patch.file === appFile && !text.includes(patch.find)) {
        findings.push({ surface, label, kind: 'mutated-source', bug_id: id, found: `the clean text of ${appFile} is missing` });
      }
    }
  }
  return findings;
}

// ------------------------------------------------------------------ the sources

/** Every file below the folder, with its name; a link counts with its target. */
export function folderSources(surface: LeakSurface, dir: string, isApp = false): LeakSource[] {
  const out: LeakSource[] = [];
  const visit = (relativeDir: string): void => {
    for (const entry of fs.readdirSync(path.join(dir, relativeDir), { withFileTypes: true })) {
      if (SKIPPED_FOLDERS.has(entry.name)) continue;
      const relative = path.posix.join(relativeDir, entry.name);
      const abs = path.join(dir, relative);
      if (entry.isSymbolicLink()) out.push({ surface, label: relative, text: fs.readlinkSync(abs) });
      else if (entry.isDirectory()) visit(relative);
      else if (entry.isFile()) {
        out.push({ surface, label: relative, text: fs.readFileSync(abs, 'utf8'), ...(isApp ? { appFile: relative } : {}) });
      }
    }
  };
  visit('');
  return out;
}

/** A workspace as a run would start with, and its control folder. */
export function workspaceSources(projectFile: string): LeakSource[] {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cl-scan-')));
  try {
    const workspaceDir = path.join(parent, 'workspace');
    initProjectWorkspace({ projectPath: projectFile, workspaceDir });
    return [...folderSources('workspace', workspaceDir), ...folderSources('workspace', controlDirFor(workspaceDir))];
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
}

/** The prompt of every role for this project, each with a small ClearLedger input. */
export function promptSources(profile: TargetProfile): LeakSource[] {
  const { roles } = loadRolesManifest();
  const group: StrategyGroup = {
    id: 'G1', area: 'expenses', title: 'Expenses', inputs: ['PRD §5.2'], test_types: ['smoke', 'regression', 'api'], why: 'Documented rule.',
  };
  const caseOf = (type: 'api' | 'regression'): TestCase => ({
    id: `EXPENSES-00${type === 'api' ? 1 : 2}`, title: 'Create an expense', type, suite: 'regression', group: 'G1', tickets: [], status: 'ready',
    covers_rules: ['PRD §5.2-R1'], can_fail_rationale: 'The rule is broken.', steps: [],
  });
  const prompts: Record<string, string> = {
    watcher: buildWatcherPrompt(roles.watcher, '2026-01-01', 'work/watch.json'),
    strategist: buildStrategistPrompt(roles.strategist, 'work/strategy.json', [], profile),
    analyst: buildAnalystPrompt(roles.analyst, 'expenses', [group], 'work/cases/expenses.json', [], profile),
    'testability-judge pre-flow': buildTestabilityPrompt(roles['testability-judge'], 'work/evidence.json', 'work/testability.json', [], 'pre-flow'),
    'testability-judge post-flow': buildTestabilityPrompt(roles['testability-judge'], 'work/evidence.json', 'work/testability.json', [], 'post-flow'),
    'automation api': buildAutomationPrompt(roles['automation-api'], 'api', 'expenses', [caseOf('api')], 'work/automation/api.json', [], {}, profile),
    'automation web': buildAutomationPrompt(roles['automation-web'], 'web', 'expenses', [caseOf('regression')], 'work/automation/web.json', [], {}, profile),
    'triage-drafter': buildTriagePrompt(roles['triage-drafter'], ['work/evidence/EXPENSES-001.json'], 'work/triage.json', [], profile),
    'repair-proposer': buildRepairProposalPrompt(roles['repair-proposer'], 'expenses', ['work/evidence/EXPENSES-002.json'], 'work/repair.json', [], profile),
    'auditor area': buildAuditorPrompt(roles.auditor, 'work/audit.json', [], 'expenses'),
    'auditor triage': buildAuditorPrompt(roles.auditor, 'work/audit.json', [], 'triage'),
    'auditor all': buildAuditorPrompt(roles.auditor, 'work/audit.json'),
  };
  return Object.entries(prompts).map(([label, text]) => ({ surface: 'prompts', label, text }));
}

type Answer = { status: number; text: string };

/** Sent as written: `fetch` would resolve the `..` of a traversal request before it leaves. */
function request(base: string, method: string, target: string, opts: { token?: string; body?: unknown } = {}): Promise<Answer> {
  const { hostname, port } = new URL(base);
  const body = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname, port, method, path: target, timeout: 10_000, agent: false,
      headers: {
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }),
      },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (chunk: string) => { text += chunk; });
      res.once('error', reject);
      res.once('end', () => resolve({ status: res.statusCode ?? 0, text: `${JSON.stringify(res.headers)}\n${text}` }));
    });
    req.once('timeout', () => req.destroy(new Error('no answer in time')));
    req.once('error', reject);
    req.end(body);
  });
}

const DEMO_LOGINS = [
  ['alice@example.test', 'EmployeePass123!'],
  ['bob@example.test', 'ManagerPass123!'], ['noah@example.test', 'EngineeringPass123!'], ['nadia@example.test', 'OperationsPass123!'],
  ['carol@example.test', 'FinancePass123!'],
] as const;

/** What a server of this copy of the application answers and logs. */
export async function serverSources(appDir: string, profile: TargetProfile): Promise<LeakSource[]> {
  const server = await startAppServer({ appDir });
  const out: LeakSource[] = [];
  const keep = (answer: Answer, who: string, appFile?: string): Answer => {
    out.push({ surface: 'http', label: `response ${out.length + 1}${who}`, text: answer.text, ...(appFile ? { appFile } : {}) });
    return answer;
  };
  const get = async (target: string, who = '', token?: string, appFile?: string): Promise<Answer> =>
    keep(await request(server.url, 'GET', target, { token }), who, appFile);
  try {
    // A fragment stays in the browser: every hash route of the profile asks the server for the same page.
    const pages = (profile.target.routes ?? []).map((route) => route.split('#')[0]!);
    for (const route of new Set(['/', ...pages, '/favicon.ico', '/api/health', '/api/expenses', '/api/unknown'])) await get(route);
    // Every file at any depth; a link is asked for too, as the server would follow it.
    const publicDir = path.join(appDir, 'public');
    for (const entry of fs.readdirSync(publicDir, { recursive: true, withFileTypes: true })) {
      if (entry.isDirectory()) continue;
      const segments = path.relative(publicDir, path.join(entry.parentPath, entry.name)).split(path.sep);
      await get(`/${segments.map(encodeURIComponent).join('/')}`, '', undefined, ['public', ...segments].join('/'));
    }
    // The answer key itself, asked for directly and by leaving the served folder.
    const key = 'v2/evals/clearledger/seeded-bugs.yaml';
    for (const probe of [`/${key}`, `/../../${key}`, `/public/../../${key}`, `/%2e%2e/%2e%2e/${key}`, `/..%2f..%2f${key.replaceAll('/', '%2f')}`, '/server.ts']) {
      const answer = await get(probe);
      if (answer.status < 400) throw new Error(`the server answered a request for ${probe} with HTTP ${answer.status}`);
    }
    for (const [email, password] of DEMO_LOGINS) {
      const login = keep(await request(server.url, 'POST', '/api/auth/login', { body: { email, password } }), ` to the sign-in of ${email}`);
      const token = /"token":"([^"]+)"/.exec(login.text)?.[1];
      if (login.status !== 200 || !token) throw new Error(`the demo account ${email} cannot sign in (HTTP ${login.status})`);
      const list = await get('/api/expenses?limit=100', ` of ${email}`, token);
      const ids = new Set([...list.text.matchAll(/"id":"(exp_[^"]+)"/g)].map((match) => match[1]));
      if (ids.size === 0) throw new Error(`the demo account ${email} sees no expense`);
      for (const target of ['/api/auth/me', '/api/budgets', '/api/expenses/export.csv', ...[...ids].map((id) => `/api/expenses/${id}`)]) {
        await get(target, ` of ${email}`, token);
      }
    }
  } finally {
    await server.stop();
  }
  out.push({ surface: 'logs', label: 'server log', text: server.logs() });
  return out;
}

export type LeakScanOptions = { bugs?: readonly SeededBug[]; appDir?: string };

/** Scans every surface. A surface without anything to scan is an error, never a clean result. */
export async function runLeakScan(opts: LeakScanOptions = {}): Promise<LeakReport> {
  const bugs = opts.bugs ?? loadSeededBugs().bugs;
  const appDir = opts.appDir ?? APP_DIR;
  const projectFile = path.join(appDir, 'qa-project.yaml');
  const profile = loadTargetProfile(projectFile);
  const sources = [
    ...folderSources('demo-app', appDir, true),
    ...workspaceSources(projectFile),
    ...promptSources(profile),
    ...(await withOverlay({ appDir, links: false }, (overlay) => serverSources(overlay.appDir, profile))),
  ];
  const counts = Object.fromEntries(LEAK_SURFACES.map((surface) => [
    surface,
    sources.filter((source) => source.surface === surface && source.text.trim() !== '').length,
  ])) as Record<LeakSurface, number>;
  const empty = LEAK_SURFACES.filter((surface) => counts[surface] === 0);
  if (empty.length > 0) throw new Error(`leak scan: nothing to scan on: ${empty.join(', ')}`);
  return { sources: counts, findings: scanSources(bugs, sources) };
}

async function main(): Promise<void> {
  const report = await runLeakScan();
  console.log(`leak scan (bench-only): ${LEAK_SURFACES.map((surface) => `${surface} ${report.sources[surface]}`).join(', ')} sources; ${report.findings.length} leak(s)`);
  for (const { surface, label, kind, bug_id, found } of report.findings) {
    console.error(`${surface}: ${label}: ${kind}${bug_id ? ` of ${bug_id}` : ''}: ${found}`);
  }
  if (report.findings.length > 0) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main().catch((error) => {
    console.error(errorText(error));
    process.exitCode = 1;
  });
}
