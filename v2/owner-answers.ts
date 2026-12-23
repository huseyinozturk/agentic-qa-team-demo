// Owner answers as a citable source (real, Phase 1c of
// docs/adr/startup-onboarding-roadmap.md).
//
// An owner's answer to a clarification, or an approved discovery, is a
// requirement. It lives in `inputs/docs/owner-answers.json`, next to the other
// documents, so every role that may read `inputs/docs/` sees it and no jail
// scope grows. Document intake indexes only .md and .txt files, so this file
// is never parsed as prose; its active entries enter the statement inventory
// under the reserved prefix `OWNER-ANS` (`OWNER-ANS A1`).
//
// Entries are never deleted and ids are never reused: a revoked answer stays
// in the file as `revoked` and leaves the inventory, so a case that still cites
// it is refused instead of silently pointing at another answer.
//
// This module is pure: it parses, validates and compares. Writing goes through
// v2/owner-answer-changes.ts, one transaction per change. Reads fail closed on
// a symlink, a special file, an oversized file, invalid UTF-8 or JSON, a
// prototype key, an unknown field, a gap in the ids or a hash that does not
// match its answer.
import crypto from 'node:crypto';
import type { StatementEntry } from './orchestrator/workspace.ts';
import { readOptionalRegularFileBytes } from './orchestrator/safe-fs.ts';
import { OWNER_ANSWER_PREFIX, UNSAFE_TEXT_RE } from './profile.ts';
import type { AreaCasesOutput, TestCase } from './schemas.ts';

export { OWNER_ANSWER_PREFIX } from './profile.ts';

/** Workspace-relative path of the source file. */
export const OWNER_ANSWERS_FILE = 'inputs/docs/owner-answers.json';
/** The same file as the statement inventory names it (relative to `inputs/`). */
export const OWNER_ANSWERS_SOURCE = 'docs/owner-answers.json';
export const MAX_OWNER_ANSWERS_BYTES = 2 * 1024 * 1024;
export const MAX_OWNER_ANSWERS = 2000;
export const MAX_OWNER_ANSWER_CHARS = 2000;
export const MAX_OWNER_QUESTION_CHARS = 1000;

export const OWNER_ANSWER_ORIGINS = ['discovery', 'clarification'] as const;
export type OwnerAnswerOrigin = (typeof OWNER_ANSWER_ORIGINS)[number];
export type OwnerAnswerStatus = 'active' | 'revoked';

export type OwnerAnswerEntry = {
  /** `OWNER-ANS A<n>`; the n-th entry of the file, never reused. */
  id: string;
  origin: OwnerAnswerOrigin;
  /** The question or finding this answers, e.g. `suppliers:C1` or `disc-001`. */
  origin_ref: string;
  question: string;
  /** The confirmed requirement statement, redacted before it was written. */
  answer: string;
  approved_by: string;
  approved_at: string;
  status: OwnerAnswerStatus;
  /** SHA-256 of `answer`; the statement inventory carries the same hash. */
  sha256: string;
};

export type OwnerAnswers = { version: 1; entries: OwnerAnswerEntry[] };

export const OWNER_ANSWER_ID_RE = /^OWNER-ANS A[1-9]\d{0,5}$/;
const OWNER_ANSWER_CITATION_RE = /(?<![A-Za-z0-9_-])OWNER-ANS A\d+/g;
const ORIGIN_REF_RE = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/;
/** An answer is a requirement: only a person can approve one, never an agent or a policy. */
const APPROVER_RE = /^human:[A-Za-z0-9][A-Za-z0-9._@+-]{0,119}$/;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ENTRY_KEYS = ['id', 'origin', 'origin_ref', 'question', 'answer', 'approved_by', 'approved_at', 'status', 'sha256'] as const;

export function answerSha256(answer: string): string {
  return crypto.createHash('sha256').update(answer).digest('hex');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** The first prototype key anywhere in a parsed JSON value, or null. */
export function prototypeKeyPath(value: unknown, label = '$'): string | null {
  if (Array.isArray(value)) {
    for (const [index, entry] of value.entries()) {
      const found = prototypeKeyPath(entry, `${label}[${index}]`);
      if (found) return found;
    }
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  for (const key of Object.keys(value)) {
    if (PROTOTYPE_KEYS.has(key)) return `${label}.${key}`;
    const found = prototypeKeyPath((value as Record<string, unknown>)[key], `${label}.${key}`);
    if (found) return found;
  }
  return null;
}

/** One trimmed, bounded line without control, bidi, invisible or broken characters. */
export function safeLineProblem(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return 'must be a string';
  if (value.trim() === '') return 'must not be empty';
  if (value.trim() !== value) return 'must not start or end with white space';
  if (value.length > max) return `must be at most ${max} characters`;
  if (UNSAFE_TEXT_RE.test(value) || /\p{Cs}/u.test(value)) {
    return 'must be a single-line string without control, bidi or invisible characters';
  }
  return null;
}

export function approverProblem(value: unknown): string | null {
  return typeof value === 'string' && APPROVER_RE.test(value)
    ? null
    : 'must name a person as human:<name> (letters, digits and . _ @ + -)';
}

export function originRefProblem(value: unknown): string | null {
  return typeof value === 'string' && ORIGIN_REF_RE.test(value)
    ? null
    : 'must be an identifier such as "suppliers:C1" or "disc-001"';
}

function timestampProblem(value: unknown): string | null {
  if (typeof value !== 'string' || !ISO_TIMESTAMP_RE.test(value)) return 'must be an ISO-8601 UTC timestamp';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString() !== value ? 'must be an ISO-8601 UTC timestamp' : null;
}

export function validateOwnerAnswers(raw: unknown): { ok: true; value: OwnerAnswers } | { ok: false; errors: string[] } {
  const proto = prototypeKeyPath(raw);
  if (proto) return { ok: false, errors: [`contains forbidden prototype key ${proto}`] };
  if (!isPlainObject(raw)) return { ok: false, errors: ['must be a JSON object'] };
  const errors: string[] = [];
  for (const key of Object.keys(raw)) if (key !== 'version' && key !== 'entries') errors.push(`unknown field "${key}"`);
  if (raw.version !== 1) errors.push('version must be 1');
  if (!Array.isArray(raw.entries)) return { ok: false, errors: [...errors, 'entries must be an array'] };
  if (raw.entries.length > MAX_OWNER_ANSWERS) return { ok: false, errors: [...errors, `more than ${MAX_OWNER_ANSWERS} entries`] };
  const entries: OwnerAnswerEntry[] = [];
  for (const [index, entry] of raw.entries.entries()) {
    const where = `entries[${index}]`;
    if (!isPlainObject(entry)) {
      errors.push(`${where} must be an object`);
      continue;
    }
    for (const key of Object.keys(entry)) {
      if (!(ENTRY_KEYS as readonly string[]).includes(key)) errors.push(`${where} has unknown field "${key}"`);
    }
    const check = (field: string, problem: string | null): void => {
      if (problem) errors.push(`${where}.${field} ${problem}`);
    };
    const expectedId = `${OWNER_ANSWER_PREFIX} A${index + 1}`;
    check('id', entry.id === expectedId ? null : `must be "${expectedId}": entries are numbered in order and never removed`);
    check('origin', (OWNER_ANSWER_ORIGINS as readonly unknown[]).includes(entry.origin) ? null : 'must be discovery or clarification');
    check('origin_ref', originRefProblem(entry.origin_ref));
    check('question', safeLineProblem(entry.question, MAX_OWNER_QUESTION_CHARS));
    check('answer', safeLineProblem(entry.answer, MAX_OWNER_ANSWER_CHARS));
    check('approved_by', approverProblem(entry.approved_by));
    check('approved_at', timestampProblem(entry.approved_at));
    check('status', entry.status === 'active' || entry.status === 'revoked' ? null : 'must be active or revoked');
    check(
      'sha256',
      typeof entry.answer === 'string' && entry.sha256 === answerSha256(entry.answer) ? null : 'does not match the answer',
    );
    entries.push(Object.fromEntries(ENTRY_KEYS.map((key) => [key, entry[key]])) as unknown as OwnerAnswerEntry);
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: { version: 1, entries } };
}

/** The file content, validated once more so an invalid source can never be written. */
export function serializeOwnerAnswers(answers: OwnerAnswers): string {
  const checked = validateOwnerAnswers(answers);
  if ('errors' in checked) throw new Error(`refusing to write invalid owner answers: ${checked.errors.slice(0, 5).join('; ')}`);
  const text = JSON.stringify(checked.value, null, 2) + '\n';
  if (Buffer.byteLength(text) > MAX_OWNER_ANSWERS_BYTES) {
    throw new Error(`refusing to write owner answers: the file would exceed ${MAX_OWNER_ANSWERS_BYTES} bytes`);
  }
  return text;
}

/** Parse a JSON file of orchestrator-owned data strictly: UTF-8, JSON, no silent repair. */
export function parseStrictJson(bytes: Buffer, label: string): unknown {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error(`${label} is not valid UTF-8 (fail-closed)`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${label} is not valid JSON (fail-closed)`);
  }
}

/** Pure read. A workspace without the file has no owner answers (`null`); anything unreadable throws. */
export function loadOwnerAnswersFailClosed(workspaceDir: string): OwnerAnswers | null {
  let bytes: Buffer | null;
  try {
    bytes = readOptionalRegularFileBytes(workspaceDir, OWNER_ANSWERS_FILE, { maxBytes: MAX_OWNER_ANSWERS_BYTES });
  } catch (error) {
    throw new Error(`${OWNER_ANSWERS_FILE} is unreadable or unsafe (fail-closed): ${(error as Error).message}`);
  }
  if (bytes === null) return null;
  const checked = validateOwnerAnswers(parseStrictJson(bytes, OWNER_ANSWERS_FILE));
  if ('errors' in checked) {
    throw new Error(`${OWNER_ANSWERS_FILE} is corrupt or invalid (fail-closed): ${checked.errors.slice(0, 5).join('; ')}`);
  }
  return checked.value;
}

// ---------------------------------------------------------------- statement inventory

export function isOwnerAnswerStatementId(id: string): boolean {
  return id === OWNER_ANSWER_PREFIX || id.startsWith(`${OWNER_ANSWER_PREFIX} `);
}

/** The active answers as inventory statements. A revoked answer is no requirement. */
export function ownerAnswerStatements(answers: OwnerAnswers | null): StatementEntry[] {
  return (answers?.entries ?? [])
    .filter((entry) => entry.status === 'active')
    .map((entry) => ({
      id: entry.id,
      file: OWNER_ANSWERS_SOURCE,
      text: entry.answer,
      sha256: entry.sha256,
      status: 'current' as const,
      origin: entry.origin,
    }));
}

/**
 * The inventory and the source file must tell the same story: every active
 * answer is in the inventory with its text, and nothing else uses the reserved
 * prefix. A file changed without v2/owner-answer-changes.ts stops the run.
 */
export function assertOwnerAnswerInventory(workspaceDir: string, inventory: readonly StatementEntry[]): OwnerAnswers | null {
  const answers = loadOwnerAnswersFailClosed(workspaceDir);
  const fromFile = ownerAnswerStatements(answers);
  const expected = new Map(fromFile.map((statement) => [statement.id, statement]));
  const problems: string[] = [];
  for (const statement of inventory) {
    if (!isOwnerAnswerStatementId(statement.id)) continue;
    const answer = expected.get(statement.id);
    if (!answer) problems.push(`${statement.id} is no active owner answer`);
    else if (answer.text !== statement.text || answer.sha256 !== statement.sha256 || statement.status !== 'current') {
      problems.push(`${statement.id} differs from ${OWNER_ANSWERS_FILE}`);
    }
    expected.delete(statement.id);
  }
  for (const id of expected.keys()) problems.push(`${id} is missing from the inventory`);
  if (problems.length > 0) {
    throw new Error(
      `inputs/statement-inventory.json and ${OWNER_ANSWERS_FILE} disagree (fail-closed): ${problems.slice(0, 5).join('; ')}; restore the answers file if it was lost, then run intake-requirements to rebuild the inventory from it`,
    );
  }
  return answers;
}

// ---------------------------------------------------------------- staleness

/** Every owner answer a JSON value refers to, also inside a rule id or a derivation text. */
export function citedOwnerAnswers(value: unknown): string[] {
  const text = JSON.stringify(value) ?? '';
  return [...new Set(text.match(OWNER_ANSWER_CITATION_RE) ?? [])].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
}

/** Hashes of the owner answers an area's cases cite, recorded on its `analyst:<area>` job. */
export function ownerAnswerHashes(value: unknown, statements: readonly StatementEntry[]): Record<string, string> | undefined {
  const byId = new Map(statements.map((statement) => [statement.id, statement]));
  const entries = citedOwnerAnswers(value).flatMap((id): Array<[string, string]> => {
    const statement = byId.get(id);
    return statement ? [[id, statement.sha256 ?? answerSha256(statement.text)]] : [];
  });
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** The answers that are requirements today, by id. */
export function activeOwnerAnswers(answers: OwnerAnswers | null): Map<string, OwnerAnswerEntry> {
  return new Map((answers?.entries ?? []).filter((entry) => entry.status === 'active').map((entry) => [entry.id, entry]));
}

export type ActiveAnswerHashes = ReadonlyMap<string, string>;

export function activeAnswerHashes(answers: OwnerAnswers | null): ActiveAnswerHashes {
  return new Map([...activeOwnerAnswers(answers)].map(([id, entry]) => [id, entry.sha256]));
}

/**
 * The cited answers that no longer say what the cases were written for: changed
 * or revoked since, or never recorded. An answer without a recorded hash counts
 * as changed, because nothing proves which text the case answered.
 */
export function changedOwnerAnswers(value: unknown, recorded: unknown, active: ActiveAnswerHashes): string[] {
  const hashes = isPlainObject(recorded) ? recorded : {};
  return citedOwnerAnswers(value).filter((id) => {
    const current = active.get(id);
    return current === undefined || !Object.hasOwn(hashes, id) || hashes[id] !== current;
  });
}

/** `changedOwnerAnswers` per case: a case also depends on the answers its rules cite. */
export function casesWithChangedAnswers(
  area: Pick<AreaCasesOutput, 'rules' | 'cases'>,
  recorded: unknown,
  active: ActiveAnswerHashes,
): Map<string, string[]> {
  const rules = new Map((Array.isArray(area.rules) ? area.rules : []).map((rule) => [rule?.rule_id, rule]));
  const out = new Map<string, string[]>();
  for (const testCase of (Array.isArray(area.cases) ? area.cases : []) as TestCase[]) {
    if (!testCase || typeof testCase.id !== 'string') continue;
    const covered = (Array.isArray(testCase.covers_rules) ? testCase.covers_rules : []).map((id) => rules.get(id) ?? null);
    const changed = changedOwnerAnswers([testCase, covered], recorded, active);
    if (changed.length > 0) out.set(testCase.id, changed);
  }
  return out;
}

// ---------------------------------------------------------------- listing

function cell(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/`/g, '\\`');
}

export function renderOwnerAnswersMarkdown(entries: readonly OwnerAnswerEntry[]): string {
  const lines = ['# Owner answers', '', '| ID | Status | Answers | Question | Answer | Approved by | Approved at |', '| --- | --- | --- | --- | --- | --- | --- |'];
  if (entries.length === 0) lines.push('| _None_ | - | - | - | - | - | - |');
  for (const entry of entries) {
    lines.push(
      `| ${entry.id} | ${entry.status} | ${entry.origin} ${cell(entry.origin_ref)} | ${cell(entry.question)} | ${cell(entry.answer)} | ${cell(entry.approved_by)} | ${entry.approved_at} |`,
    );
  }
  return lines.join('\n') + '\n';
}
