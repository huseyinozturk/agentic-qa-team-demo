// Test tiers of this repository's own tests. One manifest names every test file,
// its tier and the owner-readable scenario it belongs to.
//
//   node scripts/test-tiers.ts --write        regenerate docs/test-cases/
//   node scripts/test-tiers.ts --check        fail on any drift
//   node scripts/test-tiers.ts --run <tier>   run smoke | critical | regression
//
// Deterministic and $0: no model call, no network. Not related to the suite
// selection of the application under test (v2/orchestrator/suite-selection.ts).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { TierEvent } from './test-tiers-reporter.ts';

export const TIERS = ['smoke', 'critical', 'regression'] as const;
export type Tier = (typeof TIERS)[number];
export const MANIFEST_PATH = 'scripts/test-tiers.json';
export const CATALOG_DIR = 'docs/test-cases';

const TIER_CODES: Record<Tier, string> = { smoke: 'SMK', critical: 'CRT', regression: 'REG' };
const LABELS = ['real', 'bench-only'];
/** `npm test` does not run these; CI runs them in a step of their own. */
const OUTSIDE_NPM_TEST = 'demo-app/test/';
/** Never walked: dependencies, local tooling, and a folder this repository forbids to open. */
const SKIPPED_DIRS = new Set(['.git', '.claude', 'node_modules', 'answer-key']);
const TEST_FILE = /\.test\.ts$/;
const CASE_ID = /TC-CORE-[A-Z]+-\d+/g;

const TOP_KEYS = ['version', 'retired', 'tiers', 'cases', 'other_checks', 'text'];
const TIER_KEYS = ['title', 'question', 'scope'];
const CASE_KEYS = ['id', 'tier', 'label', 'title', 'verifies', 'breaks', 'why', 'files'];
const OPTIONAL_CASE_KEYS = ['note'];
const CHECK_KEYS = ['name', 'command', 'verifies'];
const TEXT_KEYS = [
  'heading', 'generated', 'intro', 'commands_heading', 'command_column', 'question_column', 'scope_column', 'cost_note',
  'skip_note', 'label_note', 'scenario_count', 'file_count', 'id_column', 'verifies_column', 'breaks_column',
  'files_column', 'note_label', 'other_checks_heading', 'check_column', 'check_command_column', 'retired_heading',
  'adding_heading', 'adding',
] as const;

interface TestCase {
  id: string;
  tier: Tier;
  label: string;
  title: string;
  verifies: string;
  breaks: string;
  why: string;
  note?: string;
  files: string[];
}

export interface Manifest {
  version: 1;
  retired: string[];
  tiers: Record<Tier, { title: string; question: string; scope: string }>;
  cases: TestCase[];
  other_checks: { name: string; command: string; verifies: string }[];
  text: Record<(typeof TEXT_KEYS)[number], string>;
}

const posix = (file: string): string => file.split(path.sep).join('/');

// ------------------------------------------------------------------ manifest

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Unknown and missing keys, then every listed text field: one non-empty line that cannot break a table. */
function shapeProblems(value: unknown, where: string, required: readonly string[], texts: readonly string[], optional: readonly string[] = []): string[] {
  if (!isRecord(value)) return [`${where}: not an object`];
  const problems: string[] = [];
  for (const key of Object.keys(value)) if (!required.includes(key) && !optional.includes(key)) problems.push(`${where}: unknown field "${key}"`);
  for (const key of required) if (!Object.hasOwn(value, key)) problems.push(`${where}: missing field "${key}"`);
  for (const key of texts) {
    if (!Object.hasOwn(value, key)) continue;
    const text = value[key];
    if (typeof text !== 'string' || text.trim() === '' || /[\r\n|]/.test(text)) problems.push(`${where}: field "${key}" must be one non-empty line without "|"`);
  }
  return problems;
}

/** Why a manifest path is refused, or null. Only a plain relative path to a regular file passes. */
function pathProblem(root: string, file: unknown): string | null {
  if (typeof file !== 'string' || file === '') return 'a file entry is not a non-empty string';
  if (path.posix.isAbsolute(file) || path.win32.isAbsolute(file)) return `absolute path is refused: ${file}`;
  if (/[*?[\]{}\\\0\r\n|`]/.test(file)) return `glob or unsafe character is refused: ${file}`;
  const segments = file.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..' || segment.startsWith('-'))) {
    return `path segment "..", ".", empty or starting with "-" is refused: ${file}`;
  }
  if (segments.some((segment) => SKIPPED_DIRS.has(segment))) return `path into a skipped or forbidden folder is refused: ${file}`;
  if (!TEST_FILE.test(file)) return `not a *.test.ts file: ${file}`;
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch {
      return `listed file does not exist: ${file}`;
    }
    if (stat.isSymbolicLink()) return `symlink is refused: ${file}`;
  }
  return fs.lstatSync(current).isFile() ? null : `not a regular file: ${file}`;
}

export function loadManifest(root: string): { manifest: Manifest | null; problems: string[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(root, MANIFEST_PATH), 'utf8'));
  } catch (error) {
    return { manifest: null, problems: [`cannot read ${MANIFEST_PATH}: ${(error as Error).message}`] };
  }
  const problems = shapeProblems(raw, 'manifest', TOP_KEYS, []);
  if (problems.length > 0 || !isRecord(raw)) return { manifest: null, problems };
  if (raw.version !== 1) problems.push('manifest: version must be 1');
  const retired = Array.isArray(raw.retired) && raw.retired.every((id) => typeof id === 'string') ? (raw.retired as string[]) : null;
  if (!retired) problems.push('manifest: "retired" must be a list of IDs');
  problems.push(...shapeProblems(raw.text, 'text', TEXT_KEYS, TEXT_KEYS));
  problems.push(...shapeProblems(raw.tiers, 'tiers', TIERS, []));
  if (isRecord(raw.tiers)) {
    for (const tier of TIERS) problems.push(...shapeProblems(raw.tiers[tier], `tiers.${tier}`, TIER_KEYS, TIER_KEYS));
  }
  if (!Array.isArray(raw.other_checks)) problems.push('manifest: "other_checks" must be a list');
  else raw.other_checks.forEach((check, index) => problems.push(...shapeProblems(check, `other_checks[${index}]`, CHECK_KEYS, CHECK_KEYS)));
  if (!Array.isArray(raw.cases)) return { manifest: null, problems: [...problems, 'manifest: "cases" must be a list'] };

  const ids = new Set<string>();
  const owners = new Map<string, string>();
  const used = new Set<Tier>();
  raw.cases.forEach((entry: unknown, index: number) => {
    const where = isRecord(entry) && typeof entry.id === 'string' ? entry.id : `cases[${index}]`;
    problems.push(...shapeProblems(entry, where, CASE_KEYS, ['id', 'tier', 'label', 'title', 'verifies', 'breaks', 'why', 'note'], OPTIONAL_CASE_KEYS));
    if (!isRecord(entry)) return;
    const tier = TIERS.find((name) => name === entry.tier);
    if (!tier) problems.push(`${where}: unknown tier "${String(entry.tier)}"`);
    else {
      used.add(tier);
      if (!new RegExp(`^TC-CORE-${TIER_CODES[tier]}-\\d{2}$`).test(String(entry.id))) problems.push(`${where}: a ${tier} ID must look like TC-CORE-${TIER_CODES[tier]}-01`);
    }
    if (!LABELS.includes(String(entry.label))) problems.push(`${where}: label must be ${LABELS.join(' or ')}`);
    if (ids.has(where)) problems.push(`duplicate ID: ${where}`);
    ids.add(where);
    if (retired?.includes(where)) problems.push(`${where}: this ID is retired and cannot be used again`);
    if (!Array.isArray(entry.files) || entry.files.length === 0) {
      problems.push(`${where}: "files" must be a non-empty list`);
      return;
    }
    for (const file of entry.files as unknown[]) {
      const problem = pathProblem(root, file);
      if (problem) problems.push(`${where}: ${problem}`);
      if (typeof file !== 'string') continue;
      const owner = owners.get(file);
      if (owner) problems.push(`${file} is listed twice: in ${owner} and in ${where} (${String(entry.tier)})`);
      else owners.set(file, `${where} (${String(entry.tier)})`);
    }
  });
  for (const tier of TIERS) if (!used.has(tier)) problems.push(`tier "${tier}" is empty`);
  return { manifest: problems.length === 0 ? (raw as unknown as Manifest) : null, problems };
}

// ------------------------------------------------------------------ drift

/** Every *.test.ts of the repository, wherever it is, so a new folder cannot hide one. */
export function discoverTestFiles(root: string): string[] {
  const found: string[] = [];
  const walk = (relative: string): void => {
    for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) walk(child);
      } else if (TEST_FILE.test(entry.name)) found.push(child);
    }
  };
  walk('');
  return found.sort();
}

/** The files `npm test` runs, read from its quoted globs. Any other shape of the script is refused. */
function npmTestFiles(root: string): { files: Set<string>; problems: string[] } {
  const files = new Set<string>();
  let script: unknown;
  try {
    script = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))?.scripts?.test;
  } catch (error) {
    return { files, problems: [`cannot read package.json: ${(error as Error).message}`] };
  }
  if (typeof script !== 'string' || !/^node --test(?: "[^"$`\\]+")+$/.test(script)) {
    return { files, problems: ['the "test" script of package.json is not `node --test "<glob>" ...`, so its files cannot be compared'] };
  }
  const problems: string[] = [];
  for (const [, glob] of script.matchAll(/"([^"]+)"/g)) {
    const matches = fs.globSync(glob, { cwd: root }).map(posix);
    if (matches.length === 0) problems.push(`npm test glob matches no file: ${glob}`);
    for (const file of matches) files.add(file);
  }
  return { files, problems };
}

/** Manifest, disk and `npm test` must name the same files. */
export function manifestProblems(root: string): { manifest: Manifest | null; problems: string[] } {
  const { manifest, problems } = loadManifest(root);
  if (!manifest) return { manifest, problems };
  const listed = new Set(manifest.cases.flatMap((entry) => entry.files));
  for (const file of discoverTestFiles(root)) if (!listed.has(file)) problems.push(`test file is in no tier: ${file}`);
  const npm = npmTestFiles(root);
  problems.push(...npm.problems);
  if (npm.problems.length === 0) {
    for (const file of npm.files) if (!listed.has(file)) problems.push(`npm test runs a file that the manifest does not list: ${file}`);
    for (const file of listed) {
      if (!npm.files.has(file) && !file.startsWith(OUTSIDE_NPM_TEST)) problems.push(`npm test does not run a file of the manifest: ${file}`);
    }
  }
  return { manifest: problems.length === 0 ? manifest : null, problems };
}

export function renderCatalog(manifest: Manifest): Map<string, string> {
  const { text, tiers } = manifest;
  const comment = '<!-- Generated by `node scripts/test-tiers.ts --write` from scripts/test-tiers.json. Do not edit by hand. -->';
  const casesOf = (tier: Tier): TestCase[] => manifest.cases.filter((entry) => entry.tier === tier);
  const counts = (tier: Tier): string =>
    `${casesOf(tier).length} ${text.scenario_count}, ${casesOf(tier).flatMap((entry) => entry.files).length} ${text.file_count}`;
  const row = (cells: string[]): string => `| ${cells.join(' | ')} |`;
  const table = (head: string[], rows: string[][]): string[] => [row(head), row(head.map(() => '---')), ...rows.map(row)];

  const readme = [
    comment,
    '',
    `# ${text.heading}`,
    '',
    text.intro,
    '',
    text.generated,
    '',
    `## ${text.commands_heading}`,
    '',
    ...table(
      [text.command_column, text.question_column, text.scope_column],
      TIERS.map((tier) => [`\`npm run test:${tier}\``, tiers[tier].question, tiers[tier].scope]),
    ),
    '',
    `- ${text.cost_note}`,
    `- ${text.skip_note}`,
    `- ${text.label_note}`,
  ];
  for (const tier of TIERS) {
    readme.push('', `## [${tiers[tier].title}](${tier}.md) — ${tiers[tier].question}`, '', `${counts(tier)}.`, '');
    for (const entry of casesOf(tier)) readme.push(`- **${entry.id}** — ${entry.title} _(${entry.label})_`);
  }
  readme.push(
    '',
    `## ${text.other_checks_heading}`,
    '',
    ...table(
      [text.check_column, text.verifies_column, text.check_command_column],
      manifest.other_checks.map((check) => [check.name, check.verifies, `\`${check.command}\``]),
    ),
  );
  if (manifest.retired.length > 0) readme.push('', `## ${text.retired_heading}`, '', ...manifest.retired.map((id) => `- ${id}`));
  readme.push('', `## ${text.adding_heading}`, '', text.adding, '');

  const catalog = new Map([['README.md', readme.join('\n')]]);
  for (const tier of TIERS) {
    const rows = casesOf(tier).map((entry) => [
      `**${entry.id}**<br>${entry.title}<br>_${entry.label}_`,
      entry.note ? `${entry.verifies}<br>_${text.note_label}: ${entry.note}_` : entry.verifies,
      `${entry.breaks} ${entry.why}`,
      entry.files.map((file) => `\`${file}\``).join('<br>'),
    ]);
    catalog.set(`${tier}.md`, [
      comment,
      '',
      `# ${tiers[tier].title} — ${tiers[tier].question}`,
      '',
      `\`npm run test:${tier}\` — ${tiers[tier].scope} (${counts(tier)})`,
      '',
      ...table([text.id_column, text.verifies_column, text.breaks_column, text.files_column], rows),
      '',
    ].join('\n'));
  }
  return catalog;
}

/** The committed catalog must be byte for byte what the manifest renders, with the same IDs. */
function catalogProblems(root: string, manifest: Manifest): string[] {
  const rendered = renderCatalog(manifest);
  const directory = path.join(root, CATALOG_DIR);
  const present = fs.existsSync(directory) ? fs.readdirSync(directory).sort() : [];
  const problems: string[] = [];
  const written = new Set<string>();
  for (const name of present) {
    const file = path.join(directory, name);
    if (!rendered.has(name) || !fs.lstatSync(file).isFile()) {
      problems.push(`unexpected entry in the catalog folder: ${CATALOG_DIR}/${name}`);
      continue;
    }
    for (const [id] of fs.readFileSync(file, 'utf8').matchAll(CASE_ID)) written.add(id);
  }
  for (const [name, content] of rendered) {
    const file = path.join(directory, name);
    if (!present.includes(name) || !fs.lstatSync(file).isFile() || fs.readFileSync(file, 'utf8') !== content) {
      problems.push(`stale catalog: ${CATALOG_DIR}/${name} (run: node scripts/test-tiers.ts --write)`);
    }
  }
  const known = new Set([...manifest.cases.map((entry) => entry.id), ...manifest.retired]);
  for (const id of written) if (!known.has(id)) problems.push(`the catalog names an ID that the manifest does not have: ${id}`);
  for (const entry of manifest.cases) if (!written.has(entry.id)) problems.push(`the catalog does not name the ID of the manifest: ${entry.id}`);
  return problems;
}

export function checkDrift(root: string): string[] {
  const { manifest, problems } = manifestProblems(root);
  return manifest ? catalogProblems(root, manifest) : problems;
}

export function writeCatalog(root: string): string[] {
  const { manifest, problems } = manifestProblems(root);
  if (!manifest) return problems;
  fs.mkdirSync(path.join(root, CATALOG_DIR), { recursive: true });
  for (const [name, content] of renderCatalog(manifest)) fs.writeFileSync(path.join(root, CATALOG_DIR, name), content);
  return [];
}

// ------------------------------------------------------------------ run

/** Tiers are cumulative: a tier runs its own files and those of every tier before it. */
export function tierFiles(manifest: Manifest, tier: Tier): string[] {
  const included: readonly Tier[] = TIERS.slice(0, TIERS.indexOf(tier) + 1);
  return included.flatMap((name) => manifest.cases.filter((entry) => entry.tier === name).flatMap((entry) => entry.files));
}

export function runTier(root: string, tier: string, output: 'inherit' | 'pipe' = 'inherit'): { status: number; summary: string } {
  const name = TIERS.find((candidate) => candidate === tier);
  if (!name) return { status: 2, summary: `unknown tier "${tier}": use ${TIERS.join(', ')}` };
  const { manifest, problems } = manifestProblems(root);
  if (!manifest) return { status: 1, summary: ['test-tiers: refused, nothing was run', ...problems.map((problem) => `  - ${problem}`)].join('\n') };
  const files = tierFiles(manifest, name);
  if (files.length === 0) return { status: 1, summary: `test-tiers: tier "${name}" selects no file` };

  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'test-tiers-'));
  const eventsFile = path.join(temporary, 'events.jsonl');
  const env = { ...process.env };
  // Inside another `node --test` run this variable would turn the child run into a no-op.
  delete env.NODE_TEST_CONTEXT;
  const started = performance.now();
  try {
    const child = spawnSync(process.execPath, [
      '--test',
      '--test-reporter=spec', '--test-reporter-destination=stdout',
      `--test-reporter=${pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), 'test-tiers-reporter.ts')).href}`,
      `--test-reporter-destination=${eventsFile}`,
      ...files,
    ], { cwd: root, env, stdio: output, maxBuffer: 256 * 1024 * 1024 });
    const seconds = (performance.now() - started) / 1000;
    const events: TierEvent[] = fs.existsSync(eventsFile)
      ? fs.readFileSync(eventsFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as TierEvent)
      : [];
    return summarize(root, name, files, events, child.status, child.signal, seconds);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

function summarize(root: string, tier: Tier, files: string[], events: TierEvent[], childStatus: number | null, signal: string | null, seconds: number): { status: number; summary: string } {
  const real = fs.realpathSync(root);
  const relative = (file: string): string => posix(path.relative(real, fs.existsSync(file) ? fs.realpathSync(file) : file));
  // node:test reports a file without any test as one passing "test" named after the file.
  const placeholder = (event: TierEvent): boolean => event.nesting === 0 && event.outcome === 'passed' && path.resolve(real, event.name) === path.resolve(real, relative(event.file));
  const tests = events.filter((event) => !placeholder(event)).map((event) => ({ ...event, file: relative(event.file) }));
  const of = (outcome: TierEvent['outcome']) => tests.filter((event) => event.outcome === outcome);
  const passed = of('passed').length;
  const failed = of('failed');
  const skipped = of('skipped');
  const unverified = files.filter((file) => !tests.some((event) => event.file === file && event.outcome !== 'skipped'));

  const lines = [
    '',
    `test-tiers: ${tier} — ${files.length} files in ${seconds.toFixed(1)}s`,
    `  passed: ${passed}`,
    `  failed: ${failed.length}`,
    `  skipped: ${skipped.length}`,
    `  todo: ${of('todo').length}`,
  ];
  if (failed.length > 0) lines.push('Failed tests:', ...failed.map((event) => `  - ${event.file}: ${event.name}`));
  if (skipped.length > 0) lines.push('Skipped tests (not passed):', ...skipped.map((event) => `  - ${event.file}: ${event.name} — ${event.reason ?? 'no reason given'}`));
  if (unverified.length > 0) lines.push('NOT VERIFIED (doğrulanmadı), no test of these files was run:', ...unverified.map((file) => `  - ${file}`));
  if (signal) lines.push(`the test run was stopped by ${signal}`);
  // The child's exit code is passed through; a run that passed nothing is never a success.
  let status = childStatus ?? 1;
  if (status === 0 && passed === 0) {
    lines.push('no test passed: an empty selection is not a success');
    status = 1;
  }
  return { status, summary: lines.join('\n') };
}

// ------------------------------------------------------------------ command line

function main(argv: string[]): number {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const [command, value, ...rest] = argv;
  if (command === '--run' && value !== undefined && rest.length === 0) {
    const result = runTier(root, value);
    console.log(result.summary);
    return result.status;
  }
  if ((command === '--check' || command === '--write') && value === undefined) {
    const problems = command === '--check' ? checkDrift(root) : writeCatalog(root);
    for (const problem of problems) console.error(`test-tiers: ${problem}`);
    if (problems.length === 0) console.log(command === '--check' ? 'test-tiers: OK (manifest, test files, npm test and catalog agree)' : `test-tiers: wrote ${CATALOG_DIR}/`);
    return problems.length === 0 ? 0 : 1;
  }
  console.error(`usage: node scripts/test-tiers.ts --check | --write | --run <${TIERS.join('|')}>`);
  return 2;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
