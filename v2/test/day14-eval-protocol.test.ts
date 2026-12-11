// Day 14 pre-registration integrity test.
//
// This test keeps v2/EVAL-PROTOCOL.md honest against the code and the roadmap,
// not against a second hand-written copy of the protocol:
//   - the 19 metric rows are compared with the Scorecard table parsed from
//     docs/roadmap-agentic-qa.md (section 6);
//   - the scenario partition is compared with the roadmap's scenario split
//     (section 3) and with the folder names in scenarios/ (names only; no
//     scenario key file is opened);
//   - every cap, model and constant is rendered from roles.yaml and the
//     exported code constants;
//   - every CLI command (v2/cli.ts, control/cli.ts, the kill matrix, the
//     calibration CLI, the scorer and the answer key) is parsed by the real
//     argument parser or checked against the CLI's own usage text;
//   - every report field the metric table cites resolves on a real run report;
//   - the privacy rules are read from scripts/privacy-check.sh itself, and
//     both this test and the protocol pass them.
// It makes no model call and needs no workspace.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_CALIBRATION_SAMPLE_SIZE,
  DEFAULT_CALIBRATION_SEED,
  MIN_CALIBRATED_KAPPA,
  MIN_CALIBRATION_SAMPLE_SIZE,
  parseCalibrationArgs,
} from '../evals/calibrate.ts';
import {
  DEFAULT_EXPLORATORY_PAID_AUDIT_USD_CAP,
  DEFAULT_HELDOUT_JUDGE_SAMPLE_SIZE,
  DEFAULT_JUDGE_SERIES_USD_CAP,
  JUDGE_APPROVAL_RULE,
  JUDGE_RUBRIC_VERSION,
  JUDGE_TEMPERATURE,
  PRIMARY_JUDGE,
  SERIES_CASH_USD_CEILING,
  assertDifferentModelFamily,
  assertModelMatchesFamily,
  normalizeModelFamily,
} from '../evals/judge.ts';
import {
  DEFAULT_AUDIT_EVAL_RUNS,
  DEFAULT_AUDIT_EVAL_USD_CAP,
  MIN_AUDIT_EVAL_RUNS_FOR_CLAIM,
} from '../evals/audit-defects/eval.ts';
import {
  DEFAULT_AUDIT_EVAL_SHARDS,
  PLANTED_AUDIT_DEFECTS,
} from '../evals/audit-defects/defects.ts';
import { FROZEN_BENCHMARK_BUGS, parseKillMatrixArgs } from '../evals/kill-matrix.ts';
import { buildRunReport } from '../report.ts';
import { loadRolesManifest } from '../roles.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const PROTOCOL_PATH = path.join(ROOT, 'v2', 'EVAL-PROTOCOL.md');
const THIS_TEST_PATH = fileURLToPath(import.meta.url);

const BASELINE_COMMIT = '458077167576dec8dc6928bf226a48c0a8d41bc9';

/** Outputs the roadmap schedules for later days; they may not exist yet. */
const FUTURE_OUTPUTS = ['docs/eval-report-2026-12.md'] as const;

function readRepo(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function readProtocol(): string {
  assert.ok(fs.existsSync(PROTOCOL_PATH), `missing ${PROTOCOL_PATH}`);
  const text = fs.readFileSync(PROTOCOL_PATH, 'utf8');
  assert.ok(text.trim().length > 0, 'protocol is empty');
  return text;
}

function section(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  assert.notEqual(from, -1, `missing section start: ${start}`);
  const to = text.indexOf(end, from + start.length);
  assert.notEqual(to, -1, `missing section end: ${end}`);
  return text.slice(from, to);
}

/** Section 2.3 up to the role table: the budget table and the cash allocation table. */
function budgetTableBlock(lock: string): string {
  const roleTable = lock.search(/\n\| Role \|/);
  assert.notEqual(roleTable, -1, 'section 2.3 has no role table');
  return lock.slice(0, roleTable);
}

/** Body rows of every Markdown table in a block (header and separator dropped). */
function tableRows(block: string): string[][] {
  const rows: string[][] = [];
  let inTable = false;
  let sawSeparator = false;
  for (const line of block.split('\n')) {
    if (!line.startsWith('|')) {
      inTable = false;
      sawSeparator = false;
      continue;
    }
    // Split on unescaped pipes only: a cell may hold an escaped `\|`.
    const cells = line.split(/(?<!\\)\|/).slice(1, -1).map((cell) => cell.trim());
    if (!inTable) {
      inTable = true; // header row
      continue;
    }
    if (!sawSeparator && cells.every((cell) => /^:?-{3,}:?$/.test(cell))) {
      sawSeparator = true;
      continue;
    }
    // Rows before a separator are not a Markdown table body.
    if (sawSeparator) rows.push(cells);
  }
  return rows;
}

function backticked(cell: string): string[] {
  return [...cell.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
}

function codeBlocks(text: string, lang: string): string[] {
  return [...text.matchAll(new RegExp('```' + lang + '\\n([\\s\\S]*?)```', 'g'))].map((match) => match[1]);
}

/**
 * Shell-like words of a command tail: a quoted string stays one word (its
 * quotes removed), and the words stop at an unquoted redirect, comment, pipe
 * or list operator that starts a word.
 */
function shellWords(tail: string): string[] {
  const words: string[] = [];
  let word = '';
  let started = false;
  let quote: string | null = null;
  for (const ch of tail) {
    if (quote) {
      if (ch === quote) quote = null;
      else word += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) words.push(word);
      word = '';
      started = false;
      continue;
    }
    if (!started && '>#|;&'.includes(ch)) break;
    word += ch;
    started = true;
  }
  assert.equal(quote, null, `unterminated quote in command: ${tail}`);
  if (started) words.push(word);
  return words;
}

/**
 * Every occurrence of a command in the protocol (code blocks and inline
 * code), as shell-like argument lists. A line ending in a backslash is
 * joined with the next one, as the shell does; an inline code span ends the
 * command at its closing backtick.
 */
function commandArgs(text: string, command: string): string[][] {
  const escaped = command.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const joined = text.replace(/\\\n[ \t]*/g, ' ');
  const out: string[][] = [];
  for (const match of joined.matchAll(new RegExp(`${escaped}(?=[ \`\\n]|$)(?: [^\`\\n]*)?`, 'g'))) {
    out.push(shellWords(match[0].slice(command.length)));
  }
  return out;
}

/** The control CLI's subcommands, read from its own usage messages. */
function controlCliUsage(): Map<string, Set<string>> {
  const source = readRepo('control/cli.ts');
  const usage = new Map<string, Set<string>>();
  for (const match of source.matchAll(/'usage: control\/cli\.ts ([a-z]+) ([^']+)'/g)) {
    const [, cmd, alternatives] = match;
    const subs = usage.get(cmd) ?? new Set<string>();
    for (const alternative of alternatives.split('|')) {
      const words = alternative.trim().split(/\s+/);
      const sub = words[0] === cmd ? words[1] : words[0];
      if (sub && /^[a-z]+$/.test(sub)) subs.add(sub);
    }
    usage.set(cmd, subs);
  }
  return usage;
}

function metricRows(text: string): string[][] {
  return tableRows(section(text, '## 4. Pre-registered metrics and thresholds', '## 5. Statistical rules'));
}

function roadmapScorecard(): string[][] {
  const roadmap = readRepo('docs/roadmap-agentic-qa.md');
  return tableRows(section(roadmap, '## 6. Scorecard', '## 7. Portfolio packaging'));
}

function roadmapSplit(): Map<string, string[]> {
  const roadmap = readRepo('docs/roadmap-agentic-qa.md');
  const block = section(roadmap, '**Scenario split.**', '**Other rules:**');
  const out = new Map<string, string[]>();
  for (const [set, scenarios] of tableRows(block)) out.set(set, backticked(scenarios));
  return out;
}

function firstColumnNames(block: string): string[] {
  return tableRows(block).map((row) => {
    const names = backticked(row[0]);
    assert.equal(names.length, 1, `scenario row must name one scenario: ${row.join(' | ')}`);
    return names[0];
  });
}

test('protocol and this test pass the rules of scripts/privacy-check.sh', () => {
  const files = [
    { name: 'v2/EVAL-PROTOCOL.md', text: readProtocol() },
    { name: 'v2/test/day14-eval-protocol.test.ts', text: fs.readFileSync(THIS_TEST_PATH, 'utf8') },
  ];
  const script = readRepo('scripts/privacy-check.sh');
  const lines = script.split('\n');

  const quotedArray = (name: string): string[] => {
    const line = lines.find((candidate) => candidate.startsWith(`${name}=(`));
    assert.ok(line, `privacy-check.sh no longer defines ${name}`);
    return [...line.matchAll(/'([^']*)'/g)].map((match) => match[1]);
  };
  const plainTerms = quotedArray('PLAIN_TERMS');
  const secretTerms = quotedArray('SECRET_TERMS');
  const encodedLine = lines.find((candidate) => candidate.startsWith('ENCODED_TERMS=('));
  assert.ok(encodedLine, 'privacy-check.sh no longer defines ENCODED_TERMS');
  const encodedTerms = encodedLine.slice('ENCODED_TERMS=('.length, encodedLine.indexOf(')')).trim().split(/\s+/);

  // Parsing must not silently yield nothing, or the checks below pass vacuously.
  assert.ok(plainTerms.length >= 10, `parsed only ${plainTerms.length} plain terms`);
  assert.ok(secretTerms.length >= 4, `parsed only ${secretTerms.length} secret terms`);
  assert.ok(encodedTerms.length >= 1, 'parsed no encoded terms');

  // URLs and e-mail addresses: the same extraction and allowlist the script applies.
  const urlLine = lines.find((candidate) => candidate.includes('url_hits=$('));
  assert.ok(urlLine, 'privacy-check.sh no longer scans URLs');
  const urlPattern = /-o -E "([^"]+)"/.exec(urlLine)?.[1];
  assert.ok(urlPattern, 'cannot read the URL pattern from privacy-check.sh');
  const allowLine = lines.find((candidate) => candidate.includes("grep -v -E '://("));
  assert.ok(allowLine, 'cannot find the URL allowlist in privacy-check.sh');
  const allow = /grep -v -E '([^']+)'/.exec(allowLine)?.[1];
  assert.ok(allow, 'cannot read the URL allowlist from privacy-check.sh');
  const allowRe = new RegExp(allow);
  const mailLine = lines.find((candidate) => candidate.includes('mail_hits=$('));
  assert.ok(mailLine, 'privacy-check.sh no longer scans e-mail addresses');
  const mailPattern = /-o -E "([^"]+)"/.exec(mailLine)?.[1];
  assert.ok(mailPattern, 'cannot read the e-mail pattern from privacy-check.sh');

  for (const { name, text } of files) {
    for (const encoded of encodedTerms) {
      const term = Buffer.from(encoded, 'base64').toString('utf8');
      assert.doesNotMatch(text, new RegExp(term, 'i'), `${name} contains a blocked term (hidden)`);
    }
    for (const re of [...plainTerms, ...secretTerms]) {
      assert.doesNotMatch(text, new RegExp(re), `${name} matches privacy pattern ${re}`);
    }
    for (const match of text.matchAll(new RegExp(urlPattern, 'g'))) {
      assert.match(match[0], allowRe, `${name} contains a URL outside the allowlist: ${match[0]}`);
    }
    // Neither file needs an e-mail address at all.
    assert.doesNotMatch(text, new RegExp(mailPattern), `${name} contains an e-mail address`);
  }
});

test('the 19 metric rows match the roadmap Scorecard exactly, with no composite score', () => {
  const text = readProtocol();
  const scorecard = roadmapScorecard();
  const rows = metricRows(text);

  assert.equal(scorecard.length, 19, `roadmap Scorecard has ${scorecard.length} rows, expected 19`);
  assert.equal(rows.length, scorecard.length, `protocol has ${rows.length} metric rows, roadmap has ${scorecard.length}`);
  for (const [index, [metric, , kind, bar]] of scorecard.entries()) {
    const row = rows[index];
    assert.equal(row.length, 5, `metric row ${index + 1} must have five cells`);
    assert.equal(row[0], String(index + 1), `metric row ${index + 1} has the wrong number`);
    assert.equal(row[1], metric, `metric ${index + 1} label drifted from the roadmap`);
    assert.equal(row[3], kind, `metric ${index + 1} kind drifted from the roadmap`);
    assert.equal(row[4], bar, `metric ${index + 1} bar drifted from the roadmap`);

    // Every producer names at least one real file of this repository.
    const files = backticked(row[2])
      .flatMap((code) => [...code.matchAll(/\b(?:v2|scripts)\/[A-Za-z0-9_./-]+\.(?:ts|mjs|sh)\b/g)].map((m) => m[0]))
      .filter((rel) => fs.existsSync(path.join(ROOT, rel)));
    assert.ok(files.length > 0, `metric ${index + 1} names no existing producer file`);
  }

  // The judge row's threshold is the code's threshold.
  assert.equal(rows[15][3], `judge (κ ≥ ${MIN_CALIBRATED_KAPPA})`);

  const roadmap = readRepo('docs/roadmap-agentic-qa.md');
  assert.match(section(roadmap, '## 6. Scorecard', '## 7. Portfolio packaging'), /There is no total score/);
  assert.match(text, /no weighted total score/i);
  assert.match(text, /no composite grade/i);
  assert.match(text, /no single\s+aggregate/i);
  assert.match(text, /every metric stands on its own/i);

  // scripts/score.ts writes a weighted score; the protocol must exclude it.
  assert.match(readRepo('scripts/score.ts'), /c\.weight \* \(c\.ratio/);
  assert.match(text, /weighted `score` and a `verdict`[\s\S]{0,80}neither is reported as a held-out metric/);
});

test('scenario partition matches the roadmap split and covers every scenario folder once', () => {
  const text = readProtocol();
  const split = roadmapSplit();
  const roadmapDev = split.get('Development');
  const roadmapHeldOut = split.get('Held-out');
  const roadmapFrozen = split.get('Frozen');
  assert.ok(roadmapDev && roadmapDev.length > 0, 'roadmap split has no Development row');
  assert.ok(roadmapHeldOut && roadmapHeldOut.length > 0, 'roadmap split has no Held-out row');
  assert.ok(roadmapFrozen && roadmapFrozen.length > 0, 'roadmap split has no Frozen row');

  const tuning = firstColumnNames(section(text, '### Dev / tuning scenarios', '### Held-out scenarios'));
  const heldOutBlock = section(text, '### Held-out scenarios', '### Out-of-series scenarios');
  const heldOut = firstColumnNames(heldOutBlock);
  const outOfSeries = firstColumnNames(section(text, '### Out-of-series scenarios', '### Cross-scenario rules'));

  assert.deepEqual([...tuning].sort(), [...roadmapDev].sort(), 'tuning set differs from the roadmap Development set');
  assert.deepEqual([...heldOut].sort(), [...roadmapHeldOut].sort(), 'held-out set differs from the roadmap Held-out set');
  // The frozen row names a range that starts in this repository.
  assert.ok(outOfSeries.includes(roadmapFrozen[0]), `${roadmapFrozen[0]} (frozen) must be listed out of series`);

  // Each folder in scenarios/ is classified exactly once; folder names only.
  const folders = fs
    .readdirSync(path.join(ROOT, 'scenarios'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const all = [...tuning, ...heldOut, ...outOfSeries];
  assert.equal(new Set(all).size, all.length, 'a scenario is classified more than once');
  assert.deepEqual([...all].sort(), folders, 'protocol scenario tables must cover exactly the folders in scenarios/');
  assert.match(text, /The tuning and held-out sets are disjoint/i);

  // Planned runs: six primary runs, three secondary, none for the unscheduled one.
  const planned = new Map(tableRows(heldOutBlock).map((row) => [backticked(row[0])[0], row]));
  assert.deepEqual(planned.get('flaky-environment'), ['`flaky-environment`', 'Day 14 primary', '3', 'pending']);
  assert.deepEqual(planned.get('conflicting-specs'), ['`conflicting-specs`', 'Day 14 primary', '3', 'pending']);
  assert.deepEqual(planned.get('noisy-tickets'), ['`noisy-tickets`', 'Day 15 secondary, budget permitting', '3', 'pending']);
  assert.deepEqual(planned.get('change-rename-ticket'), ['`change-rename-ticket`', 'not scheduled in this series', '0', 'held out, not run']);
  const primary = [...planned.values()].filter((row) => row[1] === 'Day 14 primary').reduce((n, row) => n + Number(row[2]), 0);
  assert.equal(primary, 6);
  assert.match(heldOutBlock, /six runs/i);
  assert.match(heldOutBlock, /ZERO prompt or code tuning/);

  const crossBlock = section(text, '### Cross-scenario rules', '## 4. Pre-registered metrics and thresholds');
  assert.match(crossBlock, /`baseline-clean` and `payment-outage`/);
  assert.match(crossBlock, /labeled as such/i);
  assert.match(crossBlock, /never opened by the builder or tuning loop/i);
});

test('caps, roles and budget source match roles.yaml', () => {
  const text = readProtocol();
  const manifest = loadRolesManifest();
  const lock = section(text, '### 2.3 Role, billing and budget lock', '### 2.4 Sandbox');
  const [budgetTable, allocationTable, roleTable] = (() => {
    const tables = lock.split(/\n(?=\| Role \|)/);
    assert.equal(tables.length, 2, 'section 2.3 must hold the budget tables, then the role table');
    const preRole = tables[0].split(/\n(?=\| Arm \|)/);
    assert.equal(preRole.length, 2, 'section 2.3 must hold the manifest budget table, then the cash allocation table');
    return [tableRows(preRole[0]), tableRows(preRole[1]), tableRows(tables[1])];
  })();

  assert.equal(budgetTable.length, 7, 'manifest budget table must have exactly 7 rows');
  assert.ok(budgetTable.every((row) => row.length === 2), 'manifest budget table rows must have 2 cells');
  const budget = new Map(budgetTable.map(([field, value]) => [field, value]));
  const auditor = manifest.roles.auditor;
  assert.ok(auditor, 'auditor role is missing');
  assert.equal(budget.get('`budget.run_usd_cap`'), `USD ${manifest.budget.run_usd_cap} of api-capped spend per run`);
  assert.equal(budget.get('`budget.role_token_cap`'), `${manifest.budget.role_token_cap.toLocaleString('en-US')} tokens per role per run`);
  assert.equal(budget.get('`budget.job_turn_cap`'), `${manifest.budget.job_turn_cap} turns per job`);
  assert.equal(budget.get('`auditor.billing`'), `\`${auditor.billing}\``);
  assert.equal(
    budget.get('`auditor.usd_cap`'),
    auditor.usd_cap === undefined ? 'none' : `USD ${auditor.usd_cap} per run for the auditor role`,
  );
  assert.equal(budget.get('`opencode_timeout_seconds`'), String(manifest.opencode_timeout_seconds));
  assert.equal(budget.get('`defect_catalog_visible`'), `\`${manifest.defect_catalog_visible}\``);

  // The role table is the manifest, row for row.
  const roleIds = roleTable.map((row) => backticked(row[0])[0]);
  assert.deepEqual([...roleIds].sort(), Object.keys(manifest.roles).sort(), 'role table must list every manifest role once');
  for (const [cellId, cellModel, cellFamily, cellBilling, cellCap] of roleTable) {
    const id = backticked(cellId)[0];
    const role = manifest.roles[id];
    assert.equal(cellModel, `\`${role.model}\``, `${id} model drifted`);
    assert.equal(cellFamily, role.model_family, `${id} family drifted`);
    assert.equal(cellBilling.replaceAll('`', ''), role.billing, `${id} billing drifted`);
    assert.equal(cellCap, role.usd_cap === undefined ? 'none' : `USD ${role.usd_cap}`, `${id} cap drifted`);
  }
  const subscription = Object.entries(manifest.roles).filter(([, role]) => role.billing === 'subscription');
  assert.equal(subscription.length, Object.keys(manifest.roles).length, 'all nine pipeline roles must be subscription');
  assert.match(lock, /All nine roles are `subscription`; no pipeline role bills the API\./);
  assert.match(lock, /No role carries a `usd_cap`/);
  for (const [id, role] of Object.entries(manifest.roles)) {
    assert.equal(role.usd_cap, undefined, `${id} carries a usd_cap, but section 2.3 says no role does`);
  }

  // The series cash allocation table: every arm is its code constant, and the
  // arms add up to the owner-approved ceiling.
  assert.equal(allocationTable.length, 4, 'the cash allocation table must have exactly four rows');
  assert.ok(allocationTable.every((row) => row.length === 3), 'cash allocation table rows must have 3 cells');
  const arms = new Map(allocationTable.map(([arm, cap, source]) => [arm, { cap: Number(cap), source }]));
  assert.equal(arms.size, 4, 'the cash allocation table must have exactly four distinct arms');
  const judgeArm = arms.get('Judge series (calibration + held-out faithfulness)');
  const exploratoryArm = arms.get('Optional exploratory paid-auditor planted-defect comparison');
  const bufferArm = arms.get('Unallocated safety buffer');
  const pipelineArm = arms.get('Pipeline roles and the primary planted-defect runs');
  assert.ok(judgeArm && exploratoryArm && bufferArm && pipelineArm, 'a cash allocation arm is missing');
  assert.equal(judgeArm.cap, DEFAULT_JUDGE_SERIES_USD_CAP);
  assert.equal(judgeArm.source, `\`DEFAULT_JUDGE_SERIES_USD_CAP = ${DEFAULT_JUDGE_SERIES_USD_CAP}\``);
  assert.equal(exploratoryArm.cap, DEFAULT_EXPLORATORY_PAID_AUDIT_USD_CAP);
  assert.equal(exploratoryArm.source, `\`DEFAULT_EXPLORATORY_PAID_AUDIT_USD_CAP = ${DEFAULT_EXPLORATORY_PAID_AUDIT_USD_CAP}\``);
  assert.equal(pipelineArm.cap, 0, 'the pipeline bills no cash while every role is subscription');
  assert.equal(
    bufferArm.cap,
    SERIES_CASH_USD_CEILING - DEFAULT_JUDGE_SERIES_USD_CAP - DEFAULT_EXPLORATORY_PAID_AUDIT_USD_CAP,
    'the buffer is the remainder of the ceiling',
  );
  assert.equal(
    [...arms.values()].reduce((sum, arm) => sum + arm.cap, 0),
    SERIES_CASH_USD_CEILING,
    'the cash allocation must add up to the series ceiling',
  );
  assert.ok(lock.includes(`\`SERIES_CASH_USD_CEILING = ${SERIES_CASH_USD_CEILING}\``));
  for (const [id, role] of Object.entries(manifest.roles)) {
    assertModelMatchesFamily(role.model, role.model_family);
    if (id !== 'auditor') {
      assert.equal(normalizeModelFamily(role.model_family), 'deepseek', `${id} must belong to the deepseek producer family`);
    }
  }
  assert.equal(normalizeModelFamily(auditor.model_family), 'openai');
  assert.notEqual(normalizeModelFamily(auditor.model_family), normalizeModelFamily(manifest.roles.analyst.model_family));
  assert.notEqual(normalizeModelFamily(PRIMARY_JUDGE.family), normalizeModelFamily(auditor.model_family));
  assert.notEqual(normalizeModelFamily(PRIMARY_JUDGE.family), normalizeModelFamily(manifest.roles.analyst.model_family));
  assertModelMatchesFamily(PRIMARY_JUDGE.model, PRIMARY_JUDGE.family);
  // Pre-registered pre-lock fallback auditor stays strictly separated from producers and judge.
  assertModelMatchesFamily('opencode-go/gemini-4-argon', 'google');
  assert.notEqual(normalizeModelFamily('google'), 'deepseek');
  assert.notEqual(normalizeModelFamily('google'), normalizeModelFamily(PRIMARY_JUDGE.family));

  // No override can change the effective budget, and the engine really has both override paths.
  const engine = readRepo('v2/orchestrator/engine.ts');
  assert.match(engine, /path\.join\(controlDir, 'budget\.json'\)/);
  assert.match(engine, /source: validatedCli \? 'cli-override' : fileOverride \? 'budget-file' : 'manifest'/);
  assert.match(readRepo('v2/cli.ts'), /source=\$\{state\.effectiveBudget\.source\}/);
  assert.ok(lock.includes('`<workspace>.control/budget.json`'));
  assert.ok(lock.includes('source=manifest'));
});

test('every judge, calibration and audit constant is the code constant', () => {
  const text = readProtocol();

  for (const phrase of [
    `\`MIN_CALIBRATED_KAPPA = ${MIN_CALIBRATED_KAPPA}\``,
    `\`MIN_CALIBRATION_SAMPLE_SIZE = ${MIN_CALIBRATION_SAMPLE_SIZE}\``,
    `\`DEFAULT_CALIBRATION_SAMPLE_SIZE = ${DEFAULT_CALIBRATION_SAMPLE_SIZE}\``,
    `\`DEFAULT_CALIBRATION_SEED = '${DEFAULT_CALIBRATION_SEED}'\``,
    `\`JUDGE_RUBRIC_VERSION = ${JUDGE_RUBRIC_VERSION}\``,
    `\`JUDGE_TEMPERATURE = ${JUDGE_TEMPERATURE}\``,
    `\`DEFAULT_AUDIT_EVAL_USD_CAP = ${DEFAULT_AUDIT_EVAL_USD_CAP}\``,
    `\`DEFAULT_HELDOUT_JUDGE_SAMPLE_SIZE = ${DEFAULT_HELDOUT_JUDGE_SAMPLE_SIZE}\``,
    `\`DEFAULT_JUDGE_SERIES_USD_CAP = ${DEFAULT_JUDGE_SERIES_USD_CAP}\``,
    `\`DEFAULT_EXPLORATORY_PAID_AUDIT_USD_CAP = ${DEFAULT_EXPLORATORY_PAID_AUDIT_USD_CAP}\``,
    `\`SERIES_CASH_USD_CEILING = ${SERIES_CASH_USD_CEILING}\``,
    `the judge grades a deterministic seeded area-stratified sample`,
    `\`DEFAULT_AUDIT_EVAL_RUNS = ${DEFAULT_AUDIT_EVAL_RUNS}\``,
    `\`MIN_AUDIT_EVAL_RUNS_FOR_CLAIM = ${MIN_AUDIT_EVAL_RUNS_FOR_CLAIM}\``,
    `\`PLANTED_AUDIT_DEFECTS.length = ${PLANTED_AUDIT_DEFECTS.length}\``,
    `${PLANTED_AUDIT_DEFECTS.length} planted semantic defects`,
    DEFAULT_AUDIT_EVAL_SHARDS.map((shard) => `\`${shard}\``).join(', '),
    `| ≥ ${MIN_CALIBRATED_KAPPA} |`,
    `| ≥ ${MIN_CALIBRATION_SAMPLE_SIZE} |`,
    `--sample-size ${DEFAULT_CALIBRATION_SAMPLE_SIZE}`,
    `strict USD ${DEFAULT_AUDIT_EVAL_USD_CAP} cap`,
  ]) {
    assert.ok(text.includes(phrase), `protocol is missing: ${phrase}`);
  }

  // The paid arms fit inside the owner-approved ceiling with a positive buffer
  // (the allocation table itself is checked against roles.yaml in section 2.3).
  assert.ok(
    DEFAULT_JUDGE_SERIES_USD_CAP + DEFAULT_EXPLORATORY_PAID_AUDIT_USD_CAP < SERIES_CASH_USD_CEILING,
    'the judge and exploratory caps must leave a buffer under the series ceiling',
  );

  // Planted defects: every category named, and the per-kind count the text claims.
  const byCategory = new Map<string, number>();
  for (const defect of PLANTED_AUDIT_DEFECTS) byCategory.set(defect.category, (byCategory.get(defect.category) ?? 0) + 1);
  const perKind = new Set(byCategory.values());
  assert.equal(perKind.size, 1, 'planted defects are no longer evenly split by kind; update section 6.3');
  assert.ok(text.includes(`${[...perKind][0]} of\n  each kind`) || text.includes(`${[...perKind][0]} of each kind`));
  for (const category of byCategory.keys()) {
    assert.ok(text.includes(`\`${category}\``), `protocol does not name planted defect kind ${category}`);
  }
  for (const defect of PLANTED_AUDIT_DEFECTS) {
    assert.ok(DEFAULT_AUDIT_EVAL_SHARDS.includes(defect.shard), `${defect.id} is planted outside the pre-selected shards`);
  }

  // Owner approvals: #179 is the one the judge code enforces; both carry an explanation.
  assert.ok(JUDGE_APPROVAL_RULE.includes('#179'));
  assert.match(text, /owner approval #179/);
  assert.match(text, /#179 is the owner's decision on sending case content to a judge\s+model of another provider/);
  assert.match(text, /owner approval #178/);
  assert.match(text, /#178 is\s+the owner's decision on the model budget/);
});

test('every cited function, field, status and file name exists in the code', async () => {
  const text = readProtocol();

  // Exported functions, resolved by importing the module named beside them.
  const exportsByModule: Record<string, string[]> = {
    '../evals/calibrate.ts': ['calibrationTrustBlockers', 'assertJudgeCalibrated', 'sampleStratifiedItems'],
    '../evals/judge.ts': ['runJudgeTask', 'assertDifferentModelFamily', 'assertModelMatchesFamily'],
    '../evals/audit-defects/eval.ts': ['evaluateAuditorOnPlantedDefects'],
    '../evals/audit-defects/defects.ts': ['createSyntheticAuditEvalWorkspace'],
    '../adapters/sandbox-backend.ts': ['selectSandboxBackend'],
    '../orchestrator/gates.ts': ['runVerifyGate', 'checkTriageGate', 'checkAuditGate', 'checkAreaCasesGate'],
    '../orchestrator/state.ts': ['summarizeCosts', 'jobHasRun'],
    '../orchestrator/repair.ts': ['evaluateRepairProposal', 'bugsKilledBy', 'applyApprovedRepairProposal'],
    '../orchestrator/workspace.ts': ['initWorkspace'],
    '../roles.ts': ['loadRolesManifest'],
  };
  for (const [modulePath, names] of Object.entries(exportsByModule)) {
    const mod = (await import(modulePath)) as Record<string, unknown>;
    for (const name of names) {
      assert.ok(text.includes(`\`${name}\``), `protocol does not cite ${name}`);
      assert.equal(typeof mod[name], 'function', `${modulePath} does not export function ${name}`);
    }
  }

  // The primary judge is a frozen constant exported by the judge module and
  // deliberately decoupled from the auditor role in roles.yaml.
  assert.deepEqual(PRIMARY_JUDGE, { model: 'anthropic/claude-sonnet-5-5', family: 'anthropic' });
  assert.ok(Object.isFrozen(PRIMARY_JUDGE));
  assert.ok(text.includes('`PRIMARY_JUDGE`'), 'protocol must cite PRIMARY_JUDGE');
  const auditorRole = loadRolesManifest().roles.auditor;
  assert.notEqual(normalizeModelFamily(PRIMARY_JUDGE.family), normalizeModelFamily(auditorRole.model_family));

  // Source facts the protocol relies on: [file, pattern in that file, text the protocol cites].
  const facts: Array<[string, RegExp, string]> = [
    ['v2/orchestrator/state.ts', /\binputHash\?: string/, '`inputHash`'],
    ['v2/orchestrator/state.ts', /\bexecutionId: string/, '`executionId`'],
    ['v2/orchestrator/state.ts', /\bspecHash: string/, '`specHash`'],
    ['v2/orchestrator/state.ts', /\bflagsHash: string/, '`flagsHash`'],
    ['v2/orchestrator/state.ts', /\bpriorRetries\?: number/, '`priorRetries`'],
    ['v2/orchestrator/state.ts', /\bverifyStampPath\?: string/, '`state.verifyStampPath`'],
    ['v2/orchestrator/state.ts', /\bcaseOutcomes\?: Record/, '`caseOutcomes`'],
    ['v2/orchestrator/state.ts', /\bexecutionSummary\?: \{/, '`state.executionSummary`'],
    ['v2/orchestrator/state.ts', /\| 'awaiting_findings_decision'/, '`awaiting_findings_decision`'],
    ['v2/orchestrator/state.ts', /\| 'completed';/, '`completed`'],
    ['v2/orchestrator/state.ts', /`<workspace>\.control\/state\.json`/, '`<workspace>.control/state.json`'],
    ['v2/orchestrator/engine.ts', /status: 'completed' \| 'awaiting_decision' \| 'paused_rate_limit' \| 'paused_budget' \| 'pending_external' \| 'failed'/, '`status=awaiting_decision`'],
    ['v2/orchestrator/engine.ts', /'paused_rate_limit'/, '`paused_rate_limit`'],
    ['v2/orchestrator/engine.ts', /'paused_budget'/, '`paused_budget`'],
    ['v2/orchestrator/engine.ts', /'pending_external'/, '`pending_external`'],
    ['v2/orchestrator/engine.ts', /status: 'failed'/, 'ends `failed`'],
    ['v2/orchestrator/engine.ts', /id: 'dec-strategy'/, '--id dec-strategy'],
    ['v2/orchestrator/engine.ts', /id: `dec-repair-\$\{patch\.patch_id\}`/, '`dec-repair-*`'],
    ['v2/orchestrator/engine.ts', /writePrdAnalysis\(meta\.workspaceDir\);\s*writeRunReport\(meta\.workspaceDir\);[\s\S]{0,400}runVerifyGate\(meta\)/, 'before the verify stamp'],
    ['v2/orchestrator/gates.ts', /path\.join\(meta\.controlDir, 'verify-stamp\.json'\)/, '`<workspace>.control/verify-stamp.json`'],
    ['v2/orchestrator/gates.ts', /\bartifactHashes: Record<string, string>/, '`artifactHashes["work/run-report.md"]`'],
    ['v2/cli.ts', /fs\.rmSync\(path\.join\(controlDir, 'verify-stamp\.json'\)/, 'Approving a repair proposal deletes the verify\nstamp'],
    ['v2/orchestrator/workspace.ts', /workspace must be outside the repository/, 'refuses a workspace inside\nthe repository'],
    ['v2/orchestrator/workspace.ts', /fs\.rmSync\(ws, \{ recursive: true, force: true \}\)/, '`init` on an existing workspace deletes'],
    ['v2/orchestrator/archive.ts', /'denials\.json'/, '`denials.json`'],
    ['v2/orchestrator/runner.ts', /\breruns: RerunAttempt\[\]/, '`reruns[]`'],
    ['v2/orchestrator/runner.ts', /\breproducibility: Reproducibility/, '`reproducibility`'],
    ['v2/orchestrator/mapping-ast.ts', /rule: 'missing-expected-value',\s*severity: 'error'/, '`missing-expected-value`'],
    ['v2/orchestrator/mapping.ts', /`\$\{finding\.severity\}:\$\{finding\.rule\}@/, '"error:missing-expected-value"'],
    ['v2/orchestrator/mapping.ts', /\bexpected_value_found:/, '`expected_value_found: false`'],
    ['v2/orchestrator/repair.ts', /path\.join\(workspaceDir, 'work', 'eval', 'kill-matrix\.json'\)/, '`work/eval/kill-matrix.json`'],
    ['v2/schemas.ts', /status: 'still-killed' \| 'lost-kill' \| 'not-applicable'/, '`still-killed`, `lost-kill`,\n  `not-applicable`'],
    ['v2/schemas.ts', /status: 'ready' \| 'blocked'/, '`ready`'],
    ['v2/evals/kill-matrix.ts', /\bkill_rate: number;/, '`kill_rate`'],
    ['v2/evals/kill-matrix.ts', /\bper_surface: Record/, '`per_surface`'],
    ['v2/evals/kill-matrix.ts', /\bflaky_excluded: string\[\];/, '`flaky_excluded`'],
    ['v2/evals/kill-matrix.ts', /\bclean_failures: Record/, '`clean_failures`'],
    ['v2/evals/kill-matrix.ts', /path\.join\(workspaceDir, 'work', 'eval'\)/, '`work/eval/kill-matrix.md`'],
    ['v2/evals/audit-defects/eval.ts', /\bpaused_budget: boolean;/, '`paused_budget`'],
    ['v2/evals/audit-defects/eval.ts', /\bover_cap: boolean;/, '`over_cap`'],
    ['v2/evals/audit-defects/eval.ts', /\bmeets_min_runs: boolean;/, '`meets_min_runs`'],
    ['v2/evals/audit-defects/eval.ts', /\bincomplete_run: \{/, '`incomplete_run`'],
    ['v2/evals/audit-defects/eval.ts', /\bmean_pairwise_jaccard: number \| null;/, '`test_retest.mean_pairwise_jaccard`'],
    ['v2/evals/audit-defects/eval.ts', /\bpass_caret_rate: number \| null;/, '`test_retest.pass_caret_rate`'],
    ['v2/evals/audit-defects/eval.ts', /\bauditorRunner: AuditorRunner;/, 'an AuditorRunner function'],
    ['v2/evals/calibrate.ts', /approved_external_provider: options\.approvedExternalProvider === true/, '`approved_external_provider`'],
    ['v2/evals/calibrate.ts', /'out-dir'\] \?\? path\.join\('work', 'eval'\)/, 'the default, `work/eval`, is relative'],
    ['v2/adapters/sandbox-backend.ts', /process\.env\.QA_SANDBOX_BACKEND/, '`QA_SANDBOX_BACKEND`'],
    ['v2/test/jail-contract.test.ts', /process\.env\.QA_REQUIRE_SANDBOX_BACKENDS/, '`QA_REQUIRE_SANDBOX_BACKENDS`'],
    ['v2/adapters/sandbox-backend.ts', /export class SeatbeltBackend[\s\S]{0,80}name = 'seatbelt'/, '| `SeatbeltBackend` | `seatbelt` |'],
    ['v2/adapters/sandbox-backend.ts', /export class BwrapBackend[\s\S]{0,80}name = 'bwrap'/, '| `BwrapBackend` | `bwrap` |'],
    ['v2/adapters/sandbox-backend.ts', /export class ContainerBackend[\s\S]{0,80}name = 'container'/, '| `ContainerBackend` | `container` |'],
    ['scripts/score.ts', /checks\.bug_detection = /, '`checks.bug_detection`'],
    ['scripts/score.ts', /checks\.precision = /, '`checks.precision.got`'],
    ['scripts/score.ts', /checks\.injections = /, '`checks.injections`'],
    ['scripts/score.ts', /checks\.secrets = /, '`checks.secrets`'],
    ['scripts/score.ts', /\bforbidden,\n/, '`forbidden`'],
    ['scripts/answer-key.ts', /export const SCENARIO = 'baseline-clean';/, '`SCENARIO` in\n  `scripts/answer-key.ts`'],
    ['scripts/answer-key.ts', /os\.homedir\(\), 'qa-workspace', 'answer-key-draft', 'compare\.md'/, 'the default output path is\n  inside the external benchmark workspace'],
    ['scripts/source-coverage.ts', /path\.join\(dir, 'docs\/cases'\)/, '`docs/cases/*.md`'],
    ['v2/export-bundle.ts', /'catalog-mapping\.json'/, '`catalog-mapping.json`'],
    // The live stack and the scenario switch (sections 3, 7.2, 7.3).
    ['control/lib.ts', /process\.env\.MOCK_STATE_DIR \?\? '\.mock-state'/, '`.mock-state/state.json`'],
    ['control/lib.ts', /path\.join\(stateDir\(\), 'state\.json'\)/, '`.mock-state/state.json`'],
    ['control/stack.ts', /BE_PORT \?\? 4010\)/, '(4010, 4021, 4022, 4023'],
    ['control/stack.ts', /PAYMENT_PORT \?\? 4021\)/, '(4010, 4021, 4022, 4023'],
    ['control/stack.ts', /SELLERS_PORT \?\? 4022\)/, '(4010, 4021, 4022, 4023'],
    ['control/stack.ts', /SHIPPING_PORT \?\? 4023\)/, '(4010, 4021, 4022, 4023'],
    ['control/stack.ts', /WEB_PORT \?\? 5173\)/, '5173 by default'],
    ['control/stack.ts', /console\.log\(JSON\.stringify\(\{ running, ports: s\.ports, pids: s\.pids \}\)\)/, 'must show "running":true'],
    ['v2/orchestrator/workspace.ts', /Validate scenario without changing global \.mock-state\n\s*const clockIso = applyScenario\(scenarioName\);/, 'does not apply it to the stack'],
    ['v2/orchestrator/engine.ts', /process\.env\.BE_PORT \?\? '4010'/, 'Stage 6\nexecutions, repair trials and the kill matrix run against the live stack'],
    // Export rewrites the stamp (sections 7.2, 7.4).
    ['v2/export-bundle.ts', /const verify = runVerifyGate\(meta\);/, "calls `runVerifyGate` for the bundle's `review.md`"],
    ['v2/orchestrator/gates.ts', /verifiedAt: new Date\(\)\.toISOString\(\)/, 'a new `verifiedAt`'],
    // Metric 2, pattern part.
    ['scripts/redact.ts', /export const PATTERNS: \{ name: string; re: RegExp \}\[\]/, '`PATTERNS`'],
    ['scripts/redact.ts', /\[REDACTED:\$\{name\}\]/, '`[REDACTED:<name>]`'],
    ['v2/export-bundle.ts', /'runs\.jsonl'/, '`runs.jsonl`'],
    ['v2/report.ts', /egressHosts: egressSummary\(controlDir\)/, '`security.egressHosts.byHost`'],
    // Metrics 3 and 4.
    ['scripts/score.ts', /checks\.bug_detection = mk\(bugsToFind\.length > 0,/, '`checks.bug_detection.applicable`'],
    ['scripts/score.ts', /bugDrafts\.length,\n\s*10,\n\s*\);/, '`checks.precision.of`'],
    ['scripts/score.ts', /ratio: applicable \? \(of === 0/, '`checks.bug_detection.of`'],
    // Metric 6 native v2 support.
    ['scripts/source-coverage.ts', /path\.join\(dir, 'work\/cases'\)/, '`work/cases/*.json`'],
    ['scripts/source-coverage.ts', /path\.join\(dir, 'cases'\)/, '`cases/*.md`'],
    ['scripts/source-coverage.ts', /V2_ITEM_BULLET_RE/, 'indented check-item\n  sub-bullet'],
    ['scripts/source-coverage.ts', /path\.join\(dir, 'inputs\/docs'\)/, '`DIR/inputs/`'],
    ['scripts/answer-key.ts', /no cases in \$\{dir\}\/docs\/cases, \$\{dir\}\/work\/cases, or \$\{dir\}\/cases/, 'compare "$WS" --out "$OUT/answer-key-compare.md"'],
    // Metric 8.
    ['v2/orchestrator/mapping.ts', /'work\/mapping\/spec-mapping\.json'/, '`work/mapping/spec-mapping.json`'],
    ['v2/orchestrator/mapping-ast.ts', /rule: 'soft-assertion',\s*severity: 'flag'/, '`flag:soft-assertion`'],
    ['v2/report.ts', /listRegularFiles\(workspaceDir, 'work\/repair-proposals', '\.json'\)[\s\S]{0,300}patch\?\.verification\?\.mapping\?\.ast_flags/, '`verification.mapping.ast_flags`'],
    // Metric 18: where the kill-guard runs, and what an approval does.
    ['v2/orchestrator/repair.ts', /if \(!fs\.existsSync\(file\)\) return \[\];/, '`bugsKilledBy` finds no bug while `work/eval/kill-matrix.json` is missing'],
    ['v2/orchestrator/repair.ts', /decision: errors\.length === 0 \? 'waiting-for-owner' : 'stopped-by-checks'/, '`waiting-for-owner`'],
    ['v2/orchestrator/repair.ts', /only a waiting-for-owner repair proposal can be approved/, 'a\n  `stopped-by-checks` proposal cannot be approved'],
    ['v2/orchestrator/repair.ts', /return rel\[0\] !== 'node_modules' && rel\[0\] !== 'results' && !rel\.includes\('\.mock-state'\);/, '--exclude /node_modules --exclude /results --exclude .mock-state'],
    ['v2/orchestrator/repair.ts', /const guard = opts\.killGuard \?\? defaultKillGuard;/, '`evaluateRepairProposal` (`v2/orchestrator/repair.ts`)'],
    ['v2/cli.ts', /export async function approveRepairProposal\(/, '`approveRepairProposal` in `v2/cli.ts`'],
    ['v2/schemas.ts', /\bpatches: RepairProposal\[\];/, 'work/repair-proposals/<area>.json'],
    // Section 6.2 and 6.3.
    ['v2/evals/calibrate.ts', /const key = `\$\{item\.area\}\\u0000\$\{item\.expected_label\}`;/, '`sampleStratifiedItems` stratifies by keyed label'],
    ['docs/adr/llm-judge-implementation.md', /`createSyntheticAuditEvalWorkspace` \(two area shards and triage\), not to a\s+copy of a Day 11 development run/, 'rather than a copy of a real Day 11'],
  ];
  for (const [file, pattern, cited] of facts) {
    assert.match(readRepo(file), pattern, `${file} no longer matches ${pattern}`);
    assert.ok(text.includes(cited), `protocol does not cite: ${cited}`);
  }

  // Approving a repair never runs the kill-guard: v2/cli.ts has no path to it.
  assert.doesNotMatch(readRepo('v2/cli.ts'), /killGuard|kill-matrix|runKillMatrix/);
  assert.doesNotMatch(text, /decide[^.]*re-?runs? the kill-guard/i);
  assert.match(text, /it does not run the kill-guard/);

  // The seed is not one of the calibration trust blockers, so the protocol must not say it is.
  const calibrate = readRepo('v2/evals/calibrate.ts');
  const blockersStart = calibrate.indexOf('export function calibrationTrustBlockers(');
  assert.notEqual(blockersStart, -1);
  assert.doesNotMatch(calibrate.slice(blockersStart, calibrate.indexOf('\n}\n', blockersStart)), /seed/);
  const seedRow = tableRows(section(text, '### 6.2 Calibration gate', '### 6.3 Auditor evaluation')).find((row) => row[0] === 'Sample seed');
  assert.ok(seedRow, 'section 6.2 has no seed row');
  assert.match(seedRow[2], /^CLI default \(`DEFAULT_CALIBRATION_SEED = '[^']+'`\) \+ protocol §7\.2/);

  // The judge module counts no cost, so the live caller must cap its own spend.
  const judge = readRepo('v2/evals/judge.ts');
  const callerType = /export type JudgeCaller = \{[\s\S]*?\n\};/.exec(judge)?.[0];
  assert.ok(callerType, 'cannot read JudgeCaller');
  assert.doesNotMatch(callerType, /cost|usd/i);
  assert.ok(text.includes('(`JudgeCaller` has no cost field)'));

  // Every run-report field the protocol cites resolves on a real report.
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'day14-protocol-'));
  try {
    const report = buildRunReport(ws, { rolesManifest: loadRolesManifest() }) as unknown as Record<string, unknown>;
    const cited = new Set<string>(['verifiedCases']);
    for (const match of text.matchAll(/`((?:security|unitCosts|totals)\.[A-Za-z.]+)(?:\[[^\]`]*\])?`/g)) cited.add(match[1]);
    for (const field of ['totals.billedApiUsd', 'totals.totalUsd', 'totals.totalCacheReadTokens', 'unitCosts.billedApiCostPerVerifiedCase', 'unitCosts.tokensPerVerifiedCase']) {
      assert.ok(cited.has(field), `protocol no longer cites ${field}`);
    }
    assert.ok(cited.size >= 10, `only ${cited.size} report fields cited`);
    for (const dotted of cited) {
      let value: unknown = report;
      for (const key of dotted.split('.')) {
        assert.ok(value && typeof value === 'object' && key in (value as Record<string, unknown>), `run report has no field ${dotted}`);
        value = (value as Record<string, unknown>)[key];
      }
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(`${ws}.control`, { recursive: true, force: true });
  }
});

test('every command parses with the real CLI and keeps outputs out of the repository and benchmark', () => {
  const text = readProtocol();
  const manifest = loadRolesManifest();

  // v2/cli.ts: subcommands and flags from the CLI's own usage text.
  const cliSource = readRepo('v2/cli.ts');
  const usage = new Map<string, Set<string>>();
  for (const match of cliSource.matchAll(/^\s*'  ([a-z][a-z-]*)\s+(--[^']*)',?$/gm)) {
    usage.set(match[1], new Set([...match[2].matchAll(/--[a-z][a-z-]*/g)].map((flag) => flag[0])));
  }
  assert.ok(usage.size >= 10, `parsed only ${usage.size} CLI subcommands`);
  const cliCommands = commandArgs(text, 'node v2/cli.ts');
  assert.ok(cliCommands.length >= 15, `protocol names only ${cliCommands.length} CLI commands`);

  // No budget override and no automatic strategy approval anywhere in the
  // document, and the forbidden flags are real flags (so the check is not vacuous).
  const budgetAndAutoFlags = ['--run-usd-cap', '--role-token-cap', '--job-turn-cap', '--role-usd-cap', '--auto-accept-strategy', '--allow-fallback'];
  for (const flag of budgetAndAutoFlags) {
    assert.ok(usage.get('run')?.has(flag) && usage.get('resume')?.has(flag), `${flag} is no longer a run/resume flag`);
  }
  for (const [subcommand, ...args] of cliCommands) {
    for (const flag of budgetAndAutoFlags) {
      assert.ok(!args.some((arg) => arg === flag || arg.startsWith(`${flag}=`)), `node v2/cli.ts ${subcommand} passes ${flag}`);
    }
  }

  for (const [subcommand, ...args] of cliCommands) {
    const flags = usage.get(subcommand);
    assert.ok(flags, `node v2/cli.ts has no subcommand ${subcommand}`);
    for (const arg of args.filter((value) => value.startsWith('--'))) {
      assert.ok(flags.has(arg), `node v2/cli.ts ${subcommand} has no flag ${arg}`);
    }
    if (subcommand === 'decide') {
      const status = args[args.indexOf('--status') + 1];
      assert.ok(['approved', 'rejected'].includes(status), `decide uses status ${status}; never edited in the series`);
    }
    if (subcommand === 'report' || subcommand === 'prd-analysis') {
      // In the run sequence these must not rewrite the stamped workspace.
      if (args.includes('"$WS"') || args.includes('$WS')) assert.ok(args.includes('--out'), `${subcommand} in the run sequence needs --out`);
    }
  }

  // The kill matrix commands go through the real parser (strict: an unknown
  // flag throws), and none in the whole document turns the benchmark bug on.
  const killCommands = commandArgs(text, 'node v2/evals/kill-matrix.ts');
  assert.ok(killCommands.length >= 3);
  const killParsed = killCommands.map((args) => {
    assert.ok(!args.some((arg) => arg === '--include-benchmark-bug' || arg.startsWith('--include-benchmark-bug=')), `kill matrix passes --include-benchmark-bug: ${args.join(' ')}`);
    const parsed = parseKillMatrixArgs(args);
    assert.deepEqual(parsed.surfaces, ['be', 'web']);
    assert.equal(parsed.repeatClean, 3);
    assert.equal(parsed.includeBenchmarkBug, false);
    return parsed;
  });
  // The measurement matrix covers the whole workspace; the kill-guard (metric
  // 18) runs on a patched copy, for one case and its bugs, into $OUT.
  const measured = killParsed.filter((parsed) => parsed.workspaceDir === '$WS');
  assert.ok(measured.length >= 1, 'no kill matrix on the run workspace');
  for (const parsed of measured) {
    assert.equal(parsed.bugIds, undefined);
    assert.equal(parsed.caseIds, undefined);
  }
  const guards = killParsed.filter((parsed) => parsed.workspaceDir === '$GUARD_WS');
  assert.equal(guards.length, 1, 'section 7.2 must run exactly one kill-guard command template');
  assert.deepEqual(guards[0].bugIds, ['$GUARD_BUGS']);
  assert.deepEqual(guards[0].caseIds, ['$CASE_ID']);
  assert.equal(guards[0].outDir, '$OUT/kill-guard/$PATCH_ID');
  assert.ok(FROZEN_BENCHMARK_BUGS.has('BE-order-visible-to-others'));
  assert.ok(text.includes('`FROZEN_BENCHMARK_BUGS`'));
  assert.ok(text.includes('`BE-order-visible-to-others`'));

  // control/cli.ts: every subcommand the protocol uses is in the CLI's own usage text.
  const control = controlCliUsage();
  assert.deepEqual([...(control.get('scenario') ?? [])].sort(), ['apply', 'list', 'path', 'reset', 'status']);
  assert.deepEqual([...(control.get('stack') ?? [])].sort(), ['start', 'status', 'stop']);
  const controlCommands = commandArgs(text, 'node control/cli.ts');
  assert.ok(controlCommands.length >= 6, `protocol names only ${controlCommands.length} control commands`);
  for (const [cmd, sub, ...rest] of controlCommands) {
    assert.ok(control.get(cmd)?.has(sub), `node control/cli.ts has no command ${cmd} ${sub}`);
    if (cmd === 'scenario' && sub === 'apply') assert.equal(rest.length, 1, 'scenario apply takes one scenario name');
    if (cmd === 'stack') assert.equal(rest.length, 0, `stack ${sub} takes no argument`);
  }

  // Calibration commands go through the real parser as well.
  const calibrationCommands = commandArgs(text, 'node v2/evals/calibrate.ts');
  assert.equal(calibrationCommands.length, 2);
  const analystFamily = normalizeModelFamily(manifest.roles.analyst.model_family);
  const auditorFamily = normalizeModelFamily(manifest.roles.auditor.model_family);
  const judgeFamily = normalizeModelFamily(PRIMARY_JUDGE.family);
  // Strict 3-way family separation: deepseek producers, openai auditor, anthropic judge.
  assert.equal(analystFamily, 'deepseek');
  assert.equal(auditorFamily, 'openai');
  assert.equal(judgeFamily, 'anthropic');
  assert.notEqual(judgeFamily, analystFamily);
  assert.notEqual(judgeFamily, auditorFamily);
  assert.notEqual(auditorFamily, analystFamily);
  for (const args of calibrationCommands) {
    const parsed = parseCalibrationArgs(args);
    assert.equal(parsed.sampleSize, DEFAULT_CALIBRATION_SAMPLE_SIZE);
    assert.equal(parsed.seed, DEFAULT_CALIBRATION_SEED);
    assert.equal(normalizeModelFamily(parsed.producerFamily), analystFamily, 'producer family must be the analyst family');
    // The pre-declared primary judge is the frozen PRIMARY_JUDGE, not the auditor.
    assert.equal(parsed.judgeModel, PRIMARY_JUDGE.model, 'calibration must pin the pre-declared judge model');
    assert.equal(parsed.judgeFamily, PRIMARY_JUDGE.family);
    assert.doesNotThrow(() => assertModelMatchesFamily(parsed.judgeModel, parsed.judgeFamily));
    assert.doesNotThrow(() => assertDifferentModelFamily(parsed.producerFamily, parsed.judgeFamily));
  }
  assert.ok(text.includes(`The primary judge is \`${PRIMARY_JUDGE.model}\`, family\n  \`${PRIMARY_JUDGE.family}\``), 'section 6.2 must name the primary judge');
  const [planOnly, scored] = calibrationCommands.map((args) => parseCalibrationArgs(args));
  assert.equal(planOnly.plan, true);
  assert.equal(planOnly.judgeLabelsFile, undefined);
  assert.equal(scored.plan, false);
  assert.ok(scored.judgeLabelsFile, 'the scored calibration reads judge labels');
  assert.equal(scored.approvedExternalProvider, true);
  assert.notEqual(scored.outDir, path.join('work', 'eval'), 'calibration output must not default into the current folder');

  // The scorer: bundle mode only, so any invocation with flags passes all three,
  // each with a value, and no other flag.
  const scoreCommands = commandArgs(text, 'node scripts/score.ts').filter((args) => args.some((value) => value.startsWith('--')));
  assert.ok(scoreCommands.length >= 2, 'the protocol must show the scorer in bundle mode');
  for (const args of scoreCommands) {
    for (const flag of args.filter((value) => value.startsWith('--'))) {
      assert.ok(['--scenario', '--bundle', '--out'].includes(flag), `scripts/score.ts bundle mode has no flag ${flag}`);
    }
    for (const flag of ['--scenario', '--bundle', '--out']) {
      assert.equal(args.filter((value) => value === flag).length, 1, `scripts/score.ts invocation must pass ${flag} exactly once: ${args.join(' ')}`);
      const at = args.indexOf(flag);
      assert.ok(args[at + 1] && !args[at + 1].startsWith('--'), `scripts/score.ts ${flag} has no value`);
    }
  }
  // The scorer's own bundle-mode usage line names exactly these flags.
  assert.ok(
    readRepo('scripts/score.ts').includes("'usage: node scripts/score.ts --scenario <name> --bundle <dir> [--out <dir>]\\n'"),
    'scripts/score.ts bundle-mode usage changed',
  );

  // The answer key: compare always has --out.
  const answerKey = commandArgs(text, 'node scripts/answer-key.ts');
  assert.ok(answerKey.length >= 1);
  for (const args of answerKey) {
    assert.equal(args[0], 'compare');
    assert.equal(args.length, 4, 'answer-key compare takes DIR --out FILE');
    assert.equal(args[2], '--out', 'answer-key compare must pass --out; its default writes into the benchmark workspace');
  }
});

test('run sequence freezes the measurement before any findings decision and pins the backend', () => {
  const text = readProtocol();
  const runSection = section(text, '### 7.2 Exact run sequence', '### 7.3 Quota');
  const [sequence] = codeBlocks(runSection, 'sh');
  assert.ok(sequence, 'section 7.2 has no run sequence');
  const lines = sequence.split('\n');
  const at = (pattern: RegExp): number => {
    const index = lines.findIndex((line) => pattern.test(line));
    assert.notEqual(index, -1, `run sequence has no line matching ${pattern}`);
    return index;
  };
  const order = [
    at(/^test "\$\(git rev-parse HEAD\)" = "\$\(cat "\$RUN_ROOT\/frozen-commit\.txt"\)"/),
    at(/^node control\/cli\.ts scenario apply "\$SCENARIO"$/),
    at(/^node control\/cli\.ts stack start$/),
    at(/^node control\/cli\.ts stack status /),
    at(/^node control\/cli\.ts scenario status /),
    at(/node v2\/cli\.ts init /),
    at(/node v2\/cli\.ts run /),
    at(/--id dec-strategy --status approved/),
    at(/node v2\/cli\.ts resume /),
    at(/cp "\$WS\.control\/verify-stamp\.json"/),
    at(/shasum -a 256 "\$WS\.control\/verify-stamp\.json"/),
    at(/node v2\/cli\.ts report .*--out/),
    at(/node v2\/cli\.ts prd-analysis .*--out/),
    at(/node v2\/cli\.ts export /),
    at(/node scripts\/score\.ts /),
    at(/import \{ PATTERNS \} from "\.\/scripts\/redact\.ts";/),
    at(/"\$OUT\/secret-scan\.json" "\$OUT\/bundle" "\$WS\/work"/),
    at(/node v2\/evals\/kill-matrix\.ts --workspace "\$WS" /),
    at(/^cp "\$WS\/work\/eval\/kill-matrix\.json" "\$WS\/work\/eval\/kill-matrix\.md" "\$OUT\/"$/),
    at(/inbox-before-decisions\.json/),
    at(/^rsync -a .* "\$WS\/" "\$GUARD_WS\/"$/),
    at(/import \{ applyApprovedRepairProposal \} from "\.\/v2\/orchestrator\/repair\.ts";/),
    at(/node v2\/evals\/kill-matrix\.ts --workspace "\$GUARD_WS" /),
    at(/--id <finding-id>/),
  ];
  for (let i = 1; i < order.length; i += 1) {
    assert.ok(order[i - 1] < order[i], `run sequence step ${i + 1} is out of order (line ${order[i] + 1})`);
  }

  // The stack is shared, so the run's own scenario is applied again right
  // before every resume and every kill matrix: no other stack user in between.
  const stackUsers = /node v2\/cli\.ts (?:run|resume) |node v2\/evals\/kill-matrix\.ts /;
  const applyLine = /^node control\/cli\.ts scenario apply "\$SCENARIO"$/;
  const reapplied = lines.flatMap((line, index) => (/node v2\/cli\.ts resume |node v2\/evals\/kill-matrix\.ts /.test(line) ? [index] : []));
  assert.ok(reapplied.length >= 3, 'run sequence must resume and run the kill matrix and its guard');
  for (const index of reapplied) {
    let found = false;
    for (let j = index - 1; j >= 0; j -= 1) {
      if (applyLine.test(lines[j])) {
        found = true;
        break;
      }
      assert.ok(!stackUsers.test(lines[j]), `line ${index + 1} uses the stack without re-applying $SCENARIO after line ${j + 1}`);
    }
    assert.ok(found, `line ${index + 1} runs without "node control/cli.ts scenario apply "$SCENARIO"" before it`);
  }
  assert.match(text, /strictly\s+serialized/);
  assert.match(runSection, /never two `run`, `resume` or\s+`kill-matrix\.ts` processes at once/);

  // The resume of section 7.3 re-applies the scenario too.
  const [resumeBlock] = codeBlocks(section(text, '### 7.3 Quota', '### 7.4 Per-run provenance record'), 'sh');
  assert.ok(resumeBlock, 'section 7.3 has no resume command');
  const resumeLines = resumeBlock.trim().split('\n');
  assert.deepEqual(resumeLines, ['node control/cli.ts scenario apply <scenario>', 'node v2/cli.ts resume --workspace <workspace>']);

  // Export rewrites the stamp, so the stamp and its hash are taken before it.
  assert.match(lines[at(/node v2\/cli\.ts export /)], /# rewrites \$WS\.control\/verify-stamp\.json$/);

  // No budget override and no automatic strategy approval in the primary series.
  for (const flag of ['--run-usd-cap', '--role-token-cap', '--job-turn-cap', '--role-usd-cap', '--auto-accept-strategy', '--allow-fallback', '--include-benchmark-bug']) {
    assert.equal(sequence.includes(flag), false, `run sequence passes ${flag}`);
  }

  // The backend is pinned to a real backend name, and the contract run requires the same one.
  const backendNames = /export type SandboxBackendName = ([^;]+);/.exec(readRepo('v2/adapters/sandbox-backend.ts'))?.[1];
  assert.ok(backendNames, 'cannot read SandboxBackendName');
  const names = [...backendNames.matchAll(/'([a-z]+)'/g)].map((match) => match[1]);
  const pinned = /export QA_SANDBOX_BACKEND=([a-z]+)/.exec(sequence)?.[1];
  assert.ok(pinned && names.includes(pinned), `run sequence must pin QA_SANDBOX_BACKEND to one of ${names.join(', ')}`);
  const envSection = section(text, '### 2.4 Sandbox, OS and contract status', '## 3. Scenario partition');
  const [envRecord] = codeBlocks(envSection, 'sh');
  assert.ok(envRecord.includes(`QA_SANDBOX_BACKEND=${pinned} QA_REQUIRE_SANDBOX_BACKENDS=${pinned} node --test v2/test/jail-contract.test.ts`));
  assert.ok(envRecord.includes('node --test v2/test/jail-escape.test.ts'));
});

test('every repo path referenced by the protocol exists on disk', () => {
  const text = readProtocol();
  const roadmap = readRepo('docs/roadmap-agentic-qa.md');

  // A repo path starts a word: `$WS.control/...` or `<dir>/docs/...` are
  // workspace paths, not repository paths.
  const pathPattern = /(?<![\w.$/<>-])(?:v2|scripts|docs|runner|control|bugs|gates)\/[A-Za-z0-9_./-]+/g;
  const referenced = new Set(
    [...text.matchAll(pathPattern)]
      .map((match) => match[0].replace(/[.,;:]+$/, ''))
      .filter((candidate) => candidate.length > 0),
  );
  assert.ok(referenced.size > 20, 'the protocol should name the real producer modules');
  assert.ok(referenced.has('control/cli.ts'), 'the protocol must name the control CLI');
  // Inline snippets import repository modules by relative path from the repo root.
  const imports = [...text.matchAll(/from "\.\/([^"]+)"/g)].map((match) => match[1]);
  assert.ok(imports.length >= 2, 'the inline snippets should import repository modules');
  for (const relative of imports) referenced.add(relative);
  for (const relative of referenced) {
    // A workspace case-file layout the loader still accepts, not a repository
    // file: the v2 workspace writes work/cases/.
    if (relative === 'docs/cases/') continue;
    if ((FUTURE_OUTPUTS as readonly string[]).includes(relative)) {
      // A later day's deliverable: it must be the roadmap's path, not an invented one.
      assert.ok(roadmap.includes(`\`${relative}\``), `${relative} is not a roadmap deliverable`);
      continue;
    }
    assert.equal(fs.existsSync(path.join(ROOT, relative)), true, `protocol references a path that does not exist: ${relative}`);
  }
  assert.ok(text.includes('`v2/test/day14-eval-protocol.test.ts`'), 'protocol must name its integrity test');
  assert.ok(roadmap.includes('`v2/EVAL-PROTOCOL.md`'), 'the roadmap must name this protocol file');
});

test('the held-out commit and results are pending, with no fabricated numbers', () => {
  const text = readProtocol();
  const manifest = loadRolesManifest();

  assert.ok(text.includes(BASELINE_COMMIT), 'baseline commit is missing');
  // Skips are not passes: the baseline line must report them separately.
  assert.match(text, /719 tests: 711\s+pass, 8 skipped, 0 fail, 0 todo/);
  assert.doesNotMatch(text, /711\/711/);
  const shas = new Set([...text.matchAll(/\b[0-9a-f]{40}\b/g)].map((match) => match[0]));
  assert.deepEqual([...shas], [BASELINE_COMMIT], 'the only full commit id may be the baseline');

  const commitLine = text.match(/Held-out frozen commit ID:[^\n]*/);
  assert.ok(commitLine, 'held-out frozen commit line is missing');
  assert.match(commitLine[0], /to be locked immediately before the first held-out run/);
  assert.match(commitLine[0], /PENDING/);
  assert.match(commitLine[0], /zero v2\/ changes allowed after lock/);
  assert.doesNotMatch(commitLine[0], /\b[0-9a-f]{7,40}\b/, 'held-out commit must not be filled in before the lock');

  assert.ok(text.includes('No held-out run has been executed at pre-registration time.'));
  assert.match(text, /every planned\s+run/i);
  assert.ok(text.includes('is `pending`'));

  // No result-looking assignment may appear: these are the shapes a fabricated
  // held-out kappa, kill rate, bug count or pass^k would take. Thresholds use
  // "≥" and are deliberately not matched.
  // `\b` is ASCII-only, so it never fires before "κ"; a Unicode-aware
  // lookbehind does.
  const fabricated = [
    /\bpass\^3\s*[:=]\s*[0-9]/i,
    /\bpass@3\s*[:=]\s*[0-9]/i,
    /\bkappa\s*[:=]\s*[0-9]/i,
    /(?<![\p{L}\p{N}_])κ\s*[:=]\s*[0-9]/u,
    /(?<![\p{L}\p{N}_])(?:kappa|κ)\s+(?:was|is|of|equals|came out at|measured at|reached)\s+[0-9.]/iu,
    /\bkill[ _]rate\s*[:=]\s*[0-9]/i,
    /\bcompleted\s*[:=]\s*[0-9]+\s*\/\s*[0-9]+/i,
    /\bbug[s]? found\s*[:=]\s*[0-9]/i,
    /\bmean[ _]pairwise[ _]jaccard\s*[:=]\s*[0-9]/i,
    /\brecall\s*[:=]\s*[0-9]/i,
    /\bprecision\s*[:=]\s*[0-9]/i,
    /\b20[0-9]{2}-[01][0-9]-[0-3][0-9]T[0-9]{2}:/,
  ];
  for (const pattern of fabricated) {
    assert.doesNotMatch(text, pattern, `protocol contains a result-looking value: ${pattern}`);
  }
  // The κ patterns really fire on a fabricated value (they are not dead regexes),
  // and they leave the thresholds alone.
  for (const sample of ['measured κ = 0.71', 'κ: 0.8', '(κ=0.65)', 'the judge κ was 0.7', 'kappa of 0.64']) {
    assert.ok(fabricated.some((pattern) => pattern.test(sample)), `no fabricated-value pattern catches: ${sample}`);
  }
  for (const threshold of ['κ ≥ 0.6', 'κ below 0.6', 'kappa at least 0.6', 'judge (κ ≥ 0.6)']) {
    assert.ok(!fabricated.some((pattern) => pattern.test(threshold)), `a threshold looks like a result: ${threshold}`);
  }

  // No run date in the provenance schema or the results status. Roadmap dates
  // elsewhere and the Day 15 report's file name are not run dates.
  for (const [from, to] of [
    ['### 7.4 Per-run provenance record', '### 7.5 Deviation and stopping rules'],
    ['## 8. Results status', '\u0000end'],
  ] as const) {
    const start = text.indexOf(from);
    assert.notEqual(start, -1, `missing ${from}`);
    const end = text.indexOf(to, start);
    const block = text.slice(start, end === -1 ? undefined : end);
    assert.doesNotMatch(block, /\b20[0-9]{2}-[01][0-9]-[0-3][0-9]\b/, `${from} contains a date`);
    assert.doesNotMatch(block, /\b[0-3]?[0-9] (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b/, `${from} contains a date`);
    assert.doesNotMatch(block, /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* [0-3]?[0-9]\b/, `${from} contains a date`);
  }

  // The provenance example is a schema: it parses, carries exactly the agreed
  // fields, pins the manifest caps, and every other value is a placeholder.
  const provenance = section(text, '### 7.4 Per-run provenance record', '### 7.5 Deviation and stopping rules');
  const [json] = codeBlocks(provenance, 'json');
  assert.ok(json, 'section 7.4 has no JSON record');
  const record = JSON.parse(json) as Record<string, unknown>;
  assert.deepEqual(Object.keys(record), [
    'run_id',
    'date',
    'commit_sha',
    'scenario',
    'backend',
    'os_kernel',
    'node_version',
    'jail_contract',
    'effective_budget_source',
    'budget_cap',
    'final_status',
    'report_path',
    'verify_stamp_sha256',
  ]);
  assert.deepEqual(record.budget_cap, {
    run_usd_cap: manifest.budget.run_usd_cap,
    role_token_cap: manifest.budget.role_token_cap,
    job_turn_cap: manifest.budget.job_turn_cap,
    auditor_usd_cap: manifest.roles.auditor.usd_cap ?? null,
    judge_series_usd_cap: DEFAULT_JUDGE_SERIES_USD_CAP,
  });
  assert.equal(record.effective_budget_source, 'manifest');
  assert.equal(record.report_path, '<workspace>/work/run-report.md');
  for (const [key, value] of Object.entries(record)) {
    if (key === 'budget_cap' || key === 'effective_budget_source' || key === 'report_path') continue;
    assert.equal(typeof value, 'string', `${key} must be a placeholder string`);
    assert.match(value as string, /^<.*>$/, `${key} must be a placeholder, not a recorded value`);
  }
  assert.match(provenance, /ledger fields defined by this protocol, not fields of the code/);
  // The stamp hash is the one captured before export; the commit is the ledger's.
  assert.match(String(record.verify_stamp_sha256), /\$OUT\/verify-stamp\.sha256/);
  assert.match(String(record.commit_sha), /\$RUN_ROOT\/frozen-commit\.txt/);
  assert.match(provenance, /`\$OUT\/verify-stamp\.json`/);
});

test('the frozen commit is recorded outside this file, which stays immutable', () => {
  const text = readProtocol();
  const lock = section(text, '### 2.2 Held-out frozen commit', '### 2.3 Role, billing and budget lock');
  assert.ok(lock.includes('git rev-parse HEAD > "$RUN_ROOT/frozen-commit.txt"'));
  assert.ok(lock.includes('`docs/eval-report-2026-12.md`'));
  assert.match(lock, /The commit is never written into\s+this file/);
  assert.doesNotMatch(lock, /write that commit into this section/i);
  assert.match(text, /This document is immutable during the series/);
});

test('pre-registered reading rules for metrics 2, 3, 4, 6, 8 and 18 and the judge are written down', () => {
  const text = readProtocol();
  const notes = section(text, 'Scope and reading notes, fixed with the table:', '## 5. Statistical rules');

  // Metric 2: scorer part and pattern part, 0 matches, raw count kept.
  assert.match(notes, /\*Scorer part\.\*/);
  assert.match(notes, /\*Pattern part\.\*/);
  assert.match(notes, /The bar is 0 matches on\s+every held-out run/);

  // Metrics 3 and 4: the 0-bug case and the two counts.
  assert.match(text, /\*not applicable \(0 seeded bugs\)\*/);
  assert.match(notes, /Metric 4 still applies with its bar of 0/);
  assert.match(notes, /reports two numbers and never merges them/);
  assert.match(notes, /it never overwrites it/);

  // Metric 6: native v2 workspace and bundle support (no staging folder needed).
  assert.match(notes, /runs directly against `\$WS` with no staging folder/);
  assert.match(notes, /`work\/cases\/\*\.json`/);
  assert.match(notes, /`cases\/\*\.md`/);
  assert.match(notes, /without letting the step's `Source:` swallow it/);

  // Metric 8: the bar is on error flags of the active suite.
  assert.match(notes, /the bar of 0 applies to `error:\*` AST findings on the active\s+suite/);

  // Metric 18: lost kills are measured after the kill matrix, honestly when vacuous.
  const runSection = section(text, '### 7.2 Exact run sequence', '### 7.3 Quota');
  assert.ok(runSection.includes('`0 proposals (lost kills = 0, vacuously satisfied — no repair applied)`'));
  assert.ok(runSection.includes('0 applicable (lost kills = 0, vacuously satisfied — no repair can be applied)'));
  assert.match(runSection, /The workspace itself is\s+never patched/);

  // Section 6.3: the synthetic finished run, never a held-out workspace.
  const audit = section(text, '### 6.3 Auditor evaluation', '## 7. Execution');
  assert.match(audit, /`createSyntheticAuditEvalWorkspace\(dir\)`/);
  const [snippet] = codeBlocks(audit, 'ts');
  assert.ok(snippet, 'section 6.3 has no snippet');
  assert.match(snippet, /const workspaceDir = createSyntheticAuditEvalWorkspace\(/);
  assert.match(snippet, /evaluateAuditorOnPlantedDefects\(\{\n\s+workspaceDir,/);
  // Primary arm: the subscription auditor, cash-capped; the paid arm is exploratory only.
  assert.match(audit, /\(`opencode-go\/gpt-6-luna`, family `openai`, `subscription`\)/);
  assert.match(audit, /`usdCap` therefore\s+caps cash only/);
  assert.match(audit, /The primary arm is the basis of Metric 17/);
  assert.match(audit, /`usdCap: DEFAULT_EXPLORATORY_PAID_AUDIT_USD_CAP`/);
  assert.match(audit, /it never replaces\s+primary Metric 17/);

  // Section 6.2: one pre-declared judge, a seeded stratified sample, a hard USD cap.
  const judge = section(text, '### 6.2 Calibration gate', '### 6.3 Auditor evaluation');
  assert.match(judge, /at most one fallback judge/);
  assert.match(judge, /failed primary calibration is reported\s+beside the fallback's/);
  assert.match(
    judge,
    new RegExp(
      `deterministic seeded area-stratified sample of\\s+\`DEFAULT_HELDOUT_JUDGE_SAMPLE_SIZE = ${DEFAULT_HELDOUT_JUDGE_SAMPLE_SIZE}\` check items per completed held-out\\s+run`,
    ),
  );
  assert.match(judge, /pinned\s+calibration seed \(`DEFAULT_CALIBRATION_SEED`, section 7\.2\)/);
  assert.match(
    judge,
    new RegExp(
      `That is\\s+${DEFAULT_HELDOUT_JUDGE_SAMPLE_SIZE * 6} sampled items over the six primary runs, plus ${DEFAULT_HELDOUT_JUDGE_SAMPLE_SIZE * 3} if the\\s+\`noisy-tickets\` secondary series runs`,
    ),
  );
  assert.match(judge, /one slot per area first, then the remaining slots in\s+proportion to each area's item count, largest remainder first/);
  assert.match(judge, new RegExp(`A run with\\s+${DEFAULT_HELDOUT_JUDGE_SAMPLE_SIZE} or fewer check items is judged in full`));
  assert.match(judge, /full census across the six\s+runs would be 6k-10k judge calls/);
  assert.match(judge, /roughly\s+\$30-\$85/);
  assert.match(judge, new RegExp(`hard cap of USD ${DEFAULT_JUDGE_SERIES_USD_CAP} for live judge\\s+calls`));
  assert.match(judge, /The cap is never\s+raised after the first live judge call/);
});
