// Pinned test case design skill renderer.
//
// `skill.yaml` is the single machine-readable source for the black-box test
// design techniques of Schema v3. This module validates it fail-closed and
// generates every derived document deterministically:
//   - SKILL.md (repository artifact, checked byte-for-byte by `--check`),
//   - the compact Analyst prompt block,
//   - the pinned workspace method guide `inputs/qa-method/test-case-design.md`.
//
// The skill is orchestrator-pinned. It is never handed to an agent's skill
// discovery and `skill: 'deny'` remains enforced in every role permission set.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { REFUSAL_CONTRACT_KINDS, REFUSAL_CONTRACT_TEXT } from '../../orchestrator/cue-packs.ts';
import { standardVaguenessQuestions } from '../../orchestrator/vagueness.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SKILL_YAML_PATH = path.join(HERE, 'skill.yaml');
export const SKILL_MARKDOWN_PATH = path.join(HERE, 'SKILL.md');
export const WORKSPACE_SKILL_GUIDE_PATH = 'inputs/qa-method/test-case-design.md';

export const REQUIRED_TECHNIQUE_IDS = [
  'boundary',
  'equivalence',
  'state_transition',
  'decision_table',
  'rbac',
  'refusal_unchanged',
  'independent_oracle',
] as const;

export type TechniqueId = (typeof REQUIRED_TECHNIQUE_IDS)[number];

export type TestCaseDesignTechnique = {
  id: TechniqueId;
  title: string;
  trigger: string;
  obligation_formula: string;
  required_case_shape: string;
  gate_error_template: string;
  worked_example: Record<string, unknown>;
};

export type TestCaseDesignSkill = {
  id: 'test-case-design';
  version: 1;
  title: string;
  summary: string;
  techniques: TestCaseDesignTechnique[];
};

const MAX_SKILL_BYTES = 256 * 1024;
const ROOT_KEYS = new Set(['id', 'version', 'title', 'summary', 'techniques']);
const TECHNIQUE_KEYS = new Set([
  'id',
  'title',
  'trigger',
  'obligation_formula',
  'required_case_shape',
  'gate_error_template',
  'worked_example',
]);
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const UNSAFE_TEXT_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonEmptyStr(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !UNSAFE_TEXT_RE.test(value);
}

function findPrototypeKey(value: unknown, where: string): string | null {
  if (!value || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = findPrototypeKey(item, `${where}[${index}]`);
      if (found) return found;
    }
    return null;
  }
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (PROTOTYPE_KEYS.has(key)) return `${where}.${key}`;
    const found = findPrototypeKey(item, `${where}.${key}`);
    if (found) return found;
  }
  return null;
}

function readSkillText(filePath: string): string {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch {
    throw new Error(`invalid test case design skill: ${filePath} not found`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`invalid test case design skill: ${filePath} must be a regular file, not a symlink or directory`);
  }
  if (stat.size > MAX_SKILL_BYTES) {
    throw new Error(`invalid test case design skill: ${filePath} exceeds ${MAX_SKILL_BYTES} bytes`);
  }
  const bytes = fs.readFileSync(filePath);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`invalid test case design skill: ${filePath} is not valid UTF-8`);
  }
  if (text.includes('\0')) throw new Error(`invalid test case design skill: ${filePath} contains a NUL byte`);
  return text;
}

function validateSkill(raw: unknown): TestCaseDesignSkill {
  const errors: string[] = [];
  if (!isPlainObject(raw)) throw new Error('invalid test case design skill: root must be an object');
  const proto = findPrototypeKey(raw, 'skill');
  if (proto) throw new Error(`invalid test case design skill: forbidden prototype key at ${proto}`);
  for (const key of Object.keys(raw)) {
    if (!ROOT_KEYS.has(key)) errors.push(`unknown root field "${key}"`);
  }
  if (raw.id !== 'test-case-design') errors.push('id must be "test-case-design"');
  if (raw.version !== 1) errors.push('version must be 1');
  if (!isNonEmptyStr(raw.title)) errors.push('title must be a non-empty string');
  if (!isNonEmptyStr(raw.summary)) errors.push('summary must be a non-empty string');
  const techniques: TestCaseDesignTechnique[] = [];
  if (!Array.isArray(raw.techniques)) {
    errors.push('techniques must be an array');
  } else {
    const seen = new Set<string>();
    for (const [index, entry] of raw.techniques.entries()) {
      const where = `techniques[${index}]`;
      if (!isPlainObject(entry)) {
        errors.push(`${where} must be an object`);
        continue;
      }
      for (const key of Object.keys(entry)) {
        if (!TECHNIQUE_KEYS.has(key)) errors.push(`${where} has unknown field "${key}"`);
      }
      if (typeof entry.id !== 'string' || !(REQUIRED_TECHNIQUE_IDS as readonly string[]).includes(entry.id)) {
        errors.push(`${where}.id must be one of ${REQUIRED_TECHNIQUE_IDS.join(', ')}`);
        continue;
      }
      if (seen.has(entry.id)) errors.push(`duplicate technique id "${entry.id}"`);
      seen.add(entry.id);
      for (const field of [
        'title',
        'trigger',
        'obligation_formula',
        'required_case_shape',
        'gate_error_template',
      ] as const) {
        if (!isNonEmptyStr(entry[field])) errors.push(`${where}.${field} must be a non-empty string`);
      }
      if (!isPlainObject(entry.worked_example) || Object.keys(entry.worked_example).length === 0) {
        errors.push(`${where}.worked_example must be a non-empty object`);
      }
      if (isPlainObject(entry.worked_example) && findPrototypeKey(entry.worked_example, `${where}.worked_example`)) {
        errors.push(`${where}.worked_example contains a forbidden prototype key`);
      }
      techniques.push({
        id: entry.id as TechniqueId,
        title: String(entry.title ?? ''),
        trigger: String(entry.trigger ?? ''),
        obligation_formula: String(entry.obligation_formula ?? ''),
        required_case_shape: String(entry.required_case_shape ?? ''),
        gate_error_template: String(entry.gate_error_template ?? ''),
        worked_example: isPlainObject(entry.worked_example) ? entry.worked_example : {},
      });
    }
    for (const required of REQUIRED_TECHNIQUE_IDS) {
      if (!seen.has(required)) errors.push(`missing required technique "${required}"`);
    }
    if (raw.techniques.length !== REQUIRED_TECHNIQUE_IDS.length) {
      errors.push(`techniques must declare exactly ${REQUIRED_TECHNIQUE_IDS.length} techniques`);
    }
  }
  if (errors.length > 0) throw new Error(`invalid test case design skill: ${errors.join('; ')}`);
  return {
    id: 'test-case-design',
    version: 1,
    title: String(raw.title),
    summary: String(raw.summary),
    techniques,
  };
}

const skillCache = new Map<string, TestCaseDesignSkill>();

/** Load and validate skill.yaml fail-closed. */
export function loadTestCaseDesignSkill(filePath: string = SKILL_YAML_PATH): TestCaseDesignSkill {
  const abs = path.resolve(filePath);
  const cached = skillCache.get(abs);
  if (cached) return cached;
  const text = readSkillText(abs);
  let doc: YAML.Document.Parsed;
  try {
    doc = YAML.parseDocument(text, { uniqueKeys: true });
    if (doc.errors.length > 0) throw new Error(doc.errors[0].message);
  } catch (error) {
    throw new Error(`invalid test case design skill: invalid YAML (${(error as Error).message})`);
  }
  const skill = validateSkill(doc.toJS());
  skillCache.set(abs, skill);
  return skill;
}

function canonicalYaml(skill: TestCaseDesignSkill): string {
  // Rebuild in the fixed schema key order so comments, whitespace and map key
  // order in the source file cannot change the version hash.
  const canonical: TestCaseDesignSkill = {
    id: skill.id,
    version: skill.version,
    title: skill.title,
    summary: skill.summary,
    techniques: skill.techniques.map((technique) => ({
      id: technique.id,
      title: technique.title,
      trigger: technique.trigger,
      obligation_formula: technique.obligation_formula,
      required_case_shape: technique.required_case_shape,
      gate_error_template: technique.gate_error_template,
      worked_example: technique.worked_example,
    })),
  };
  return YAML.stringify(canonical, { lineWidth: 0 });
}

/** SHA-256 of the canonical YAML form of the loaded skill. */
export function skillVersionHash(): string {
  return crypto.createHash('sha256').update(canonicalYaml(loadTestCaseDesignSkill()), 'utf8').digest('hex');
}

function exampleYaml(example: Record<string, unknown>): string {
  return YAML.stringify(example, { lineWidth: 0 }).trimEnd();
}

/** Generate SKILL.md from skill.yaml. */
export function renderSkillMarkdown(): string {
  const skill = loadTestCaseDesignSkill();
  const hash = skillVersionHash();
  const lines: string[] = [
    '<!-- Generated by v2/skills/test-case-design/render.ts from skill.yaml. Do not edit by hand. -->',
    '',
    `# ${skill.title}`,
    '',
    `- id: \`${skill.id}\``,
    `- version: \`${skill.version}\``,
    `- skill_version_hash: \`${hash}\``,
    '',
    skill.summary,
    '',
    '## Techniques',
    '',
  ];
  skill.techniques.forEach((technique, index) => {
    lines.push(`### ${index + 1}. \`${technique.id}\` — ${technique.title}`);
    lines.push('');
    lines.push(`- **Trigger:** ${technique.trigger}`);
    lines.push(`- **Obligation formula:** ${technique.obligation_formula}`);
    lines.push(`- **Required case shape:** ${technique.required_case_shape}`);
    lines.push(`- **Gate error template:** \`${technique.gate_error_template}\``);
    lines.push('');
    lines.push('#### Worked example');
    lines.push('');
    lines.push('```yaml');
    lines.push(exampleYaml(technique.worked_example));
    lines.push('```');
    lines.push('');
  });
  return `${lines.join('\n')}\n`;
}

/** Compact method block appended to the Analyst prompt when test design is enforced. */
export function renderAnalystSkillPromptBlock(): string {
  const skill = loadTestCaseDesignSkill();
  const hash = skillVersionHash();
  return [
    `Pinned test case design method (skill ${skill.id} v${skill.version}, hash ${hash.slice(0, 16)}):`,
    '- boundary: for limit value V and step S compute below=V-S, at=V, above=V+S (integer minor units, UTC calendar days); ground the declared value in the cited statement; cover every point with design_targets {rule_id, point} and carry the literal in items[].input_values, expected_value or text; valid points on a positive case, invalid points on a refusal case in the default refusal mode; with outcome_mode "branch" cover all three points as positive outcome cases with at least two distinct outcomes and no forced refusal step.',
    '- equivalence: cover every partition id with design_targets {rule_id, point: partition.id} and its representative literal as a whole word or number; valid partitions on a positive case, every invalid partition on a refusal case; a filter rule has at least two partitions.',
    '- state_transition: name states with the words of the cited statements or the profile state sets, and events only with the words of the cited statements; cover every valid transition as from->event->to on a positive case; each complement pair (from, event) that a cited statement refuses ("nothing else", "no other event", "cannot") is a from->event refusal point (all when <= 6; when > 6 at least one per from-state, for a terminal state one that would leave it, and among them one backward transition and one that skips a step).',
    '- decision_table: cover every row id with design_targets; every declared condition must flip independently (two covered rows differ only in that condition).',
    '- rbac: design_targets point is the actor name; every allowed actor needs a positive case; every other actor (profile actors plus anonymous) that a cited statement refuses ("only", "nobody else", "viewers cannot") needs a refusal case whose refusal step expects a literal 401/403 or denied_status. When a screen hides a control from an actor, one denied case on the screen (type other than "api", with a denied role that signs in when there is one) expects it to be absent.',
    '- Open rules: when no cited statement refuses the remaining actors or pairs ("Admins can delete invoices"), write no refusal case for them; add a kind:"gap" clarification with sources: ["<rule source>"] that asks the owner whether they are refused, and set design.clarification_id to its id. That reference is enough: the statement part stays testable. design.closure "open" never lifts a refusal the source states ("viewers cannot").',
    '- allowed_actors must list exactly the actors the cited text or permission table lets through: "Only viewers can …" or a "Yes" cell for an actor the rule leaves out is an error, not a refusal.',
    '- Closure is read from the text. Set design.closure_quote to the exact closing words (whole words, one line, at most 400 characters) when the gate says the phrase is unclear, or design.closure: "open" when the phrase refuses something else. design.sources: ["<statement id>", ...] adds further statements the rule is read from, such as other rows of a transition table.',
    '- refusal_unchanged: every step with is_refusal true needs an expectation item with role "unchanged"; that item carries its own id and is asserted like any other item.',
    '- independent_oracle: every expectation item in a case covering the rule needs expected_kind "derived" and derived_from_items[] naming setup item ids in the same case, and at least one figure is not zero: a derived item has no expected_value, so write the figure in its text or in the text or input_values of the setup items it names.',
    '- Vague wording ("manage", "handle", "quickly", "user-friendly" and the like) is never a testable part: mark it needs_clarification and list in the clarification asks: [...] every question below that it leaves open, with the statement id in its sources. Splitting the wording over two parts does not remove it. Only when the source itself makes the wording concrete, keep the part testable with vague_exempt: {"reason":"..."} that repeats the source\'s own words or numbers and names another statement by id when they stand there; "already concrete" or "owner approved" is refused. An informational part with vague wording needs a reason why it is no requirement (heading, example, background, repeat of <statement id>).',
    ...standardVaguenessQuestions().map((group) => `  * ${group.wording}: ${group.questions.map((entry) => `[${entry.axis}] ${entry.question}`).join(' ')}`),
    'Schema v3 obligations (enforced mechanically):',
    '- Return schema_version: 3; every rule has rule_kind (boundary|equivalence|state_transition|decision_table|rbac|independent_oracle|plain) and a typed design for non-plain rules; plain on a triggered statement requires design_exempt.reason that explains the waiver (two or more words, never n/a). Only the testable parts that name the plain rule are read. design_exempt is refused on any other rule_kind and never waives a refusal case or a stimulus_contract.',
    '- Cases carry design_targets: [{"rule_id":"<rule id>","point":"<computed point>"}] for every computed point; boundary and equivalence literals live in items[].input_values, expected_value or text.',
    '- Every setup and expectation item uses sources: ["<source id>", ...]; when source is also present it must equal sources[0].',
    '- Setup items may set setup_role: "fixture" to cite fixture:<id> or profile:actors.<actor>; never cite those anywhere else.',
    '- At least one negative or refusal case is required for boundary, equivalence with an invalid partition and decision_table rules, and for state_transition and rbac rules whose source refuses something.',
    `- Refusal steps (is_refusal: true) require an expectation item with role: "unchanged". A statement that ignores, de-duplicates or rejects input needs a ready case with a refusal step and a stimulus_contract of kind ${REFUSAL_CONTRACT_TEXT}, also when it leaves actors or transitions open.`,
    '- Independent oracle expectations use expected_kind: "derived" with derived_from_items: ["<setup item id>"] pointing at setup items in the same case; a design oracle field, when present, is exactly "independent".',
    '- input_values: ["<literal>"] or [<number>] carries literal boundary and equivalence inputs.',
    `Read ${WORKSPACE_SKILL_GUIDE_PATH} for the worked examples.`,
  ].join('\n');
}

/** Pinned workspace method guide written to inputs/qa-method/test-case-design.md when enforced. */
export function renderWorkspaceSkillGuide(): string {
  const skill = loadTestCaseDesignSkill();
  const hash = skillVersionHash();
  const lines: string[] = [
    `<!-- Generated by v2/skills/test-case-design/render.ts from skill.yaml. Pinned by the orchestrator; do not edit. -->`,
    '',
    `# ${skill.title}`,
    '',
    `Pinned method guide (skill \`${skill.id}\` version \`${skill.version}\`, hash \`${hash}\`).`,
    'This file is pinned by the orchestrator for the Analyst role. It is not an agent-discovered skill.',
    '',
    skill.summary,
    '',
    '## How Schema v3 obligations are checked',
    '',
    '- `boundary`: points are the literal computed values (`below`, `at`, `above`); each needs a ready case with `design_targets` `{rule_id, point}` and the literal value in `items[].input_values`, `items[].expected_value` or `items[].text`. A valid point is covered by a positive case and an invalid point by a refusal case (default `outcome_mode: "refusal"`). With `outcome_mode: "branch"` all three points are covered as positive outcome cases with at least two distinct outcomes, without forcing a refusal step. Money values are integer minor units; dates are `YYYY-MM-DD` UTC calendar days. The declared boundary value must appear in the cited statement text.',
    '- `equivalence`: each point is a partition id; the case must carry the partition representative literally as a whole word or number. A valid partition is covered by a positive case and an invalid partition by a refusal case. A filter rule needs at least two partitions.',
    '- `state_transition`: valid transition point is `<from>-><event>-><to>` and needs a positive case; a pair that a cited statement refuses has the point `<from>-><event>` and needs a refusal case. Every state must appear in a cited statement or in the target profile state sets, and every event in a cited statement. With more than six refused pairs, cover one per from-state (for a terminal state, one that would leave it), one backward transition and one that skips a step; one case may serve several of these.',
    '- `decision_table`: point is the row id; every declared condition must flip independently: two covered rows differ in that condition and agree on every other condition.',
    '- `rbac`: point is the actor name from the target profile actors plus `anonymous`; actors that a cited statement refuses need a refusal case whose refusal step expects a literal `401`/`403` (or declared `denied_status`). An allowed actor must be in the profile or named in a cited statement, and `allowed_actors` must agree with whom the cited text or permission table lets through. When the text hides a control from an actor, one denied case on the screen (type other than `api`, with a denied role that signs in when there is one) expects it to be absent.',
    '- `refusal_unchanged`: every step with `is_refusal: true` needs an expectation item with `role: "unchanged"`. The item keeps its own `<case id>.<step>.<letter>` id, so every spec must assert it. A statement that ignores, de-duplicates or rejects input needs a ready case with such a step and a `stimulus_contract` ' +
      `(${[...new Set(Object.values(REFUSAL_CONTRACT_KINDS).flat())].map((kind) => `\`${kind}\``).join(' or ')}). A case that only refuses never uses another kind.`,
    '- `independent_oracle`: every expectation item in a case covering the rule needs `expected_kind: "derived"` and non-empty `derived_from_items[]` naming setup item ids from the same case. At least one figure is not zero, written in the text of a derived item or in the text or `input_values` of the setup items it names. A design `oracle` field, when present, must be exactly `independent`.',
    '- Anti-dodge: a `rule_kind: "plain"` rule on a statement that names a numeric/date limit, a domain state word, a lifecycle, a profile actor, a filter or a computed figure is rejected unless it carries `design_exempt: {reason: "..."}` with a reason that explains the waiver (two or more words, never a placeholder such as `n/a`). Marking half of that clause `needs_clarification` does not hide the word, and a rule needs a testable part in the statement it cites. A plain rule answers for the testable parts that name it. The waiver is refused on a typed rule, and it never lifts a refusal case or a `stimulus_contract`.',
    '',
    '## What a source leaves open',
    '',
    'A test needs a source for its expectation, and that includes a refusal.',
    '',
    '- **Closed rule:** "Only admins can delete invoices" or "…; nobody else can" refuses everybody else, so refusal cases are required. The gate finds the closing phrase in the cited text; `design.closure_quote` copies it, in whole words, when the gate calls it unclear. The actors the phrase lets through must be the rule\'s `allowed_actors`.',
    '- **Open rule:** "Admins can delete invoices" says nothing about others. Write the positive case, no refusal case, and a `kind: "gap"` clarification with `sources: ["<rule source>"]` that asks whether the others are refused. `design.clarification_id` names it; the statement part stays testable. A `ready` case that refuses an actor or pair the source leaves open is rejected.',
    '- **Partly closed rule:** "…; viewers cannot" refuses viewers only. Cover that refusal and ask about the rest; `design.closure: "open"` does not lift it.',
    '- **Open rule with ignored input:** "Librarians can create loans; unknown fields are ignored" leaves the other actors open and still states a refusal: ask about the actors, and write the refusal case for the unknown field without a `design_targets` point.',
    '- **Several statements:** `design.sources` lists the other statements a rule is read from, for example the rows of a transition table and the sentence that refuses everything else.',
    '',
    '```json',
    '{"rules":[{"rule_id":"INVOICE-POLICY-1-R1","source":"INVOICE-POLICY-1","condition":"an admin deletes an invoice","expected":"the invoice is deleted","rule_kind":"rbac","design":{"action":"delete_invoice","allowed_actors":["admin"],"clarification_id":"C1"}}],',
    ' "clarifications":[{"id":"C1","title":"Who else may delete invoices?","kind":"gap","sources":["INVOICE-POLICY-1"],"gap":"The source allows admins and does not say whether other roles and signed-out visitors are refused."}]}',
    '```',
    '',
    '## Vague wording becomes questions',
    '',
    'A part with vague wording is `needs_clarification`. Its gap clarification has the statement in `sources` and lists every question the wording leaves open in `asks`:',
    '',
    ...standardVaguenessQuestions().flatMap((group) => [
      `- ${group.wording}:`,
      ...group.questions.map((entry) => `  - \`${entry.axis}\`: ${entry.question}`),
    ]),
    '',
    'Split the statement so that its concrete pieces stay testable. When the source itself makes the wording concrete ("supports PDF and PNG files"), keep the part testable and say so in `vague_exempt: {reason: "..."}`. The reason repeats the source\'s own words or numbers ("the statement lists PDF and PNG files") and names another statement by id when they stand there; it is listed in the design coverage report. A vague wording that runs over two parts belongs to both. An informational part keeps vague wording only with a reason why it is no requirement (a heading, an example, background, a repeat of another statement), and the report marks it as a warning.',
    '',
    '## Techniques and worked examples',
    '',
  ];
  skill.techniques.forEach((technique, index) => {
    lines.push(`### ${index + 1}. \`${technique.id}\` — ${technique.title}`);
    lines.push('');
    lines.push(`**Trigger:** ${technique.trigger}`);
    lines.push('');
    lines.push(`**Obligation formula:** ${technique.obligation_formula}`);
    lines.push('');
    lines.push(`**Required case shape:** ${technique.required_case_shape}`);
    lines.push('');
    lines.push(`**Gate error template:** \`${technique.gate_error_template}\``);
    lines.push('');
    lines.push('**Worked example:**');
    lines.push('');
    lines.push('```yaml');
    lines.push(exampleYaml(technique.worked_example));
    lines.push('```');
    lines.push('');
  });
  return `${lines.join('\n')}\n`;
}

function main(argv: string[]): number {
  const command = argv[0];
  if (command === '--check') {
    const expected = renderSkillMarkdown();
    const actual = fs.existsSync(SKILL_MARKDOWN_PATH) ? fs.readFileSync(SKILL_MARKDOWN_PATH, 'utf8') : null;
    if (actual === expected) {
      console.log('skill render check: OK');
      return 0;
    }
    console.error(`skill render check: OUT OF DATE (SKILL.md ${actual === null ? 'missing' : 'content differs'})`);
    return 1;
  }
  if (command === undefined) {
    fs.writeFileSync(SKILL_MARKDOWN_PATH, renderSkillMarkdown(), 'utf8');
    console.log(`skill written: ${SKILL_MARKDOWN_PATH}`);
    return 0;
  }
  console.error('usage: node v2/skills/test-case-design/render.ts [--check]');
  return 2;
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) process.exit(main(process.argv.slice(2)));
