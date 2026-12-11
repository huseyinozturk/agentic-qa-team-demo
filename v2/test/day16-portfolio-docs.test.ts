import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadRolesManifest } from '../roles.ts';

// Day 16 portfolio documents: every check below reads the real code, manifest
// or document it guards, and every checker is also run against seeded defects
// so a check that can no longer fail is caught here.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SELF = 'v2/test/day16-portfolio-docs.test.ts';
const read = (relative: string): string => fs.readFileSync(path.join(ROOT, relative), 'utf8');
const exists = (relative: string): boolean => fs.existsSync(path.join(ROOT, relative));
const squash = (text: string): string => text.replace(/\s+/g, ' ');

const ADR_FILES = [
  'docs/adr/sandbox-runtime-evaluation.md',
  'docs/adr/llm-judge-implementation.md',
  'docs/adr/pinned-context-vs-agent-skills.md',
  'docs/adr/tool-agnostic-qa-core-and-surface-adapters.md',
  'docs/adr/repair-proposals-owner-approved.md',
].sort();

// The seven documents Day 16 writes; the two earlier decision records are only path- and privacy-checked.
const DAY16_DOCS = [
  'docs/adr/pinned-context-vs-agent-skills.md',
  'docs/adr/tool-agnostic-qa-core-and-surface-adapters.md',
  'docs/adr/repair-proposals-owner-approved.md',
  'docs/architecture-v2.md',
  'docs/case-study-v2.md',
  'v2/BASELINE.md',
  'docs/demo-script.md',
];

const PORTFOLIO_FILES = [...new Set([...ADR_FILES, ...DAY16_DOCS])];

const REPO_ROOTS = new Set([
  '.github', 'answer-key', 'be', 'bugs', 'control', 'docs', 'e2e', 'integrations', 'mobile',
  'mock-tools', 'runner', 'scenarios', 'scripts', 'v2', 'web',
]);

/** A `:12` or `:10-20` line suffix, and a `#L12` or `#L10-L20` anchor. */
const LINE_SUFFIX = /(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)$/;

/** Fenced shell blocks, with or without a carriage return after the info string. */
const SHELL_BLOCK = /```(?:sh|bash|shell)\r?\n([\s\S]*?)```/g;

const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];

// ----------------------------------------------------------------- checkers

/** The four target-app prompt lines, read from the header comment of v2/prompts.ts. */
type TargetLine = { line: number; builder: string };

// In header order: statuses, first/third-party items, API helpers, service modes and routes.
const TARGET_FACTS: RegExp[] = [
  /active-sprint[\s\S]*ready-for-test[\s\S]*QA-failed[\s\S]*ready-to-release/,
  /first-party items[\s\S]*third-party/,
  /apiSignIn and apiCall from e2e\/web\/support\.ts/,
  /withPaymentMode\("none"\)[\s\S]*withShippingMode\("none"\)[\s\S]*withSellersMode\("none"\)[\s\S]*\/admin\//,
];

function promptHeader(source: string): string[] {
  const lines = source.split('\n');
  const header: string[] = [];
  for (const line of lines) {
    if (!line.startsWith('//')) break;
    header.push(line);
  }
  return header;
}

function promptTargetLines(source: string): { lines: TargetLine[]; problems: string[] } {
  const problems: string[] = [];
  const sourceLines = source.split('\n');
  const lines = [...promptHeader(source).join(' ').matchAll(/\(line (\d+) \/ (build[A-Za-z]+Prompt)\)/g)].map((m) => ({
    line: Number(m[1]),
    builder: m[2],
  }));
  if (lines.length !== TARGET_FACTS.length) problems.push(`header names ${lines.length} target-app lines, expected ${TARGET_FACTS.length}`);
  lines.forEach(({ line, builder }, index) => {
    const text = sourceLines[line - 1] ?? '';
    if (TARGET_FACTS[index] && !TARGET_FACTS[index].test(text)) problems.push(`line ${line} no longer carries target fact ${index + 1}`);
    let enclosing: string | null = null;
    for (let i = line - 1; i >= 0; i--) {
      const match = /^export function (build[A-Za-z]+Prompt)\(/.exec(sourceLines[i]);
      if (match) {
        enclosing = match[1];
        break;
      }
    }
    if (enclosing !== builder) problems.push(`line ${line} is in ${enclosing ?? 'no builder'}, header says ${builder}`);
  });
  return { lines, problems };
}

/** "66, 104, 153 and 175" for the lines the header names. */
function lineList(lines: TargetLine[]): string {
  const numbers = lines.map((entry) => String(entry.line));
  return `${numbers.slice(0, -1).join(', ')} and ${numbers.at(-1)}`;
}

/**
 * Every four-number "line(s) ..." list in a document must be the header's list, and there must be one.
 * Anchored to "line" or "lines" so an unrelated four-number prose list is not read as line numbers;
 * an Oxford comma is accepted.
 */
function targetLineDocProblems(name: string, text: string, lines: TargetLine[]): string[] {
  const expected = lineList(lines);
  const expectedNumbers = lines.map((entry) => String(entry.line)).join(',');
  const lists = [...squash(text).matchAll(/\blines?\s*\(?(\d{1,4}),\s*(\d{1,4}),\s*(\d{1,4}),?\s+and\s+(\d{1,4})(?!\d)/gi)].map((m) => ({
    list: m[0],
    numbers: m.slice(1, 5).join(','),
  }));
  if (lists.length === 0) return [`${name}: does not list the target-app lines as "${expected}"`];
  return lists
    .filter((entry) => entry.numbers !== expectedNumbers)
    .map((entry) => `${name}: names "${entry.list}", the prompts.ts header says "${expected}"`);
}

/**
 * Statements that would present an unmeasured live number as a fact. Unicode-safe: no ASCII \b next to × or κ.
 * A number may sit in backticks (`0.71`), so every number position accepts an optional backtick.
 */
const FABRICATION_PATTERNS: Array<[string, RegExp]> = [
  ['multiplier claim', /(?<![\p{L}\p{N}_.])`?\d+(?:\.\d+)?`?\s*×|(?<![\p{L}\p{N}_.])`?\d+(?:\.\d+)?x`?\s+(?:reduction|smaller|fewer|less|faster|cheaper|improvement)|(?<![\p{L}])(?:ten|10)[- ]?fold(?![\p{L}])/iu],
  ['held-out count', /(?<![\p{L}])(?:found|caught|killed|detected)\s+`?\d+`?\s*(?:\/|of|out of)\s*`?\d+/iu],
  ['kappa value', /(?<![\p{L}\p{N}_])(?:κ|kappa)\s*(?:(?:=|≈|:|of|was|is|reached|measured at)\s*)?`?[-−]?(?:0|1)?\.\d/iu],
  ['kill-rate value', /kill\s+rate\s*(?:(?:of|was|is|=|:|reached)\s*)?`?\d/i],
  ['seeded-bug percentage', /(?<![\p{L}\p{N}_.])`?\d+(?:\.\d+)?\s?%`?\s+of\s+(?:the\s+)?(?:seeded|planted|held-out)/iu],
  ['unit cost', /`?\$\s?\d+(?:\.\d+)?`?\s*(?:per|\/)\s*(?:verified|bug|case|run|approved)/i],
  ['benchmark total', /(?<![\p{L}])all\s+`?29(?![\p{N}])|(?<![\p{N}])29`?\s*(?:of|\/)\s*`?29(?![\p{N}])/iu],
  ['measured per-shard peak', /per-shard\s+peak\s+(?:of|was|is)\s*`?~?\d/i],
  ['auditor recall or precision', /(?:auditor\s+)?(?:recall|precision)(?:\s*[=:]|\s+(?:of|was|is))\s*`?\d/i],
];

function fabricatedClaims(text: string): string[] {
  return FABRICATION_PATTERNS.filter(([, pattern]) => pattern.test(text)).map(([name]) => name);
}

const STATUSES = ['Measured (deterministic)', 'Measured (earlier live run)', 'Pending (consolidated live run)'];
const MONTH_DATE = /(?<![\p{N}])\d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4}(?![\p{N}])/u;
/** A cited commit: "commit `abc1234`" or "committed in `abc1234`", so an unrelated hex string is not taken for one. */
const COMMIT_CITATION = /\bcommit(?:ted in)?\s+`([0-9a-f]{7,40})`/g;
const COMMIT = new RegExp(COMMIT_CITATION.source);

function sectionBetween(text: string, startHeading: string, endHeading: string): string {
  const start = text.indexOf(startHeading);
  const end = text.indexOf(endHeading, start + 1);
  return start < 0 ? '' : text.slice(start, end < 0 ? undefined : end);
}

/** A Markdown table separator row: every cell is dashes with optional alignment colons. */
const TABLE_SEPARATOR = /^\|(?:\s*:?-+:?\s*\|)+\s*$/;

function tableRows(section: string): string[][] {
  return section
    .split('\n')
    .filter((line) => line.startsWith('|') && !TABLE_SEPARATOR.test(line))
    .slice(1) // header row
    .map((line) => line.replace(/^\|\s*/, '').replace(/\s*\|\s*$/, '').split(/\s\|\s/));
}

/** §7.3 checklist: number with source, commit or run, date and n; measured or pending; what it does not prove; the command. */
function claimRowProblems(cells: string[]): string[] {
  const label = (cells[0] ?? '').slice(0, 50);
  if (cells.length !== 5) return [`${label}: ${cells.length} cells, expected 5`];
  const [, source, status, notProve, reproduce] = cells;
  const problems: string[] = [];
  const parts = status.split(';').map((part) => part.trim());
  if (!parts.every((part) => STATUSES.some((allowed) => part.startsWith(allowed)))) problems.push(`${label}: unknown status "${status}"`);
  const measured = parts.some((part) => part.startsWith('Measured'));
  if (measured && !COMMIT.test(source)) problems.push(`${label}: a measured claim names no commit`);
  if (!measured && !/no run id/.test(source)) problems.push(`${label}: a pending claim must say it has no run id`);
  if (!MONTH_DATE.test(source)) problems.push(`${label}: no date`);
  if (!/`n = \d+`/.test(source)) problems.push(`${label}: no n`);
  if (notProve.trim().length < 20) problems.push(`${label}: does not say what it does not prove`);
  if (!/`(?:node |\.\/)[^`]+`/.test(reproduce)) problems.push(`${label}: no reproducing command`);
  return problems;
}

/** Demo sections: contiguous [m:ss–m:ss] slots from 0:00 to 10:00. */
function timingProblems(demo: string): string[] {
  const slots = [...demo.matchAll(/^## .*\[(\d+):(\d{2})[–-](\d+):(\d{2})\]\s*$/gm)].map((m) => ({
    start: Number(m[1]) * 60 + Number(m[2]),
    end: Number(m[3]) * 60 + Number(m[4]),
  }));
  const problems: string[] = [];
  if (slots.length === 0) return ['no timed sections'];
  if (slots[0].start !== 0) problems.push('the first timed section does not start at 0:00');
  slots.forEach((slot, index) => {
    if (slot.end <= slot.start) problems.push(`section ${index}: ends before it starts`);
    if (index > 0 && slot.start !== slots[index - 1].end) problems.push(`section ${index}: starts at ${slot.start}s, previous ends at ${slots[index - 1].end}s`);
  });
  if (slots.at(-1)!.end !== 600) problems.push(`the last section ends at ${slots.at(-1)!.end}s, not 10:00`);
  return problems;
}

/** Mermaid that GitHub and the Mermaid CLI render: flowchart TD/LR, quoted labels, plain edge labels, no HTML. */
function mermaidProblems(markdown: string, expected: number): string[] {
  const diagrams = [...markdown.matchAll(/```mermaid\n([\s\S]*?)```/g)].map((m) => m[1]);
  const problems: string[] = [];
  if (diagrams.length !== expected) problems.push(`${diagrams.length} Mermaid diagrams, expected ${expected}`);
  diagrams.forEach((diagram, index) => {
    const lines = diagram.split('\n').map((line) => line.trim()).filter(Boolean);
    if (!/^flowchart (TD|LR)$/.test(lines[0] ?? '')) problems.push(`diagram ${index + 1}: not "flowchart TD" or "flowchart LR"`);
    if (/<\/?[a-z][^>]*>/i.test(diagram)) problems.push(`diagram ${index + 1}: HTML tag`);
    const subgraphs = lines.filter((line) => line.startsWith('subgraph ')).length;
    const ends = lines.filter((line) => line === 'end').length;
    if (subgraphs !== ends) problems.push(`diagram ${index + 1}: ${subgraphs} subgraph, ${ends} end`);
    for (const line of lines.slice(1)) {
      if (line === 'end') continue;
      if ((line.match(/"/g) ?? []).length % 2 !== 0) problems.push(`diagram ${index + 1}: unbalanced quote: ${line}`);
      let rest = line.replace(/"[^"]*"/g, '""');
      for (const edge of rest.matchAll(/\|([^|]*)\|/g)) {
        if (!/^[A-Za-z0-9 ,.'-]+$/.test(edge[1])) problems.push(`diagram ${index + 1}: edge label needs plain text: ${edge[1]}`);
      }
      rest = rest.replace(/\|[^|]*\|/g, '');
      if (/[[({](?!")/.test(rest.replace(/\[""\]|\{""\}|\(""\)/g, ''))) problems.push(`diagram ${index + 1}: unquoted label: ${line}`);
    }
  });
  return problems;
}

/** Inline code spans, paired after fenced blocks are removed; a span may wrap onto the next line. */
function inlineCode(markdown: string): string[] {
  const prose = markdown.replace(/```[\s\S]*?```/g, '');
  return [...prose.matchAll(/`([^`]+)`/g)].map((match) => squash(match[1]).trim());
}

/** Code identifiers a document puts in backticks: camelCase, PascalCase, snake_case, UPPER_SNAKE, a.b and f(...). */
function codeIdentifiers(markdown: string): string[] {
  const found = new Set<string>();
  for (const span of inlineCode(markdown)) {
    const token = /^([A-Za-z_$][\w$]*)(?:\.([A-Za-z_$][\w$]*))?(?:\(.*\))?$/.exec(span);
    if (!token) continue;
    for (const id of [token[1], token[2]]) {
      if (id && (/[A-Z]/.test(id.slice(1)) || id.includes('_'))) found.add(id);
    }
  }
  return [...found].sort();
}

function unknownIdentifiers(markdown: string, corpus: string): string[] {
  return codeIdentifiers(markdown).filter((id) => !new RegExp(`(?<![\\w$])${id.replace(/\$/g, '\\$')}(?![\\w$])`).test(corpus));
}

let corpusCache: string | null = null;
/** The code, manifest and CI files the documents describe; never the documents themselves or this test. */
function sourceCorpus(): string {
  if (corpusCache !== null) return corpusCache;
  const exts = new Set(['.ts', '.mjs', '.yaml', '.yml', '.sh']);
  const parts: string[] = [];
  const walk = (relative: string): void => {
    const full = path.join(ROOT, relative);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(full);
    } catch {
      return;
    }
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(full)) if (name !== 'node_modules' && name !== '.git') walk(path.join(relative, name));
      return;
    }
    if (exts.has(path.extname(relative)) && relative.split(path.sep).join('/') !== SELF) parts.push(fs.readFileSync(full, 'utf8'));
  };
  for (const root of ['v2', 'runner/src', 'control', 'e2e/web', 'scripts', '.github/workflows']) walk(root);
  // The one cited measurement source that is prose: the v1 Agent Skills trials.
  parts.push(read('docs/skills-plan.md'));
  corpusCache = parts.join('\n');
  return corpusCache;
}

/** `allowedByCommand` in v2/cli.ts: subcommand -> accepted flags. */
function cliCommandFlags(cliSource: string): Map<string, Set<string>> {
  const start = cliSource.indexOf('const allowedByCommand');
  assert.ok(start >= 0, 'v2/cli.ts has no allowedByCommand table');
  const open = cliSource.indexOf('= {', start) + 3;
  const block = cliSource.slice(open, cliSource.indexOf('\n  };', open));
  const map = new Map<string, Set<string>>();
  for (const entry of block.matchAll(/(?:^|[\s,])'?([a-z][a-z-]*)'?\s*:\s*\[([^\]]*)\]/g)) {
    map.set(entry[1], new Set([...entry[2].matchAll(/'([a-z][a-z0-9-]*)'/g)].map((flag) => flag[1])));
  }
  return map;
}

/** Commands a document tells the reader to run: sh block lines and inline code that starts with a command. */
function commandSpans(markdown: string): string[] {
  const spans: string[] = [];
  for (const block of markdown.matchAll(SHELL_BLOCK)) {
    for (const line of block[1].split(/\r?\n/)) if (line.trim() && !line.trim().startsWith('#')) spans.push(squash(line).trim());
  }
  spans.push(...inlineCode(markdown));
  return spans.filter((span) => /^(?:node|npm|npx|\.\/)\S*\s|^\.\/\S+$/.test(span));
}

const ALLOWED_SETUP = new Set(['npm ci', 'npm ci --prefix web', 'npm test', 'npx playwright install chromium']);

/** The `node --test` options a document may use; any other flag is a typo or an invented option. */
const NODE_TEST_FLAGS = new Set(['--test-name-pattern', '--test-skip-pattern', '--test-reporter', '--test-concurrency', '--test-only', '--experimental-test-coverage']);

function commandProblems(span: string, cliFlags: Map<string, Set<string>>, readSource = read, fileExists = exists): string[] {
  const tokens = span.trim().split(/\s+/);
  const problems: string[] = [];
  if (tokens[0] === 'npm' || tokens[0] === 'npx') return ALLOWED_SETUP.has(tokens.join(' ')) ? [] : [`unexpected setup command: ${span}`];
  if (tokens[0].startsWith('./')) {
    const target = tokens[0].slice(2);
    if (!fileExists(target)) return [`missing executable: ${target}`];
    if (!(fs.statSync(path.join(ROOT, target)).mode & 0o111)) problems.push(`not executable: ${target}`);
    return problems;
  }
  if (tokens[0] !== 'node') return [`unexpected command: ${span}`];
  if (tokens[1] === '--test') {
    // Every argument is a known flag (value only as --flag=value) or an existing test file.
    const files: string[] = [];
    for (const token of tokens.slice(2)) {
      if (token.startsWith('-')) {
        if (!NODE_TEST_FLAGS.has(token.replace(/=.*$/, ''))) problems.push(`node --test has no ${token}`);
        continue;
      }
      if (!/\.(?:ts|mjs|js)$/.test(token)) problems.push(`node --test argument is not a test file: ${token}`);
      else if (!fileExists(token)) problems.push(`missing test file: ${token}`);
      files.push(token);
    }
    if (files.length === 0) problems.push(`node --test without a file: ${span}`);
    return problems;
  }
  const script = tokens[1] ?? '';
  if (!fileExists(script)) return [`missing script: ${script}`];
  const flags = tokens.filter((token) => token.startsWith('--')).map((token) => token.slice(2).replace(/=.*$/, ''));
  if (script === 'v2/cli.ts') {
    const command = tokens[2] ?? '';
    const allowed = cliFlags.get(command);
    if (!allowed) return [`unknown v2/cli.ts command: ${command}`];
    for (const flag of flags) if (!allowed.has(flag)) problems.push(`v2/cli.ts ${command} has no --${flag}`);
    if ((command === 'run' || command === 'resume') && flags.includes('workspace')) problems.push(`a live model run in a document: ${span}`);
    return problems;
  }
  const source = readSource(script);
  for (const flag of flags) {
    if (!new RegExp(`--${flag}(?![\\w-])`).test(source)) problems.push(`${script} has no --${flag}`);
  }
  return problems;
}

function baselineRoleProblems(baseline: string, roles: string[]): string[] {
  const section = squash(sectionBetween(baseline, '## Roles', '\n## '));
  const word = NUMBER_WORDS[roles.length];
  const sentence = /The (\w+) roles are ([^.]*)\./.exec(section);
  const problems: string[] = [];
  if (!sentence || sentence[1] !== word) problems.push(`the Roles section does not say "The ${word} roles are ..."`);
  const listed = new Set([...(sentence?.[2] ?? '').matchAll(/`([a-z][a-z-]*)`/g)].map((m) => m[1]));
  for (const role of roles) if (!listed.has(role)) problems.push(`the Roles section omits ${role}`);
  for (const role of listed) if (!roles.includes(role)) problems.push(`the Roles section names ${role}, which the manifest does not have`);
  return problems;
}

// ----------------------------------------------------------------- the checkers fail on seeded defects

test('the checkers catch seeded defects and accept the honest wording', () => {
  // Fabricated live numbers, including the Unicode forms an ASCII \b would miss.
  for (const seeded of [
    'it found 7/29 planted bugs',
    'caught 21 of 26 seeded bugs',
    'κ=0.71 on the key',
    'the judge reached kappa of 0.68',
    "Cohen's kappa 0.74",
    'a 10× reduction in context',
    'shards are 10x smaller',
    'a tenfold cut',
    'the kill rate was 81%',
    '83% of seeded bugs',
    '$0.42 per verified case',
    'all 29 planted bugs',
    'a per-shard peak of 52k tokens',
    // The same claims with the number in backticks.
    'κ = `0.71` on the key',
    'found `21` of `26` seeded bugs',
    'the kill rate was `81%`',
    '`$0.42` per verified case',
    'a `10`× reduction',
    // Auditor recall or precision presented as measured.
    'auditor recall of 0.83',
    'precision was `0.9`',
    'recall: 11',
    'precision=0.8',
  ]) {
    assert.ok(fabricatedClaims(seeded).length > 0, `not caught: ${seeded}`);
  }
  for (const honest of [
    "Cohen's kappa of at least 0.6 on at least 60 keyed items",
    'the `kappa >= 0.6` gate',
    'κ ≥ 0.6',
    'catches `[K%]` of seeded bugs',
    'from 2.5k to 605,619 tokens in 15 turns',
    'only 10.8% of it was substance',
    'the `$0` plan path',
    'tables measured at 13–60 KB per shard',
    'found `[N of M]` planted bugs',
    '1-to-1 check items',
    'auditor recall and precision on the 12 planted defects',
    'auditor recall/precision are all `[measured in consolidated live run]`',
    'a 605,619-token final turn (`3.83M` cumulative tokens)',
  ]) {
    assert.deepEqual(fabricatedClaims(honest), [], `false alarm: ${honest}`);
  }

  // Claims-table rows missing one checklist element.
  const good = ['A claim', '[a](b); commit `e92298a`; 9 Dec 2026; `n = 3` runs.', 'Measured (deterministic)', 'Does not prove anything beyond this row.', '`node --test v2/test/x.test.ts`'];
  assert.deepEqual(claimRowProblems(good), []);
  const pending = ['A claim', '[a](b); no run id (pending); 9 Dec 2026; `n = 0` runs.', 'Pending (consolidated live run)', 'There is no held-out evidence yet.', '`node v2/cli.ts report --workspace <w>`'];
  assert.deepEqual(claimRowProblems(pending), []);
  const seededRows: Array<[number, string]> = [
    [1, '[a](b); 9 Dec 2026; `n = 3` runs.'],
    [1, '[a](b); commit `e92298a`; `n = 3` runs.'],
    [1, '[a](b); commit `e92298a`; 9 Dec 2026.'],
    [2, 'Estimated (from file sizes)'],
    [3, 'n/a'],
    [4, 'see the report'],
  ];
  for (const [cell, value] of seededRows) {
    const row = [...good];
    row[cell] = value;
    assert.ok(claimRowProblems(row).length > 0, `not caught: cell ${cell} = ${value}`);
  }
  assert.ok(claimRowProblems([...pending.slice(0, 1), '[a](b); 9 Dec 2026; `n = 0` runs.', ...pending.slice(2)]).length > 0, 'pending row without "no run id"');
  assert.ok(claimRowProblems(good.slice(0, 4)).length > 0, 'a row with a missing cell');
  // A hex string that is not cited as a commit does not satisfy the commit field.
  assert.ok(claimRowProblems([good[0], '[a](b); digest `deadbeef`; 9 Dec 2026; `n = 3` runs.', ...good.slice(2)]).length > 0, 'a non-commit hex string');
  assert.deepEqual(claimRowProblems([good[0], '[a](b); committed in `9175237` on 4 Dec 2026; `n = 1` run.', ...good.slice(2)]), []);

  // Table parsing: alignment separators are skipped, data rows are kept.
  const table = '| A | B |\n| ---: | :--- |\n|:-:|---|\n| 1 | x |\n| 2 | y |';
  assert.deepEqual(tableRows(table), [['1', 'x'], ['2', 'y']]);

  // Demo timing that does not add up to 10:00.
  const demo = read('docs/demo-script.md');
  assert.deepEqual(timingProblems(demo), []);
  assert.ok(timingProblems(demo.replace('[9:20–10:00]', '[9:20–10:30]')).length > 0, 'over-long demo');
  assert.ok(timingProblems(demo.replace('[1:40–2:55]', '[1:45–2:55]')).length > 0, 'a gap between sections');

  // Mermaid that breaks a strict renderer.
  const ok = '```mermaid\nflowchart LR\n  subgraph G["A: b (c)"]\n    A["x/y: z"]\n  end\n  A -->|plain label| B["w"]\n```\n';
  assert.deepEqual(mermaidProblems(ok, 1), []);
  for (const seeded of [
    ok.replace('flowchart LR', 'graph LR'),
    ok.replace('A["x/y: z"]', 'A[x (y): z]'),
    ok.replace('"x/y: z"', '"x<br/>z"'),
    ok.replace('  end\n', ''),
    ok.replace('|plain label|', '|label (with) parens|'),
    ok.replace('B["w"]', 'B{w}'),
  ]) {
    assert.ok(mermaidProblems(seeded, 1).length > 0, `not caught:\n${seeded}`);
  }

  // A symbol that no source file defines, and a real one.
  assert.deepEqual(unknownIdentifiers('`inputHash` and `buildRepairPackets`', sourceCorpus()), []);
  // A span that wraps onto the next line must not shift the pairing of the spans after it.
  assert.deepEqual(unknownIdentifiers('`node v2/cli.ts decide --id\n<id>` calls `approveRepair` in `v2/cli.ts`', sourceCorpus()), ['approveRepair']);
  assert.deepEqual(unknownIdentifiers('`input_hash` and `approveRepair`', sourceCorpus()), ['approveRepair', 'input_hash']);

  // Commands with an unknown subcommand, flag, file or a live run.
  const cliFlags = cliCommandFlags(read('v2/cli.ts'));
  assert.deepEqual(commandProblems('node v2/cli.ts decide --workspace <w> --id <id> --status approved', cliFlags), []);
  assert.deepEqual(commandProblems('node v2/evals/kill-matrix.ts --workspace <w> --surfaces be,web --repeat-clean 3', cliFlags), []);
  assert.deepEqual(commandProblems('node  --test   v2/test/jail-escape.test.ts', cliFlags), [], 'repeated spaces are one separator');
  assert.deepEqual(commandProblems('node --test --test-name-pattern=escape v2/test/jail-escape.test.ts', cliFlags), []);
  for (const seeded of [
    'node v2/cli.ts decide --wrkspace <w>',
    'node v2/cli.ts deploy --workspace <w>',
    'node v2/cli.ts run --workspace <w>',
    'node  v2/cli.ts  run  --workspace  <w>',
    'node v2/evals/kill-matrix.ts --workspace <w> --surface be',
    'node --test v2/test/no-such.test.ts',
    'node --test --tset-only v2/test/jail-escape.test.ts',
    'node --test v2/test/jail-escape.test.ts v2/test/no-such-dir',
    'node --test v2/test/jail-escape.test.ts v2/test/missing.test.ts',
    'node --test --test-only',
    'node v2/no-such.ts --check',
    'npm run anything',
  ]) {
    assert.ok(commandProblems(seeded, cliFlags).length > 0, `not caught: ${seeded}`);
  }
  // Shell blocks tagged sh, bash or shell, with LF or CRLF line ends, all count.
  for (const fence of ['```sh\n', '```bash\n', '```shell\r\n']) {
    assert.deepEqual(commandSpans(`${fence}node --test v2/test/x.test.ts\n\`\`\`\n`), ['node --test v2/test/x.test.ts'], `fence ${JSON.stringify(fence)}`);
  }

  // Prompt lines that moved, and a document that names the old numbers.
  const prompts = read('v2/prompts.ts');
  const { lines } = promptTargetLines(prompts);
  const header = promptHeader(prompts).length;
  const shifted = prompts.split('\n');
  shifted.splice(header, 0, '// one more line');
  assert.ok(promptTargetLines(shifted.join('\n')).problems.length > 0, 'a moved target-app line');
  const doc = `lines (${lineList(lines)})`;
  assert.deepEqual(targetLineDocProblems('doc', doc, lines), []);
  assert.ok(targetLineDocProblems('doc', doc.replace(String(lines[2].line), String(lines[2].line + 1)), lines).length > 0, 'stale line numbers');
  assert.ok(targetLineDocProblems('doc', `${doc} and later lines ${lineList(lines).replace(String(lines[0].line), String(lines[0].line - 1))}`, lines).length > 0, 'one stale list beside a correct one');
  assert.ok(targetLineDocProblems('doc', 'no list here', lines).length > 0, 'no list at all');
  const [l1, l2, l3, l4] = lines.map((entry) => entry.line);
  assert.deepEqual(targetLineDocProblems('doc', `Lines (${l1}, ${l2}, ${l3}, and ${l4})`, lines), [], 'an Oxford comma is the same list');
  assert.deepEqual(targetLineDocProblems('doc', `lines ${l1},\n${l2}, ${l3} and ${l4}`, lines), [], 'a list that wraps');
  // An unrelated four-number prose list is neither a line list nor a stale one.
  assert.deepEqual(targetLineDocProblems('doc', `${doc}; the run kept 3, 4, 5 and 6 cases`, lines), []);
  assert.ok(targetLineDocProblems('doc', 'the run kept 3, 4, 5 and 6 cases', lines).length > 0, 'a prose list is not a line list');

  // A baseline that drops or invents a role.
  const roles = Object.keys(loadRolesManifest().roles);
  const baseline = read('v2/BASELINE.md');
  assert.deepEqual(baselineRoleProblems(baseline, roles), []);
  assert.ok(baselineRoleProblems(baseline.replace('`triage-drafter`, `repair-proposer` and', '`triage-drafter` and'), roles).length > 0, 'a role dropped from the list');
  assert.ok(baselineRoleProblems(baseline.replace('The nine roles are', 'The eight roles are'), roles).length > 0, 'a wrong role count');
  assert.ok(baselineRoleProblems(baseline.replace('`auditor`.', '`auditor` and `deployer`.'), roles).length > 0, 'an invented role');
});

// ----------------------------------------------------------------- the real documents

test('all five decision records exist with headings and no numbered names', () => {
  const files = fs.readdirSync(path.join(ROOT, 'docs', 'adr')).filter((name) => name.endsWith('.md')).sort();
  assert.deepEqual(files, ADR_FILES.map((file) => path.basename(file)));
  for (const file of ADR_FILES) {
    const text = read(file);
    assert.match(text, /^# .+/m, `${file}: title`);
    assert.match(text, /\n## Context\n/, `${file}: Context`);
    assert.match(text, /\n## Decision\n/, `${file}: Decision`);
    assert.match(text, /\n## Consequences\n/, `${file}: Consequences`);
  }
});

test('the four target-app lines come from the prompts.ts header and every document names the same lines', () => {
  const prompts = read('v2/prompts.ts');
  const { lines, problems } = promptTargetLines(prompts);
  assert.deepEqual(problems, []);

  const adr = read('docs/adr/pinned-context-vs-agent-skills.md');
  for (const line of promptHeader(prompts).slice(1)) assert.ok(adr.includes(line), `the decision record does not quote: ${line}`);
  for (const { line, builder } of lines) {
    assert.match(adr, new RegExp(`\\| ${line} \\| \`${builder}\` \\|`), `the decision record table lacks line ${line} / ${builder}`);
  }
  assert.match(adr, /open Phase 2 work, not solved/);

  const failures = [
    'docs/adr/tool-agnostic-qa-core-and-surface-adapters.md',
    'docs/architecture-v2.md',
    'v2/BASELINE.md',
    'docs/demo-script.md',
  ].flatMap((file) => targetLineDocProblems(file, read(file), lines));
  assert.deepEqual(failures, []);
});

test('the pinned-context decision cites its sources and claims no measured multiplier', () => {
  const adr = read('docs/adr/pinned-context-vs-agent-skills.md');
  const skillsPlan = read('docs/skills-plan.md');
  const lessons = read('v2/LESSONS-LEARNED.md');
  const manifest = loadRolesManifest();

  assert.match(adr, /docs\/skills-plan\.md/);
  for (const fact of ['2.1.330', '2026-11-25', '2026-11-26', 'dontAsk']) {
    assert.ok(skillsPlan.includes(fact), `docs/skills-plan.md lacks ${fact}`);
    assert.ok(adr.includes(fact), `the decision record lacks ${fact}`);
  }
  // reads: env-capabilities for both automation roles and the triage drafter, from the manifest.
  for (const role of ['automation-api', 'automation-web', 'triage-drafter']) {
    const reads = manifest.roles[role].reads;
    assert.ok(Array.isArray(reads) && reads.includes('inputs/env-capabilities.json'), `${role} no longer reads env-capabilities`);
  }
  assert.match(adr, /inputs\/env-capabilities\.json/);
  // Figures quoted from LESSONS-LEARNED section 5 must still be there.
  for (const figure of ['2.5k', '605,619', '13–60 KB', '2,228 KB']) {
    assert.ok(lessons.includes(figure), `v2/LESSONS-LEARNED.md lacks ${figure}`);
    assert.ok(adr.includes(figure), `the decision record lacks ${figure}`);
  }
  assert.match(adr, /\[measured in consolidated live run\]/);
  assert.deepEqual(fabricatedClaims(adr), []);
});

test('the tool-agnostic decision and the architecture name the core, the four adapter parts and Phase 2', () => {
  const adr = read('docs/adr/tool-agnostic-qa-core-and-surface-adapters.md');
  const architecture = read('docs/architecture-v2.md');
  for (const [name, text] of [
    ['tool-agnostic decision', adr],
    ['architecture', architecture],
  ] as const) {
    for (const part of [/Tool-Agnostic QA Core/i, /Replaceable Execution Surface Adapter/i, /Test runner/i, /Static assertion mapper/i, /Surface snapshot/i, /Target profile/i, /Phase 2/]) {
      assert.match(text, part, `${name}: ${part}`);
    }
  }
  assert.match(adr, /not solved today/i);
  assert.match(architecture, /Phase 2 target boundary \(not yet abstracted in code\)/);
  assert.deepEqual(mermaidProblems(architecture, 3), []);

  // The surface-shaped schema lines the decision record cites by number still carry what it says.
  const schemaLines = read('v2/schemas.ts').split('\n');
  const toolLines = read('v2/broker/tools.ts').split('\n');
  const repairStart = schemaLines.findIndex((line) => line.startsWith('export function validateRepairProposalsOutput('));
  const repairEnd = schemaLines.findIndex((line, index) => index > repairStart && line.startsWith('export function '));
  const cited: Array<[string, string[], number, RegExp]> = [
    ['v2/schemas.ts', schemaLines, 1023, /raw\.spec_file[^\n]*\^e2e\\\/web\\\/\[a-z0-9-\]\+\\\.spec\\\.ts\$/],
    ['v2/schemas.ts', schemaLines, 1050, /locator_after[^\n]*\(getByTestId\|getByRole\|getByLabel\|getByText\)/],
    ['v2/broker/tools.ts', toolLines, 58, /inputSchema[^\n]*pattern: '\^e2e\/web\//],
    ['v2/broker/tools.ts', toolLines, 74, /inputSchema[^\n]*route: \{ type: 'string', pattern: '\^\//],
  ];
  for (const [file, source, line, pattern] of cited) {
    assert.match(source[line - 1] ?? '', pattern, `${file} line ${line} no longer carries the pattern the decision record cites`);
    assert.match(squash(adr), new RegExp(`\\(line ${line}\\)`), `the decision record no longer cites ${file} line ${line}`);
  }
  for (const line of [1023, 1050]) assert.ok(line - 1 > repairStart && line - 1 < repairEnd, `v2/schemas.ts line ${line} is outside validateRepairProposalsOutput`);
  const toolName = (line: number): string | undefined => toolLines.slice(0, line).reverse().map((text) => /^\s*name: '([a-z_]+)'/.exec(text)?.[1]).find(Boolean);
  assert.equal(toolName(58), 'spec_lint');
  assert.equal(toolName(74), 'aria_snapshot');
  for (const text of [adr, read('docs/demo-script.md')]) {
    assert.match(squash(text), /upstream core schemas[^.]*surface-free/i, 'the surface-free claim is limited to the upstream core schemas');
    assert.doesNotMatch(squash(text), /core schemas (?:stay|stayed) clean because they never mention Playwright/i);
  }

  // The backend chooser the architecture describes.
  const backends = read('v2/adapters/sandbox-backend.ts');
  assert.match(backends, /export type SandboxBackendName = 'seatbelt' \| 'bwrap' \| 'container'/);
  assert.match(backends, /process\.platform === 'darwin'\) backend = new SeatbeltBackend\(\)/);
  assert.match(backends, /container\.isAvailable\(\) \? container : new BwrapBackend\(\)/);
  assert.match(backends, /Seatbelt allows every\s+\*\s+loopback port/, 'Seatbelt still allows every loopback port: keep the documents saying so');
  for (const text of [architecture, read('v2/BASELINE.md')]) {
    assert.match(squash(text), /Seatbelt on macOS allows any loopback port/);
  }
});

test('the case study keeps unmeasured placeholders, meets the four-part checklist on every claim and answers nine questions', () => {
  const text = read('docs/case-study-v2.md');
  for (const placeholder of ['[N of M]', '[3]', '[F]', '[$X]', '[K%]', '[measured in consolidated live run]']) {
    assert.ok(text.includes(placeholder), `missing placeholder ${placeholder}`);
  }
  for (const heading of ['## 7.1 Executive summary', '## 7.2 The three highlights', '## 7.3 Verified Claims Table', '## 7.4 Questions a VP']) {
    assert.ok(text.includes(heading), `missing section ${heading}`);
  }
  assert.deepEqual(fabricatedClaims(text), []);

  const claims = tableRows(sectionBetween(text, '## 7.3', '## 7.4'));
  assert.ok(claims.length >= 10, `only ${claims.length} claim rows`);
  assert.deepEqual(claims.flatMap(claimRowProblems), []);
  const statuses = claims.map((row) => row[2]);
  assert.ok(statuses.some((status) => status.startsWith('Measured (deterministic)')));
  assert.ok(statuses.some((status) => status.startsWith('Pending (consolidated live run)')));

  // Numbers the claims quote, against the code that defines them.
  const repair = read('v2/orchestrator/repair.ts');
  assert.match(repair, /DEFAULT_REPAIR_PACKET_MAX_BYTES = 48_000;/);
  assert.match(text, /48,000 bytes/);
  const astSource = read('v2/orchestrator/mapping-ast.ts');
  const ruleUnion = astSource.slice(astSource.indexOf('export type AstRuleId ='), astSource.indexOf(';', astSource.indexOf('export type AstRuleId =')));
  const astRules = [...ruleUnion.matchAll(/\| '([a-z-]+)'/g)].map((m) => m[1]);
  assert.ok(astRules.includes('soft-assertion'), 'AstRuleId no longer has the soft-assertion flag');
  assert.equal(astRules.filter((rule) => rule !== 'soft-assertion').length, 8, 'AST blocking rule count changed');
  assert.match(text, /8 blocking rule kinds and 1 flag/);
  const specs = fs.readdirSync(path.join(ROOT, 'e2e', 'web')).filter((name) => name.endsWith('.spec.ts'));
  assert.ok(text.includes(`all ${specs.length} repository web specs`), `the case study does not say all ${specs.length} specs`);
  const calibrate = read('v2/evals/calibrate.ts');
  assert.match(calibrate, /MIN_CALIBRATED_KAPPA = 0\.6;/);
  assert.match(calibrate, /DEFAULT_CALIBRATION_SAMPLE_SIZE = 60;/);

  const questions = tableRows(sectionBetween(text, '## 7.4', '\nThe metrics a VP'));
  assert.deepEqual(questions.map((row) => row[0]), ['1', '2', '3', '4', '5', '6', '7', '8', '9']);
  for (const row of questions) assert.match(row[2] ?? '', /\]\(\.\.\//, `question ${row[0]} cites no repository evidence`);
  const askedFor = [/Why not one agent/, /generated tests test anything/, /non-deterministic system/, /injected product description/, /change tests until they pass/, /What does a run cost/, /every requirement is tested/, /Jira and Slack/, /What failed/];
  askedFor.forEach((question, index) => assert.match(questions[index]?.[1] ?? '', question));
  // CONNECTORS.md has no write connector; the answer must not invent one.
  assert.doesNotMatch(read('v2/CONNECTORS.md'), /write connector|writes only through/i);
  assert.match(questions[7]?.[2] ?? '', /no write connector/i);
});

test('the commits the documents cite exist when the history is available', (t) => {
  const commits = new Set<string>();
  for (const file of DAY16_DOCS) for (const match of squash(read(file)).matchAll(COMMIT_CITATION)) {
    commits.add(match[1]);
  }
  assert.ok(commits.size > 0, 'no commit is cited');
  const shallow = spawnSync('git', ['rev-parse', '--is-shallow-repository'], { cwd: ROOT, encoding: 'utf8' });
  if (shallow.status !== 0) {
    t.diagnostic('not a git checkout; commit ids are checked for format only');
    return;
  }
  const isShallow = shallow.stdout.trim();
  // Every reachable commit is verified, also in a shallow clone; only an object a shallow clone lacks is skipped.
  const missing: string[] = [];
  for (const sha of commits) {
    const found = spawnSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd: ROOT });
    if (found.status === 0) continue;
    if (isShallow === 'true') t.diagnostic(`cited commit ${sha} is not in this shallow clone; checked for format only`);
    else missing.push(sha);
  }
  assert.deepEqual(missing, [], `cited commits that do not exist: ${missing.join(', ')}`);
});

test('the baseline lists the manifest roles and separates closed Day 1 gaps from open work', () => {
  const roles = Object.keys(loadRolesManifest().roles);
  const baseline = read('v2/BASELINE.md');
  assert.deepEqual(baselineRoleProblems(baseline, roles), []);
  const word = NUMBER_WORDS[roles.length];
  for (const file of ['docs/architecture-v2.md', 'docs/case-study-v2.md', 'docs/demo-script.md']) {
    assert.match(read(file), new RegExp(`\\b${word}\\s+(?:narrow\\s+)?(?:model\\s+)?roles\\b`, 'i'), `${file} does not say ${word} roles`);
  }
  const demo = read('docs/demo-script.md');
  for (const role of roles) assert.ok(demo.includes(`\`${role}\``), `the demo omits ${role}`);

  const gaps = sectionBetween(baseline, '## Day 1 gaps', '\n## Also added');
  const kinds = [...gaps.matchAll(/^- \*\*(Closed|Still open|Unchanged):/gm)].map((m) => m[1]);
  assert.equal(kinds.length, 6, 'the Day 1 baseline carried six gaps');
  // The December 2026 series measured the per-shard auditor context, the fifth closed gap.
  assert.equal(kinds.filter((kind) => kind === 'Closed').length, 5);
  assert.match(baseline, /## Still open \(consolidated live runs and Phase 2\)/);
  for (const open of [/noisy-tickets/, /injection-storm/, /eval-report-2026-12\.md/, /Phase 2/, /not solved/]) assert.match(sectionBetween(baseline, '## Still open', '\n## Tests'), open);
  for (const stale of [/eight roles/i, /regex\/static scanner/i, /network remains open/i, /manifest\/prompt declarations only/i, /no held-out run has executed/i]) {
    assert.doesNotMatch(baseline, stale);
  }
  // The container backend detects rootless mode but does not require it.
  assert.doesNotMatch(read('v2/adapters/sandbox-backend.ts'), /rootless[^\n]*(?:required|refus)/i);
  for (const file of DAY16_DOCS) assert.doesNotMatch(read(file), /rootless/i, `${file}: the container backend does not require rootless`);
  assert.deepEqual(fabricatedClaims(baseline), []);
});

function repoRelative(candidate: string): string | null {
  let value = candidate.trim();
  if (value.startsWith('./')) value = value.slice(2);
  if (!value || value.startsWith('..') || value.startsWith('/') || value.startsWith('#')) return null;
  if (/[<>*?{}|]/.test(value)) return null;
  value = value.replace(/[),.;]+$/, '').replace(LINE_SUFFIX, '');
  if (!value) return null;
  const first = value.split('/')[0];
  if (first === 'package.json' || first === 'README.md') return value;
  return REPO_ROOTS.has(first) ? value : null;
}

/**
 * A Markdown link target, or an inline span that is explicitly relative (`./x`, `../x`), must resolve to a
 * repository file; other inline spans are checked only when they start at a known repository root.
 */
function checkPath(candidate: string, fromFile: string, failures: string[], fromLink = false, fileExists = exists): void {
  let relative = repoRelative(candidate);
  if (relative === null) {
    const explicit = fromLink || /^\.\.?\//.test(candidate.trim());
    if (!fromLink && /[<>*?{}|]/.test(candidate)) return; // a placeholder such as ./<dir>, not a path
    const cleaned = candidate.trim().replace(/#.*$/, '').replace(LINE_SUFFIX, '');
    const resolved = path.resolve(ROOT, path.dirname(fromFile), cleaned);
    const rel = path.relative(ROOT, resolved);
    const inside = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
    if (inside && fileExists(rel)) relative = rel;
    else if (explicit) {
      failures.push(`${fromFile}: ${candidate}`);
      return;
    }
  }
  if (relative === null) return;
  if (!fileExists(relative)) failures.push(`${fromFile}: ${relative}`);
}

test('the path checker fails closed on explicit relative paths and strips line ranges', () => {
  const caught = (candidate: string, fromFile = 'docs/architecture-v2.md', fromLink = false): string[] => {
    const failures: string[] = [];
    checkPath(candidate, fromFile, failures, fromLink);
    return failures;
  };
  for (const real of ['v2/schemas.ts', 'v2/schemas.ts:1023', 'v2/schemas.ts:10-20', 'v2/schemas.ts#L10-L20', './scripts/ci.sh', '../v2/BASELINE.md', 'adr/']) {
    assert.deepEqual(caught(real), [], `false alarm: ${real}`);
  }
  assert.deepEqual(caught('../v2/BASELINE.md', 'docs/architecture-v2.md', true), []);
  assert.ok(exists('.github'), 'the repository has a .github directory');
  for (const missing of ['./no-such.md', '../v2/no-such.ts', '../no-such/', 'v2/no-such.ts:12', 'v2/no-such.ts:10-20', '.github/workflows/no-such.yml']) {
    assert.ok(caught(missing).length > 0, `not caught: ${missing}`);
  }
  assert.ok(caught('no-such.md', 'docs/architecture-v2.md', true).length > 0, 'a broken link');
  // A bare word that is not a repository path is not a path claim.
  assert.deepEqual(caught('spec_lint'), []);
});

test('every repository path and code symbol the portfolio documents name exists', (t) => {
  const failures: string[] = [];
  const corpus = sourceCorpus();
  let symbols = 0;
  for (const file of PORTFOLIO_FILES) {
    const text = read(file);
    for (const token of inlineCode(text)) {
      if (/\s/.test(token)) continue;
      checkPath(token, file, failures);
    }
    for (const match of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = match[1];
      if (target.startsWith('#') || target.startsWith('http')) continue;
      checkPath(target, file, failures, true);
    }
    if (DAY16_DOCS.includes(file)) {
      symbols += codeIdentifiers(text).length;
      for (const id of unknownIdentifiers(text, corpus)) failures.push(`${file}: no source file defines \`${id}\``);
    }
  }
  t.diagnostic(`${symbols} code symbols checked against the source files`);
  assert.ok(symbols >= 50, `only ${symbols} code symbols checked`);
  assert.deepEqual(failures, [], `missing repository paths or symbols:\n${failures.join('\n')}`);
});

test('every command the documents give runs a real file, subcommand and flag, and none starts a live run', (t) => {
  const cliFlags = cliCommandFlags(read('v2/cli.ts'));
  for (const command of ['init', 'run', 'resume', 'status', 'inbox', 'decide', 'retest', 'export', 'score', 'report', 'prd-analysis', 'compare']) {
    assert.ok(cliFlags.has(command), `v2/cli.ts lacks the ${command} command`);
  }
  const failures: string[] = [];
  let checked = 0;
  for (const file of DAY16_DOCS) {
    for (const span of commandSpans(read(file))) {
      checked += 1;
      for (const problem of commandProblems(span, cliFlags)) failures.push(`${file}: ${problem}`);
    }
  }
  assert.deepEqual(failures, []);
  t.diagnostic(`${checked} commands checked`);
  assert.ok(checked >= 20, `only ${checked} commands checked`);

  const demo = read('docs/demo-script.md');
  const demoCommands = [...demo.matchAll(SHELL_BLOCK)].flatMap((m) => m[1].split(/\r?\n/).map((line) => squash(line).trim()).filter(Boolean));
  assert.ok(demoCommands.includes('./scripts/ci.sh'));
  // The stack tests build web/ with its own lockfile: a clean clone needs that install too.
  if (exists('web/package-lock.json')) {
    assert.ok(demoCommands.includes('npm ci --prefix web'), 'the clean-clone setup misses the web/ install');
    assert.match(read('.github/workflows/ci.yml'), /run:\s*npm ci --prefix web/, 'CI workflow misses the web/ install');
  }
  assert.ok(demoCommands.filter((line) => line.startsWith('node --test ')).length >= 6, 'the demo runs the proof suites');
  assert.doesNotMatch(demo, /qa-workspace/, 'the demo must not touch the frozen benchmark workspace');
  for (const match of demo.matchAll(/v2\/cli\.ts\s+([a-z][a-z-]*)/g)) assert.ok(cliFlags.has(match[1]), `unknown CLI command: ${match[1]}`);

  // CONNECTORS.md locked role matrix must stay in lockstep with v2/roles.yaml (all 9 roles and mcp_tools).
  const connectorsMatrix = tableRows(sectionBetween(read('v2/CONNECTORS.md'), '## Locked role matrix', '\nNo agent role'));
  const expectedMatrix = Object.entries(loadRolesManifest().roles).map(([id, role]) => [
    id,
    role.mcp_tools.length ? role.mcp_tools.map((tool) => `\`${tool}\``).join(', ') : 'none',
  ]);
  assert.deepEqual(connectorsMatrix, expectedMatrix, 'v2/CONNECTORS.md locked role matrix drifted from v2/roles.yaml');
});

test('the demo adds up to ten minutes and states what has not run live before any claim', () => {
  const demo = read('docs/demo-script.md');
  assert.deepEqual(timingProblems(demo), []);
  const firstTimed = demo.search(/^## .*\[0:00[–-]/m);
  const untimed = demo.indexOf('## Before the audience joins (not timed)');
  assert.ok(untimed >= 0 && untimed < firstTimed, 'setup and the full CI run happen before the timed demo');
  const heading = demo.slice(firstTimed, demo.indexOf('\n', firstTimed));
  const opening = sectionBetween(demo, heading, '\n## ').slice(heading.length);
  const notLive = /^- Not run live yet:([\s\S]*?)(?=^- |\n\n)/m.exec(opening)?.[1] ?? '';
  for (const limit of [/held-out run has executed/, /\[N of M\]/, /\[\$X\]/, /\[K%\]/, /kappa/, /per-shard/, /Linux/]) {
    assert.match(squash(notLive), limit, `the opening's "Not run live yet" item does not state ${limit}`);
  }
  assert.match(opening, /^- Not built:.*Phase 2/m, 'the opening does not say the Phase 2 adapters are not built');
  assert.deepEqual(fabricatedClaims(demo), []);
});

test('the Day 16 documents and tests pass the privacy rules', () => {
  const numbered = new RegExp('\\b' + 'ADR' + '-?[0-9]+\\b');
  const twoDigitDelta = new RegExp('\\b' + 'D' + '[0-9]{2}\\b');
  const homePath = new RegExp('/' + 'Users/[A-Za-z0-9._-]+');
  for (const file of [...PORTFOLIO_FILES, SELF]) {
    const text = read(file);
    assert.doesNotMatch(text, numbered, `${file}: numbered decision`);
    assert.doesNotMatch(text, twoDigitDelta, `${file}: two-digit delta`);
    assert.doesNotMatch(text, homePath, `${file}: home path`);
    assert.doesNotMatch(text, /sk-ant-[A-Za-z0-9]{8,}|xox[abprs]-[0-9A-Za-z-]{8,}|AKIA[0-9A-Z]{12,}|ghp_[A-Za-z0-9]{20,}/, `${file}: secret-like value`);
  }
  const result = spawnSync(path.join(ROOT, 'scripts', 'privacy-check.sh'), [], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /privacy-check: OK/);
});
