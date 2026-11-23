// The test-strategy proposal (phase 7B-1): a checker for the QB Lead's plan of
// what kind of testing each group of inputs needs - smoke, regression, api.
//
//   node scripts/strategy.ts check <file>          validate a proposal (docs/qa-team/lead/strategy.json)
//   node scripts/strategy.ts check-key <scenario>  validate a scenario's answer-key strategy block
//
// Exit: 0 ok; 1 problems (one "error: ..." line each on stderr); 2 unreadable
// file / not JSON / unknown scenario / bad usage. Importing this file has no
// side effects; `validate` and `TYPES` are exported for the later UI phase.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT, loadYaml } from '../control/lib.ts';
import { findScenario, loadScenario, scenarioDir } from '../control/scenario.ts';
import { loadTracker, mergeOverlay, viewAt } from '../control/tracker.ts';
import { sourcesEffective } from '../control/sources.ts';

export const TYPES = ['smoke', 'regression', 'api'] as const;
type Type = (typeof TYPES)[number];

export type StrategyGroup = { id?: unknown; title?: unknown; inputs?: unknown; test_types?: unknown; why?: unknown };
export type StrategyDoc = { groups?: unknown };
export type KeyGroup = { id?: unknown; matches?: unknown; types?: unknown };

const ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const nonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

// validate a proposal document; returns one message per problem (empty = ok)
export function validate(doc: unknown): string[] {
  const problems: string[] = [];
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return ['the proposal must be an object with a "groups" list'];
  const groups = (doc as StrategyDoc).groups;
  if (!Array.isArray(groups) || groups.length === 0) return ['"groups" must be a non-empty list'];
  const seenIds = new Set<string>();
  groups.forEach((g, i) => {
    const label = `group ${nonEmptyString(g?.id) ? `"${g.id}"` : `#${i + 1}`}`;
    if (g === null || typeof g !== 'object' || Array.isArray(g)) {
      problems.push(`${label}: must be an object`);
      return;
    }
    const group = g as StrategyGroup;
    if (!nonEmptyString(group.id)) problems.push(`${label}: missing id`);
    else if (!ID_RE.test(group.id)) problems.push(`${label}: id "${group.id}" must be lowercase letters, digits and dashes`);
    else if (seenIds.has(group.id)) problems.push(`${label}: the id "${group.id}" is used twice`);
    else seenIds.add(group.id);
    if (!nonEmptyString(group.title)) problems.push(`${label}: missing title`);
    if (!nonEmptyString(group.why)) problems.push(`${label}: missing why`);
    if (!Array.isArray(group.inputs) || group.inputs.length === 0) problems.push(`${label}: "inputs" must be a non-empty list`);
    else if (!group.inputs.every((x) => nonEmptyString(x))) problems.push(`${label}: every entry in "inputs" must be a non-empty source id`);
    if (!Array.isArray(group.test_types) || group.test_types.length === 0) {
      problems.push(`${label}: "test_types" must be a non-empty list`);
    } else {
      const seenTypes = new Set<string>();
      for (const t of group.test_types) {
        if (typeof t !== 'string' || !(TYPES as readonly string[]).includes(t)) problems.push(`${label}: invalid test type "${String(t)}"`);
        else if (seenTypes.has(t)) problems.push(`${label}: test type "${t}" is listed twice`);
        else seenTypes.add(t);
      }
    }
  });
  return problems;
}

// the sources a scenario really has: citable ids in its effective documents and
// designs, and its tracker keys (with their AC numbers) at the scenario clock
export function scenarioSources(name: string): { has: (id: string) => boolean; problems: string[] } {
  let own = '';
  try {
    own = scenarioDir(name);
  } catch {
    return { has: () => false, problems: [`unknown scenario: ${name}`] };
  }
  const { file: scFile, sc } = loadScenario(name);
  const effDir = fs.mkdtempSync(path.join(os.tmpdir(), 'strategy-'));
  try {
    const eff = sourcesEffective(name, effDir, path.dirname(own), undefined);
    if (eff.problems.length) return { has: () => false, problems: eff.problems };
    let tracker = loadTracker();
    if (sc.tracker) tracker = mergeOverlay(tracker, loadYaml(path.join(path.dirname(scFile), sc.tracker)));
    const clock = sc.clock ? Date.parse(String(sc.clock)) : Date.now();
    const tickets = new Set(viewAt(tracker, clock).tickets.map((t) => t.key));
    // read everything the ids point at NOW: the temp folder goes away in finally
    const docIds = new Set<string>();
    const docsDir = path.join(effDir, 'docs');
    if (fs.existsSync(docsDir)) {
      for (const f of fs.readdirSync(docsDir).filter((n) => n.endsWith('.md'))) {
        const prefix = { 'prd.md': 'PRD', 'api-spec.md': 'API', 'design-notes.md': 'DESIGN-NOTES' }[f];
        if (!prefix) continue;
        for (const line of fs.readFileSync(path.join(docsDir, f), 'utf8').split('\n')) {
          const m = /^(§\d+\.\d+) /.exec(line);
          if (m) docIds.add(`${prefix} ${m[1]}`);
        }
      }
    }
    const designIds = new Set<string>();
    const designsDir = path.join(effDir, 'designs');
    if (fs.existsSync(designsDir)) {
      for (const f of fs.readdirSync(designsDir).filter((n) => n.endsWith('.md'))) {
        const screen = f.replace(/\.md$/, '');
        for (const line of fs.readFileSync(path.join(designsDir, f), 'utf8').split('\n')) {
          const m = /^(D\d+) /.exec(line);
          if (m) designIds.add(`DESIGN ${screen} ${m[1]}`);
        }
      }
    }
    const has = (id: string): boolean => {
      if (docIds.has(id)) return true;
      if (designIds.has(id)) return true;
      const t = /^(TM-\d+)( AC\d+)?$/.exec(id);
      return Boolean(t && tickets.has(t[1]));
    };
    return { has, problems: [] };
  } finally {
    fs.rmSync(effDir, { recursive: true, force: true });
  }
}

// validate the answer key's strategy block of one scenario
export function checkKey(name: string): { code: number; messages: string[] } {
  if (!findScenario(name)) return { code: 2, messages: [`unknown scenario: ${name}`] };
  const keyFile = path.join(scenarioDir(name), 'expected.yaml');
  if (!fs.existsSync(keyFile)) return { code: 2, messages: [`no answer key: ${path.relative(ROOT, keyFile)} does not exist`] };
  const key = loadYaml<{ strategy?: KeyGroup[] }>(keyFile);
  const groups = key.strategy;
  if (!Array.isArray(groups) || groups.length === 0) return { code: 1, messages: ['no strategy block'] };

  const src = scenarioSources(name);
  if (src.problems.length) return { code: 1, messages: src.problems };

  const problems: string[] = [];
  const seen = new Set<string>();
  groups.forEach((g, i) => {
    const label = `group ${nonEmptyString(g?.id) ? `"${g.id}"` : `#${i + 1}`}`;
    if (!nonEmptyString(g?.id)) problems.push(`${label}: missing id`);
    else if (seen.has(g.id)) problems.push(`${label}: the id "${g.id}" is used twice`);
    else seen.add(g.id);
    if (!Array.isArray(g?.matches) || g.matches.length === 0) {
      problems.push(`${label}: "matches" must be a non-empty list`);
    } else {
      for (const m of g.matches) {
        if (!nonEmptyString(m)) problems.push(`${label}: every match must be a non-empty source id`);
        else if (!src.has(m)) problems.push(`${label}: the match "${m}" does not exist in the scenario's effective sources and tracker`);
      }
    }
    if (!Array.isArray(g?.types) || g.types.length === 0) {
      problems.push(`${label}: "types" must be a non-empty list`);
    } else {
      for (const t of g.types) {
        if (typeof t !== 'string' || !(TYPES as readonly string[]).includes(t)) problems.push(`${label}: invalid test type "${String(t)}"`);
      }
      if (new Set(g.types).size !== g.types.length) problems.push(`${label}: a test type is listed twice`);
    }
  });
  if (problems.length) return { code: 1, messages: problems };
  return { code: 0, messages: [`answer key ok: ${groups.length} groups in ${name}`] };
}

// ---------------------------------------------------------------- the command line

export function cli(args: string[]): number {
  const [cmd, ...rest] = args;
  if (cmd === 'check') {
    const file = rest[0];
    if (!file) {
      console.error('usage: node scripts/strategy.ts check <file>');
      return 2;
    }
    let doc: unknown;
    try {
      doc = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
    } catch (e) {
      console.error(`cannot read ${file} as JSON: ${(e as Error).message}`);
      return 2;
    }
    const problems = validate(doc);
    if (problems.length) {
      for (const p of problems) console.error(`error: ${p}`);
      return 1;
    }
    const groups = (doc as { groups: { test_types: string[] }[] }).groups;
    const counts = TYPES.map((t) => [t, groups.filter((g) => g.test_types.includes(t)).length] as const).filter(([, n]) => n > 0);
    console.log(`strategy ok: ${groups.length} groups; ${counts.map(([t, n]) => `${t} x${n}`).join(', ')}`);
    return 0;
  }
  if (cmd === 'check-key') {
    const name = rest[0];
    if (!name) {
      console.error('usage: node scripts/strategy.ts check-key <scenario>');
      return 2;
    }
    const r = checkKey(name);
    for (const m of r.messages) (r.code === 0 ? console.log : console.error)(m);
    return r.code;
  }
  console.error('usage: node scripts/strategy.ts check <file> | check-key <scenario>');
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(cli(process.argv.slice(2)));
