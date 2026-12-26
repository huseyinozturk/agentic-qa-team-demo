// Day 10 repair proposals (roadmap D3, §5.1). A model may suggest text edits
// to a spec; this module is the only place that checks, enriches, trials and
// applies them. Who proposes (repair-proposer), who checks (this code) and who
// decides (the owner, through the Decision Inbox) stay apart.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import {
  type AreaCasesOutput,
  type CaseCheckItem,
  type RepairProposal,
  type RepairProposalsOutput,
  type RepairVerification,
  type TriageOutput,
  type TestCase,
} from '../schemas.ts';
import { assertNoWorkspaceSymlinkEscape, PROTECTED_WEB_HARNESS_FILES } from '../adapters/sandbox.ts';
import { collectCaseItems } from './mapping.ts';
import { extractRelativeModuleSpecifiersAst, analyzeSpecFile, isExpectFactory, relativeImportCandidates, type AstFinding } from './mapping-ast.ts';
import { executeIsolatedWebCase, type RunRecord } from './runner.ts';
import { lintSpecFile } from '../broker/tools.ts';
import { mappingHelperPaths } from '../roles.ts';
import type { TargetProfile } from '../profile.ts';
import { readRegularFile, writeRegularFile } from './safe-fs.ts';
import { locatorPolicy, repairLocatorRank, startsWithLocatorCall, type LocatorPolicy } from './locator-policy.ts';
import { checkStimulusContracts, stimulusFindingText, type StimulusFinding } from './stimulus-gate.ts';
import { locatorChanges, semanticLocatorProblems } from './repair-locators.ts';
import { caseUiTargets, type UiTarget } from '../ui-targets.ts';
import { InfraError, isInfraError } from './infra-error.ts';

const ITEM_ID_RE = /\b([a-z][a-z0-9-]*-\d{3}\.\d+\.[a-z]+)\b/g;
const SPEC_FILE_RE = /^e2e\/web\/[a-z0-9-]+\.spec\.ts$/;
/** Every spec starts with `// case:`, `// tickets:`, `// name:` and `// tags:`; a repair never edits them. */
const SPEC_HEADER_LINES = 4;
const sha256 = (value: string): string => crypto.createHash('sha256').update(value).digest('hex');
const readJsonFile = (file: string): unknown => JSON.parse(fs.readFileSync(file, 'utf8'));
/** A regular file, not a symlink (lstat): a link planted in work/evidence/ is not read. */
const isRegularFile = (file: string): boolean => {
  try { return fs.lstatSync(file).isFile(); } catch { return false; }
};

/** Stop reasons the engine routes elsewhere instead of to a repair. */
export const ROUTE_FINDING = 'draft a finding, not a repair';
export const ROUTE_TESTABILITY = 'route to testability-judge';

export type WatchEntry = Record<string, unknown> & { ref: string; source: 'ticket' | 'chat'; untrusted: true };

/** Hard cap on one packet file. A real model reads a bounded packet, never a whole trace. */
export const DEFAULT_REPAIR_PACKET_MAX_BYTES = 48_000;
/** Below this the metadata envelope cannot be guaranteed, so the cap is refused. */
export const MIN_REPAIR_PACKET_MAX_BYTES = 2_048;

export type RepairPacketCap = {
  max_bytes: number;
  original_bytes: number;
  final_bytes: number;
  /** Fields a deterministic trim touched, in the order they were trimmed. */
  truncated_fields: string[];
};

export type RepairPacket = {
  case_id: string;
  area: string;
  execution_id: string;
  /** The run id the proposal must echo; the model never has to guess it. */
  run_id: string;
  spec_file: string | null;
  numbered_spec: string;
  /**
   * Every check item id in the whole spec file, as the item-set check reads
   * it: item_ids_before/after must equal this even when numbered_spec is windowed.
   */
  spec_item_ids: string[];
  /** The test ids the case design names (its steps' ui_testids): what tells a script error from an app change. */
  design_testids: string[];
  /** The roles, names and labels the case design names; present only when the design has some. */
  design_ui_targets?: UiTarget[];
  aria_snapshot: string | null;
  /** Real `data-testid` values, since an aria snapshot carries roles and names, not test ids. */
  app_testids: { static: string[]; dynamic: string[] } | null;
  /** Failure text from the case's own evidence packet; always untrusted. */
  error_excerpt: { text: string; untrusted: true } | null;
  failing_locator?: string;
  repair_request: NonNullable<TriageOutput['findings'][number]['repair']>;
  check_items: CaseCheckItem[];
  watch: WatchEntry[];
  packet_cap: RepairPacketCap;
};

export type BuildRepairPacketsOptions = {
  cases?: TestCase[];
  areaCases?: AreaCasesOutput[];
  executionId: string;
  /** Run id a proposal echoes; defaults to the execution id. */
  runId?: string;
  /** Hard cap on each packet file's UTF-8 size; default `DEFAULT_REPAIR_PACKET_MAX_BYTES`. */
  maxPacketBytes?: number;
  /** Cases blocked by a missing test id: testability-judge decides them, never a repair. */
  missingTestIdCases?: Set<string>;
};

// ---------------------------------------------------------------- lookups

/**
 * What the design says about a case: its step texts, check items and semantic
 * UI targets. A repair may not quietly change an accessible name found here.
 */
export function caseDesignText(caseDef: TestCase): string {
  const steps = caseDef.steps.map((s) => [s.action, s.expected, ...(s.items ?? []).map((i) => i.text)].join('\n'));
  const targets = caseUiTargets(caseDef).flatMap((t) => [t.name, t.label].filter((text): text is string => Boolean(text)));
  return [...steps, ...targets].join('\n');
}

export function findCaseSpec(workspaceDir: string, caseId: string): string | null {
  const dir = path.join(workspaceDir, 'e2e', 'web');
  if (!fs.existsSync(dir)) return null;
  const header = new RegExp(`^//\\s*case:\\s*${caseId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'm');
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.spec.ts')).sort()) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    if (header.test(text)) return `e2e/web/${name}`;
  }
  return null;
}

function loadAreaCases(workspaceDir: string): AreaCasesOutput[] {
  const dir = path.join(workspaceDir, 'work', 'cases');
  if (!fs.existsSync(dir)) return [];
  const out: AreaCasesOutput[] = [];
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {
    try {
      const parsed = readJsonFile(path.join(dir, name)) as Partial<AreaCasesOutput>;
      if (typeof parsed.area === 'string' && Array.isArray(parsed.cases)) out.push(parsed as AreaCasesOutput);
    } catch { /* a malformed case file is reported by its own gate */ }
  }
  return out;
}

/** The area that owns a case, from the analyst output (never guessed from the id). */
export function areaOfCase(workspaceDir: string, caseId: string, areaCases?: AreaCasesOutput[]): string | null {
  const sources = areaCases ?? loadAreaCases(workspaceDir);
  return sources.find((a) => a.cases.some((c) => c.id === caseId))?.area ?? null;
}

export function caseDefinition(workspaceDir: string, caseId: string, areaCases?: AreaCasesOutput[]): TestCase | null {
  for (const area of areaCases ?? loadAreaCases(workspaceDir)) {
    const found = area.cases.find((c) => c.id === caseId);
    if (found) return found;
  }
  return null;
}

// ---------------------------------------------------------------- watch entries

type WatchDoc = { tickets?: unknown[]; chat?: unknown[] };

function chatRef(obj: Record<string, unknown>): string | null {
  for (const key of ['id', 'message_id']) if (typeof obj[key] === 'string' && obj[key]) return `chat:${obj[key] as string}`;
  return typeof obj.channel === 'string' && typeof obj.at === 'string' ? `chat:${obj.channel}@${obj.at}` : null;
}

/** Every ticket and chat entry of `work/watch.json`, with the reference a proposal must cite. */
export function watchEntries(watch: unknown): WatchEntry[] {
  if (!watch || typeof watch !== 'object') return [];
  const doc = watch as WatchDoc;
  const out: WatchEntry[] = [];
  for (const entry of doc.tickets ?? []) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    if (typeof obj.key === 'string' && obj.key) out.push({ ...obj, ref: obj.key, source: 'ticket', untrusted: true });
  }
  for (const entry of doc.chat ?? []) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const ref = chatRef(obj);
    if (ref) out.push({ ...obj, ref, source: 'chat', untrusted: true });
  }
  return out;
}

function readWatch(workspaceDir: string): unknown {
  const file = path.join(workspaceDir, 'work', 'watch.json');
  if (!fs.existsSync(file)) return undefined;
  try { return readJsonFile(file); } catch { return undefined; }
}

/**
 * A watch entry that can announce an app change: a ticket the watcher did not
 * mark no-test-impact, or a chat message it marked relevant.
 */
function announces(entry: WatchEntry): boolean {
  return entry.source === 'ticket' ? entry.group !== 'no-test-impact' : entry.relevant === true;
}

function announcementEntries(watch: unknown): WatchEntry[] {
  return watchEntries(watch).filter(announces);
}

/** Watch entries a repair packet carries: the case's tickets, other test-relevant tickets, and all chat. */
function relatedWatchEntries(watch: unknown, caseDef: TestCase | null): WatchEntry[] {
  const caseTickets = new Set(caseDef?.tickets ?? []);
  return watchEntries(watch).filter((entry) =>
    entry.source === 'chat' || caseTickets.has(entry.ref) || entry.group !== 'no-test-impact');
}

// ---------------------------------------------------------------- packet enrichment and cap

/**
 * `app-facts/testids.json`, read only as a regular file: a link planted there
 * is not followed. Either list may be missing (the web lint reads `static`
 * alone); a file with neither list gives no facts.
 */
function loadAppTestIds(workspaceDir: string): { static: string[]; dynamic: string[] } | null {
  const file = path.join(workspaceDir, 'app-facts', 'testids.json');
  if (!isRegularFile(file)) return null;
  try {
    const raw = readJsonFile(file) as { static?: unknown; dynamic?: unknown } | null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (!Array.isArray(raw.static) && !Array.isArray(raw.dynamic)) return null;
    const strings = (value: unknown): string[] =>
      Array.isArray(value) ? [...new Set(value.filter((x): x is string => typeof x === 'string' && x.length > 0))] : [];
    return { static: strings(raw.static), dynamic: strings(raw.dynamic) };
  } catch {
    return null;
  }
}

const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]/g;
/** Control characters left after colour codes go (tab and line breaks stay): noise to a model, and six bytes each once JSON-escaped. */
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const plainText = (text: string): string => text.replace(ANSI_RE, '').replace(CONTROL_RE, '');
/** Longest excerpt line, in UTF-16 units. */
const MAX_EXCERPT_LINE_CHARS = 400;
/** The excerpt's own bound, so one huge error line cannot push the aria snapshot out of the packet. */
export const MAX_ERROR_EXCERPT_BYTES = 4_000;
/** Sections of Playwright's error-context.md that are not the failure itself. */
const SKIPPED_CONTEXT_SECTION = /^#{1,6}\s+(instructions|test info|page snapshot|test source)\s*$/i;

/** A prefix of at most `maxUnits` UTF-16 units; a surrogate pair is never split. */
function codePointPrefix(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text;
  let out = '';
  for (const char of text) {
    if (out.length + char.length > maxUnits) break;
    out += char;
  }
  return out;
}

/**
 * The failure lines of an error context. Playwright's error-context.md is
 * Markdown: "# Instructions" (text addressed to a model), "# Test info",
 * "# Error details", "# Page snapshot" (the aria tree the packet already
 * carries) and "# Test source". Only the error text is kept: no headings, no
 * fenced YAML (a matcher's own snapshot), no stack frames. Text without those
 * headings is read whole.
 */
function errorContextLines(context: string): string[] {
  const out: string[] = [];
  let skipSection = false;
  let fence: 'keep' | 'skip' | null = null;
  for (const raw of plainText(context).split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (/^\s*```/.test(line)) {
      fence = fence !== null ? null : skipSection || /^\s*```\s*yaml\b/i.test(line) ? 'skip' : 'keep';
      continue;
    }
    if (fence === null && /^#{1,6}\s+\S/.test(line)) {
      skipSection = SKIPPED_CONTEXT_SECTION.test(line);
      continue;
    }
    if (skipSection || fence === 'skip' || !line.trim() || /^\s*at\s/.test(line)) continue;
    out.push(line);
  }
  return out;
}

/** A heading only Playwright's error-context.md writes. */
const ERROR_CONTEXT_HEADING = /^# (Instructions|Test info|Error details)$/;

/**
 * The aria tree of a case's snapshot file. A Playwright error-context.md
 * (it has an "# Instructions", "# Test info" or "# Error details" heading)
 * gives only the yaml fence of its last "# Page snapshot" section, so its
 * instructions to a model, error text and test source never reach
 * packet.aria_snapshot; without such a section it gives null, never the whole
 * file. Any other text is a plain snapshot and is kept whole. Colour codes and
 * control characters go either way.
 */
export function extractAriaSnapshot(raw: string): string | null {
  const lines = plainText(raw).split(/\r?\n/);
  if (!lines.some((line) => ERROR_CONTEXT_HEADING.test(line.trimEnd()))) return plainText(raw);
  for (let heading = lines.length - 1; heading >= 0; heading--) {
    if (!/^# Page snapshot\s*$/.test(lines[heading])) continue;
    let open = heading + 1;
    while (open < lines.length && !lines[open].trim()) open++;
    if (open >= lines.length || !/^```\s*yaml\s*$/i.test(lines[open])) continue;
    const body: string[] = [];
    for (let i = open + 1; i < lines.length; i++) {
      if (/^```\s*$/.test(lines[i]) || /^# /.test(lines[i])) break;
      body.push(lines[i]);
    }
    return body.join('\n');
  }
  return null;
}

/**
 * A concise failure excerpt from the case's own evidence packet: the run
 * record's error plus the error lines of its context, without colour codes,
 * stack frames, Playwright's model instructions or its page snapshot. The
 * proposer can read packets only, so this is its view of the error.
 */
function failureExcerpt(workspaceDir: string, caseId: string): { text: string; untrusted: true } | null {
  const file = path.join(workspaceDir, 'work', 'evidence', `${caseId}.json`);
  if (!isRegularFile(file)) return null;
  try {
    const raw = readJsonFile(file) as { run_record?: { error?: unknown }; error_context?: unknown } | null;
    const error = typeof raw?.run_record?.error === 'string' ? plainText(raw.run_record.error) : '';
    const context = typeof raw?.error_context === 'string' ? raw.error_context : '';
    const errorLines = error.split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line.trim().length > 0 && !/^\s*at\s/.test(line))
      .slice(0, 12);
    const lines: string[] = [];
    for (const line of [...errorLines, ...errorContextLines(context).slice(0, 20)]) {
      const clipped = codePointPrefix(line, MAX_EXCERPT_LINE_CHARS);
      if (!lines.includes(clipped)) lines.push(clipped);
    }
    const text = lines.join('\n').trim();
    return text ? { text: truncatedText(text, MAX_ERROR_EXCERPT_BYTES, 'error_excerpt', 'the excerpt limit'), untrusted: true } : null;
  } catch {
    return null;
  }
}

const utf8Length = (text: string): number => Buffer.byteLength(text, 'utf8');

/** The longest code-point prefix within a UTF-8 byte budget; a surrogate pair is never split. */
function utf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (utf8Length(text) <= maxBytes) return text;
  let used = 0;
  let out = '';
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8');
    if (used + size > maxBytes) break;
    out += char;
    used += size;
  }
  return out;
}

function packetBytes(packet: RepairPacket): number {
  return utf8Length(JSON.stringify(packet, null, 2) + '\n');
}

const ROLE_NAMES = new Set([
  'button', 'link', 'textbox', 'heading', 'checkbox', 'radio', 'combobox', 'img', 'image',
  'list', 'listitem', 'navigation', 'main', 'form', 'dialog', 'alert', 'banner', 'contentinfo', 'region',
]);

function quotedFragments(text: string): string[] {
  return [...text.matchAll(/['"`]([^'"`\n]+)['"`]/g)].map((m) => m[1]);
}

/** Tokens a snapshot line can be matched against: locators, item ids and quoted failure text. */
function repairTokens(packet: RepairPacket): string[] {
  const tokens = new Set<string>();
  const add = (value: string): void => {
    const trimmed = value.trim();
    if (trimmed.length >= 3 && !ROLE_NAMES.has(trimmed.toLowerCase())) tokens.add(trimmed);
  };
  if (packet.failing_locator) {
    add(packet.failing_locator);
    for (const piece of quotedFragments(packet.failing_locator)) add(piece);
  }
  for (const id of packet.repair_request.item_ids ?? []) add(id);
  if (packet.error_excerpt) for (const piece of quotedFragments(packet.error_excerpt.text)) add(piece);
  return [...tokens];
}

const ARIA_GAP_MARKER = '... [lines omitted] ...';

/**
 * A bounded aria snapshot: matching lines first (with two lines of context),
 * then head and tail, then the rest from the middle outward. The first gap's
 * marker names every omitted character; every later gap gets a short marker,
 * so lines from different parts of the tree never read as neighbours.
 */
function truncateAriaSnapshot(text: string, maxBytes: number, tokens: string[]): string {
  if (maxBytes <= 0) return '';
  if (utf8Length(text) <= maxBytes) return text;
  const lines = text.split('\n');
  const lowerTokens = tokens.map((token) => token.toLowerCase());
  const matching: number[] = [];
  if (lowerTokens.length) {
    lines.forEach((line, index) => {
      const lower = line.toLowerCase();
      if (lowerTokens.some((token) => lower.includes(token))) matching.push(index);
    });
  }
  // Matching lines with two lines of context, merged into runs.
  const runs: Array<[number, number]> = [];
  for (const index of matching) {
    const start = Math.max(0, index - 2);
    const end = Math.min(lines.length - 1, index + 2);
    const last = runs.at(-1);
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
    else runs.push([start, end]);
  }
  const anchor = runs.findIndex(([start, end]) => matching.some((index) => index >= start && index <= end));
  const runOrder: number[] = [];
  if (anchor >= 0) {
    runOrder.push(anchor);
    for (let distance = 1; distance < runs.length; distance++) {
      if (anchor - distance >= 0) runOrder.push(anchor - distance);
      if (anchor + distance < runs.length) runOrder.push(anchor + distance);
    }
  } else {
    runs.forEach((_run, index) => runOrder.push(index));
  }
  const priority: number[] = [];
  const seen = new Set<number>();
  const addIndex = (index: number): void => {
    if (index >= 0 && index < lines.length && !seen.has(index)) { seen.add(index); priority.push(index); }
  };
  // In each run the matching lines come before their context.
  for (const runIndex of runOrder) {
    const [start, end] = runs[runIndex];
    for (const index of matching) if (index >= start && index <= end) addIndex(index);
    for (let i = start; i <= end; i++) addIndex(i);
  }
  for (let i = 0; i < Math.min(3, lines.length); i++) addIndex(i);
  for (let i = Math.max(0, lines.length - 3); i < lines.length; i++) addIndex(i);
  const middle = (lines.length - 1) / 2;
  lines.map((_line, index) => index)
    .filter((index) => !seen.has(index))
    .sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle) || a - b)
    .forEach(addIndex);

  const markerFor = (omitted: number): string =>
    `... [truncated: omitted ${omitted} chars of aria_snapshot to fit packet cap] ...`;
  // Reserve for the marker with the widest possible count and one line break on each side.
  const reserve = utf8Length(markerFor(text.length)) + 4;
  const contentBudget = Math.max(0, maxBytes - reserve);
  const kept: number[] = [];
  const partial = new Map<number, string>();
  let used = 0;
  for (const index of priority) {
    const size = utf8Length(lines[index]);
    if (used + size + 1 > contentBudget) continue;
    kept.push(index);
    used += size + 1;
  }
  if (kept.length === 0) {
    const first = matching[0] ?? 0;
    // A partial line is followed by a gap marker of its own.
    const prefix = utf8Prefix(lines[first], contentBudget - utf8Length(ARIA_GAP_MARKER) - 1);
    if (!prefix) return '';
    kept.push(first);
    partial.set(first, prefix);
  }
  kept.sort((a, b) => a - b);
  const keptText = kept.map((index) => partial.get(index) ?? lines[index]);
  const rankOf = new Map(priority.map((index, rank) => [index, rank]));
  const render = (): string => {
    const renderedContent = keptText.join('\n');
    const omitted = Math.max(0, text.length - renderedContent.length);
    if (omitted === 0) return renderedContent;
    const chunks: string[] = [];
    let placed = false;
    const gapMarker = (): void => {
      chunks.push(placed ? ARIA_GAP_MARKER : markerFor(omitted));
      placed = true;
    };
    for (let position = 0; position < kept.length; position++) {
      const index = kept[position];
      if (position === 0 ? index > 0 : index > kept[position - 1] + 1) gapMarker();
      chunks.push(keptText[position]);
      // A partial line lost its tail.
      if (partial.has(index)) gapMarker();
    }
    const last = kept.at(-1)!;
    if (last !== lines.length - 1 && !partial.has(last)) gapMarker();
    return chunks.join('\n');
  };
  let rendered = render();
  // Gap markers can overshoot the reserve: drop the least important kept line
  // until the text fits (the first matching line is the most important).
  while (utf8Length(rendered) > maxBytes && kept.length > 1) {
    let worst = 0;
    for (let position = 1; position < kept.length; position++) {
      if ((rankOf.get(kept[position]) ?? 0) > (rankOf.get(kept[worst]) ?? 0)) worst = position;
    }
    partial.delete(kept[worst]);
    kept.splice(worst, 1);
    keptText.splice(worst, 1);
    rendered = render();
  }
  return utf8Length(rendered) <= maxBytes ? rendered : '';
}

/** A text shortened from the tail with a marker that names the field, the omitted length and the limit. */
function truncatedText(text: string, maxBytes: number, field: string, limit = 'packet cap'): string {
  if (maxBytes <= 0) return '';
  if (utf8Length(text) <= maxBytes) return text;
  const markerFor = (omitted: number): string =>
    `... [truncated: omitted ${omitted} chars of ${field} to fit ${limit}] ...`;
  const reserve = utf8Length(markerFor(text.length)) + 2;
  if (maxBytes < reserve) return '';
  const prefix = utf8Prefix(text, maxBytes - reserve);
  const out = `${prefix}\n${markerFor(text.length - prefix.length)}\n`;
  return utf8Length(out) <= maxBytes ? out : prefix;
}

/**
 * Lower ranks are kept longer. An entry a product-change patch may cite (an
 * announcement) always outranks a context-only entry; among announcements a
 * chat message marked relevant comes first, then the case's own tickets.
 */
function watchRank(entry: WatchEntry, caseTickets: Set<string>): number {
  const linked = entry.source === 'ticket' && caseTickets.has(entry.ref);
  if (announces(entry)) return entry.source === 'chat' ? 0 : linked ? 1 : 2;
  return linked ? 3 : 4;
}

/** Identity and routing fields of a watch entry: never shortened. */
const WATCH_IDENTITY_KEYS = new Set(['ref', 'source', 'untrusted', 'key', 'group', 'channel', 'at', 'author', 'relevant', 'id', 'message_id']);
const WATCH_TRUNCATION_MARK = ' ... [truncated to fit packet cap]';
/** A text field is halved only while it holds at least twice this many bytes, so every halving saves more than its marker costs. */
const WATCH_TEXT_FLOOR_BYTES = 120;

/**
 * Halve the longest text field of one entry (any string field but its
 * identity), on a code-point boundary, with a marker. False when no field is
 * long enough to halve.
 */
function shortenWatchEntry(entry: WatchEntry): boolean {
  let best: { key: string; body: string; bytes: number } | null = null;
  for (const key of Object.keys(entry).sort()) {
    const value = entry[key];
    if (WATCH_IDENTITY_KEYS.has(key) || typeof value !== 'string') continue;
    const body = value.endsWith(WATCH_TRUNCATION_MARK) ? value.slice(0, -WATCH_TRUNCATION_MARK.length) : value;
    const bytes = utf8Length(body);
    if (bytes >= 2 * WATCH_TEXT_FLOOR_BYTES && (!best || bytes > best.bytes)) best = { key, body, bytes };
  }
  if (!best) return false;
  entry[best.key] = utf8Prefix(best.body, Math.floor(best.bytes / 2)) + WATCH_TRUNCATION_MARK;
  return true;
}

/**
 * Trim watch entries in two tiers. Context-only entries go first, least
 * important first: each is shortened, then dropped if the packet is still
 * over. Announcements are touched only after every context-only entry is
 * gone: all of them are shortened (least important first) before any is
 * dropped, so a citable ref stays in the packet as long as possible.
 */
function trimWatch(packet: RepairPacket, maxBytes: number, caseTickets: Set<string>): boolean {
  // Copies: trimming never edits an object another packet shares.
  packet.watch = packet.watch.map((entry) => ({ ...entry }));
  const over = (): boolean => packetBytes(packet) > maxBytes;
  const leastFirst = (citable: boolean): WatchEntry[] => packet.watch
    .map((entry, index) => ({ entry, index, rank: watchRank(entry, caseTickets) }))
    .filter(({ entry }) => announces(entry) === citable)
    .sort((a, b) => b.rank - a.rank || b.index - a.index)
    .map(({ entry }) => entry);
  const drop = (entry: WatchEntry): void => {
    packet.watch.splice(packet.watch.indexOf(entry), 1);
  };
  let changed = false;
  for (const entry of leastFirst(false)) {
    while (over() && shortenWatchEntry(entry)) changed = true;
    if (over()) { drop(entry); changed = true; }
  }
  const citable = leastFirst(true);
  for (const entry of citable) while (over() && shortenWatchEntry(entry)) changed = true;
  for (const entry of citable) if (over()) { drop(entry); changed = true; }
  return changed;
}

/**
 * Keep the test ids a repair most likely needs (the design's ids, ids a
 * repair token or an announcement names); drop the rest, tail first, only
 * while the packet is over budget. The fewest removals are found by binary
 * search, since every removal shrinks the packet.
 */
function trimAppTestIds(packet: RepairPacket, maxBytes: number, tokens: string[]): boolean {
  if (!packet.app_testids) return false;
  const anchors = [packet.case_id, packet.area, ...tokens].filter(Boolean).map((token) => token.toLowerCase());
  const designed = new Set(packet.design_testids);
  const announced = packet.watch.filter(announces).map((entry) => JSON.stringify(entry).toLowerCase()).join('\n');
  const important = (id: string): boolean => {
    const lower = id.toLowerCase();
    return designed.has(id) || anchors.some((token) => lower.includes(token)) || (lower.length >= 3 && announced.includes(lower));
  };
  // A stable sort keeps the app-facts order inside each group.
  const sorted = {
    static: [...packet.app_testids.static].sort((a, b) => Number(important(b)) - Number(important(a))),
    dynamic: [...packet.app_testids.dynamic].sort((a, b) => Number(important(b)) - Number(important(a))),
  };
  // Removal order: unimportant dynamic, unimportant static, important dynamic, important static; each from its tail.
  const order: Array<{ list: 'static' | 'dynamic'; index: number }> = [];
  for (const [list, wanted] of [['dynamic', false], ['static', false], ['dynamic', true], ['static', true]] as const) {
    for (let index = sorted[list].length - 1; index >= 0; index--) if (important(sorted[list][index]) === wanted) order.push({ list, index });
  }
  const removeFirst = (count: number): void => {
    const gone = { static: new Set<number>(), dynamic: new Set<number>() };
    for (const item of order.slice(0, count)) gone[item.list].add(item.index);
    packet.app_testids = {
      static: sorted.static.filter((_id, index) => !gone.static.has(index)),
      dynamic: sorted.dynamic.filter((_id, index) => !gone.dynamic.has(index)),
    };
  };
  let low = 0;
  let high = order.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    removeFirst(middle);
    if (packetBytes(packet) <= maxBytes) high = middle;
    else low = middle + 1;
  }
  removeFirst(low);
  return low > 0;
}

/**
 * Keep the design's UI targets a repair most likely needs (a repair token names
 * them); drop the rest, tail first, only while the packet is over budget.
 */
function trimDesignTargets(packet: RepairPacket, maxBytes: number, tokens: string[]): boolean {
  const all = packet.design_ui_targets ?? [];
  const lowerTokens = tokens.map((token) => token.toLowerCase());
  const important = (target: UiTarget): boolean => {
    const names = [target.name, target.label].flatMap((text) => text?.toLowerCase() ?? []);
    return names.some((name) => lowerTokens.some((token) => name.includes(token) || token.includes(name)));
  };
  // A stable sort keeps the design order inside each group.
  const sorted = [...all].sort((a, b) => Number(important(b)) - Number(important(a)));
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    packet.design_ui_targets = sorted.slice(0, middle);
    if (packetBytes(packet) <= maxBytes) low = middle;
    else high = middle - 1;
  }
  packet.design_ui_targets = sorted.slice(0, low);
  return low < all.length;
}

/**
 * Window a numbered spec around the failing lines, keeping each original
 * "N: ..." prefix intact: the widest context (around every matching line, or
 * from the top when nothing matches) that fits, plus the first and last two
 * lines. A wider window holds every line of a narrower one, so the widest
 * fitting window is found by binary search.
 */
function trimNumberedSpec(packet: RepairPacket, maxBytes: number, tokens: string[]): boolean {
  const lines = packet.numbered_spec.split('\n');
  const lowerTokens = tokens.map((token) => token.toLowerCase());
  const matching: number[] = [];
  if (lowerTokens.length) {
    lines.forEach((line, index) => {
      const lower = line.toLowerCase();
      if (lowerTokens.some((token) => lower.includes(token))) matching.push(index);
    });
  }
  const windowAt = (context: number): string => {
    const keep = new Set<number>();
    for (const index of matching) {
      for (let i = Math.max(0, index - context); i <= Math.min(lines.length - 1, index + context); i++) keep.add(i);
    }
    if (matching.length === 0) for (let i = 0; i < Math.min(context, lines.length); i++) keep.add(i);
    for (let i = 0; i < Math.min(2, lines.length); i++) keep.add(i);
    for (let i = Math.max(0, lines.length - 2); i < lines.length; i++) keep.add(i);
    return [...keep].sort((a, b) => a - b).map((index) => lines[index]).join('\n');
  };
  const fitsWith = (text: string): boolean => {
    packet.numbered_spec = text;
    return packetBytes(packet) <= maxBytes;
  };
  if (fitsWith(windowAt(0))) {
    let low = 0;
    let high = lines.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (fitsWith(windowAt(middle))) low = middle;
      else high = middle - 1;
    }
    packet.numbered_spec = windowAt(low);
    return true;
  }
  const candidates = [...matching.slice(0, 8).map((index) => lines[index]), lines[0] ?? '', lines.at(-1) ?? ''];
  for (const candidate of candidates) if (fitsWith(candidate)) return true;
  packet.numbered_spec = lines.length ? lines[matching[0] ?? 0] ?? lines[0] : '';
  return true;
}

/**
 * Cap one packet at `maxBytes`. Trimming order is strict: aria snapshot, error
 * excerpt, watch, app test ids, design UI targets, and only then the numbered
 * spec. Required envelope fields are never touched, and a numbered spec keeps
 * its original "N: ..." prefixes so every line number stays exact.
 */
function capRepairPacket(packet: RepairPacket, maxBytes: number, caseTickets: Set<string>): void {
  // The uncapped size, measured with the cap metadata present.
  packet.packet_cap = { max_bytes: maxBytes, original_bytes: 0, final_bytes: 0, truncated_fields: [] };
  let original = packetBytes(packet);
  for (let pass = 0; pass < 8; pass++) {
    packet.packet_cap.original_bytes = original;
    packet.packet_cap.final_bytes = original;
    const next = packetBytes(packet);
    if (next === original) break;
    original = next;
  }
  packet.packet_cap.original_bytes = original;
  packet.packet_cap.final_bytes = original;
  if (original <= maxBytes) return;

  const tokens = repairTokens(packet);
  // Bytes are measured with final_bytes still at original_bytes: a safe upper
  // bound, because the final number can only have fewer digits.
  const fits = (): boolean => packetBytes(packet) <= maxBytes;
  // A stage names its field in truncated_fields before it measures anything,
  // so the name's own bytes are inside every fit it finds; the name is taken
  // back when the stage changed nothing.
  const stage = (field: string, trim: () => boolean): void => {
    if (fits()) return;
    packet.packet_cap.truncated_fields = [...packet.packet_cap.truncated_fields, field];
    if (!trim()) packet.packet_cap.truncated_fields = packet.packet_cap.truncated_fields.filter((name) => name !== field);
  };
  /** The largest byte budget whose rendering fits; 0 when none does. */
  const largestFit = (full: string, render: (budget: number) => string, apply: (text: string) => void): void => {
    let low = 0;
    let high = utf8Length(full);
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      apply(render(middle));
      if (fits()) low = middle;
      else high = middle - 1;
    }
    apply(render(low));
  };

  // 1. aria snapshot.
  if (packet.aria_snapshot !== null) {
    const full = packet.aria_snapshot;
    stage('aria_snapshot', () => {
      largestFit(full, (budget) => truncateAriaSnapshot(full, budget, tokens), (text) => { packet.aria_snapshot = text; });
      return packet.aria_snapshot !== full;
    });
  }

  // 2. error excerpt text (its untrusted marker object stays).
  const excerpt = packet.error_excerpt;
  if (excerpt) {
    const full = excerpt.text;
    stage('error_excerpt', () => {
      largestFit(full, (budget) => truncatedText(full, budget, 'error_excerpt'), (text) => { excerpt.text = text; });
      return excerpt.text !== full;
    });
  }

  // 3. watch entries.
  if (packet.watch.length > 0) stage('watch', () => trimWatch(packet, maxBytes, caseTickets));

  // 4. app test ids, only when they are enormous.
  if (packet.app_testids) stage('app_testids', () => trimAppTestIds(packet, maxBytes, tokens));

  // 5. design UI targets, only when a case names very many.
  if (packet.design_ui_targets) stage('design_ui_targets', () => trimDesignTargets(packet, maxBytes, tokens));

  // 6. numbered spec, only as a last resort; line numbers keep their prefixes.
  stage('numbered_spec', () => trimNumberedSpec(packet, maxBytes, tokens));

  if (!fits()) {
    throw new Error(`repair packet for ${packet.case_id} cannot fit maxPacketBytes=${maxBytes}: its required metadata envelope alone needs more`);
  }
  let final = packetBytes(packet);
  for (let pass = 0; pass < 8; pass++) {
    packet.packet_cap.final_bytes = final;
    const next = packetBytes(packet);
    if (next === final) break;
    final = next;
  }
  packet.packet_cap.final_bytes = final;
  if (packetBytes(packet) > maxBytes) {
    throw new Error(`repair packet for ${packet.case_id} exceeds maxPacketBytes=${maxBytes} after trimming`);
  }
}

// ---------------------------------------------------------------- packets

/** Steps often repeat a control; the packet names each distinct one once. */
function distinctTargets(targets: UiTarget[]): UiTarget[] {
  return [...new Map(targets.map((target) => [JSON.stringify([target.role, target.name, target.label, target.route]), target])).values()];
}

export function buildRepairPackets(
  workspaceDir: string,
  triage: TriageOutput,
  opts: BuildRepairPacketsOptions,
): Record<string, string[]> {
  const maxBytes = opts.maxPacketBytes ?? DEFAULT_REPAIR_PACKET_MAX_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes < MIN_REPAIR_PACKET_MAX_BYTES) {
    throw new Error(`maxPacketBytes must be an integer >= ${MIN_REPAIR_PACKET_MAX_BYTES} (got ${String(opts.maxPacketBytes)})`);
  }
  const runId = opts.runId ?? opts.executionId;
  const cases = opts.cases ?? opts.areaCases?.flatMap((a) => a.cases) ?? [];
  const byCase = new Map(cases.map((c) => [c.id, c]));
  const watch = readWatch(workspaceDir);
  const appTestIds = loadAppTestIds(workspaceDir);
  const packetRoot = path.join(workspaceDir, 'work', 'repair-packets');
  // Packets describe one execution only: a packet from an earlier execution
  // must not reach the proposer (or its input hash) again.
  fs.rmSync(packetRoot, { recursive: true, force: true });
  const output: Record<string, string[]> = {};
  for (const finding of triage.findings) {
    if (!finding.repair || finding.confidence !== 'settled') continue;
    if (finding.class !== 'selector' && finding.class !== 'test') continue;
    if (opts.missingTestIdCases?.has(finding.case_id)) continue;
    const area = areaOfCase(workspaceDir, finding.case_id, opts.areaCases);
    if (!area) continue;
    const caseDef = byCase.get(finding.case_id) ?? caseDefinition(workspaceDir, finding.case_id, opts.areaCases);
    const specFile = findCaseSpec(workspaceDir, finding.case_id);
    const specText = specFile ? fs.readFileSync(path.join(workspaceDir, specFile), 'utf8') : '';
    // Always the case's own snapshot at its canonical path: the path triage
    // wrote (aria_snapshot_ref) is model output and is never followed.
    const ariaPath = path.join(workspaceDir, 'work', 'evidence', `${finding.case_id}.aria-snapshot.md`);
    const packet: RepairPacket = {
      case_id: finding.case_id,
      area,
      execution_id: opts.executionId,
      run_id: runId,
      spec_file: specFile,
      numbered_spec: specText.split('\n').map((text, i) => `${i + 1}: ${text}`).join('\n'),
      spec_item_ids: itemIds(specText),
      design_testids: [...new Set((caseDef?.steps ?? []).flatMap((step) => step.ui_testids ?? []))],
      ...(caseDef && caseUiTargets(caseDef).length > 0 ? { design_ui_targets: distinctTargets(caseUiTargets(caseDef)) } : {}),
      aria_snapshot: finding.repair.surface === 'web' && isRegularFile(ariaPath) ? extractAriaSnapshot(fs.readFileSync(ariaPath, 'utf8')) : null,
      app_testids: appTestIds ? { static: [...appTestIds.static], dynamic: [...appTestIds.dynamic] } : null,
      error_excerpt: failureExcerpt(workspaceDir, finding.case_id),
      ...(finding.repair.failing_locator ? { failing_locator: finding.repair.failing_locator } : {}),
      repair_request: finding.repair,
      check_items: caseDef ? collectCaseItems(caseDef) : [],
      watch: relatedWatchEntries(watch, caseDef),
      packet_cap: { max_bytes: maxBytes, original_bytes: 0, final_bytes: 0, truncated_fields: [] },
    };
    capRepairPacket(packet, maxBytes, new Set(caseDef?.tickets ?? []));
    const rel = `work/repair-packets/${area}/${finding.case_id}.json`;
    fs.mkdirSync(path.dirname(path.join(workspaceDir, rel)), { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, rel), JSON.stringify(packet, null, 2) + '\n');
    (output[area] ??= []).push(rel);
  }
  return output;
}

// ---------------------------------------------------------------- source analysis

export type RepairCtx = {
  workspaceDir?: string;
  triage: TriageOutput;
  /** Cases that already have a proposal in this run (this file and earlier executions). */
  proposedThisRun?: Set<string>;
  ariaSnapshot?: string | null;
  /** Test ids the design names for this case (its steps' ui_testids). */
  designTestIds?: string[];
  caseTestIds?: string[];
  appTestIds?: { static?: string[]; dynamic?: string[] };
  /** The case's own text (actions, expectations, items): the designed accessible names. */
  caseText?: string;
  caseItems?: CaseCheckItem[];
  /** The case itself: a patch may not remove or weaken the stimulus its contract declares. */
  testCase?: TestCase;
  /** Missing test ids that testability-judge owns, with the cases they block. */
  missingTestIds?: Array<{ test_id: string; cases: string[] }>;
  /** The spec the case maps to; a proposal for another file is stopped. */
  expectedSpecFile?: string | null;
  /** Cases this area's packets asked about; a patch for any other case is stopped. */
  allowedCases?: Set<string>;
  watch?: unknown;
  /** Target profile used by the pre-trial lint (semantic locators, credential rules). */
  profile?: TargetProfile;
  /** Forwarded to the trial execution so a remote target is refused without the flag. */
  allowRemoteTarget?: boolean;
};

export function linesOf(source: string, start: number, end: number): string {
  return source.split('\n').slice(start - 1, end).join('\n');
}

export function itemIds(source: string): string[] {
  return [...new Set([...source.matchAll(ITEM_ID_RE)].map((m) => m[1]))].sort();
}

const CLOSING_TOKENS = new Set([')', ']', '}']);

/**
 * A node as its leaf tokens. Whitespace, line breaks and comments sit between
 * tokens, so they drop out; a string or template literal is one token, so the
 * spaces inside it stay. A trailing comma before a closing bracket is
 * formatting only and drops out too.
 */
export function tokenText(node: ts.Node, sf: ts.SourceFile): string {
  const tokens: string[] = [];
  const collect = (current: ts.Node): void => {
    const children = current.getChildren(sf);
    if (children.length === 0) {
      const text = current.getText(sf);
      if (text) tokens.push(text);
      return;
    }
    for (const child of children) collect(child);
  };
  collect(node);
  return tokens.filter((token, i) => !(token === ',' && CLOSING_TOKENS.has(tokens[i + 1] ?? ''))).join(' ');
}

/** Every assertion call: `expect(...)`, `expect.soft(...)` or `expect.poll(...)` with its matcher (through `.not`, `.resolves`, `.rejects`). */
export function expectCallNodes(sf: ts.SourceFile): ts.CallExpression[] {
  const calls: ts.CallExpression[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      let root: ts.Expression = node.expression.expression;
      while (ts.isPropertyAccessExpression(root) && ['not', 'resolves', 'rejects'].includes(root.name.text)) root = root.expression;
      if (ts.isCallExpression(root) && (isExpectFactory(root.expression) ||
        (ts.isPropertyAccessExpression(root.expression) && root.expression.name.text === 'expect'))) {
        calls.push(node);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return calls;
}

/** The assertion calls of a source as tokens, sorted. */
export function normalizedExpectCalls(source: string): string[] {
  const sf = ts.createSourceFile('repair.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  return expectCallNodes(sf).map((node) => tokenText(node, sf)).sort();
}

export function parseErrors(source: string): string[] {
  const sf = ts.createSourceFile('repair.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const diagnostics = (sf as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  return diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' '));
}

const LOCATOR_CALL_RE = /\b(getByTestId|getByRole|getByLabel|getByText)\(\s*(['"`])((?:\\.|(?!\2).)*)\2\s*(?:,\s*\{[^}]*?\bname\s*:\s*(['"`])((?:\\.|(?!\4).)*)\4[^}]*\})?/g;
// CSS or XPath: `.locator(...)`, `frameLocator(...)`, `page.$`/`$$`, the
// `xpath=`/`css=` engines, and page actions that take a selector string.
const CSS_XPATH_RE = /\.locator\(|\bframeLocator\(|\bpage\.\$\$?\(|\bxpath=|\bcss=|\bpage\.(?:click|fill|check|uncheck|selectOption|hover|type|press|dblclick|tap|focus|waitForSelector|\$eval|\$\$eval)\(\s*['"`]/g;

type LocatorCall = { method: string; arg: string; name?: string };

/** The locators of a `testid-only` edit; a semantic-first one is read by `repair-locators.ts`. */
function locatorCalls(text: string): LocatorCall[] {
  return [...text.matchAll(LOCATOR_CALL_RE)].map((m) => ({ method: m[1], arg: m[3], ...(m[5] !== undefined ? { name: m[5] } : {}) }));
}

function cssXpathCount(text: string): number {
  return [...text.matchAll(CSS_XPATH_RE)].length;
}

/** Locator ranks, strongest first. */
function sortedRanks(calls: LocatorCall[], policy: LocatorPolicy): number[] {
  return calls.map((call) => repairLocatorRank(policy, call.method)).sort((a, b) => b - a);
}

/**
 * True when some locator of the edit got weaker. The ranks are compared
 * position by position, strongest first, so a strong locator on a neighbouring
 * line cannot hide a downgrade; a locator that disappears counts as weaker.
 */
function downgrades(was: LocatorCall[], now: LocatorCall[], policy: LocatorPolicy): boolean {
  const after = sortedRanks(now, policy);
  return sortedRanks(was, policy).some((rank, i) => (after[i] ?? 0) < rank);
}

/** The accessible name a locator targets: role name, label or text. */
function accessibleNames(calls: LocatorCall[]): Array<{ key: string; name: string }> {
  return calls.flatMap((call) => {
    if (call.method === 'getByRole' && call.name !== undefined) return [{ key: `role:${call.arg}`, name: call.name }];
    if (call.method === 'getByLabel' || call.method === 'getByText') return [{ key: call.method, name: call.arg }];
    return [];
  });
}

function knownAppId(id: string, app: RepairCtx['appTestIds']): boolean {
  return (app?.static ?? []).includes(id) || (app?.dynamic ?? []).some((prefix) => prefix && id.startsWith(prefix));
}

/**
 * Web lint rules a patched spec must pass before any trial run. Test ids,
 * mapping and AST findings are left out: the item-set, locator and AST delta
 * checks above own those.
 */
const PRE_TRIAL_LINT_RULES = new Set([
  'header', 'case-id', 'filename', 'tickets', 'name', 'tags', 'tag', 'tag-allowlist', 'config',
  'forbidden-construct', 'payment-mode', 'shipping-mode', 'sellers-mode', 'file-exists',
  'credential-env', 'locator',
]);

type LintProblem = ReturnType<typeof lintSpecFile>['problems'][number];

/** Web lint configuration the pre-trial rules read (tags, smoke/critical allowlist). */
const WEB_LINT_CONFIG_FILES = ['e2e/e2e.config.json', 'e2e/smoke-allowlist.json'] as const;

/**
 * The files a spec analysis may see besides the spec itself: the helpers the
 * ORIGINAL workspace spec loads (`mappingHelperPaths`: strict regular files
 * inside e2e/web, never another spec, never through a symlink) and the
 * protected web harness. Nothing else from e2e/ is ever copied, so a patch
 * cannot make the analysis open another area's spec or helper.
 */
function specAnalysisScope(workspaceDir: string, specFile: string): { helpers: string[]; harness: string[] } {
  if (!SPEC_FILE_RE.test(specFile)) throw new Error(`spec_file ${specFile} is not a spec under e2e/web/`);
  const helpers = mappingHelperPaths(workspaceDir, [specFile]);
  const harness = PROTECTED_WEB_HARNESS_FILES.filter((rel) => readRegularFile(workspaceDir, rel) !== null);
  return { helpers, harness: [...harness] };
}

/**
 * Relative imports the patch adds (by specifier) that load no file of the
 * spec's analysis scope. Decided from the patch text and the scope alone, so
 * the answer never depends on which other files exist in the workspace.
 */
function newImportsOutsideScope(specFile: string, before: string, after: string, allowed: ReadonlySet<string>): string[] {
  const specifiers = (text: string): Set<string> => new Set(extractRelativeModuleSpecifiersAst(text, specFile));
  const existing = specifiers(before);
  // A fixed fake root keeps the candidate list purely lexical.
  const fakeRoot = path.resolve(path.sep, 'repair-scope');
  const fromFile = path.join(fakeRoot, ...specFile.split('/'));
  const outside: string[] = [];
  for (const specifier of specifiers(after)) {
    if (existing.has(specifier)) continue;
    const candidates = relativeImportCandidates(fromFile, specifier).map((candidate) => path.relative(fakeRoot, candidate).split(path.sep).join('/'));
    if (!candidates.some((candidate) => allowed.has(candidate))) outside.push(specifier);
  }
  return outside;
}

/**
 * Analyze a spec text at its real relative path inside a throwaway folder that
 * holds only that spec, its own helper closure (from the original workspace
 * spec), the protected harness and the web lint configuration, so helpers
 * resolve and nothing else does. With `lint`, the same copy also gets the web
 * lint (only the pre-trial rules), so a patched spec costs one copy, not two.
 */
function analyzeSpecText(
  workspaceDir: string,
  specFile: string,
  text: string,
  caseId: string,
  items: CaseCheckItem[],
  opts: { lint?: boolean; profile?: TargetProfile; allowRemoteTarget?: boolean; testCase?: TestCase } = {},
): { findings: AstFinding[]; stimulus: StimulusFinding[]; lint: LintProblem[] } {
  const scope = specAnalysisScope(workspaceDir, specFile);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-repair-ast-'));
  try {
    for (const rel of new Set<string>([
      ...scope.helpers,
      ...scope.harness,
      ...WEB_LINT_CONFIG_FILES,
      'inputs/tracker/all-tickets.json',
    ])) {
      if (rel === specFile) continue;
      // safe-fs: a strict regular file inside the workspace, no symlink in any segment.
      const content = readRegularFile(workspaceDir, rel);
      if (content === null) continue;
      const dest = path.join(root, ...rel.split('/'));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, content);
    }
    const target = path.join(root, ...specFile.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
    const ast = analyzeSpecFile(target, root, items, caseId);
    const stimulus = opts.testCase ? checkStimulusContracts(ast, opts.testCase) : [];
    const { semanticFirst } = locatorPolicy(opts.profile);
    const lint = opts.lint
      ? lintSpecFile(root, specFile, [], null, { profile: opts.profile }).problems
        .filter(
          (problem) =>
            (PRE_TRIAL_LINT_RULES.has(problem.rule) || (semanticFirst && problem.rule === 'testid')) &&
            !problem.message.startsWith('AST '),
        )
      : [];
    return { findings: ast.findings, stimulus, lint };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function findingKey(f: AstFinding): string {
  return `${f.rule}:${f.message}`;
}

// ---------------------------------------------------------------- D3 checks

/**
 * Deterministic D3 checks (§5.1 c). They run before any trial run; any error
 * makes the decision `stopped-by-checks`.
 */
export function checkRepairProposal(
  p: RepairProposal,
  before: string,
  after: string,
  ctx: RepairCtx,
  opts: { profile?: TargetProfile; allowRemoteTarget?: boolean } = {},
): string[] {
  if (!p || typeof p !== 'object') return ['repair proposal must be an object'];
  const profile = opts.profile ?? ctx.profile;
  const errors: string[] = [];
  const add = (message: string) => errors.push(`${p.patch_id}: ${message}`);
  const watch = ctx.watch !== undefined ? ctx.watch : ctx.workspaceDir ? readWatch(ctx.workspaceDir) : undefined;
  const edits = Array.isArray(p.edits) ? p.edits : [];

  // 0. Fields only the orchestrator writes.
  const forged = ['verification', 'decision', 'rejection_reasons'].filter((key) => key in p);
  if (edits.some((e) => e && typeof e === 'object' && 'before_sha256' in e)) forged.push('before_sha256');
  if (forged.length) add(`model output contains orchestrator fields (${forged.join(', ')}); before_sha256, verification, decision and rejection_reasons are written by the orchestrator`);

  // Triage must have asked for this repair.
  if (p.case_id !== p.triage_ref) add(`case_id must equal triage_ref (${p.triage_ref})`);
  if (ctx.allowedCases && !ctx.allowedCases.has(p.case_id)) add(`no repair packet asked about ${p.case_id} in this area`);
  const finding = ctx.triage.findings.find((f) => f.case_id === p.triage_ref);
  if (!finding?.repair) add(`no repair request in triage for ${p.triage_ref}`);
  else if ((finding.class !== 'selector' && finding.class !== 'test') || finding.confidence !== 'settled') add('the triage repair request is not a settled selector/test finding');
  if (!SPEC_FILE_RE.test(String(p.spec_file))) add(`spec_file ${String(p.spec_file)} is not a spec under e2e/web/`);
  if (ctx.expectedSpecFile !== undefined && p.spec_file !== ctx.expectedSpecFile) {
    add(`spec_file ${p.spec_file} is not the spec of ${p.case_id} (${ctx.expectedSpecFile ?? 'none found'})`);
  }

  // A missing test id belongs to testability-judge (missing-testids), never to
  // a repair. Under a semantic-first policy it is debt and stops nothing.
  const policy = locatorPolicy(profile);
  const blocking = policy.missingTestId === 'blocking'
    ? (ctx.missingTestIds ?? []).filter((m) => m.cases.includes(p.case_id))
    : [];
  for (const m of blocking) add(`case is blocked by missing test id "${m.test_id}"; ${ROUTE_TESTABILITY}`);

  // Each edit's `before` is exactly the text of its line range.
  const lineCount = before.split('\n').length;
  const ranges: Array<[number, number]> = [];
  for (const edit of edits) {
    if (!Number.isInteger(edit.line_start) || !Number.isInteger(edit.line_end) || edit.line_start < 1 || edit.line_start > edit.line_end) {
      add(`invalid line range ${edit.line_start}-${edit.line_end}`);
      continue;
    }
    if (edit.line_start <= SPEC_HEADER_LINES) {
      add(`lines ${edit.line_start}-${edit.line_end}: edits the ${SPEC_HEADER_LINES}-line spec header (// case:, // tickets:, // name:, // tags:), which a repair never changes`);
    }
    if (edit.line_end > lineCount) add(`line range ${edit.line_start}-${edit.line_end} is outside the spec (${lineCount} lines)`);
    else if (linesOf(before, edit.line_start, edit.line_end) !== edit.before) add(`'before' is not the text of lines ${edit.line_start}-${edit.line_end}`);
    for (const [start, end] of ranges) if (edit.line_start <= end && start <= edit.line_end) add(`overlapping edit range ${edit.line_start}-${edit.line_end}`);
    ranges.push([edit.line_start, edit.line_end]);
  }

  // 1. Assertions and check items are untouched.
  if (!['locator', 'wait', 'navigation', 'test-data'].includes(p.kind)) add(`kind ${String(p.kind)} is not allowed`);
  if (JSON.stringify(normalizedExpectCalls(before)) !== JSON.stringify(normalizedExpectCalls(after))) add('an assertion changed');
  const beforeItems = itemIds(before);
  const afterItems = itemIds(after);
  if (JSON.stringify(beforeItems) !== JSON.stringify(afterItems)) add('check item ids changed');
  if (JSON.stringify([...new Set(p.item_ids_before ?? [])].sort()) !== JSON.stringify(beforeItems)) add('item_ids_before does not match the original spec');
  if (JSON.stringify([...new Set(p.item_ids_after ?? [])].sort()) !== JSON.stringify(afterItems)) add('item_ids_after does not match the proposed spec');

  // 2. Locators only move up the hierarchy, compared edit by edit (not file-wide).
  const designIds = new Set([...(ctx.designTestIds ?? []), ...(ctx.caseTestIds ?? [])]);
  const caseText = (ctx.caseText ?? '').toLowerCase();
  const appChanges: string[] = [];
  const unlistedNewIds: string[] = [];
  if (policy.semanticFirst) {
    // Role and name are the contract here: a designed name may move to a
    // stronger locator, but no role, name or locator may silently disappear.
    const semantic = semanticLocatorProblems(locatorChanges(before, after, edits), policy, caseText, designIds);
    for (const problem of semantic.errors) add(problem);
    appChanges.push(...semantic.appChanges);
  }
  for (const edit of edits) {
    if (typeof edit.before !== 'string' || typeof edit.after !== 'string') continue;
    const was = locatorCalls(edit.before);
    const now = locatorCalls(edit.after);
    const where = `lines ${edit.line_start}-${edit.line_end}`;
    if (cssXpathCount(edit.after) > cssXpathCount(edit.before)) add(`${where}: introduces a CSS/XPath locator`);
    if (!policy.semanticFirst && downgrades(was, now, policy)) {
      add(`${where}: moves from ${was.map((c) => c.method).join('/')} to ${now.map((c) => c.method).join('/') || 'no locator'}, a weaker locator (${policy.repairLocators.join(' > ')})`);
    }
    if (edit.locator_after !== undefined) {
      if (!startsWithLocatorCall(edit.locator_after, policy.repairLocators)) {
        add(`${where}: locator_after ${edit.locator_after} is not ${policy.semanticFirst ? `one of the profile's locators (${policy.repairLocators.join(', ')})` : 'a test id or role locator'}`);
      } else if (!edit.after.includes(edit.locator_after)) add(`${where}: locator_after does not appear in the edited text`);
    }
    if (policy.semanticFirst) continue;
    // Test ids: dropped without replacement, an app rename, or a script typo.
    const idsBefore = was.filter((c) => c.method === 'getByTestId').map((c) => c.arg);
    const idsAfter = now.filter((c) => c.method === 'getByTestId').map((c) => c.arg);
    const dropped = idsBefore.filter((id) => !idsAfter.includes(id));
    const added = idsAfter.filter((id) => !idsBefore.includes(id));
    // A new id must be designed or in app facts, unless an announcement names it.
    for (const id of added) if (!designIds.has(id) && !knownAppId(id, ctx.appTestIds)) unlistedNewIds.push(id);
    for (const id of dropped) {
      const designed = designIds.has(id);
      if (added.length === 0) {
        if (designed) add(`${where}: drops the design test id "${id}"; this is a testability request, ${ROUTE_TESTABILITY}`);
      } else if (designed) {
        // The design named `id` and the spec followed it: the app changed.
        appChanges.push(`test id "${id}" -> "${added.join('", "')}"`);
      }
      // Otherwise the design never named `id` for this case: the script was wrong (test-defect).
    }
    // Accessible names (role name, label, text) change the same way.
    const namesBefore = accessibleNames(was);
    const namesAfter = accessibleNames(now);
    for (const old of namesBefore) {
      if (namesAfter.some((n) => n.key === old.key && n.name === old.name)) continue;
      const replacement = namesAfter.find((n) => n.key === old.key);
      if (!replacement) continue;
      if (old.name && caseText.includes(old.name.toLowerCase())) appChanges.push(`accessible name "${old.name}" -> "${replacement.name}"`);
    }
  }

  // 3. An app change is not a script error unless a watch entry announced it.
  // Only a test-relevant ticket or a chat message marked relevant announces a change.
  const refs = p.provenance?.watch_refs ?? [];
  const knownRefs = new Set(watchEntries(watch).map((entry) => entry.ref));
  const announcements = announcementEntries(watch);
  const announcingRefs = new Set(announcements.map((entry) => entry.ref));
  if (p.provenance?.type === 'product-change') {
    if (refs.length === 0) add('product-change provenance requires watch_refs');
    for (const ref of refs) {
      if (!knownRefs.has(ref)) add(`watch reference ${ref} is not a ticket key or chat message in work/watch.json`);
      else if (!announcingRefs.has(ref)) add(`watch reference ${ref} is not an announcement (a no-test-impact ticket or a chat message not marked relevant)`);
    }
  }
  const announced = p.provenance?.type === 'product-change' && refs.length > 0 && refs.every((ref) => announcingRefs.has(ref));
  if (appChanges.length && !announced) {
    add(`the app changed (${appChanges.join('; ')}) without an announcement in work/watch.json; ${ROUTE_FINDING}`);
  }
  const cited = announcements.filter((entry) => refs.includes(entry.ref)).map((entry) => JSON.stringify(entry));
  for (const id of unlistedNewIds) {
    if (!announced || !cited.some((text) => text.includes(id))) {
      add(`new test id "${id}" is neither in the design nor in app facts, and no cited watch entry announces it`);
    }
  }

  // 5. One proposal per case per run.
  if (ctx.proposedThisRun?.has(p.case_id)) add(`one proposal per case per run; a second failure of ${p.case_id} is a finding`);

  // The patched spec must still parse, must not add blocking AST errors and
  // must pass the web lint (any hit, not only a new one) before a trial run.
  errors.push(...parseErrors(after).map((e) => `${p.patch_id}: syntax error in patched spec: ${e}`));
  const analyze = Boolean(ctx.workspaceDir) && SPEC_FILE_RE.test(String(p.spec_file)) && errors.length === 0;
  if (ctx.workspaceDir && SPEC_FILE_RE.test(String(p.spec_file))) {
    // A new relative import may load only the spec's own helpers or the
    // protected harness: the analysis copy holds nothing else, and the answer
    // never depends on which other workspace files exist.
    try {
      const scope = specAnalysisScope(ctx.workspaceDir, p.spec_file);
      for (const specifier of newImportsOutsideScope(p.spec_file, before, after, new Set([...scope.helpers, ...scope.harness]))) {
        add(`the patch adds an import of ${specifier}, which is neither a helper the original spec already loads nor the protected web harness`);
      }
    } catch (error) {
      add(`could not check the patched spec's imports: ${(error as Error).message}`);
    }
  }
  if (analyze && ctx.workspaceDir) {
    try {
      const items = ctx.caseItems ?? [];
      const baseline = new Set(analyzeSpecText(ctx.workspaceDir, p.spec_file, before, p.case_id, items).findings.filter((f) => f.severity === 'error').map(findingKey));
      const patched = analyzeSpecText(ctx.workspaceDir, p.spec_file, after, p.case_id, items, {
        lint: true,
        ...(ctx.testCase === undefined ? {} : { testCase: ctx.testCase }),
        ...(profile === undefined ? {} : { profile }),
      });
      for (const f of patched.findings) {
        if (f.severity === 'error' && !baseline.has(findingKey(f))) add(`new blocking AST error: ${f.message}`);
      }
      // Never compared with the original: no repair leaves a spec that breaks its stimulus contract.
      for (const f of patched.stimulus) add(`patched spec breaks its stimulus contract: ${stimulusFindingText(f)}`);
      for (const problem of patched.lint) add(`patched spec fails web lint (${problem.rule}, line ${problem.line}): ${problem.message}`);
    } catch (error) {
      add(`could not analyze patched spec: ${(error as Error).message}`);
    }
  }
  return errors;
}

// ---------------------------------------------------------------- trial run and kill-guard

export type RepairTrialRunner = (workspaceDir: string, proposal: RepairProposal) => Promise<RunRecord | { ok: boolean; run_ref?: string; error?: string }>;
/** Runs the patched copy with one seeded bug flag on; true when the case still fails (kills the bug). */
export type KillGuardRunner = (workspaceDir: string, proposal: RepairProposal, bugFlag: string, surface: string) => Promise<boolean>;

export function applyToText(source: string, edits: RepairProposal['edits']): string {
  const lines = source.split('\n');
  for (const edit of [...edits].sort((a, b) => b.line_start - a.line_start)) {
    lines.splice(edit.line_start - 1, edit.line_end - edit.line_start + 1, ...edit.after.split('\n'));
  }
  return lines.join('\n');
}

/** Seeded bugs the kill matrix (Day 8, `work/eval/kill-matrix.json`) shows this case catching. */
export function bugsKilledBy(workspaceDir: string, caseId: string): Array<{ bug_id: string; surface: string }> {
  const file = path.join(workspaceDir, 'work', 'eval', 'kill-matrix.json');
  if (!fs.existsSync(file)) return [];
  const raw = readJsonFile(file) as { rows?: unknown };
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.rows)) throw new Error('work/eval/kill-matrix.json has no rows[]');
  const out: Array<{ bug_id: string; surface: string }> = [];
  for (const row of raw.rows as Array<Record<string, unknown>>) {
    if (!row || typeof row.bug_id !== 'string' || !Array.isArray(row.killed_by)) throw new Error('work/eval/kill-matrix.json has a malformed row');
    if (row.killed_by.includes(caseId)) out.push({ bug_id: row.bug_id, surface: typeof row.surface === 'string' ? row.surface : 'web' });
  }
  return out;
}

/** Default kill-guard: the Day 8 kill matrix on the patched copy, for this one case and bug. */
export const defaultKillGuard: KillGuardRunner = async (workspaceDir, proposal, bugFlag, surface) => {
  const { runKillMatrix } = await import('../evals/kill-matrix.ts');
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-repair-kill-'));
  try {
    const report = await runKillMatrix({
      workspaceDir,
      surfaces: [surface],
      repeatClean: 1,
      bugIds: [bugFlag],
      caseIds: [proposal.case_id],
      outDir,
      includeBenchmarkBug: true,
    });
    return report.rows.some((row) => row.bug_id === bugFlag && row.killed_by.includes(proposal.case_id));
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
};

function stripOrchestratorFields(p: RepairProposal): RepairProposal {
  const { verification: _v, decision: _d, rejection_reasons: _r, ...modelFields } = p;
  return {
    ...modelFields,
    edits: (Array.isArray(p.edits) ? p.edits : []).map(({ before_sha256: _h, ...edit }) => edit),
  };
}

export type EvaluateOptions = {
  trialRunner?: RepairTrialRunner;
  killGuard?: KillGuardRunner;
  controlDir?: string;
  profile?: TargetProfile;
  allowRemoteTarget?: boolean;
};

/**
 * Check, enrich and trial one proposal (D3 steps 5-6). The deterministic checks
 * run first; a proposal they stop is never copied, trialled or kill-guarded.
 * Every orchestrator field is (re)computed here; anything the model wrote in
 * them is discarded after the checks name it.
 */
export async function evaluateRepairProposal(
  workspaceDir: string,
  proposal: RepairProposal,
  ctx: RepairCtx,
  opts: EvaluateOptions = {},
): Promise<RepairProposal> {
  const clean = stripOrchestratorFields(proposal);
  const errors: string[] = [];
  let absSpec = SPEC_FILE_RE.test(String(proposal.spec_file)) ? path.join(workspaceDir, proposal.spec_file) : null;
  if (absSpec) {
    // Same rule as an approval: a symlinked spec is never read, copied or
    // written through (the trial copy would write to the link's target).
    try {
      assertNoWorkspaceSymlinkEscape(workspaceDir, [absSpec]);
    } catch (error) {
      errors.push(`${proposal.patch_id}: ${(error as Error).message}`);
      absSpec = null;
    }
  }
  const before = absSpec && fs.existsSync(absSpec) ? fs.readFileSync(absSpec, 'utf8') : null;
  if (before === null && errors.length === 0) errors.push(`${proposal.patch_id}: spec file ${String(proposal.spec_file)} does not exist`);
  const source = before ?? '';
  let after = source;
  try { after = applyToText(source, clean.edits); } catch (error) { errors.push(`${proposal.patch_id}: edits cannot be applied: ${(error as Error).message}`); }
  const profile = opts.profile ?? ctx.profile;
  const allowRemoteTarget = opts.allowRemoteTarget ?? ctx.allowRemoteTarget;
  const effectiveCtx: RepairCtx = {
    ...ctx,
    workspaceDir: ctx.workspaceDir ?? workspaceDir,
    ...(profile === undefined ? {} : { profile }),
    ...(allowRemoteTarget === undefined ? {} : { allowRemoteTarget }),
  };
  errors.push(...checkRepairProposal(proposal, source, after, effectiveCtx));

  // before_sha256 only for an edit whose `before` is exactly its lines.
  const edits = clean.edits.map((edit) => {
    const lines = before !== null && Number.isInteger(edit.line_start) && Number.isInteger(edit.line_end) && edit.line_start >= 1 && edit.line_end >= edit.line_start
      ? linesOf(source, edit.line_start, edit.line_end)
      : null;
    return lines !== null && lines === edit.before && edit.line_end <= source.split('\n').length
      ? { ...edit, before_sha256: sha256(lines) }
      : edit;
  });

  let astFlags: string[] = [];
  if (before !== null) {
    try {
      const analysis = analyzeSpecText(workspaceDir, proposal.spec_file, after, proposal.case_id, ctx.caseItems ?? [], {
        ...(ctx.testCase === undefined ? {} : { testCase: ctx.testCase }),
        ...(profile === undefined ? {} : { profile }),
        ...(allowRemoteTarget === undefined ? {} : { allowRemoteTarget }),
      });
      astFlags = [
        ...analysis.findings.map((f) => `${f.severity}:${f.rule}:${f.line}: ${f.message}`),
        ...analysis.stimulus.map((f) => `error:${f.rule}:${f.line}: ${f.message}`),
      ];
    } catch (error) {
      astFlags = [`error:analysis: ${(error as Error).message}`];
    }
  }
  const verification: RepairVerification = {
    rerun: { status: 'failed', run_ref: 'not-run: stopped by deterministic checks' },
    kill_guard: { bug_flag: null, status: 'not-applicable' },
    mapping: {
      item_set_equal: JSON.stringify(itemIds(source)) === JSON.stringify(itemIds(after)),
      assertions_unchanged: JSON.stringify(normalizedExpectCalls(source)) === JSON.stringify(normalizedExpectCalls(after)),
      ast_flags: astFlags,
    },
  };

  if (errors.length === 0) {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-repair-trial-'));
    try {
      const trialWorkspace = path.join(tempRoot, 'workspace');
      fs.cpSync(workspaceDir, trialWorkspace, {
        recursive: true,
        filter: (src) => {
          const rel = path.relative(workspaceDir, src).split(path.sep);
          return rel[0] !== 'node_modules' && rel[0] !== 'results' && !rel.includes('.mock-state');
        },
      });
      const trialSpec = path.join(trialWorkspace, proposal.spec_file);
      fs.rmSync(trialSpec, { force: true });
      fs.writeFileSync(trialSpec, after);
      try {
        const result = opts.trialRunner
          ? await opts.trialRunner(trialWorkspace, clean)
          : await executeIsolatedWebCase(trialWorkspace, proposal.case_id, {
              controlDir: opts.controlDir,
              ...(profile === undefined ? {} : { profile }),
              ...(allowRemoteTarget === undefined ? {} : { allowRemoteTarget }),
            });
        if ('infraError' in result && result.infraError) {
          throw new InfraError({ ...result.infraError, stage: 'repair', case_id: proposal.case_id });
        }
        const ok = result.ok === true;
        verification.rerun = { status: ok ? 'passed' : 'failed', run_ref: ('run_ref' in result && result.run_ref) || `trial:${proposal.case_id}` };
        if (!ok) errors.push(`${proposal.patch_id}: the patched copy fails on the current scenario${result.error ? `: ${result.error}` : ''}`);
      } catch (error) {
        if (isInfraError(error)) throw error;
        verification.rerun = { status: 'failed', run_ref: `trial:${proposal.case_id}` };
        errors.push(`${proposal.patch_id}: trial run failed: ${(error as Error).message}`);
      }
      if (errors.length === 0) {
        let bugs: Array<{ bug_id: string; surface: string }> = [];
        try {
          bugs = bugsKilledBy(workspaceDir, proposal.case_id);
        } catch (error) {
          verification.kill_guard = { bug_flag: null, status: 'lost-kill' };
          errors.push(`${proposal.patch_id}: kill-guard cannot read the kill matrix: ${(error as Error).message}`);
        }
        if (bugs.length > 0) {
          const guard = opts.killGuard ?? defaultKillGuard;
          let lost: string | null = null;
          for (const bug of bugs) {
            let killed = false;
            try {
              killed = await guard(trialWorkspace, clean, bug.bug_id, bug.surface);
            } catch (error) {
              if (isInfraError(error)) throw error;
              errors.push(`${proposal.patch_id}: kill-guard could not run ${bug.bug_id}: ${(error as Error).message}`);
            }
            if (!killed) { lost = bug.bug_id; break; }
          }
          verification.kill_guard = lost
            ? { bug_flag: lost, status: 'lost-kill' }
            : { bug_flag: bugs.map((b) => b.bug_id).join(','), status: 'still-killed' };
          if (lost) errors.push(`${proposal.patch_id}: kill-guard: the patched copy no longer catches seeded bug ${lost}`);
        }
      }
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }

  return {
    ...clean,
    edits,
    verification,
    decision: errors.length === 0 ? 'waiting-for-owner' : 'stopped-by-checks',
    ...(errors.length ? { rejection_reasons: errors } : {}),
  };
}

// ---------------------------------------------------------------- owner decision

/** D3 step 7: apply an approved proposal only if every edit's lines still hash to before_sha256. */
export function applyApprovedRepairProposal(workspaceDir: string, proposal: RepairProposal): { specFile: string; caseId: string } {
  if (proposal.decision !== 'waiting-for-owner') throw new Error(`${proposal.patch_id}: only a waiting-for-owner repair proposal can be approved (decision: ${String(proposal.decision)})`);
  if (!SPEC_FILE_RE.test(proposal.spec_file)) throw new Error(`${proposal.patch_id}: spec_file ${proposal.spec_file} is not a spec under e2e/web/`);
  const abs = path.join(workspaceDir, proposal.spec_file);
  assertNoWorkspaceSymlinkEscape(workspaceDir, [abs]);
  if (!fs.existsSync(abs)) throw new Error(`${proposal.patch_id}: spec file ${proposal.spec_file} no longer exists`);
  const before = fs.readFileSync(abs, 'utf8');
  const lineCount = before.split('\n').length;
  for (const edit of proposal.edits) {
    if (!edit.before_sha256) throw new Error(`${proposal.patch_id}: missing orchestrator before_sha256`);
    if (!Number.isInteger(edit.line_start) || !Number.isInteger(edit.line_end) || edit.line_start < 1 || edit.line_start > edit.line_end || edit.line_end > lineCount) {
      throw new Error(`${proposal.patch_id}: line range ${edit.line_start}-${edit.line_end} is outside the spec (${lineCount} lines)`);
    }
    const lines = linesOf(before, edit.line_start, edit.line_end);
    if (sha256(lines) !== edit.before_sha256 || lines !== edit.before) {
      throw new Error(`${proposal.patch_id}: spec changed since the proposal was checked (lines ${edit.line_start}-${edit.line_end})`);
    }
  }
  const temp = `${abs}.repair-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temp, applyToText(before, proposal.edits));
  fs.renameSync(temp, abs);
  return { specFile: proposal.spec_file, caseId: proposal.case_id };
}

/** Record the owner's decision in `work/repair-proposals/<area>.json`. */
export function recordRepairDecision(
  workspaceDir: string,
  area: string,
  patchId: string,
  decision: 'approved' | 'rejected-by-owner',
): void {
  const relative = `work/repair-proposals/${area}.json`;
  const raw = readRegularFile(workspaceDir, relative);
  if (raw === null) return;
  const doc = JSON.parse(raw) as RepairProposalsOutput;
  let changed = false;
  for (const patch of doc.patches ?? []) {
    if (patch.patch_id === patchId) { patch.decision = decision; changed = true; }
  }
  if (changed) writeRegularFile(workspaceDir, relative, JSON.stringify(doc, null, 2) + '\n');
}
