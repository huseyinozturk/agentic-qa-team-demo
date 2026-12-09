// The case answer key: every rule of the documents, with reference cases that
// check it. No model, no app and no network; nothing here changes the score.
// The Analyst must never see answer-key/ or what `view` writes.
//
//   node scripts/answer-key.ts check                 the problems, what is open and what is left to do
//   node scripts/answer-key.ts view [--out DIR]      one readable file per section, for the owner's review
//   node scripts/answer-key.ts compare DIR [--out FILE]   the Analyst's cases in DIR (docs/cases, work/cases, or cases) against the key
//
// `compare` uses the `Source:` citations of the Analyst's steps (for an
// element of a design, the `[ui: ...]` test ids). It finds the
// statements no step links to (all statements, split or not) and, for each rule
// (and value), the steps that cite its statement or the same rule elsewhere.
// No such step means that nothing is linked to the rule. Such a step may still
// test another rule of that statement, so it needs a check of its content.
//
// Format (answer-key/<scenario>/*.yaml, one file per section):
//   statements: each statement cut into parts. The parts, joined with one space,
//               are its whole text, word for word. A part has exactly one of:
//               rules (ids), no_rule (why it is no expected behaviour) or open
//               (the question that must be answered first).
//   rules:      one condition (when) and one result (then). A rule belongs to the
//               statement in its id ("API §5.1-R3"). each: the values it must be
//               checked for, one by one. also: the same rule in another statement
//               (exact quotes), so it counts once; details_from only explains it.
//   cases:      steps with do, expect and checks (a rule, or "rule/value"). needs:
//               what the test environment lacks; it never removes a case.
//   not_here:   text that looks related but becomes a rule of another statement.
//   open_decisions: questions about the section for the owner.
//
// `check` proves that no word of a finished statement was left out, that every
// rule (and value) has a step, and that quotes and links are real. It cannot
// prove that the split is fine enough, that a step really tests its rule or
// that a no_rule reason is right: other models and the owner review those.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, loadYaml } from '../control/lib.ts';
import { links, loadCases, loadUnits, type Case } from './source-coverage.ts';

type Link = { source: string; quotes: string[] };
export type Part = { text: string; rules?: string[]; no_rule?: string; open?: string };
export type Rule = { id: string; when: string; then: string; each?: string[]; also?: Link[]; details_from?: Link[] };
export type KeyCase = { id: string; title: string; setup: string; needs?: string[]; steps: { do: string; expect: string; checks: string[] }[] };
export type Section = {
  file: string;
  section: string;
  scenario: string;
  status: string;
  statements: { id: string; parts: Part[] }[];
  rules: Rule[];
  setups?: Record<string, string>;
  cases: KeyCase[];
  not_here?: { source: string; quote: string; why: string }[];
  open_decisions?: string[];
};
export type Result = {
  problems: string[];
  open: string[];
  notStarted: string[];
  done: number;
  targets: Map<string, string[]>; // "rule" or "rule/value" -> the steps that check it
};

export const SCENARIO = 'baseline-clean';
const FIELDS = {
  section: ['section', 'scenario', 'status', 'statements', 'rules', 'setups', 'cases', 'not_here', 'open_decisions'],
  statement: ['id', 'parts'],
  part: ['text', 'rules', 'no_rule', 'open'],
  rule: ['id', 'when', 'then', 'each', 'also', 'details_from'],
  case: ['id', 'title', 'setup', 'needs', 'steps'],
  step: ['do', 'expect', 'checks'],
};
const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
const isText = (x: unknown): x is string => typeof x === 'string' && x.trim() !== '';

/** The statements a team gets for the scenario, as the workspace would hold them. */
export function scenarioUnits(scenario: string): Map<string, string> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'answer-key-'));
  try {
    const r = spawnSync('node', ['scripts/arena.ts', 'build', '--scenario', scenario, '--out', path.join(tmp, 'a')], { cwd: ROOT, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`the sources of ${scenario} cannot be built: ${(r.stderr || r.stdout).trim().split('\n').at(-1)}`);
    return new Map(loadUnits(path.join(tmp, 'a')).map((u) => [u.id, squash(u.text)]));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export function loadKey(dir: string): Section[] {
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.yaml')).sort() : [];
  if (!files.length) throw new Error(`no answer key in ${dir}`);
  return files.map((f) => ({ ...(loadYaml(path.join(dir, f)) as Omit<Section, 'file'>), file: f }));
}

export function checkKey(key: Section[], units: Map<string, string>, scenario = SCENARIO): Result {
  const problems: string[] = [];
  const open: string[] = [];
  const rules = new Map<string, Rule>();
  const statements = new Map<string, Part[]>();
  const targets = new Map<string, string[]>();
  const caseIds = new Set<string>();
  // a misspelled field ("check", "noRule") must never be skipped in silence
  const known = (where: string, x: object, fields: string[]) => {
    for (const f of Object.keys(x)) if (!fields.includes(f) && f !== 'file') problems.push(`${where}: unknown field "${f}"`);
  };
  const quoted = (where: string, source: string, quotes: string[] | undefined) => {
    if (!units.has(source)) problems.push(`${where}: no such statement: ${source}`);
    else if (!quotes?.length) problems.push(`${where}: no quote from ${source}`);
    else for (const q of quotes) if (!isText(q) || !units.get(source)!.includes(squash(q))) problems.push(`${where}: not in ${source}: "${q}"`);
  };

  for (const s of key) {
    known(s.file, s, FIELDS.section);
    if (s.scenario !== scenario) problems.push(`${s.file}: the scenario is "${s.scenario}", not ${scenario}`);
    for (const r of s.rules ?? []) {
      known(r.id, r, FIELDS.rule);
      if (rules.has(r.id)) problems.push(`${r.id}: defined twice`);
      rules.set(r.id, r);
      if (!isText(r.when) || !isText(r.then)) problems.push(`${r.id}: needs when and then`);
      if (r.each && (!r.each.length || new Set(r.each).size < r.each.length)) problems.push(`${r.id}: each needs different values`);
      for (const t of r.each ? r.each.map((v) => `${r.id}/${v}`) : [r.id]) targets.set(t, []);
    }
    for (const st of s.statements ?? []) {
      known(st.id, st, FIELDS.statement);
      if (statements.has(st.id)) problems.push(`${st.id}: split twice`);
      statements.set(st.id, st.parts ?? []);
    }
  }

  const used = new Set<string>();
  for (const [id, parts] of statements) {
    if (!units.has(id)) problems.push(`${id}: no such statement in the sources`);
    else if (parts.map((p) => squash(p.text ?? '')).join(' ') !== units.get(id)) problems.push(`${id}: the parts are not the whole text, word for word (did the document change?)`);
    for (const p of parts) {
      known(`${id}, "${p.text}"`, p, FIELDS.part);
      if ([p.rules?.length, p.no_rule, p.open].filter(Boolean).length !== 1) problems.push(`${id}: "${p.text}" needs exactly one of rules, no_rule or open`);
      if (p.open) open.push(`${id}, "${p.text}": ${p.open}`);
      for (const r of p.rules ?? []) {
        if (!rules.has(r)) problems.push(`${id}: no such rule: ${r}`);
        else if (r.startsWith(`${id}-R`)) used.add(r);
        else if (!rules.get(r)!.also?.some((a) => a.source === id)) problems.push(`${id}: ${r} belongs to another statement and has no "also" for ${id}`);
      }
    }
  }
  for (const r of rules.values()) {
    if (!used.has(r.id)) problems.push(`${r.id}: no part of its statement names it`);
    for (const l of r.details_from ?? []) quoted(r.id, l.source, l.quotes);
    for (const l of r.also ?? []) {
      quoted(r.id, l.source, l.quotes);
      const parts = statements.get(l.source);
      if (parts && !parts.some((p) => p.rules?.includes(r.id))) problems.push(`${r.id}: ${l.source} is split, but none of its parts names this rule`);
    }
  }

  for (const s of key) {
    for (const c of s.cases ?? []) {
      known(c.id, c, FIELDS.case);
      if (caseIds.has(c.id)) problems.push(`${c.id}: defined twice`);
      caseIds.add(c.id);
      if (!isText(c.title) || !isText(c.setup) || !c.steps?.length) problems.push(`${c.id}: needs a title, a setup and steps`);
      (c.steps ?? []).forEach((st, i) => {
        const at = `${c.id}.${i + 1}`;
        known(at, st, FIELDS.step);
        if (!isText(st.do) || !isText(st.expect) || !st.checks?.length) problems.push(`${at}: needs do, expect and checks`);
        for (const t of st.checks ?? []) {
          if (targets.has(t)) targets.get(t)!.push(at);
          else problems.push(`${at}: no such rule or value: ${t}`);
        }
      });
    }
    for (const n of s.not_here ?? []) {
      quoted(`${s.file}, not_here`, n.source, [n.quote]);
      if (!isText(n.why)) problems.push(`${s.file}, not_here: ${n.source} needs a reason`);
      if (statements.has(n.source)) problems.push(`${s.file}, not_here: ${n.source} is split now, remove the note`);
    }
    for (const d of s.open_decisions ?? []) open.push(`${s.section}: ${d}`);
  }
  for (const [t, by] of targets) if (!by.length) problems.push(`${t}: no step checks it`);
  return { problems, open, notStarted: [...units.keys()].filter((id) => !statements.has(id)), done: [...statements.keys()].filter((id) => units.has(id)).length, targets };
}

// ---------------------------------------------------------------- the readable view

const cell = (s: unknown) => squash(String(s)).replace(/\|/g, '\\|');

export function viewText(s: Section, r: Result): string {
  const own = (id: string) => s.rules.filter((x) => x.id.startsWith(`${id}-R`));
  const short = (rule: string, id: string) => (rule.startsWith(`${id}-R`) ? rule.slice(id.length + 1) : rule);
  const parts = s.statements.flatMap((x) => x.parts);
  const L = [`# Answer key: ${s.section} (${s.status})`, '', `Made from \`answer-key/${s.scenario}/${s.file}\`: change that file, not this one. The Analyst must never see either.`, '',
    `${s.statements.length} statements, ${parts.length} parts, ${s.rules.length} rules of its own, ${s.cases.length} cases with ${s.cases.reduce((n, c) => n + c.steps.length, 0)} steps.`,
    '', '## 1. The text, part by part'];
  for (const st of s.statements) {
    L.push('', `### ${st.id}`, '', '| Text in the document | Rules |', '|---|---|');
    for (const p of st.parts) L.push(`| ${cell(p.text)} | ${p.rules ? p.rules.map((x) => short(x, st.id)).join(', ') : p.open ? `**OPEN:** ${cell(p.open)}` : `No rule: ${cell(p.no_rule)}`} |`);
  }
  L.push('', '## 2. The rules and the steps that check them', '', 'A rule that belongs to another statement is in the section of that statement.');
  for (const st of s.statements.filter((x) => own(x.id).length)) {
    L.push('', `### ${st.id}`, '', '| Rule | When | Then | Same rule in | Checked by |', '|---|---|---|---|---|');
    for (const x of own(st.id)) {
      const by = (x.each ?? ['']).map((v) => `${v ? `${v}: ` : ''}${(r.targets.get(v ? `${x.id}/${v}` : x.id) ?? []).join(', ') || '**nothing**'}`).join('<br>');
      L.push(`| ${short(x.id, st.id)} | ${cell(x.when)} | ${cell(x.then)} | ${(x.also ?? []).map((a) => a.source).join(', ') || '-'} | ${by} |`);
    }
  }
  L.push('', '## 3. The reference cases');
  if (!s.cases.length) L.push('', 'None here: the cases of another section check these rules.');
  for (const c of s.cases) {
    L.push('', `### ${c.id}: ${c.title}`, '', `**Setup:** ${s.setups?.[c.setup] ?? c.setup}`, '');
    if (c.needs?.length) L.push('**Missing in the test environment:**', '', ...c.needs.map((n) => `- ${n}`), '');
    L.push('| # | Do | Expect | Covers |', '|---|---|---|---|');
    c.steps.forEach((x, i) => L.push(`| ${i + 1} | ${cell(x.do)} | ${cell(x.expect)} | ${x.checks.join('<br>')} |`));
  }
  if (s.not_here?.length) L.push('', '## 4. Not in this section', '', '| Source | Text | Why |', '|---|---|---|', ...s.not_here.map((n) => `| ${n.source} | ${cell(n.quote)} | ${cell(n.why)} |`));
  if (s.open_decisions?.length) L.push('', '## 5. Open decisions', '', ...s.open_decisions.map((d) => `- ${d}`));
  return L.join('\n') + '\n';
}

// ---------------------------------------------------------------- the comparison

export type Compared = {
  unlinked: string[]; // statements that no step cites or names
  unknown: string[]; // citations that are no statement of the sources, each with its step
  rules: { target: string; steps: string[] }[]; // the steps that may check it
};

export function compare(key: Section[], units: Map<string, string>, cases: Case[]): Compared {
  const all = cases.flatMap((c) => c.steps);
  const linked = new Map([...units.keys()].map((id) => [id, all.filter((s) => links(s, id)).map((s) => s.id)]));
  const rules = key.flatMap((s) => s.rules).flatMap((r) => {
    const sources = [r.id.replace(/-R\d+$/, ''), ...(r.also ?? []).map((a) => a.source)];
    const steps = [...new Set(sources.flatMap((x) => linked.get(x) ?? []))];
    return (r.each?.map((v) => `${r.id}/${v}`) ?? [r.id]).map((target) => ({ target, steps }));
  });
  return {
    unlinked: [...units.keys()].filter((id) => !linked.get(id)!.length),
    unknown: all.flatMap((s) => s.cites.filter((c) => !units.has(c)).map((c) => `${s.id}: ${c}`)),
    rules,
  };
}

export function compareText(key: Section[], units: Map<string, string>, cases: Case[], c: Compared): string {
  const rules = new Map(key.flatMap((s) => s.rules).map((r) => [r.id, r]));
  const L = ['# The Analyst\'s cases and the answer key', '', 'The Analyst must never see this file.', '', '## Statements with no linked step', '',
    ...c.unlinked.map((id) => `- ${id}: ${units.get(id)}`), '', '## Citations that are no statement', '', ...c.unknown.map((x) => `- ${x}`), '',
    '## Rules with no linked step'];
  const entry = (target: string) => {
    const r = rules.get(target.split('/')[0])!;
    return ['', `### ${target}`, `When: ${r.when}`, `Then: ${r.then}`];
  };
  for (const x of c.rules.filter((r) => !r.steps.length)) L.push(...entry(x.target));
  L.push('', '## Rules whose linked steps need a check of their content');
  for (const x of c.rules.filter((r) => r.steps.length)) L.push(...entry(x.target), `Linked steps: ${x.steps.join(', ')}`);
  L.push('', '## The cases');
  for (const x of cases) L.push('', `### ${x.id}: ${x.title}`, x.head, ...x.steps.map((s) => `- ${s.id}: ${s.text}`));
  return L.join('\n') + '\n';
}

function mainCompare(dir: string, out: string): number {
  const key = loadKey(path.join(ROOT, 'answer-key', SCENARIO));
  const units = scenarioUnits(SCENARIO);
  const problems = checkKey(key, units).problems;
  if (problems.length) throw new Error(`the key has ${problems.length} problems, run check first`);
  const cases = loadCases(dir);
  if (!cases.length) throw new Error(`no cases in ${dir}/docs/cases, ${dir}/work/cases, or ${dir}/cases`);
  const theirs = new Map(loadUnits(dir).map((u) => [u.id, squash(u.text)]));
  const changed = [...new Set([...units.keys(), ...theirs.keys()])].filter((id) => units.get(id) !== theirs.get(id));
  if (!theirs.size) console.log('WARNING: this folder has no inputs/, so it is unknown which documents the cases were written from');
  else if (changed.length) console.log(`WARNING: the cases were written from other text than today's: ${changed.join(', ')}`);
  const c = compare(key, units, cases);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, compareText(key, units, cases, c));
  console.log(`statements with a linked step: ${units.size - c.unlinked.length} of ${units.size}; with none: ${c.unlinked.join(', ') || 'none'}`);
  console.log(`citations that are no statement: ${c.unknown.length}`);
  const none = c.rules.filter((r) => !r.steps.length).map((r) => r.target);
  console.log(`checks of the key: ${c.rules.length}; with no linked step: ${none.length}${none.length ? ` (${none.join(', ')})` : ''}; the other ${c.rules.length - none.length} need a check of their content`);
  console.log(out);
  return 0;
}

function main(argv: string[]): number {
  const [cmd, flag, out] = argv;
  if (cmd === 'compare' && flag && (argv.length === 2 || (argv.length === 4 && out === '--out')))
    return mainCompare(path.resolve(flag), path.resolve(argv[3] ?? path.join(os.homedir(), 'qa-workspace', 'answer-key-draft', 'compare.md')));
  if (!((cmd === 'check' && argv.length === 1) || (cmd === 'view' && (argv.length === 1 || (flag === '--out' && out && argv.length === 3))))) {
    console.error('usage: node scripts/answer-key.ts check | view [--out DIR] | compare DIR [--out FILE]');
    return 2;
  }
  const key = loadKey(path.join(ROOT, 'answer-key', SCENARIO));
  const r = checkKey(key, scenarioUnits(SCENARIO));
  if (cmd === 'view') {
    // never in the repository or in a workspace, where a role could read it
    const dir = path.resolve(out ?? path.join(os.homedir(), 'qa-workspace', 'answer-key-draft'));
    fs.mkdirSync(dir, { recursive: true });
    for (const s of key) {
      const f = path.join(dir, s.file.replace(/\.yaml$/, '.md'));
      fs.writeFileSync(f, viewText(s, r));
      console.log(f);
    }
  }
  console.log(r.problems.length ? `PROBLEMS: ${r.problems.length}` : 'NO PROBLEMS in the finished statements (this does not prove that the meaning is right)');
  for (const p of r.problems) console.log(`  - ${p}`);
  const sum = (f: (s: Section) => number) => key.reduce((n, s) => n + f(s), 0);
  console.log(`rules: ${sum((s) => s.rules.length)}; checks needed: ${r.targets.size}; cases: ${sum((s) => s.cases.length)} (${sum((s) => s.cases.filter((c) => c.needs?.length).length)} need something the test environment lacks)`);
  console.log(`statements split: ${r.done} of ${r.done + r.notStarted.length}`);
  if (r.open.length) console.log('open:');
  for (const o of r.open) console.log(`  - ${o}`);
  if (cmd === 'check' && r.notStarted.length) console.log(`not started: ${r.notStarted.join(', ')}`);
  return r.problems.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`error: ${(e as Error).message}`);
    process.exitCode = 2;
  }
}
