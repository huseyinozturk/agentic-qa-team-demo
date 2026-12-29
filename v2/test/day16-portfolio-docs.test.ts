import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadRolesManifest } from '../roles.ts';
import { loadBuiltinTokenMartProfile } from '../profile.ts';

// Day 16 portfolio documents: every check below reads the real code, manifest
// or document it guards, and every checker is also run against seeded defects
// so a check that can no longer fail is caught here.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SELF = 'v2/test/day16-portfolio-docs.test.ts';
const read = (relative: string): string => fs.readFileSync(path.join(ROOT, relative), 'utf8');
const exists = (relative: string): boolean => fs.existsSync(path.join(ROOT, relative));
const squash = (text: string): string => text.replace(/\s+/g, ' ');

const ADR_FILES = [
  'docs/adr/95pct-detection-loop-and-stimulus-gates.md',
  'docs/adr/faithfulness-schema-v3-multi-source-judge.md',
  'docs/adr/llm-judge-implementation.md',
  'docs/adr/pinned-context-vs-agent-skills.md',
  'docs/adr/repair-proposals-owner-approved.md',
  'docs/adr/sandbox-runtime-evaluation.md',
  'docs/adr/stage5-95pct-visibility-and-stage7-sharding.md',
  'docs/adr/stage5-packet-decomposition.md',
  'docs/adr/stage5-round2-spa-chained-setup-and-overlays.md',
  'docs/adr/startup-onboarding-roadmap.md',
  'docs/adr/tool-agnostic-qa-core-and-surface-adapters.md',
  'docs/adr/v1-productization-profile-skill-providers.md',
  'docs/adr/variance-preflight-diagnosis-2026-12.md',
  'docs/adr/visual-human-eye-testing.md',
].sort();

// The five Day 16 documents still in the repository (the case study and the demo
// script were retired once the December series ran); the two earlier decision
// records are only path- and privacy-checked.
const DAY16_DOCS = [
  'docs/adr/pinned-context-vs-agent-skills.md',
  'docs/adr/tool-agnostic-qa-core-and-surface-adapters.md',
  'docs/adr/repair-proposals-owner-approved.md',
  'docs/architecture-v2.md',
  'v2/BASELINE.md',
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

/** The five target-app prompt facts, read from the built-in target profile. */
const TARGET_FACTS: RegExp[] = [
  /active-sprint[\s\S]*ready-for-test[\s\S]*QA-failed[\s\S]*ready-to-release/,
  /first-party items[\s\S]*third-party/,
  /apiSignIn and apiCall from e2e\/web\/support\.ts/,
  /app-facts\/testids\.json[\s\S]*assert an element unique/,
  /withPaymentMode\("none"\)[\s\S]*withShippingMode\("none"\)[\s\S]*withSellersMode\("none"\)[\s\S]*\/admin\//,
];

const PROMPT_FACT_KEYS = [
  'tracker_statuses',
  'analyst_service_note',
  'api_helper_line',
  'web_locator_line',
  'spec_forbidden_line',
] as const;

function profileFactProblems(facts: Record<string, unknown> | undefined): string[] {
  if (!facts) return ['target profile has no harness.prompt_facts'];
  const problems: string[] = [];
  if (Object.keys(facts).length !== TARGET_FACTS.length) {
    problems.push(`target profile has ${Object.keys(facts).length} prompt facts, expected ${TARGET_FACTS.length}`);
  }
  PROMPT_FACT_KEYS.forEach((key, index) => {
    const value = facts[key];
    if (typeof value !== 'string' || value.length === 0 || value.trim() !== value || /[\r\n\0]/.test(value)) {
      problems.push(`prompt fact ${key} is not a non-empty single-line string`);
      return;
    }
    if (!TARGET_FACTS[index].test(value)) problems.push(`prompt fact ${key} no longer carries target fact ${index + 1}`);
  });
  return problems;
}

function promptHeader(source: string): string[] {
  const lines = source.split('\n');
  const header: string[] = [];
  for (const line of lines) {
    if (!line.startsWith('//')) break;
    header.push(line);
  }
  return header;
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

/** A cited commit: "commit `abc1234`" or "committed in `abc1234`", so an unrelated hex string is not taken for one. */
const COMMIT_CITATION = /\bcommit(?:ted in)?\s+`([0-9a-f]{7,40})`/g;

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

/** Names from outside this repository that a document quotes as code: `dontAsk`
 * is a Claude Code permission mode from the v1 Agent Skills trials. */
const EXTERNAL_NAMES = ['dontAsk'];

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
  parts.push(EXTERNAL_NAMES.join('\n'));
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

  // Table parsing: alignment separators are skipped, data rows are kept.
  const table = '| A | B |\n| ---: | :--- |\n|:-:|---|\n| 1 | x |\n| 2 | y |';
  assert.deepEqual(tableRows(table), [['1', 'x'], ['2', 'y']]);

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

  // Target-profile facts that moved out of the prompt lines.
  const facts = loadBuiltinTokenMartProfile().harness.prompt_facts as unknown as Record<string, unknown>;
  assert.deepEqual(profileFactProblems(facts), []);
  assert.ok(profileFactProblems({ ...facts, tracker_statuses: '' }).length > 0, 'empty tracker_statuses');
  assert.ok(profileFactProblems({ ...facts, analyst_service_note: 'first-party items\nsecond line' }).length > 0, 'multiline fact');
  assert.ok(profileFactProblems({ ...facts, web_locator_line: 'use page.getByTestId only' }).length > 0, 'wrong fact');
  assert.ok(profileFactProblems({ ...facts, api_helper_line: 'missing helper' }).length > 0, 'missing API helper');
  assert.ok(profileFactProblems(undefined).length > 0, 'missing prompt facts');
  const prompts = read('v2/prompts.ts');
  assert.ok(!prompts.includes('withPaymentMode("none")'), 'prompt source still hardcodes the forbidden-mode line');
  assert.ok(!prompts.includes('apiSignIn and apiCall from e2e/web/support.ts'), 'prompt source still hardcodes the API helper line');
  assert.ok(!prompts.includes('first-party items unless testing third-party feeds'), 'prompt source still hardcodes the service note');
  assert.ok(!prompts.includes('use page.getByTestId(...) ONLY with IDs from app-facts/testids.json'), 'prompt source still hardcodes the web locator line');

  // A baseline that drops or invents a role.
  const roles = Object.keys(loadRolesManifest().roles);
  const baseline = read('v2/BASELINE.md');
  assert.deepEqual(baselineRoleProblems(baseline, roles), []);
  assert.ok(baselineRoleProblems(baseline.replace('`triage-drafter`, `repair-proposer` and', '`triage-drafter` and'), roles).length > 0, 'a role dropped from the list');
  assert.ok(baselineRoleProblems(baseline.replace('The nine roles are', 'The eight roles are'), roles).length > 0, 'a wrong role count');
  assert.ok(baselineRoleProblems(baseline.replace('`auditor`.', '`auditor` and `deployer`.'), roles).length > 0, 'an invented role');
});

// ----------------------------------------------------------------- the real documents

test('all ten decision records exist with headings and no numbered names', () => {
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

test('the target-app facts come from the target profile and every decision record names it', () => {
  const prompts = read('v2/prompts.ts');
  const facts = loadBuiltinTokenMartProfile().harness.prompt_facts as unknown as Record<string, unknown>;
  assert.deepEqual(profileFactProblems(facts), []);
  for (const field of ['tracker_statuses', 'analyst_service_note', 'api_helper_line', 'web_locator_line', 'spec_forbidden_line']) {
    assert.ok(prompts.includes(`profilePromptFacts(profile).${field}`), `prompts.ts no longer reads profile fact ${field}`);
  }

  const adr = read('docs/adr/pinned-context-vs-agent-skills.md');
  for (const line of promptHeader(prompts).slice(1)) assert.ok(adr.includes(line), `the decision record does not quote: ${line}`);
  assert.match(adr, /open Phase 2 work, not solved/);

  const failures: string[] = [];
  for (const file of [
    'docs/adr/tool-agnostic-qa-core-and-surface-adapters.md',
    'docs/architecture-v2.md',
    'v2/BASELINE.md',
    'docs/adr/v1-productization-profile-skill-providers.md',
  ]) {
    const text = squash(read(file));
    if (!/v2\/profiles\/tokenmart\.yaml/.test(text)) failures.push(`${file}: does not name v2/profiles/tokenmart.yaml`);
    if (!/target profile/i.test(text)) failures.push(`${file}: does not name the target profile`);
    if (!/prompt_facts/.test(text)) failures.push(`${file}: does not name harness.prompt_facts`);
  }
  assert.deepEqual(failures, []);
});

test('the pinned-context decision cites its sources and claims no measured multiplier', () => {
  const adr = read('docs/adr/pinned-context-vs-agent-skills.md');
  const lessons = read('v2/LESSONS-LEARNED.md');
  const manifest = loadRolesManifest();

  for (const fact of ['2.1.330', '2026-11-25', '2026-11-26', 'dontAsk']) {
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
    ['v2/schemas.ts', schemaLines, 1295, /raw\.spec_file[^\n]*\^e2e\\\/web\\\/\[a-z0-9-\]\+\\\.spec\\\.ts\$/],
    ['v2/schemas.ts', schemaLines, 1322, /locator_after[^\n]*startsWithLocatorCall\(edit\.locator_after, locatorMethods\)/],
    ['v2/broker/tools.ts', toolLines, 83, /inputSchema[^\n]*pattern: '\^e2e\/web\//],
    ['v2/broker/tools.ts', toolLines, 99, /inputSchema[^\n]*route: \{ type: 'string', pattern: '\^\//],
  ];
  for (const [file, source, line, pattern] of cited) {
    assert.match(source[line - 1] ?? '', pattern, `${file} line ${line} no longer carries the pattern the decision record cites`);
    assert.match(squash(adr), new RegExp(`\\(line ${line}\\)`), `the decision record no longer cites ${file} line ${line}`);
  }
  for (const line of [1295, 1322]) assert.ok(line - 1 > repairStart && line - 1 < repairEnd, `v2/schemas.ts line ${line} is outside validateRepairProposalsOutput`);
  const toolName = (line: number): string | undefined => toolLines.slice(0, line).reverse().map((text) => /^\s*name: '([a-z_]+)'/.exec(text)?.[1]).find(Boolean);
  assert.equal(toolName(83), 'spec_lint');
  assert.equal(toolName(99), 'aria_snapshot');
  assert.match(squash(adr), /upstream core schemas[^.]*surface-free/i, 'the surface-free claim is limited to the upstream core schemas');
  assert.doesNotMatch(squash(adr), /core schemas (?:stay|stayed) clean because they never mention Playwright/i);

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

test('every line the threat model links to is the line that declares what the link names', () => {
  const links = [...read('v2/THREAT-MODEL.md').matchAll(/\[([^\]]+)\]\(([\w./-]+\.ts)#L(\d+)\)/g)].map(([, label, file, line]) => ({ label, file, line: Number(line) }));
  const problems = (list: typeof links): string[] => list.flatMap(({ label, file, line }) => {
    const text = read(`v2/${file}`).split('\n')[line - 1] ?? '';
    // A link in words names no symbol, so only the ones below are known to mean one.
    const name = /^`([A-Za-z_]\w*)`$/.exec(label)?.[1] ?? { 'in-job USD and token budget': 'remainingJobBudget', '`manifest budget caps, per-role api-capped usd_cap, and paused_budget`': 'resolveEffectiveBudget' }[label];
    const isDeclared = name === undefined || new RegExp(`(?:\\b(?:function|const|class|interface|type)\\s+${name}\\b|^\\s*(?:async\\s+)?${name}\\s*[:(<])`).test(text);
    return isDeclared && text.trim() !== '' ? [] : [`${label}: ${file}#L${line} is ${JSON.stringify(text.trim().slice(0, 80))}`];
  });
  assert.ok(links.length > 60, `${links.length} links`);
  assert.deepEqual(problems(links), []);
  assert.ok(links.some(({ label }) => label === 'in-job USD and token budget') && links.some(({ label }) => label.includes('usd_cap')), 'both budget links are still there');
  // The check itself: a link one line off is found.
  assert.equal(problems([{ ...links.find(({ label }) => label === '`writeNotReached`')!, line: 1 }]).length, 1);
});

test('the packet decision describes the recorder that the code builds', () => {
  const decision = squash(read('docs/adr/stage5-packet-decomposition.md'));
  assert.match(decision, /loopback-bound, strict Host check, pinned upstream target, response-size capped; for web bundles that hardcode a separate API origin, proxies direct spec API calls without proxying webUrl/);
  assert.doesNotMatch(decision, /auth-protected, target-allowlist enforced|browser response-event fallback/);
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
  assert.match(read('docs/architecture-v2.md'), new RegExp(`\\b${word}\\s+(?:narrow\\s+)?(?:model\\s+)?roles\\b`, 'i'), `docs/architecture-v2.md does not say ${word} roles`);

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
  for (const real of ['v2/schemas.ts', 'v2/schemas.ts:1028', 'v2/schemas.ts:10-20', 'v2/schemas.ts#L10-L20', './scripts/ci.sh', '../v2/BASELINE.md', 'adr/']) {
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
  assert.ok(checked >= 5, `only ${checked} commands checked`);

  // The stack tests build web/ with its own lockfile: CI needs that install too.
  if (exists('web/package-lock.json')) {
    assert.match(read('.github/workflows/ci.yml'), /run:\s*npm ci --prefix web/, 'CI workflow misses the web/ install');
  }

  // CONNECTORS.md locked role matrix must stay in lockstep with v2/roles.yaml (all 9 roles and mcp_tools).
  const connectorsMatrix = tableRows(sectionBetween(read('v2/CONNECTORS.md'), '## Locked role matrix', '\nNo agent role'));
  const expectedMatrix = Object.entries(loadRolesManifest().roles).map(([id, role]) => [
    id,
    role.mcp_tools.length ? role.mcp_tools.map((tool) => `\`${tool}\``).join(', ') : 'none',
  ]);
  assert.deepEqual(connectorsMatrix, expectedMatrix, 'v2/CONNECTORS.md locked role matrix drifted from v2/roles.yaml');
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
