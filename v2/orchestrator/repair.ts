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
import { assertNoWorkspaceSymlinkEscape } from '../adapters/sandbox.ts';
import { collectCaseItems } from './mapping.ts';
import { analyzeSpecFile, isExpectFactory, type AstFinding } from './mapping-ast.ts';
import { executeIsolatedWebCase, type RunRecord } from './runner.ts';

const ITEM_ID_RE = /\b([a-z][a-z0-9-]*-\d{3}\.\d+\.[a-z]+)\b/g;
const SPEC_FILE_RE = /^e2e\/web\/[a-z0-9-]+\.spec\.ts$/;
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

export type RepairPacket = {
  case_id: string;
  area: string;
  execution_id: string;
  spec_file: string | null;
  numbered_spec: string;
  aria_snapshot: string | null;
  failing_locator?: string;
  repair_request: NonNullable<TriageOutput['findings'][number]['repair']>;
  check_items: CaseCheckItem[];
  watch: WatchEntry[];
};

export type BuildRepairPacketsOptions = {
  cases?: TestCase[];
  areaCases?: AreaCasesOutput[];
  executionId: string;
  /** Cases blocked by a missing test id: testability-judge decides them, never a repair. */
  missingTestIdCases?: Set<string>;
};

// ---------------------------------------------------------------- lookups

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
 * Watch entries that can announce an app change: a ticket the watcher did not
 * mark no-test-impact, or a chat message it marked relevant.
 */
function announcementEntries(watch: unknown): WatchEntry[] {
  return watchEntries(watch).filter((entry) => (entry.source === 'ticket' ? entry.group !== 'no-test-impact' : entry.relevant === true));
}

/** Watch entries a repair packet carries: the case's tickets, other test-relevant tickets, and all chat. */
function relatedWatchEntries(watch: unknown, caseDef: TestCase | null): WatchEntry[] {
  const caseTickets = new Set(caseDef?.tickets ?? []);
  return watchEntries(watch).filter((entry) =>
    entry.source === 'chat' || caseTickets.has(entry.ref) || entry.group !== 'no-test-impact');
}

// ---------------------------------------------------------------- packets

export function buildRepairPackets(
  workspaceDir: string,
  triage: TriageOutput,
  opts: BuildRepairPacketsOptions,
): Record<string, string[]> {
  const cases = opts.cases ?? opts.areaCases?.flatMap((a) => a.cases) ?? [];
  const byCase = new Map(cases.map((c) => [c.id, c]));
  const watch = readWatch(workspaceDir);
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
      spec_file: specFile,
      numbered_spec: specText.split('\n').map((text, i) => `${i + 1}: ${text}`).join('\n'),
      aria_snapshot: finding.repair.surface === 'web' && isRegularFile(ariaPath) ? fs.readFileSync(ariaPath, 'utf8') : null,
      ...(finding.repair.failing_locator ? { failing_locator: finding.repair.failing_locator } : {}),
      repair_request: finding.repair,
      check_items: caseDef ? collectCaseItems(caseDef) : [],
      watch: relatedWatchEntries(watch, caseDef),
    };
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
  /** Missing test ids that testability-judge owns, with the cases they block. */
  missingTestIds?: Array<{ test_id: string; cases: string[] }>;
  /** The spec the case maps to; a proposal for another file is stopped. */
  expectedSpecFile?: string | null;
  /** Cases this area's packets asked about; a patch for any other case is stopped. */
  allowedCases?: Set<string>;
  watch?: unknown;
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
function tokenText(node: ts.Node, sf: ts.SourceFile): string {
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

/**
 * Every assertion call: `expect(...)`, `expect.soft(...)` or `expect.poll(...)`
 * with its matcher (through `.not`, `.resolves`, `.rejects`), as tokens.
 */
export function normalizedExpectCalls(source: string): string[] {
  const sf = ts.createSourceFile('repair.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const calls: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      let root: ts.Expression = node.expression.expression;
      while (ts.isPropertyAccessExpression(root) && ['not', 'resolves', 'rejects'].includes(root.name.text)) root = root.expression;
      if (ts.isCallExpression(root) && (isExpectFactory(root.expression) ||
        (ts.isPropertyAccessExpression(root.expression) && root.expression.name.text === 'expect'))) {
        calls.push(tokenText(node, sf));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return calls.sort();
}

function parseErrors(source: string): string[] {
  const sf = ts.createSourceFile('repair.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const diagnostics = (sf as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  return diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' '));
}

const LOCATOR_RANK: Record<string, number> = { getByTestId: 4, getByRole: 3, getByLabel: 2, getByText: 1 };
const LOCATOR_CALL_RE = /\b(getByTestId|getByRole|getByLabel|getByText)\(\s*(['"`])((?:\\.|(?!\2).)*)\2\s*(?:,\s*\{[^}]*?\bname\s*:\s*(['"`])((?:\\.|(?!\4).)*)\4[^}]*\})?/g;
// CSS or XPath: `.locator(...)`, `frameLocator(...)`, `page.$`/`$$`, the
// `xpath=`/`css=` engines, and page actions that take a selector string.
const CSS_XPATH_RE = /\.locator\(|\bframeLocator\(|\bpage\.\$\$?\(|\bxpath=|\bcss=|\bpage\.(?:click|fill|check|uncheck|selectOption|hover|type|press|dblclick|tap|focus|waitForSelector|\$eval|\$\$eval)\(\s*['"`]/g;

type LocatorCall = { method: string; arg: string; name?: string };

function locatorCalls(text: string): LocatorCall[] {
  return [...text.matchAll(LOCATOR_CALL_RE)].map((m) => ({ method: m[1], arg: m[3], ...(m[5] !== undefined ? { name: m[5] } : {}) }));
}

function cssXpathCount(text: string): number {
  return [...text.matchAll(CSS_XPATH_RE)].length;
}

/** Locator ranks, strongest first. */
function sortedRanks(calls: LocatorCall[]): number[] {
  return calls.map((call) => LOCATOR_RANK[call.method] ?? 0).sort((a, b) => b - a);
}

/**
 * True when some locator of the edit got weaker. The ranks are compared
 * position by position, strongest first, so a strong locator on a neighbouring
 * line cannot hide a downgrade; a locator that disappears counts as weaker.
 */
function downgrades(was: LocatorCall[], now: LocatorCall[]): boolean {
  const after = sortedRanks(now);
  return sortedRanks(was).some((rank, i) => (after[i] ?? 0) < rank);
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

/** Analyze a spec text at its real relative path inside a throwaway copy of e2e/, so helpers resolve. */
function analyzeSpecText(workspaceDir: string, specFile: string, text: string, caseId: string, items: CaseCheckItem[]): AstFinding[] {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-repair-ast-'));
  try {
    const e2e = path.join(workspaceDir, 'e2e');
    if (fs.existsSync(e2e)) {
      fs.cpSync(e2e, path.join(root, 'e2e'), {
        recursive: true,
        filter: (src) => !src.split(path.sep).includes('node_modules') && !src.split(path.sep).includes('.mock-state'),
      });
    }
    const target = path.join(root, specFile);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // A copied symlink would be written through: replace it with a plain file.
    fs.rmSync(target, { force: true });
    fs.writeFileSync(target, text);
    return analyzeSpecFile(target, root, items, caseId).findings;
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
export function checkRepairProposal(p: RepairProposal, before: string, after: string, ctx: RepairCtx): string[] {
  if (!p || typeof p !== 'object') return ['repair proposal must be an object'];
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

  // A missing test id belongs to testability-judge (missing-testids), never to a repair.
  const blocking = (ctx.missingTestIds ?? []).filter((m) => m.cases.includes(p.case_id));
  for (const m of blocking) add(`case is blocked by missing test id "${m.test_id}"; ${ROUTE_TESTABILITY}`);

  // Each edit's `before` is exactly the text of its line range.
  const lineCount = before.split('\n').length;
  const ranges: Array<[number, number]> = [];
  for (const edit of edits) {
    if (!Number.isInteger(edit.line_start) || !Number.isInteger(edit.line_end) || edit.line_start < 1 || edit.line_start > edit.line_end) {
      add(`invalid line range ${edit.line_start}-${edit.line_end}`);
      continue;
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
  for (const edit of edits) {
    if (typeof edit.before !== 'string' || typeof edit.after !== 'string') continue;
    const was = locatorCalls(edit.before);
    const now = locatorCalls(edit.after);
    const where = `lines ${edit.line_start}-${edit.line_end}`;
    if (cssXpathCount(edit.after) > cssXpathCount(edit.before)) add(`${where}: introduces a CSS/XPath locator`);
    if (downgrades(was, now)) {
      add(`${where}: moves from ${was.map((c) => c.method).join('/')} to ${now.map((c) => c.method).join('/') || 'no locator'}, a weaker locator (getByTestId > getByRole > getByLabel > getByText)`);
    }
    if (edit.locator_after !== undefined) {
      if (!/^(getByTestId|getByRole|getByLabel|getByText)\(/.test(edit.locator_after)) add(`${where}: locator_after ${edit.locator_after} is not a test id or role locator`);
      else if (!edit.after.includes(edit.locator_after)) add(`${where}: locator_after does not appear in the edited text`);
    }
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

  // The patched spec must still parse and must not add blocking AST errors.
  errors.push(...parseErrors(after).map((e) => `${p.patch_id}: syntax error in patched spec: ${e}`));
  if (ctx.workspaceDir && SPEC_FILE_RE.test(String(p.spec_file)) && errors.length === 0) {
    try {
      const items = ctx.caseItems ?? [];
      const baseline = new Set(analyzeSpecText(ctx.workspaceDir, p.spec_file, before, p.case_id, items).filter((f) => f.severity === 'error').map(findingKey));
      for (const f of analyzeSpecText(ctx.workspaceDir, p.spec_file, after, p.case_id, items)) {
        if (f.severity === 'error' && !baseline.has(findingKey(f))) add(`new blocking AST error: ${f.message}`);
      }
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
  errors.push(...checkRepairProposal(proposal, source, after, { ...ctx, workspaceDir: ctx.workspaceDir ?? workspaceDir }));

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
      astFlags = analyzeSpecText(workspaceDir, proposal.spec_file, after, proposal.case_id, ctx.caseItems ?? [])
        .map((f) => `${f.severity}:${f.rule}:${f.line}: ${f.message}`);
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
          : await executeIsolatedWebCase(trialWorkspace, proposal.case_id, { controlDir: opts.controlDir });
        const ok = result.ok === true;
        verification.rerun = { status: ok ? 'passed' : 'failed', run_ref: ('run_ref' in result && result.run_ref) || `trial:${proposal.case_id}` };
        if (!ok) errors.push(`${proposal.patch_id}: the patched copy fails on the current scenario${result.error ? `: ${result.error}` : ''}`);
      } catch (error) {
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
  const file = path.join(workspaceDir, 'work', 'repair-proposals', `${area}.json`);
  if (!fs.existsSync(file)) return;
  const doc = readJsonFile(file) as RepairProposalsOutput;
  let changed = false;
  for (const patch of doc.patches ?? []) {
    if (patch.patch_id === patchId) { patch.decision = decision; changed = true; }
  }
  if (changed) fs.writeFileSync(file, JSON.stringify(doc, null, 2) + '\n');
}
