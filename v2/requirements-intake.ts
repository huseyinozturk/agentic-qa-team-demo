// Ticket #225: requirements intake from free-text documents and tickets
// (docs/real-world-adoption.md sections 2 and 3).
//
// The bench source documents were written with tags (`§1.2`, `D3`, `AC1`) so a
// deterministic matcher could find every requirement. Real teams write free
// prose, bullet lists, tables and tracker tickets instead. This module keeps
// the bench extraction byte-for-byte compatible in `tagged-only` mode while
// adding deterministic free-text Markdown/plain-text parsing, real-world
// ticket intake, fail-closed workspace ingestion and an atomic statement
// inventory rebuild.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROOT } from '../control/lib.ts';
import type { StatementEntry } from './orchestrator/workspace.ts';
import { readOptionalRegularFileBytes, writeRegularFile } from './orchestrator/safe-fs.ts';
import {
  OWNER_ANSWERS_FILE,
  OWNER_ANSWERS_SOURCE,
  OWNER_ANSWER_PREFIX,
  assertOwnerAnswerInventory,
  isOwnerAnswerStatementId,
  loadOwnerAnswersFailClosed,
  ownerAnswerStatements,
  type OwnerAnswers,
} from './owner-answers.ts';
import { SOURCE_FRESHNESS, isSourceFreshness, type SourceFreshness } from './profile.ts';
import { PATTERNS as REDACT_PATTERNS, redact } from '../scripts/redact.ts';

export const INTAKE_MODES = ['auto', 'free-text', 'tagged-only'] as const;
export type IntakeMode = (typeof INTAKE_MODES)[number];

export const MAX_INTAKE_FILE_BYTES = 2 * 1024 * 1024;
// Rollback snapshots also cover files intake writes itself (the statement
// inventory, the verify stamp), which may exceed the per-input cap.
const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;
const MAX_TICKET_KEY_LENGTH = 64;
const MAX_STATEMENT_ID_LENGTH = 240;
// Ticket keys that would share a statement ID prefix with a document.
const RESERVED_TICKET_KEYS = new Set(['PRD', 'API', 'DESIGN-NOTES', 'DESIGN', 'DOC', OWNER_ANSWER_PREFIX]);
const INVENTORY_FILE = 'inputs/statement-inventory.json';

const FORBIDDEN_TEXT_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]|[^\S ]/u;
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// Exact tagged-line formats used by the bench sources since Day 1.
const DOC_TAG_LINE_RE = /^\s*(?:[-*]\s+)?(?:\*\*)?(§\d+\.\d+)(?:\*\*)?[:\s-]+(.+)$/;
const DESIGN_TAG_LINE_RE = /^\s*(?:[-*]\s+)?(?:\*\*)?(D\d+)(?:\*\*)?[:\s-]+(.+)$/;
const TICKET_AC_RE = /^\s*(AC\d+)[:\s-]+(.+)$/;

const BENCH_DOC_SPECS: Array<{ file: string; prefix: string }> = [
  { file: 'docs/prd.md', prefix: 'PRD' },
  { file: 'docs/api-spec.md', prefix: 'API' },
  { file: 'docs/design-notes.md', prefix: 'DESIGN-NOTES' },
];

export type IntakeTicket = {
  key: string;
  title?: string;
  summary?: string;
  description?: string;
  body?: string;
  acceptance_criteria?: string[];
  [key: string]: unknown;
};

export type FreeTextDocumentOptions = {
  file: string;
  prefix: string;
  skipTaggedLines?: boolean;
};

export type IntakeRequirementsOptions = {
  mode?: IntakeMode | string;
  docs?: string[];
  designs?: string[];
  ticketsFile?: string;
  replace?: boolean;
  /** Optional statement-prefix overrides keyed by workspace-relative doc path (docs/... or designs/...). */
  prefixes?: Record<string, string>;
  /** Freshness of every document and design ingested by this call (CLI `--status`). */
  status?: SourceFreshness | string;
  /** Freshness per workspace-relative doc path (docs/... or designs/...); it wins over `status`. */
  statuses?: Record<string, SourceFreshness>;
};

export type IntakeRequirementsResult = {
  workspaceDir: string;
  mode: IntakeMode;
  inventoryPath: string;
  totalStatements: number;
  taggedCount: number;
  freeTextCount: number;
  filesIndexed: number;
  ingestedDocs: string[];
  ingestedDesigns: string[];
  ingestedTicketCount: number;
  warnings: string[];
  statements: StatementEntry[];
};

// ---------------------------------------------------------------- shared helpers

function sha256Hex(value: string | Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function findPrototypeKey(value: unknown, label = '$'): string | null {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const found = findPrototypeKey(value[i], `${label}[${i}]`);
      if (found) return found;
    }
    return null;
  }
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (PROTOTYPE_KEYS.has(key)) return `${label}.${key}`;
      const found = findPrototypeKey((value as Record<string, unknown>)[key], `${label}.${key}`);
      if (found) return found;
    }
  }
  return null;
}

function assertNoPrototypeKeys(value: unknown, label: string): void {
  const found = findPrototypeKey(value, label);
  if (found) throw new Error(`${label} contains forbidden prototype key ${found}`);
}

function decodeStrictUtf8(bytes: Buffer, label: string, opts: { json?: boolean } = {}): string {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error(`${label} is not valid UTF-8`);
  }
  if (text.startsWith('\uFEFF')) {
    throw new Error(`${label} must not start with a UTF-8 BOM${opts.json ? ' (not valid JSON)' : ''}`);
  }
  if (text.includes('\0')) {
    throw new Error(`${label} contains NUL bytes`);
  }
  return text;
}

function parseJsonStrict(text: string, label: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
}

const INTAKE_KEY_VALUE_RE = /\b((?:api[_-]?key|token|secret|password|passwd)\s*([=:])\s*)([^\s'",;]+)/gi;
const PLAIN_PROSE_WORD_RE = /^[A-Za-z][a-z]{0,14}$/;

/**
 * Redact secrets in requirements prose and ticket text without corrupting
 * ordinary English specifications such as "Password: must be at least 12
 * characters" or "Token: expires after 15 minutes". JWTs, Authorization
 * headers, vendor-prefixed keys and `key=value` assignments are always
 * redacted; `key: value` is left alone only when `value` is a short plain
 * alphabetic word immediately followed by lowercase prose.
 */
function redactIntakeText(text: string): string {
  let out = text;
  for (const { name, re } of REDACT_PATTERNS) {
    if (name === 'key-value') {
      out = out.replace(INTAKE_KEY_VALUE_RE, (full, prefix: string, sep: string, value: string, offset: number, source: string) => {
        if (sep === ':' && PLAIN_PROSE_WORD_RE.test(value)) {
          const rest = source.slice(offset + full.length);
          if (/^\s+[a-z]/.test(rest)) return full;
        }
        return `${prefix}[REDACTED:key-value]`;
      });
      continue;
    }
    out = out.replace(re, (...m) => {
      const prefix = typeof m[1] === 'string' && !/^\d+$/.test(m[1]) ? m[1] : '';
      return `${prefix}[REDACTED:${name}]`;
    });
  }
  return out;
}

export function redactedSingleLine(value: string): string {
  return redactIntakeText(value).replace(/\s+/g, ' ').trim();
}

/**
 * Tagged statement text outside `tagged-only` mode. `tagged-only` keeps the
 * bench text exactly; the real-world modes redact it like free text, so a
 * secret on a tagged line never reaches the statement inventory.
 */
function redactedTaggedText(value: string): string {
  return redactIntakeText(value.trim()).trim();
}

function hasWordToken(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text);
}

function assertStatementIdLength(id: string): void {
  if (id.length > MAX_STATEMENT_ID_LENGTH) {
    throw new Error(
      `statement ID "${id.slice(0, 60)}..." exceeds ${MAX_STATEMENT_ID_LENGTH} characters; shorten the file path or ticket key (fail-closed)`,
    );
  }
}

function isSubstantive(text: string): boolean {
  const nonPunctuation = text.replace(/[^\p{L}\p{N}]/gu, '');
  return nonPunctuation.length >= 3;
}

function isMdOrTxt(name: string): boolean {
  return name.endsWith('.md') || name.endsWith('.txt');
}

function inside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// ---------------------------------------------------------------- mode validation

/**
 * Validate an intake mode. `undefined` defaults to `auto` for the intake API
 * and CLI; non-strings, prototype keys and unknown modes are refused.
 */
export function validateIntakeMode(raw: unknown): IntakeMode {
  if (raw === undefined) return 'auto';
  if (typeof raw !== 'string') {
    throw new Error(`invalid intake mode "${String(raw)}" (allowed: ${INTAKE_MODES.join(', ')})`);
  }
  if (PROTOTYPE_KEYS.has(raw) || !(INTAKE_MODES as readonly string[]).includes(raw)) {
    throw new Error(`invalid intake mode "${raw}" (allowed: ${INTAKE_MODES.join(', ')})`);
  }
  return raw as IntakeMode;
}

// ---------------------------------------------------------------- Markdown / plain-text parser

type PreparedLine = {
  /** 1-based line number in the source document. */
  no: number;
  /** Original source line (without line terminator). */
  raw: string;
  /** Line after removing HTML comments; meaningless when `skip` is true. */
  text: string;
  /** Frontmatter, fenced code, comment-only lines and tagged lines (when requested). */
  skip: boolean;
  /** A comment-only line is invisible Markdown and does not split a paragraph. */
  transparent?: boolean;
  /** Set on the text line of a Setext heading (its underline is skipped). */
  heading?: { level: number; title: string };
};

function splitTextLines(text: string): string[] {
  return text.replace(/\r\n?/g, '\n').split('\n');
}

function prepareLines(text: string): PreparedLine[] {
  const rawLines = splitTextLines(text);
  const prepared: PreparedLine[] = [];

  // YAML frontmatter is skipped only when closed; an unclosed opening rule is
  // left to the horizontal-rule check so it cannot swallow the document.
  let frontmatterEnd = -1;
  if (rawLines.length > 0 && rawLines[0].trim() === '---') {
    for (let i = 1; i < rawLines.length; i += 1) {
      if (rawLines[i].trim() === '---') {
        frontmatterEnd = i;
        break;
      }
    }
  }

  let fence: { char: string; length: number; indent: number } | null = null;
  let inComment = false;

  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i];
    const no = i + 1;

    if (i <= frontmatterEnd) {
      prepared.push({ no, raw, text: '', skip: true });
      continue;
    }

    if (fence !== null) {
      const close = /^([ \t]*)(`{3,}|~{3,})[ \t]*$/.exec(raw);
      if (close && close[1].length <= fence.indent + 3 && close[2][0] === fence.char && close[2].length >= fence.length) {
        fence = null;
      }
      prepared.push({ no, raw, text: '', skip: true });
      continue;
    }

    // Strip inline and multi-line HTML comments while preserving any text
    // outside the comment markers on the same line.
    let remaining = raw;
    let output = '';
    let hadComment = false;
    while (remaining.length > 0) {
      if (inComment) {
        hadComment = true;
        const endIdx = remaining.indexOf('-->');
        if (endIdx < 0) {
          remaining = '';
          break;
        }
        remaining = remaining.slice(endIdx + 3);
        inComment = false;
        continue;
      }
      const startIdx = remaining.indexOf('<!--');
      if (startIdx < 0) {
        output += remaining;
        remaining = '';
        break;
      }
      const before = output + remaining.slice(0, startIdx);
      const after = remaining.slice(startIdx + 4);
      const endIdx = after.indexOf('-->');
      if (endIdx < 0) {
        if (before.trim() !== '') {
          // An unclosed `<!--` after other text on the same line (prose or
          // inline code that mentions the marker) is literal text, not the
          // start of a comment block that would hide the rest of the document.
          output += remaining;
          remaining = '';
          break;
        }
        hadComment = true;
        output = before;
        inComment = true;
        remaining = '';
        break;
      }
      hadComment = true;
      output = before;
      remaining = after.slice(endIdx + 3);
    }
    if (hadComment && output.trim() === '') {
      prepared.push({ no, raw, text: output, skip: true, transparent: true });
      continue;
    }

    const fenceOpen = /^([ \t]*)(`{3,}|~{3,})(.*)$/.exec(output);
    // CommonMark §4.5: a backtick fence info string cannot contain backticks
    // (otherwise a line starting with ```inline code``` returns 200 would open
    // an unclosed fence and swallow the rest of the document).
    if (fenceOpen && !(fenceOpen[2][0] === '`' && fenceOpen[3].includes('`'))) {
      fence = { char: fenceOpen[2][0], length: fenceOpen[2].length, indent: fenceOpen[1].length };
      prepared.push({ no, raw, text: output, skip: true });
      continue;
    }

    prepared.push({ no, raw, text: output, skip: false });
  }

  return prepared;
}

function isHorizontalRule(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || !/^[-*_ \t]+$/.test(trimmed)) return false;
  const compact = trimmed.replace(/[ \t]/g, '');
  return /^(?:-{3,}|\*{3,}|_{3,})$/.test(compact);
}

function matchHeading(text: string): { level: number; title: string } | null {
  const m = /^ {0,3}(#{1,6})[ \t]+(.*)$/.exec(text);
  if (!m) return null;
  const title = m[2].replace(/[ \t]+#+[ \t]*$/, '').trim();
  return { level: m[1].length, title };
}

function updateHeadingStack(stack: string[], level: number, title: string): string {
  stack[level - 1] = title;
  for (let i = level; i < stack.length; i += 1) stack[i] = '';
  while (stack.length > 0 && stack[stack.length - 1] === '') stack.pop();
  return stack.filter((part) => part.length > 0).join(' > ');
}

const SETEXT_UNDERLINE_RE = /^ {0,3}(=+|-+)[ \t]*$/;

/** True when the visible line before `index` ends a block (or there is none). */
function startsBlock(lines: PreparedLine[], index: number): boolean {
  for (let k = index - 1; k >= 0; k -= 1) {
    const previous = lines[k];
    if (previous.skip) {
      if (previous.transparent) continue;
      return true;
    }
    const text = previous.text;
    return text.trim() === '' || isHorizontalRule(text) || matchHeading(text) !== null || previous.heading !== undefined;
  }
  return true;
}

/**
 * Mark single-line Setext headings (`Title` followed by `===` or `---`) so
 * their text becomes a section heading instead of a statement and the
 * underline is skipped. Only a line that starts a block qualifies, so a list
 * continuation or the last line of a longer paragraph followed by `---` keeps
 * its earlier meaning (paragraph text and a horizontal rule), and so does a
 * sentence ending in `.`, `!` or `?` above a `---` underline.
 */
function markSetextHeadings(lines: PreparedLine[]): void {
  for (let k = 1; k < lines.length; k += 1) {
    const underline = lines[k];
    if (underline.skip) continue;
    const match = SETEXT_UNDERLINE_RE.exec(underline.text);
    if (!match) continue;
    const candidate = lines[k - 1];
    if (candidate.skip || candidate.heading) continue;
    const text = candidate.text;
    if (text.trim() === '' || leadingIndent(text) > 3) continue;
    if (isHorizontalRule(text) || matchHeading(text) || matchBullet(text) || stripBlockquoteMarkers(text).matched) continue;
    if (DOC_TAG_LINE_RE.test(text) || DESIGN_TAG_LINE_RE.test(text)) continue;
    if (isTableLineAt(lines, k - 1) || looksLikeStandaloneTableRow(text)) continue;
    if (!startsBlock(lines, k - 1)) continue;
    // A `---` under a full sentence is far more often a separator (plain-text
    // documents use it that way) than a heading; keeping the sentence as a
    // statement never silently drops a requirement.
    if (match[1][0] === '-' && /[.!?]$/.test(text.trim())) continue;
    candidate.heading = { level: match[1][0] === '=' ? 1 : 2, title: text.trim() };
    underline.skip = true;
  }
}

function prepareDocumentLines(text: string): PreparedLine[] {
  const prepared = prepareLines(text);
  markSetextHeadings(prepared);
  return prepared;
}

function sectionByLineNumber(text: string): Map<number, string> {
  const prepared = prepareDocumentLines(text);
  const sections = new Map<number, string>();
  const stack: string[] = [];
  let section = '';
  for (const line of prepared) {
    if (!line.skip) {
      const heading = line.heading ?? matchHeading(line.text);
      if (heading) section = updateHeadingStack(stack, heading.level, heading.title);
    }
    sections.set(line.no, section);
  }
  return sections;
}

function containsUnescapedPipe(line: string): boolean {
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === '\\') {
      i += 1;
      continue;
    }
    if (line[i] === '`') {
      // Backtick code spans may contain pipes; skip through the closing span.
      const end = line.indexOf('`', i + 1);
      if (end < 0) break;
      i = end;
      continue;
    }
    if (line[i] === '|') return true;
  }
  return false;
}

function splitTableRow(line: string): string[] {
  let value = line.trim();
  if (value.startsWith('|')) value = value.slice(1);
  if (value.endsWith('|') && !value.endsWith('\\|')) value = value.slice(0, -1);
  const cells: string[] = [];
  let current = '';
  let inCode = false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === '\\' && value[i + 1] === '|') {
      current += '|';
      i += 1;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function isTableSeparator(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.includes('|')) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell.trim()));
}

function looksLikeStandaloneTableRow(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.startsWith('|') && trimmed.endsWith('|') && trimmed.length > 1 && containsUnescapedPipe(trimmed);
}

function isTableLineAt(lines: PreparedLine[], index: number): boolean {
  const current = lines[index];
  if (!current || current.skip) return false;
  const text = current.text;
  if (isTableSeparator(text)) return true;
  if (!containsUnescapedPipe(text)) return false;
  if (looksLikeStandaloneTableRow(text)) return true;
  const next = lines[index + 1];
  return Boolean(next && !next.skip && isTableSeparator(next.text));
}

function formatTableRow(headerCells: string[] | null, cells: string[]): string {
  const parts: string[] = [];
  for (let i = 0; i < cells.length; i += 1) {
    // Redact header and cell individually before joining with ": " so a column
    // titled "Password" or "Token" never triggers key-value redaction on prose
    // cell text that had no ":" or "=" in the source.
    const value = redactIntakeText(cells[i].trim()).replace(/\s+/g, ' ').trim();
    if (!value) continue;
    const header = headerCells && headerCells[i]
      ? redactIntakeText(headerCells[i].trim()).replace(/\s+/g, ' ').trim()
      : '';
    parts.push(header ? `${header}: ${value}` : value);
  }
  return parts.join('; ');
}

function matchBullet(text: string): { indent: number; content: string } | null {
  const m = /^(\s*)(?:[-*+]|\d+[.)])[ \t]+(.*)$/.exec(text);
  if (!m) return null;
  return { indent: m[1].length, content: m[2] };
}

function leadingIndent(text: string): number {
  const m = /^[ \t]*/.exec(text);
  return m ? m[0].length : 0;
}

function stripBlockquoteMarkers(text: string): { matched: boolean; content: string } {
  if (!/^\s*>/.test(text)) return { matched: false, content: '' };
  let rest = text.replace(/^\s*/, '');
  while (rest.startsWith('>')) {
    rest = rest.slice(1);
    if (rest.startsWith(' ')) rest = rest.slice(1);
    // Nested blockquotes may have up to three spaces before the next '>'.
    rest = rest.replace(/^ {0,3}(?=>)/, '');
  }
  return { matched: true, content: rest };
}

function normalizeStatementText(rawText: string): string {
  return redactIntakeText(rawText).replace(/\s+/g, ' ').trim();
}

/**
 * Extract atomic, citable requirement units from one Markdown/plain-text
 * document. Headings track provenance only; frontmatter, fenced code blocks,
 * HTML comments, horizontal rules, table separators and the header row of a
 * table are not statements. Every emitted text is redacted before it reaches
 * the statement inventory.
 */
export function extractFreeTextDocumentStatements(
  text: string,
  opts: FreeTextDocumentOptions,
): StatementEntry[] {
  if (typeof text !== 'string') throw new Error('document text must be a string');
  if (!opts || typeof opts !== 'object') throw new Error('free-text parser options are required');
  if (typeof opts.file !== 'string' || opts.file.trim() === '') throw new Error('file is required');
  if (typeof opts.prefix !== 'string' || opts.prefix.trim() === '') throw new Error('prefix is required');
  const file = opts.file;
  const prefix = opts.prefix;
  const skipTaggedLines = opts.skipTaggedLines === true;
  const prepared = prepareLines(text);
  if (skipTaggedLines) {
    for (const line of prepared) {
      if (!line.skip && (DOC_TAG_LINE_RE.test(line.text) || DESIGN_TAG_LINE_RE.test(line.text))) {
        line.skip = true;
      }
    }
  }
  markSetextHeadings(prepared);

  const entries: StatementEntry[] = [];
  let counter = 0;
  const stack: string[] = [];
  let section = '';

  const emit = (rawText: string, lineNo: number, emitOpts: { alreadyRedacted?: boolean } = {}): void => {
    const statementText = emitOpts.alreadyRedacted
      ? rawText.replace(/\s+/g, ' ').trim()
      : normalizeStatementText(rawText);
    if (!isSubstantive(statementText)) return;
    counter += 1;
    const id = `${prefix} P${counter}`;
    assertStatementIdLength(id);
    entries.push({
      id,
      file,
      text: statementText,
      kind: 'free-text',
      section,
      line: lineNo,
      sha256: sha256Hex(statementText),
    });
  };

  let i = 0;
  while (i < prepared.length) {
    const line = prepared[i];
    if (line.skip) {
      i += 1;
      continue;
    }
    const textLine = line.text;
    if (textLine.trim() === '') {
      i += 1;
      continue;
    }
    if (isHorizontalRule(textLine)) {
      i += 1;
      continue;
    }
    const heading = line.heading ?? matchHeading(textLine);
    if (heading) {
      section = updateHeadingStack(stack, heading.level, heading.title);
      i += 1;
      continue;
    }

    // Header row + separator row form a table; the header row is skipped and
    // data rows are formatted as "Column: value; Column: value".
    if (
      containsUnescapedPipe(textLine) &&
      i + 1 < prepared.length &&
      !prepared[i + 1].skip &&
      isTableSeparator(prepared[i + 1].text)
    ) {
      const headerCells = splitTableRow(textLine);
      i += 2;
      while (i < prepared.length) {
        const row = prepared[i];
        if (row.skip) {
          if (row.transparent) {
            i += 1;
            continue;
          }
          break;
        }
        if (row.text.trim() === '') break;
        if (isTableSeparator(row.text)) {
          i += 1;
          continue;
        }
        if (!containsUnescapedPipe(row.text)) break;
        emit(formatTableRow(headerCells, splitTableRow(row.text)), row.no, { alreadyRedacted: true });
        i += 1;
      }
      continue;
    }

    if (isTableSeparator(textLine)) {
      i += 1;
      continue;
    }
    if (looksLikeStandaloneTableRow(textLine)) {
      emit(formatTableRow(null, splitTableRow(textLine)), line.no, { alreadyRedacted: true });
      i += 1;
      continue;
    }

    const blockquote = stripBlockquoteMarkers(textLine);
    if (blockquote.matched) {
      const startNo = line.no;
      const parts: string[] = [];
      let j = i;
      while (j < prepared.length) {
        const current = prepared[j];
        if (current.skip) {
          if (current.transparent) {
            j += 1;
            continue;
          }
          break;
        }
        const parsed = stripBlockquoteMarkers(current.text);
        if (!parsed.matched) break;
        const content = parsed.content.trim();
        if (content === '') {
          if (parts.length > 0) break;
          j += 1;
          continue;
        }
        parts.push(content);
        j += 1;
      }
      if (parts.length > 0) emit(parts.join(' '), startNo);
      i = j > i ? j : i + 1;
      continue;
    }

    const bullet = matchBullet(textLine);
    if (bullet) {
      const startNo = line.no;
      const baseIndent = bullet.indent;
      const parts = [bullet.content.trim()];
      let j = i + 1;
      while (j < prepared.length) {
        const next = prepared[j];
        if (next.skip) {
          if (next.transparent) {
            j += 1;
            continue;
          }
          break;
        }
        const nextText = next.text;
        if (nextText.trim() === '') break;
        if (next.heading) break;
        if (isHorizontalRule(nextText)) break;
        if (matchHeading(nextText)) break;
        if (matchBullet(nextText)) break;
        if (stripBlockquoteMarkers(nextText).matched) break;
        if (isTableLineAt(prepared, j)) break;
        if (leadingIndent(nextText) > baseIndent) {
          parts.push(nextText.trim());
          j += 1;
        } else {
          break;
        }
      }
      emit(parts.join(' '), startNo);
      i = j;
      continue;
    }

    // Prose paragraph: join contiguous non-blank lines into one statement.
    const startNo = line.no;
    const parts: string[] = [];
    let j = i;
    while (j < prepared.length) {
      const current = prepared[j];
      if (current.skip) {
        if (current.transparent) {
          j += 1;
          continue;
        }
        break;
      }
      const currentText = current.text;
      if (currentText.trim() === '') break;
      if (j > i) {
        if (current.heading) break;
        if (isHorizontalRule(currentText)) break;
        if (matchHeading(currentText)) break;
        if (matchBullet(currentText)) break;
        if (stripBlockquoteMarkers(currentText).matched) break;
        if (isTableLineAt(prepared, j)) break;
      }
      parts.push(currentText.trim());
      j += 1;
    }
    if (parts.length > 0) emit(parts.join(' '), startNo);
    i = j > i ? j : i + 1;
  }

  return entries;
}

// ---------------------------------------------------------------- tickets

function validateSafeTicketKey(key: string, label: string): void {
  if (key.trim() !== key || /\s/.test(key) || FORBIDDEN_TEXT_RE.test(key) || key.length > MAX_TICKET_KEY_LENGTH) {
    throw new Error(`${label}.key must be a safe single-line string without whitespace (max ${MAX_TICKET_KEY_LENGTH} chars)`);
  }
  if (key.toLowerCase() === 'none') {
    throw new Error(`${label}.key "${key}" is reserved for specs with no linked tickets`);
  }
  if (/[,[\]]/.test(key)) {
    throw new Error(`${label}.key "${key}" must not contain ",", "[" or "]"`);
  }
  if (RESERVED_TICKET_KEYS.has(key)) {
    throw new Error(`${label}.key "${key}" is a reserved document statement prefix (${[...RESERVED_TICKET_KEYS].join(', ')})`);
  }
  if (redact(key).text !== key || redactIntakeText(key) !== key) {
    throw new Error(`${label}.key looks like a secret and would be redacted`);
  }
}

function validateTicketEntryForExtraction(
  ticket: unknown,
  label: string,
  mode: IntakeMode,
): IntakeTicket {
  if (!isPlainObject(ticket)) throw new Error(`${label} must be an object`);
  if (typeof ticket.key !== 'string' || ticket.key.trim() === '') {
    throw new Error(`${label}.key is required and must be a non-empty string`);
  }
  if (mode !== 'tagged-only') {
    validateSafeTicketKey(ticket.key, label);
  }
  for (const field of ['title', 'summary', 'description', 'body'] as const) {
    if (Object.hasOwn(ticket, field) && ticket[field] !== undefined && typeof ticket[field] !== 'string') {
      throw new Error(`${label}.${field} must be a string`);
    }
  }
  if (Object.hasOwn(ticket, 'acceptance_criteria') && ticket.acceptance_criteria !== undefined) {
    if (!Array.isArray(ticket.acceptance_criteria) || !ticket.acceptance_criteria.every((item) => typeof item === 'string')) {
      throw new Error(`${label}.acceptance_criteria must be an array of strings`);
    }
  }
  return ticket as IntakeTicket;
}

/**
 * Extract citable ticket statements. Tagged `AC\d+` lines keep the exact bench
 * IDs. In `auto` and `free-text` modes untagged acceptance criteria, free-text
 * descriptions/bodies and title/summary fallbacks become free-text statements.
 */
export function extractTicketStatements(
  tickets: IntakeTicket[],
  mode: IntakeMode = 'auto',
): StatementEntry[] {
  const resolvedMode = validateIntakeMode(mode);
  if (!Array.isArray(tickets)) throw new Error('tickets must be an array');
  const entries: StatementEntry[] = [];
  const file = 'tracker/all-tickets.json';
  const seenIds = new Set<string>();
  const pushUnique = (entry: StatementEntry): void => {
    assertStatementIdLength(entry.id);
    if (seenIds.has(entry.id)) {
      throw new Error(`duplicate statement ID "${entry.id}" in ${file}; statement IDs must be unique (fail-closed)`);
    }
    seenIds.add(entry.id);
    entries.push(entry);
  };

  for (const [index, rawTicket] of tickets.entries()) {
    const ticket = validateTicketEntryForExtraction(rawTicket, `tickets[${index}]`, resolvedMode);
    const key = ticket.key;
    const acceptanceCriteria = ticket.acceptance_criteria ?? [];

    if (resolvedMode === 'tagged-only') {
      for (const ac of acceptanceCriteria) {
        const match = TICKET_AC_RE.exec(ac);
        if (match) {
          entries.push({ id: `${key} ${match[1]}`, file, text: match[2].trim() });
        }
      }
      continue;
    }

    let statementCountBeforeDescription = 0;
    let freeIndex = 0;
    for (const ac of acceptanceCriteria) {
      const tagged = TICKET_AC_RE.exec(ac);
      if (tagged) {
        const statementText = redactedTaggedText(tagged[2]);
        if (!hasWordToken(statementText)) continue;
        pushUnique({
          id: `${key} ${tagged[1]}`,
          file,
          text: statementText,
          kind: 'tagged',
          sha256: sha256Hex(statementText),
        });
        statementCountBeforeDescription += 1;
      } else {
        const statementText = redactedSingleLine(ac);
        if (!isSubstantive(statementText)) continue;
        freeIndex += 1;
        pushUnique({
          id: `${key} AC-F${freeIndex}`,
          file,
          text: statementText,
          kind: 'free-text',
          sha256: sha256Hex(statementText),
        });
        statementCountBeforeDescription += 1;
      }
    }

    const description = typeof ticket.description === 'string' && ticket.description.trim() !== ''
      ? ticket.description
      : typeof ticket.body === 'string'
        ? ticket.body
        : '';
    let descriptionStatements: StatementEntry[] = [];
    if (description.length > 0) {
      descriptionStatements = extractFreeTextDocumentStatements(description, {
        file,
        prefix: key,
        skipTaggedLines: false,
      });
      for (const entry of descriptionStatements) pushUnique(entry);
    }

    if (statementCountBeforeDescription === 0 && descriptionStatements.length === 0) {
      const fallbackSource =
        typeof ticket.title === 'string' && ticket.title.trim() !== ''
          ? ticket.title
          : typeof ticket.summary === 'string'
            ? ticket.summary
            : '';
      const fallbackText = redactedSingleLine(fallbackSource);
      if (isSubstantive(fallbackText)) {
        pushUnique({
          id: `${key} P1`,
          file,
          text: fallbackText,
          kind: 'free-text',
          sha256: sha256Hex(fallbackText),
        });
      }
    }
  }

  return entries;
}

// ---------------------------------------------------------------- workspace document enumeration

function walkIntakeCategory(
  baseDir: string,
  relativeDir: 'docs' | 'designs',
): Array<{ rel: string; abs: string }> {
  const top = path.join(baseDir, relativeDir);
  let topStat: fs.Stats;
  try {
    topStat = fs.lstatSync(top);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    throw new Error(`${relativeDir} is unreadable: ${(error as Error).message}`);
  }
  if (topStat.isSymbolicLink() || !topStat.isDirectory()) {
    throw new Error(`refusing unsafe ${relativeDir} directory (symlink or not a directory)`);
  }
  const out: Array<{ rel: string; abs: string }> = [];
  const visit = (dirAbs: string, relDir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch (error) {
      throw new Error(`refusing unreadable directory ${relDir}: ${(error as Error).message}`);
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (FORBIDDEN_TEXT_RE.test(entry.name) || entry.name.trim() !== entry.name) {
        throw new Error(`refusing unsafe file name ${JSON.stringify(entry.name)} in ${relDir} (fail-closed)`);
      }
      const abs = path.join(dirAbs, entry.name);
      const rel = `${relDir}/${entry.name}`;
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(abs);
      } catch (error) {
        throw new Error(`${rel}: ${(error as Error).message}`);
      }
      if (stat.isSymbolicLink()) throw new Error(`refusing symlink in ${rel}`);
      if (stat.isDirectory()) {
        visit(abs, rel);
        continue;
      }
      if (!stat.isFile()) throw new Error(`${rel}: not a regular file`);
      if (isMdOrTxt(entry.name)) out.push({ rel, abs });
    }
  };
  visit(top, relativeDir);
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

function listIntakeDocumentFiles(baseDir: string): Array<{ rel: string; abs: string }> {
  return [...walkIntakeCategory(baseDir, 'docs'), ...walkIntakeCategory(baseDir, 'designs')];
}

function readIntakeFileText(baseDir: string, relative: string): string {
  let bytes: Buffer | null;
  try {
    bytes = readOptionalRegularFileBytes(baseDir, relative, { maxBytes: MAX_INTAKE_FILE_BYTES });
  } catch (error) {
    throw new Error(`${relative} is unreadable or unsafe (fail-closed): ${(error as Error).message}`);
  }
  if (bytes === null) throw new Error(`${relative} disappeared while it was read (fail-closed)`);
  return decodeStrictUtf8(bytes, relative);
}

function sanitizeDocSlug(relative: string): string {
  const withoutPrefix = relative.replace(/^docs\//, '');
  const withoutExt = withoutPrefix.replace(/\.(?:md|txt)$/, '');
  const segments = withoutExt
    .split('/')
    .map((segment) =>
      segment
        .toUpperCase()
        .replace(/[^A-Z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, ''),
    )
    .filter((segment) => segment.length > 0);
  return segments.length > 0 ? segments.join('/') : 'DOC';
}

function docPrefixFor(relative: string): string {
  const known = BENCH_DOC_SPECS.find((spec) => spec.file === relative);
  if (known) return known.prefix;
  return `DOC ${sanitizeDocSlug(relative)}`;
}

function designPrefixFor(relative: string): string {
  // Bench screen names (`cart`, `sign-in`) are kept exactly; other characters
  // become `-` so a statement ID never carries spaces or punctuation.
  const screen = relative
    .replace(/^designs\//, '')
    .replace(/\.(?:md|txt)$/, '')
    .split('/')
    .map((segment) => segment.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, ''))
    .filter((segment) => segment.length > 0)
    .join('/');
  return `DESIGN ${screen.length > 0 ? screen : 'DESIGN'}`;
}

/**
 * Claim a statement prefix for one document. Two documents that map to the
 * same prefix (`docs/foo bar.md` and `docs/foo-bar.md`, or `foo.md` and
 * `foo.txt`) are refused instead of numbered: an ordinal suffix would move an
 * existing document's IDs to another document as soon as a colliding file is
 * added, and every citation of the old IDs would silently point elsewhere.
 */
function claimPrefix(prefix: string, relative: string, used: Map<string, string>): string {
  const owner = used.get(prefix);
  if (owner !== undefined) {
    throw new Error(
      `statement prefix "${prefix}" is derived from both ${owner} and ${relative}; rename one so statement IDs stay stable (fail-closed)`,
    );
  }
  used.set(prefix, relative);
  return prefix;
}

// ---------------------------------------------------------------- statement inventory extraction

function countTaggedOnlyIndexedFiles(inputsDir: string): number {
  let count = 0;
  for (const { file } of BENCH_DOC_SPECS) {
    if (fs.existsSync(path.join(inputsDir, file))) count += 1;
  }
  const designsDir = path.join(inputsDir, 'designs');
  if (fs.existsSync(designsDir)) {
    count += fs.readdirSync(designsDir).filter((entry) => entry.endsWith('.md')).length;
  }
  return count;
}

function extractTaggedOnly(
  inputsDir: string,
  tickets: IntakeTicket[],
): StatementEntry[] {
  const entries: StatementEntry[] = [];

  for (const { file, prefix } of BENCH_DOC_SPECS) {
    const abs = path.join(inputsDir, file);
    if (!fs.existsSync(abs)) continue;
    for (const line of splitTextLines(fs.readFileSync(abs, 'utf8'))) {
      const match = DOC_TAG_LINE_RE.exec(line);
      if (match) {
        entries.push({ id: `${prefix} ${match[1]}`, file, text: match[2].trim() });
      }
    }
  }

  const designsDir = path.join(inputsDir, 'designs');
  if (fs.existsSync(designsDir)) {
    for (const name of fs.readdirSync(designsDir).filter((entry) => entry.endsWith('.md')).sort()) {
      const screen = name.replace(/\.md$/, '');
      const relative = `designs/${name}`;
      for (const line of splitTextLines(fs.readFileSync(path.join(designsDir, name), 'utf8'))) {
        const match = DESIGN_TAG_LINE_RE.exec(line);
        if (match) {
          entries.push({ id: `DESIGN ${screen} ${match[1]}`, file: relative, text: match[2].trim() });
        }
      }
    }
  }

  for (const ticket of tickets) {
    for (const ac of ticket.acceptance_criteria ?? []) {
      const match = TICKET_AC_RE.exec(ac);
      if (match) {
        entries.push({ id: `${ticket.key} ${match[1]}`, file: 'tracker/all-tickets.json', text: match[2].trim() });
      }
    }
  }

  return entries;
}

function extractTaggedDocumentsAndFreeText(
  inputsDir: string,
  tickets: IntakeTicket[],
  mode: 'auto' | 'free-text',
  warnings?: string[],
  prefixOverrides?: Record<string, string>,
): StatementEntry[] {
  const entries: StatementEntry[] = [];
  // A repeated ID (a tag used twice, or a ticket statement that matches a
  // document statement) is refused: dropping either one would silently lose a
  // requirement, and keeping both would make citations ambiguous.
  const seenIds = new Map<string, string>();
  const push = (entry: StatementEntry): void => {
    assertStatementIdLength(entry.id);
    const where = entry.line !== undefined ? `${entry.file}:${entry.line}` : entry.file;
    const first = seenIds.get(entry.id);
    if (first !== undefined) {
      throw new Error(`duplicate statement ID "${entry.id}" (${first} and ${where}); statement IDs must be unique (fail-closed)`);
    }
    seenIds.set(entry.id, where);
    entries.push(entry);
  };
  const usedPrefixes = new Map<string, string>();

  const files = listIntakeDocumentFiles(inputsDir);
  for (const { rel } of files) {
    const category = rel.startsWith('docs/') ? 'docs' : 'designs';
    const basePrefix =
      prefixOverrides?.[rel] ?? (category === 'docs' ? docPrefixFor(rel) : designPrefixFor(rel));
    const prefix = claimPrefix(basePrefix, rel, usedPrefixes);
    const text = readIntakeFileText(inputsDir, rel);
    const sections = sectionByLineNumber(text);
    const prepared = prepareLines(text);

    const taggedEntries: StatementEntry[] = [];
    for (const line of prepared) {
      if (line.skip) continue;
      const tagRegex = category === 'docs' ? DOC_TAG_LINE_RE : DESIGN_TAG_LINE_RE;
      const match = tagRegex.exec(line.text);
      if (!match) continue;
      const statementText = redactedTaggedText(match[2]);
      if (!hasWordToken(statementText)) continue;
      taggedEntries.push({
        id: `${prefix} ${match[1]}`,
        file: rel,
        text: statementText,
        kind: 'tagged',
        section: sections.get(line.no) ?? '',
        line: line.no,
        sha256: sha256Hex(statementText),
      });
    }
    for (const entry of taggedEntries) push(entry);

    if (mode === 'free-text' || (mode === 'auto' && taggedEntries.length === 0)) {
      const freeEntries = extractFreeTextDocumentStatements(text, {
        file: rel,
        prefix,
        skipTaggedLines: mode === 'free-text',
      });
      for (const entry of freeEntries) push(entry);
    } else if (
      mode === 'auto' &&
      taggedEntries.length > 0 &&
      warnings &&
      !BENCH_DOC_SPECS.some((spec) => spec.file === rel)
    ) {
      const skippedFree = extractFreeTextDocumentStatements(text, {
        file: rel,
        prefix,
        skipTaggedLines: true,
      });
      if (skippedFree.length > 0) {
        warnings.push(
          `${rel} matched ${taggedEntries.length} tagged statement(s) in auto mode; ${skippedFree.length} untagged free-text block(s) were skipped (use --mode free-text to index both)`,
        );
      }
    }
  }

  for (const entry of extractTicketStatements(tickets, mode)) push(entry);
  return entries;
}

/**
 * Deterministic statement inventory extraction for all three intake modes.
 * `tagged-only` preserves the bench extraction exactly; `auto` adds free-text
 * only for documents with no tagged lines and for real-world ticket shapes;
 * `free-text` extracts both tagged and untagged units everywhere.
 */
const INTAKE_PREFIX_RE = /^[A-Z][A-Z0-9_-]{0,31}$/;

function assertDocumentKey(relative: string, label: string): void {
  if (
    !relative ||
    relative.includes('\0') ||
    relative.includes('\\') ||
    relative.split('/').some((segment) => segment === '' || segment === '.' || segment === '..') ||
    !(relative.startsWith('docs/') || relative.startsWith('designs/'))
  ) {
    throw new Error(`${label} key "${relative}" must be a workspace-relative docs/ or designs/ path`);
  }
}

/** Validate declared document statement prefixes keyed by workspace-relative path. */
function normalizePrefixOverrides(raw: unknown): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new Error('prefixes must be an object mapping doc paths to statement prefixes');
  const out: Record<string, string> = {};
  for (const [relative, prefix] of Object.entries(raw)) {
    assertDocumentKey(relative, 'prefixes');
    if (typeof prefix !== 'string' || !INTAKE_PREFIX_RE.test(prefix)) {
      throw new Error(`prefix for ${relative} must match /^[A-Z][A-Z0-9_-]{0,31}$/`);
    }
    if (prefix === OWNER_ANSWER_PREFIX) {
      throw new Error(`prefix for ${relative}: "${OWNER_ANSWER_PREFIX}" is reserved for the owner's approved answers`);
    }
    out[relative] = prefix;
  }
  return out;
}

export function extractInventoryStatements(
  inputsDir: string,
  tickets: IntakeTicket[],
  mode: IntakeMode = 'auto',
  prefixOverrides?: Record<string, string>,
): StatementEntry[] {
  const resolvedMode = validateIntakeMode(mode);
  if (resolvedMode === 'tagged-only') return extractTaggedOnly(inputsDir, tickets);
  return extractTaggedDocumentsAndFreeText(inputsDir, tickets, resolvedMode, undefined, normalizePrefixOverrides(prefixOverrides));
}

// ---------------------------------------------------------------- fail-closed workspace intake

function isInsideOrEqualPath(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function assertOutsideRepository(wsAbs: string, ctrlAbs: string): void {
  const repoReal = fs.realpathSync(ROOT);
  const wsReal = fs.realpathSync(wsAbs);
  if (isInsideOrEqualPath(repoReal, wsReal) || isInsideOrEqualPath(wsReal, repoReal)) {
    throw new Error(`workspace must be outside the repository and must not contain it (got ${wsAbs})`);
  }
  const ctrlParentReal = fs.existsSync(ctrlAbs)
    ? fs.realpathSync(ctrlAbs)
    : path.join(fs.realpathSync(path.dirname(ctrlAbs)), path.basename(ctrlAbs));
  if (isInsideOrEqualPath(repoReal, ctrlParentReal) || isInsideOrEqualPath(ctrlParentReal, repoReal)) {
    throw new Error(`control directory must be outside the repository and must not contain it (got ${ctrlAbs})`);
  }
}

function assertExistingRealDirectory(dir: string, label: string): string {
  if (typeof dir !== 'string' || dir.trim() === '' || dir.includes('\0')) {
    throw new Error(`${label} must be a non-empty path`);
  }
  const abs = path.resolve(dir);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(abs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') throw new Error(`${label} does not exist: ${abs}`);
    throw new Error(`${label} is unreadable: ${(error as Error).message}`);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`${label} must not be a symlink and must be a directory: ${abs}`);
  }
  return abs;
}

/**
 * Inspect the sibling control directory without creating it. Intake only
 * needs it to update an existing `meta.json` and to drop a verify stamp; a
 * workspace without one gets neither, and a refused or failed intake leaves
 * no new directory behind.
 */
function inspectControlDirectory(wsAbs: string): { dir: string; exists: boolean } {
  const dir = `${wsAbs}.control`;
  assertOutsideRepository(wsAbs, dir);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { dir, exists: false };
    throw new Error(`control directory is unreadable: ${(error as Error).message}`);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`control directory must not be a symlink and must be a directory: ${dir}`);
  }
  return { dir, exists: true };
}

/**
 * Prove every existing segment of a workspace directory path is a real
 * directory inside the workspace. Missing segments are allowed (they are
 * created inside the intake transaction); nothing is created here.
 */
function inspectWorkspaceDirectory(wsAbs: string, segments: string[]): void {
  const canonicalRoot = fs.realpathSync(wsAbs);
  let current = wsAbs;
  let relative = '';
  for (const segment of segments) {
    current = path.join(current, segment);
    relative = relative ? `${relative}/${segment}` : segment;
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
      throw new Error(`cannot inspect ${relative}: ${(error as Error).message}`);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`refusing unsafe directory (symlink or not a directory): ${relative}`);
    }
    if (!inside(canonicalRoot, fs.realpathSync(current))) {
      throw new Error(`directory escapes the workspace: ${relative}`);
    }
  }
}

/** Create the missing segments of a workspace directory path, recording an undo per created directory. */
function createWorkspaceDirectory(wsAbs: string, segments: string[], undo: Array<() => void>): void {
  const canonicalRoot = fs.realpathSync(wsAbs);
  let current = wsAbs;
  let relative = '';
  for (const segment of segments) {
    current = path.join(current, segment);
    relative = relative ? `${relative}/${segment}` : segment;
    let stat: fs.Stats | null = null;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw new Error(`cannot inspect ${relative}: ${(error as Error).message}`);
      }
    }
    if (stat === null) {
      try {
        fs.mkdirSync(current, { mode: 0o755 });
      } catch (error) {
        throw new Error(`cannot create ${relative}: ${(error as Error).message}`);
      }
      const created = current;
      undo.push(() => fs.rmdirSync(created));
      stat = fs.lstatSync(current);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`refusing unsafe directory (symlink or not a directory): ${relative}`);
    }
    if (!inside(canonicalRoot, fs.realpathSync(current))) {
      throw new Error(`directory escapes the workspace: ${relative}`);
    }
  }
}

/**
 * External sources must come from outside the workspace and its control
 * directory: ingesting an agent-writable file (`work/`, `e2e/`) would launder
 * agent output into the requirements, and a control-directory file would leak
 * control-plane data into the agent-visible inputs.
 */
function assertExternalSource(abs: string, label: string, excludedRoots: string[]): void {
  let real = abs;
  try {
    real = path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs));
  } catch {
    // The read below reports a missing parent.
  }
  for (const root of excludedRoots) {
    if (isInsideOrEqualPath(root, abs) || isInsideOrEqualPath(root, real)) {
      throw new Error(`${label} ${abs} is inside the workspace or its control directory; intake reads only external files (refused)`);
    }
  }
}

/** The folders no external source may come from, as given and by their real paths. */
export function excludedSourceRoots(wsAbs: string, ctrlDir: string): string[] {
  const roots = new Set<string>([wsAbs, ctrlDir, fs.realpathSync(wsAbs)]);
  try {
    roots.add(fs.realpathSync(ctrlDir));
  } catch {
    roots.add(path.join(fs.realpathSync(path.dirname(ctrlDir)), path.basename(ctrlDir)));
  }
  return [...roots];
}

/** Destination names compared the way a case- and normalization-insensitive file system (macOS) compares them. */
function foldDestinationName(name: string): string {
  return name.normalize('NFC').toLowerCase();
}

/** A regular file from outside `excludedRoots`, read once and without following a link. */
export function readExternalFileBytes(file: string, label: string, excludedRoots: readonly string[], maxBytes = MAX_INTAKE_FILE_BYTES): Buffer {
  if (typeof file !== 'string' || file.trim() === '' || file.includes('\0')) {
    throw new Error(`${label} must be a non-empty path`);
  }
  const abs = path.resolve(file);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(abs);
  } catch (error) {
    throw new Error(`could not read ${label} ${file}: ${(error as NodeJS.ErrnoException)?.code ?? 'error'}`);
  }
  if (stat.isSymbolicLink()) throw new Error(`${label} ${file} is a symlink (refused)`);
  if (!stat.isFile()) throw new Error(`${label} ${file} is not a regular file`);
  if (stat.size > maxBytes) {
    throw new Error(`${label} ${file} exceeds ${maxBytes} bytes`);
  }
  let fd: number;
  try {
    fd = fs.openSync(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  } catch (error) {
    throw new Error(`could not read ${label} ${file}: ${(error as NodeJS.ErrnoException)?.code ?? 'error'}`);
  }
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) {
      throw new Error(`${label} ${file} changed while it was read`);
    }
    // Re-verify canonical parent confinement after opening to close any
    // parent-directory swap TOCTOU window (O_NOFOLLOW only guards the leaf).
    let realAfter: string;
    let realStat: fs.Stats;
    try {
      realAfter = fs.realpathSync(abs);
      realStat = fs.lstatSync(realAfter);
    } catch {
      throw new Error(`${label} ${file} changed while it was read`);
    }
    if (!realStat.isFile() || realStat.dev !== opened.dev || realStat.ino !== opened.ino) {
      throw new Error(`${label} ${file} changed while it was read`);
    }
    for (const root of excludedRoots) {
      if (isInsideOrEqualPath(root, realAfter)) {
        throw new Error(`${label} ${abs} is inside the workspace or its control directory; intake reads only external files (refused)`);
      }
    }
    if (opened.size > maxBytes) {
      throw new Error(`${label} ${file} exceeds ${maxBytes} bytes`);
    }
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let total = 0;
    while (total <= maxBytes) {
      const read = fs.readSync(fd, buffer, total, buffer.byteLength - total, null);
      if (read === 0) break;
      total += read;
    }
    if (total > maxBytes) {
      throw new Error(`${label} ${file} exceeds ${maxBytes} bytes`);
    }
    return Buffer.from(buffer.subarray(0, total));
  } finally {
    fs.closeSync(fd);
  }
}

function validateSafeExternalPath(file: unknown, label: string): { abs: string; base: string } {
  if (typeof file !== 'string' || file.trim() === '' || file.includes('\0')) {
    throw new Error(`${label} must be a non-empty path`);
  }
  const abs = path.resolve(file);
  const base = path.basename(abs);
  if (
    base === '' ||
    base === '.' ||
    base === '..' ||
    base.startsWith('.') ||
    base.includes('/') ||
    base.includes('\\') ||
    base.includes('\0') ||
    base.trim() !== base ||
    FORBIDDEN_TEXT_RE.test(base)
  ) {
    throw new Error(`${label} ${file} has an unsafe filename`);
  }
  return { abs, base };
}

function validateExternalDocumentPath(file: unknown, label: string): { abs: string; base: string } {
  const checked = validateSafeExternalPath(file, label);
  if (!/^[^.].*\.(?:md|txt)$/.test(checked.base)) {
    throw new Error(`${label} ${file} must end in .md or .txt`);
  }
  return checked;
}

function validateExternalTicketsPath(file: unknown): string {
  const checked = validateSafeExternalPath(file, '--tickets');
  if (!/^[^.].*\.json$/.test(checked.base)) {
    throw new Error(`--tickets ${String(file)} must end in .json`);
  }
  return checked.abs;
}

function validatePathList(raw: unknown, label: string): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error(`${label} must be an array of file paths`);
  return raw.map((entry, index) => {
    if (typeof entry !== 'string' || entry.trim() === '' || entry.includes('\0')) {
      throw new Error(`${label}[${index}] must be a non-empty path`);
    }
    return entry;
  });
}

function validateIncomingTicket(raw: unknown, label: string): IntakeTicket {
  if (!isPlainObject(raw)) throw new Error(`${label} must be an object`);
  if (typeof raw.key !== 'string' || raw.key.trim() === '') {
    throw new Error(`${label}.key is required and must be a non-empty string`);
  }
  validateSafeTicketKey(raw.key, label);
  for (const field of ['title', 'summary', 'description', 'body'] as const) {
    if (Object.hasOwn(raw, field) && raw[field] !== undefined && typeof raw[field] !== 'string') {
      throw new Error(`${label}.${field} must be a string`);
    }
  }
  if (Object.hasOwn(raw, 'acceptance_criteria') && raw.acceptance_criteria !== undefined) {
    if (!Array.isArray(raw.acceptance_criteria) || !raw.acceptance_criteria.every((item) => typeof item === 'string')) {
      throw new Error(`${label}.acceptance_criteria must be an array of strings`);
    }
  }
  return raw as IntakeTicket;
}

function parseExternalTickets(
  file: string,
  excludedRoots: string[],
): { tickets: IntakeTicket[]; activeSprints?: string[] } {
  const abs = validateExternalTicketsPath(file);
  assertExternalSource(abs, '--tickets', excludedRoots);
  const label = `--tickets ${file}`;
  const bytes = readExternalFileBytes(abs, '--tickets', excludedRoots);
  const text = decodeStrictUtf8(bytes, `--tickets ${path.basename(file)}`, { json: true });
  const parsed = parseJsonStrict(text, `--tickets ${path.basename(file)}`);
  assertNoPrototypeKeys(parsed, `--tickets ${path.basename(file)}`);
  let rawTickets: unknown;
  let activeSprints: string[] | undefined;
  if (Array.isArray(parsed)) {
    rawTickets = parsed;
  } else if (isPlainObject(parsed) && Array.isArray(parsed.tickets)) {
    rawTickets = parsed.tickets;
    if (Object.hasOwn(parsed, 'active_sprints') && parsed.active_sprints !== undefined) {
      if (
        !Array.isArray(parsed.active_sprints) ||
        !parsed.active_sprints.every(
          (item) => typeof item === 'string' && item.trim() !== '' && !FORBIDDEN_TEXT_RE.test(item),
        )
      ) {
        throw new Error(`${label} active_sprints must be an array of safe non-empty strings`);
      }
      activeSprints = parsed.active_sprints.map((item) => redactIntakeText(item));
    }
  } else {
    throw new Error(`${label} must be a JSON array of tickets or an object with a tickets array`);
  }
  const tickets: IntakeTicket[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of (rawTickets as unknown[]).entries()) {
    const ticket = validateIncomingTicket(raw, `--tickets tickets[${index}]`);
    if (seen.has(ticket.key)) throw new Error(`${label} has duplicate ticket key ${ticket.key}`);
    seen.add(ticket.key);
    tickets.push(ticket);
  }
  return { tickets, ...(activeSprints !== undefined ? { activeSprints } : {}) };
}

function parseExistingTracker(text: string, label: string): { tracker: Record<string, unknown>; tickets: IntakeTicket[] } {
  const parsed = parseJsonStrict(text, label);
  assertNoPrototypeKeys(parsed, label);
  if (!isPlainObject(parsed) || !Array.isArray(parsed.tickets)) {
    throw new Error(`${label} is corrupt or invalid (tickets array required)`);
  }
  const tickets: IntakeTicket[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of parsed.tickets.entries()) {
    const ticket = validateIncomingTicket(raw, `${label} tickets[${index}]`);
    if (seen.has(ticket.key)) throw new Error(`${label} has duplicate ticket key ${ticket.key}`);
    seen.add(ticket.key);
    tickets.push(ticket);
  }
  return { tracker: parsed, tickets };
}

function loadMetaFailClosed(ctrlDir: string): Record<string, unknown> | null {
  let bytes: Buffer | null;
  try {
    bytes = readOptionalRegularFileBytes(ctrlDir, 'meta.json', { maxBytes: MAX_INTAKE_FILE_BYTES });
  } catch (error) {
    throw new Error(`meta.json is unreadable or unsafe (fail-closed): ${(error as Error).message}`);
  }
  if (bytes === null) return null;
  const text = decodeStrictUtf8(bytes, 'meta.json', { json: true });
  const parsed = parseJsonStrict(text, 'meta.json');
  assertNoPrototypeKeys(parsed, 'meta.json');
  if (!isPlainObject(parsed)) throw new Error('meta.json is corrupt or invalid (fail-closed)');
  if (parsed.trackerHashes !== undefined) {
    if (!isPlainObject(parsed.trackerHashes)) {
      throw new Error('meta.json trackerHashes is corrupt or invalid (fail-closed)');
    }
    for (const value of Object.values(parsed.trackerHashes)) {
      if (typeof value !== 'string') throw new Error('meta.json trackerHashes is corrupt or invalid (fail-closed)');
    }
  }
  if (parsed.inputsFingerprint !== undefined && typeof parsed.inputsFingerprint !== 'string') {
    throw new Error('meta.json inputsFingerprint is corrupt or invalid (fail-closed)');
  }
  return parsed;
}

function loadStateFailClosed(ctrlDir: string): Record<string, unknown> | null {
  let bytes: Buffer | null;
  try {
    bytes = readOptionalRegularFileBytes(ctrlDir, 'state.json', { maxBytes: MAX_SNAPSHOT_BYTES });
  } catch (error) {
    throw new Error(`state.json is unreadable or unsafe (fail-closed): ${(error as Error).message}`);
  }
  if (bytes === null) return null;
  const text = decodeStrictUtf8(bytes, 'state.json', { json: true });
  const parsed = parseJsonStrict(text, 'state.json');
  assertNoPrototypeKeys(parsed, 'state.json');
  if (!isPlainObject(parsed)) throw new Error('state.json is corrupt or invalid (fail-closed)');
  return parsed;
}

function checkTargetBeforeAtomicRename(targetAbs: string, label: string): void {
  let existing: fs.Stats | null = null;
  try {
    existing = fs.lstatSync(targetAbs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw new Error(`${label} is unreadable: ${(error as Error).message}`);
  }
  if (existing.isSymbolicLink()) throw new Error(`${label} is a symlink (refused)`);
  if (!existing.isFile()) throw new Error(`${label} is not a regular file (refused)`);
}

function assertSafeWriteTarget(rootAbs: string, relative: string): void {
  const targetAbs = path.join(rootAbs, relative);
  let existing: fs.Stats | null = null;
  try {
    existing = fs.lstatSync(targetAbs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw new Error(`${relative} is unreadable: ${(error as Error).message}`);
  }
  if (existing.isSymbolicLink()) throw new Error(`${relative} is a symlink (refused)`);
  if (!existing.isFile()) throw new Error(`${relative} is not a regular file (refused)`);
}

function atomicWriteUnder(rootAbs: string, relative: string, content: string | Buffer): string {
  const targetAbs = path.join(rootAbs, relative);
  const dir = path.posix.dirname(relative);
  const base = path.posix.basename(relative);
  const tmpRelative = dir === '.' ? `.${base}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp` : `${dir}/.${base}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const tmpAbs = path.join(rootAbs, tmpRelative);
  try {
    writeRegularFile(rootAbs, tmpRelative, content);
    checkTargetBeforeAtomicRename(targetAbs, relative);
    fs.renameSync(tmpAbs, targetAbs);
  } catch (error) {
    try {
      fs.rmSync(tmpAbs, { force: true });
    } catch {
      // best effort cleanup
    }
    throw error;
  }
  return targetAbs;
}

function listAllRegularFilesForFingerprint(inputsDir: string): Array<{ abs: string; rel: string }> {
  const out: Array<{ abs: string; rel: string }> = [];
  const visit = (dirAbs: string): void => {
    const entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    for (const entry of entries) {
      const abs = path.join(dirAbs, entry.name);
      const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink()) throw new Error(`refusing symlink in inputs: ${path.relative(inputsDir, abs)}`);
      if (stat.isDirectory()) {
        visit(abs);
        continue;
      }
      if (!stat.isFile()) throw new Error(`refusing non-regular file in inputs: ${path.relative(inputsDir, abs)}`);
      out.push({ abs, rel: path.relative(inputsDir, abs) });
    }
  };
  visit(inputsDir);
  return out;
}

function computeInputsFingerprint(inputsDir: string): string {
  const files = listAllRegularFilesForFingerprint(inputsDir);
  files.sort((a, b) => (a.abs < b.abs ? -1 : a.abs > b.abs ? 1 : 0));
  const lines = files.map((file) => {
    const normalizedRel = file.rel.replaceAll(path.sep, '/');
    const bytes = readOptionalRegularFileBytes(inputsDir, normalizedRel, { maxBytes: MAX_SNAPSHOT_BYTES });
    if (bytes === null) throw new Error(`inputs/${normalizedRel} disappeared while fingerprinting (fail-closed)`);
    return `${sha256Hex(bytes)}  ${file.rel}`;
  });
  return sha256Hex(lines.join('\n'));
}

/**
 * Redact every string value of a JSON value (keys are kept). Redacting the
 * parsed value instead of the serialized text keeps the result valid JSON: a
 * text-level match can swallow an escaped quote (`password=abc\\"def`) and
 * break the document.
 */
function redactJsonValue(value: unknown): unknown {
  if (typeof value === 'string') return redactIntakeText(value);
  if (Array.isArray(value)) return value.map((item) => redactJsonValue(item));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = redactJsonValue(item);
    return out;
  }
  return value;
}

type FileSnapshot = { root: string; relative: string; bytes: Buffer | null };

function snapshotFile(root: string, relative: string): FileSnapshot {
  let bytes: Buffer | null;
  try {
    bytes = readOptionalRegularFileBytes(root, relative, { maxBytes: MAX_SNAPSHOT_BYTES });
  } catch (error) {
    throw new Error(`${relative} is unreadable or unsafe (fail-closed): ${(error as Error).message}`);
  }
  return { root, relative, bytes };
}

function removeRegularFileIfPresent(root: string, relative: string): void {
  const abs = path.join(root, relative);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(abs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw new Error(`${relative} is unreadable: ${(error as Error).message}`);
  }
  if (stat.isSymbolicLink()) throw new Error(`${relative} is a symlink (refused)`);
  if (!stat.isFile()) throw new Error(`${relative} is not a regular file (refused)`);
  fs.unlinkSync(abs);
}

function restoreSnapshot(snapshot: FileSnapshot): void {
  if (snapshot.bytes === null) removeRegularFileIfPresent(snapshot.root, snapshot.relative);
  else atomicWriteUnder(snapshot.root, snapshot.relative, snapshot.bytes);
}

/** Write one file inside the intake transaction and record how to restore its prior bytes. */
function transactionalWrite(root: string, relative: string, content: string, undo: Array<() => void>): void {
  const prior = snapshotFile(root, relative);
  atomicWriteUnder(root, relative, content);
  undo.push(() => restoreSnapshot(prior));
}

function mergeTicketsByKey(existing: IntakeTicket[], incoming: IntakeTicket[]): IntakeTicket[] {
  const incomingByKey = new Map(incoming.map((ticket) => [ticket.key, ticket]));
  const existingKeys = new Set(existing.map((ticket) => ticket.key));
  const merged = existing.map((ticket) => incomingByKey.get(ticket.key) ?? ticket);
  for (const ticket of incoming) {
    if (!existingKeys.has(ticket.key)) merged.push(ticket);
  }
  return merged;
}

/** Read, validate and redact one group of external documents before any workspace write. */
function prepareExternalDocuments(
  files: string[],
  label: '--doc' | '--design',
  category: 'docs' | 'designs',
  excludedRoots: string[],
): Array<{ relative: string; target: string; text: string }> {
  const prepared: Array<{ relative: string; target: string; text: string }> = [];
  const seen = new Map<string, string>();
  for (const file of files) {
    const { abs, base } = validateExternalDocumentPath(file, label);
    // Two sources whose names differ only by case or Unicode normalization
    // land on one file on macOS, so the second would silently replace the first.
    const folded = foldDestinationName(base);
    const earlier = seen.get(folded);
    if (earlier !== undefined) {
      throw new Error(`duplicate ${label} destination: ${category}/${base} (already used by ${category}/${earlier})`);
    }
    seen.set(folded, base);
    assertExternalSource(abs, label, excludedRoots);
    const bytes = readExternalFileBytes(abs, label, excludedRoots);
    const text = decodeStrictUtf8(bytes, `${label} ${base}`);
    prepared.push({ relative: `${category}/${base}`, target: `inputs/${category}/${base}`, text: redactIntakeText(text) });
  }
  return prepared;
}

/**
 * Refuse an ingested name that differs only by case or normalization from an
 * existing workspace file: a case-insensitive file system would replace that
 * file, a case-sensitive one would keep both under one statement prefix.
 */
function assertNoCaseVariantDestination(
  prepared: Array<{ relative: string }>,
  existing: Array<{ rel: string }>,
): void {
  const existingByFolded = new Map<string, string>();
  for (const file of existing) existingByFolded.set(foldDestinationName(file.rel), file.rel);
  for (const item of prepared) {
    const match = existingByFolded.get(foldDestinationName(item.relative));
    if (match !== undefined && match !== item.relative) {
      throw new Error(`${item.relative} differs only by case or normalization from existing ${match}; rename one (refused)`);
    }
  }
}

// ---------------------------------------------------------------- source freshness and owner answers

export function validateSourceStatus(raw: unknown): SourceFreshness {
  if (!isSourceFreshness(raw)) {
    throw new Error(`invalid source status "${String(raw)}" (allowed: ${SOURCE_FRESHNESS.join(', ')})`);
  }
  return raw;
}

type Inventory = { document: Record<string, unknown>; statements: StatementEntry[] };

/** The current statement inventory, or null when none was written yet. A corrupt one is refused, never replaced. */
function loadInventoryFailClosed(wsAbs: string): Inventory | null {
  let bytes: Buffer | null;
  try {
    bytes = readOptionalRegularFileBytes(wsAbs, INVENTORY_FILE, { maxBytes: MAX_SNAPSHOT_BYTES });
  } catch (error) {
    throw new Error(`${INVENTORY_FILE} is unreadable or unsafe (fail-closed): ${(error as Error).message}`);
  }
  if (bytes === null) return null;
  const document = parseJsonStrict(decodeStrictUtf8(bytes, INVENTORY_FILE, { json: true }), INVENTORY_FILE);
  assertNoPrototypeKeys(document, INVENTORY_FILE);
  if (!isPlainObject(document) || !Array.isArray(document.statements)) {
    throw new Error(`${INVENTORY_FILE} is corrupt or invalid (statements array required)`);
  }
  for (const [index, entry] of document.statements.entries()) {
    if (!isPlainObject(entry) || typeof entry.id !== 'string' || typeof entry.file !== 'string' || typeof entry.text !== 'string') {
      throw new Error(`${INVENTORY_FILE} is corrupt or invalid (statements[${index}] needs id, file and text)`);
    }
    if (entry.status !== undefined && !isSourceFreshness(entry.status)) {
      throw new Error(`${INVENTORY_FILE} is corrupt or invalid (statements[${index}].status must be one of ${SOURCE_FRESHNESS.join(', ')})`);
    }
  }
  return { document, statements: document.statements as StatementEntry[] };
}

/**
 * The status of every document after this intake. A status given for a file of
 * this call wins. Otherwise the file keeps the one it had: rebuilding the
 * inventory must never turn a stale design into a current source by accident.
 */
function resolveSourceStatuses(
  opts: IntakeRequirementsOptions,
  ingested: string[],
  prior: Inventory | null,
  warnings: string[],
): Map<string, SourceFreshness> {
  const out = new Map<string, SourceFreshness>();
  for (const statement of prior?.statements ?? []) {
    if (statement.status !== undefined && !isOwnerAnswerStatementId(statement.id)) out.set(statement.file, statement.status);
  }
  const given = new Map<string, SourceFreshness>();
  if (opts.status !== undefined) {
    const status = validateSourceStatus(opts.status);
    if (ingested.length === 0) throw new Error('a source status applies to the documents of the same call: pass --doc or --design');
    for (const file of ingested) given.set(file, status);
  }
  if (opts.statuses !== undefined) {
    if (!isPlainObject(opts.statuses)) throw new Error('statuses must be an object mapping doc paths to a source status');
    for (const [file, status] of Object.entries(opts.statuses)) {
      assertDocumentKey(file, 'statuses');
      if (!ingested.includes(file)) throw new Error(`statuses key "${file}" is not a document of this intake`);
      given.set(file, validateSourceStatus(status));
    }
  }
  for (const file of ingested) {
    const status = given.get(file);
    const kept = out.get(file);
    if (status !== undefined) out.set(file, status);
    else if (kept !== undefined && kept !== 'current') {
      warnings.push(`${file} keeps its source status "${kept}" from an earlier intake; pass --status current if the new text applies today`);
    }
  }
  return out;
}

/** Document statements with their source status, followed by the active owner answers. */
function composeInventory(
  documents: StatementEntry[],
  statuses: ReadonlyMap<string, SourceFreshness>,
  answers: OwnerAnswers | null,
): StatementEntry[] {
  const statements = documents.map((statement) => {
    // A document or a ticket cannot speak for the owner.
    if (isOwnerAnswerStatementId(statement.id)) {
      throw new Error(`statement ID "${statement.id}" (${statement.file}) uses the prefix reserved for ${OWNER_ANSWERS_SOURCE} (fail-closed)`);
    }
    const status = statuses.get(statement.file);
    return status === undefined ? statement : { ...statement, status };
  });
  return [...statements, ...ownerAnswerStatements(answers)];
}

function inventoryText(document: Record<string, unknown>): string {
  return JSON.stringify(document, null, 2) + '\n';
}

/** An intake is the only place where an answer can leave the inventory without `owner-answers --revoke`, so it says so. */
function warnAboutLostAnswers(prior: Inventory | null, answers: OwnerAnswers | null, warnings: string[]): void {
  const active = new Set(ownerAnswerStatements(answers).map((statement) => statement.id));
  const lost = (prior?.statements ?? []).map((statement) => statement.id).filter((id) => isOwnerAnswerStatementId(id) && !active.has(id));
  if (lost.length > 0) {
    warnings.push(
      `${lost.join(', ')} left the inventory because ${OWNER_ANSWERS_FILE} has no such active answer; if the owner did not revoke it, restore that file and run intake-requirements again`,
    );
  }
}

function requireInventory(workspaceDir: string): Inventory {
  const inventory = loadInventoryFailClosed(path.resolve(workspaceDir));
  if (inventory === null) {
    throw new Error(`${INVENTORY_FILE} is missing (fail-closed): run intake-requirements before recording owner answers`);
  }
  return inventory;
}

/**
 * The owner answers a change starts from. The file and the inventory must agree
 * first: an answers file that was deleted or replaced would otherwise hand out
 * the id of an existing answer again and wipe the answers the inventory holds.
 */
export function loadOwnerAnswersForChange(workspaceDir: string): OwnerAnswers {
  return assertOwnerAnswerInventory(workspaceDir, requireInventory(workspaceDir).statements) ?? { version: 1, entries: [] };
}

/** Every statement a case may cite today, and the owner answers among them. Fails closed like a change does. */
export function loadRequirementStatements(workspaceDir: string): { statements: StatementEntry[]; answers: OwnerAnswers | null } {
  const { statements } = requireInventory(workspaceDir);
  return { statements, answers: assertOwnerAnswerInventory(workspaceDir, statements) };
}

/**
 * The inventory text after a change of the owner answers. The document
 * statements stay exactly as the last intake wrote them: the mode and the
 * prefixes it used are not repeated here, so nothing is extracted again.
 */
export function inventoryWithOwnerAnswers(workspaceDir: string, answers: OwnerAnswers): string {
  const inventory = requireInventory(workspaceDir);
  const documents = inventory.statements.filter((statement) => !isOwnerAnswerStatementId(statement.id));
  return inventoryText({ ...inventory.document, statements: [...documents, ...ownerAnswerStatements(answers)] });
}

// ---------------------------------------------------------------- one transaction for every change of the inputs

export type InputsTarget = {
  wsAbs: string;
  ctrlDir: string;
  controlExists: boolean;
  meta: Record<string, unknown> | null;
  controlState: Record<string, unknown> | null;
};

export type InputsTransaction = {
  createDirectory(segments: string[]): void;
  writeWorkspaceFile(relative: string, content: string): void;
  writeControlFile(relative: string, content: string): void;
  /** Pin the hash of a tracker file this transaction wrote in `meta.json`. */
  recordTrackerHash(relative: string, sha256: string): void;
};

/** Resolve a workspace and its control files fail-closed. Nothing is created or written. */
export function openInputsTarget(workspaceDir: string): InputsTarget {
  const wsAbs = assertExistingRealDirectory(workspaceDir, 'workspace');
  const control = inspectControlDirectory(wsAbs);
  return {
    wsAbs,
    ctrlDir: control.dir,
    controlExists: control.exists,
    meta: control.exists ? loadMetaFailClosed(control.dir) : null,
    controlState: control.exists ? loadStateFailClosed(control.dir) : null,
  };
}

/**
 * Change files under `inputs/` (and control files that belong to the change)
 * as one transaction. Any failure restores the prior bytes of every written
 * file and the verify stamp, and removes the directories it created. The
 * verify stamp goes first, so even an interrupted change never leaves a stamp
 * that vouches for other inputs; `meta.json` gets the new fingerprint last.
 */
export function commitInputsChange<T>(target: InputsTarget, change: (tx: InputsTransaction) => T): T {
  const { wsAbs, ctrlDir, controlExists, meta, controlState } = target;
  const clearStateVerifyStamp = controlState !== null && Object.hasOwn(controlState, 'verifyStampPath') && controlState.verifyStampPath !== undefined;
  const stampSnapshot = controlExists ? snapshotFile(ctrlDir, 'verify-stamp.json') : null;
  if (clearStateVerifyStamp) assertSafeWriteTarget(ctrlDir, 'state.json');
  if (meta !== null) assertSafeWriteTarget(ctrlDir, 'meta.json');

  const undo: Array<() => void> = [];
  const trackerHashes: Record<string, string> = {};
  try {
    if (stampSnapshot !== null && stampSnapshot.bytes !== null) {
      removeRegularFileIfPresent(ctrlDir, 'verify-stamp.json');
      undo.push(() => restoreSnapshot(stampSnapshot));
    }
    if (clearStateVerifyStamp && controlState !== null) {
      const updatedState: Record<string, unknown> = { ...controlState };
      delete updatedState.verifyStampPath;
      transactionalWrite(ctrlDir, 'state.json', JSON.stringify(updatedState, null, 2) + '\n', undo);
    }
    const result = change({
      createDirectory: (segments) => createWorkspaceDirectory(wsAbs, segments, undo),
      writeWorkspaceFile: (relative, content) => transactionalWrite(wsAbs, relative, content, undo),
      writeControlFile: (relative, content) => {
        if (!controlExists) throw new Error(`control directory does not exist: ${ctrlDir}`);
        transactionalWrite(ctrlDir, relative, content, undo);
      },
      recordTrackerHash: (relative, sha256) => { trackerHashes[relative] = sha256; },
    });
    if (meta !== null) {
      const updatedMeta: Record<string, unknown> = { ...meta };
      if (Object.keys(trackerHashes).length > 0) {
        updatedMeta.trackerHashes = { ...(isPlainObject(meta.trackerHashes) ? meta.trackerHashes : {}), ...trackerHashes };
      }
      updatedMeta.inputsFingerprint = computeInputsFingerprint(path.join(wsAbs, 'inputs'));
      transactionalWrite(ctrlDir, 'meta.json', JSON.stringify(updatedMeta, null, 2) + '\n', undo);
    }
    return result;
  } catch (error) {
    const rollbackErrors: string[] = [];
    for (const step of undo.reverse()) {
      try {
        step();
      } catch (rollbackError) {
        rollbackErrors.push((rollbackError as Error).message);
      }
    }
    if (rollbackErrors.length > 0) {
      throw new Error(
        `${(error as Error).message}; rollback failed (workspace needs manual repair): ${rollbackErrors.join('; ')}`,
      );
    }
    throw error;
  }
}

export function intakeRequirements(
  workspaceDir: string,
  opts: IntakeRequirementsOptions = {},
): IntakeRequirementsResult {
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
    throw new Error('intake options must be an object');
  }
  if (opts.replace !== undefined && typeof opts.replace !== 'boolean') {
    throw new Error('replace must be a boolean');
  }
  if (opts.replace === true && opts.ticketsFile === undefined) {
    throw new Error('--replace is only accepted with --tickets');
  }
  const mode = opts.mode === undefined ? validateIntakeMode(undefined) : validateIntakeMode(opts.mode);

  const docsPaths = validatePathList(opts.docs, 'docs');
  const designPaths = validatePathList(opts.designs, 'designs');
  const prefixOverrides = normalizePrefixOverrides(opts.prefixes);
  if (opts.status !== undefined) validateSourceStatus(opts.status);
  if (opts.ticketsFile !== undefined && (typeof opts.ticketsFile !== 'string' || opts.ticketsFile.trim() === '' || opts.ticketsFile.includes('\0'))) {
    throw new Error('--tickets must be a non-empty path');
  }

  // The workspace and its control directory are resolved first (nothing is
  // created) so external sources can be checked against them.
  const wsAbs = assertExistingRealDirectory(workspaceDir, 'workspace');
  const control = inspectControlDirectory(wsAbs);
  const ctrlDir = control.dir;
  const excludedRoots = excludedSourceRoots(wsAbs, ctrlDir);

  // Read and validate every external input before mutating the workspace.
  const preparedDocs = prepareExternalDocuments(docsPaths, '--doc', 'docs', excludedRoots);
  const preparedDesigns = prepareExternalDocuments(designPaths, '--design', 'designs', excludedRoots);
  if (mode === 'tagged-only') {
    const benchDocFiles = new Set(BENCH_DOC_SPECS.map((spec) => spec.file));
    for (const doc of preparedDocs) {
      if (!benchDocFiles.has(doc.relative)) {
        throw new Error(
          `${doc.relative} is not indexed in tagged-only mode (only ${[...benchDocFiles].join(', ')}); use --mode auto or --mode free-text`,
        );
      }
    }
    for (const design of preparedDesigns) {
      if (!design.relative.endsWith('.md')) {
        throw new Error(
          `${design.relative} is not indexed in tagged-only mode (only designs/*.md); use --mode auto or --mode free-text`,
        );
      }
    }
  }
  const incomingTicketBundle = opts.ticketsFile !== undefined ? parseExternalTickets(opts.ticketsFile, excludedRoots) : null;
  const incomingTickets = incomingTicketBundle?.tickets ?? [];

  const target = openInputsTarget(wsAbs);
  const meta = target.meta;

  const inputsDir = path.join(wsAbs, 'inputs');
  let inputsStat: fs.Stats | null = null;
  try {
    inputsStat = fs.lstatSync(inputsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw new Error(`inputs directory is unreadable: ${(error as Error).message}`);
    }
  }
  if (inputsStat !== null) {
    if (inputsStat.isSymbolicLink() || !inputsStat.isDirectory()) {
      throw new Error('refusing unsafe inputs directory (symlink or not a directory)');
    }
  }

  // Validate existing workspace documents/tracker (and full inputs tree when
  // meta.json will be updated) fail-closed before any write.
  if (meta !== null && inputsStat !== null) {
    for (const file of listAllRegularFilesForFingerprint(inputsDir)) {
      const normalizedRel = file.rel.replaceAll(path.sep, '/');
      try {
        const bytes = readOptionalRegularFileBytes(inputsDir, normalizedRel, { maxBytes: MAX_SNAPSHOT_BYTES });
        if (bytes === null) throw new Error('disappeared while validating');
      } catch (error) {
        throw new Error(`inputs/${normalizedRel} is unreadable or unsafe (fail-closed): ${(error as Error).message}`);
      }
    }
  }
  const existingDocFiles = inputsStat ? walkIntakeCategory(inputsDir, 'docs') : [];
  const existingDesignFiles = inputsStat ? walkIntakeCategory(inputsDir, 'designs') : [];
  for (const file of [...existingDocFiles, ...existingDesignFiles]) {
    readIntakeFileText(inputsDir, file.rel);
  }
  assertNoCaseVariantDestination(preparedDocs, existingDocFiles);
  assertNoCaseVariantDestination(preparedDesigns, existingDesignFiles);

  const trackerRelative = 'inputs/tracker/all-tickets.json';
  let existingTracker: Record<string, unknown> | null = null;
  let existingTickets: IntakeTicket[] = [];
  if (inputsStat) {
    let trackerBytes: Buffer | null;
    try {
      trackerBytes = readOptionalRegularFileBytes(wsAbs, trackerRelative, { maxBytes: MAX_INTAKE_FILE_BYTES });
    } catch (error) {
      throw new Error(`${trackerRelative} is unreadable or unsafe (fail-closed): ${(error as Error).message}`);
    }
    if (trackerBytes !== null) {
      const trackerText = decodeStrictUtf8(trackerBytes, trackerRelative, { json: true });
      const parsed = parseExistingTracker(trackerText, trackerRelative);
      existingTracker = parsed.tracker;
      existingTickets = parsed.tickets;
    }
  }

  // The new tracker is built and re-validated before any write. Values are
  // redacted structurally, so the written file is always valid JSON.
  let trackerText: string | null = null;
  let effectiveTickets = existingTickets;
  if (opts.ticketsFile !== undefined) {
    const mergedTickets = opts.replace === true
      ? incomingTickets
      : mergeTicketsByKey(existingTickets, incomingTickets);
    const baseTracker: Record<string, unknown> = existingTracker ? { ...existingTracker } : {};
    baseTracker.tickets = mergedTickets;
    if (incomingTicketBundle?.activeSprints !== undefined) {
      baseTracker.active_sprints = incomingTicketBundle.activeSprints;
    } else if (opts.replace === true) {
      delete baseTracker.active_sprints;
    }
    trackerText = JSON.stringify(redactJsonValue(baseTracker), null, 2) + '\n';
    effectiveTickets = parseExistingTracker(trackerText, trackerRelative).tickets;
  }

  // What this intake does not bring is kept: the freshness of the documents
  // already here and the owner's answers. Both are read before any write.
  const warnings: string[] = [];
  const ingestedFiles = [...preparedDocs, ...preparedDesigns].map((document) => document.relative);
  const priorInventory = inputsStat ? loadInventoryFailClosed(wsAbs) : null;
  const statuses = resolveSourceStatuses(opts, ingestedFiles, priorInventory, warnings);
  const ownerAnswers = inputsStat ? loadOwnerAnswersFailClosed(wsAbs) : null;
  warnAboutLostAnswers(priorInventory, ownerAnswers, warnings);

  // Every destination directory and target is checked before the first
  // write, so a planted link or special file cannot cause a partial update.
  const directories: string[][] = [['inputs'], ['inputs', 'docs'], ['inputs', 'designs']];
  if (trackerText !== null) directories.push(['inputs', 'tracker']);
  for (const segments of directories) inspectWorkspaceDirectory(wsAbs, segments);
  for (const doc of preparedDocs) assertSafeWriteTarget(wsAbs, doc.target);
  for (const design of preparedDesigns) assertSafeWriteTarget(wsAbs, design.target);
  if (trackerText !== null) assertSafeWriteTarget(wsAbs, trackerRelative);
  assertSafeWriteTarget(wsAbs, INVENTORY_FILE);

  // Writes begin here, as one transaction (commitInputsChange).
  const { documents, statements } = commitInputsChange(target, (tx) => {
    for (const segments of directories) tx.createDirectory(segments);
    for (const doc of [...preparedDocs, ...preparedDesigns]) tx.writeWorkspaceFile(doc.target, doc.text);
    if (trackerText !== null) {
      tx.writeWorkspaceFile(trackerRelative, trackerText);
      tx.recordTrackerHash(trackerRelative, sha256Hex(trackerText));
    }
    const extracted =
      mode === 'tagged-only'
        ? extractTaggedOnly(inputsDir, effectiveTickets)
        : extractTaggedDocumentsAndFreeText(inputsDir, effectiveTickets, mode, warnings, prefixOverrides);
    const inventory = composeInventory(extracted, statuses, ownerAnswers);
    tx.writeWorkspaceFile(INVENTORY_FILE, inventoryText({ statements: inventory }));
    return { documents: extracted, statements: inventory };
  });

  const inventoryPath = path.join(inputsDir, 'statement-inventory.json');
  const filesIndexed =
    mode === 'tagged-only'
      ? countTaggedOnlyIndexedFiles(inputsDir)
      : listIntakeDocumentFiles(inputsDir).length;
  const taggedCount = mode === 'tagged-only'
    ? documents.length
    : documents.filter((statement) => statement.kind === 'tagged').length;
  const freeTextCount = mode === 'tagged-only'
    ? 0
    : documents.filter((statement) => statement.kind === 'free-text').length;

  return {
    workspaceDir: wsAbs,
    mode,
    inventoryPath,
    totalStatements: statements.length,
    taggedCount,
    freeTextCount,
    filesIndexed,
    ingestedDocs: preparedDocs.map((document) => document.relative),
    ingestedDesigns: preparedDesigns.map((document) => document.relative),
    ingestedTicketCount: incomingTickets.length,
    warnings,
    statements,
  };
}
