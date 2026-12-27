// Deterministic 1-to-1 case-item <-> spec-assertion mapper and checker (no model).
//
// Enforces that:
// 1. Every item `<case id>.<step>.<letter>` in a ready automated case has at
//    least one real `expect(...)` assertion line (in the spec or an imported
//    local helper) whose message carries that item ID.
// 2. No spec references an unknown item ID that does not exist in its case
//    (and no imported helper references an item ID outside the area's cases).
// 3. Writes the item <-> assertion mapping table to `work/mapping/` so the
//    independent auditor can evaluate each assertion row directly without
//    reading entire spec files.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  getPrimaryItemSource,
  type AreaCasesOutput,
  type AutomationAreaOutput,
  type CaseCheckItem,
  type StimulusContract,
  type StimulusKind,
  type TestCase,
} from '../schemas.ts';
import { analyzeSpecFile, type AstAnalysis } from './mapping-ast.ts';
import { listRegularFiles, plainObjects, readJsonFile, resolveRegularFile } from './safe-fs.ts';
import { analyzeStimulus, DELETION_KINDS, stimulusFindingText } from './stimulus-gate.ts';
import { REREAD_FLAG, rereadFlags, type RereadFlag } from './warning-routing.ts';

export const ITEM_ID_RE = /\b([a-z][a-z0-9-]*-\d{3}\.\d+\.[a-z]+)\b/g;

export type MappedAssertion = {
  file: string;
  line: number;
  code: string;
  context: string[];
  helper_assertions?: string[];
};

/**
 * What happened when the spec ran without its stimulus (stimulus-deletion.ts).
 * `blind`: it still passed. `not-applicable`: the kind is never deleted.
 */
export type StimulusDeletionStatus = 'sensitive' | 'blind' | 'inconclusive' | 'not-run' | 'not-applicable';

/** The results of a deletion that ran. */
export const RAN_DELETION: ReadonlySet<unknown> = new Set<StimulusDeletionStatus>(['sensitive', 'blind', 'inconclusive']);

export type MappedStimulus = {
  kind: StimulusKind;
  marker: string;
  deletion: StimulusDeletionStatus;
  detail?: string;
  /** `stimulusFingerprint` of what the deletion result belongs to; a changed spec, helper or contract loses it. */
  spec_sha256: string;
};

/** One hash of everything that decides a deletion result: the spec, every helper it loads, and the contract. */
export function stimulusFingerprint(ast: Pick<AstAnalysis, 'sources'>, contract: StimulusContract): string {
  const hash = crypto.createHash('sha256');
  for (const source of [...ast.sources].sort((a, b) => a.relPath.localeCompare(b.relPath))) hash.update(`${source.relPath}\0${source.raw}\0`);
  // The order of the keys says nothing.
  return hash.update(JSON.stringify(Object.entries(contract).sort(([a], [b]) => (a < b ? -1 : 1)))).digest('hex');
}

export type SpecMappingRow = {
  case_id: string;
  area: string;
  type: TestCase['type'];
  state: 'verified' | 'failed' | 'not-automated' | 'not-in-app' | 'unverified' | 'blocked';
  spec_path: string | null;
  missing_need?: string;
  item_id: string;
  item_kind: CaseCheckItem['kind'];
  item_text: string;
  source: string;
  assertions: MappedAssertion[];
  ast_flags: string[];
  /** Flagged checks of this item that the writer kept with a reason; absent when there are none. */
  opt_outs?: Array<{ flag: string; file: string; line: number; reason: string }>;
  expected_value_found: boolean | null;
  /** On the outcome items of a case with a stimulus contract. */
  stimulus?: MappedStimulus;
};

export type SpecMappingTable = {
  version: 2;
  generated_at: string;
  summary: {
    total_cases: number;
    automated_cases: number;
    not_automated_cases: number;
    total_items: number;
    mapped_items: number;
    unmapped_items: number;
  };
  rows: SpecMappingRow[];
};

// Strips single-line (`//`) and block (`/* */`) comments while preserving
// exact string/template literals and exact line numbers.
export function stripCommentsPreserveLines(src: string): string {
  const out: string[] = [];
  const n = src.length;
  let i = 0;
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];

    // String literals: preserve verbatim
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out.push(ch);
      i += 1;
      while (i < n) {
        const c = src[i];
        out.push(c);
        if (c === '\\' && i + 1 < n) {
          out.push(src[i + 1]);
          i += 2;
          continue;
        }
        i += 1;
        if (c === quote) break;
      }
      continue;
    }

    // Line comment
    if (ch === '/' && next === '/') {
      out.push(' ', ' ');
      i += 2;
      while (i < n && src[i] !== '\n') {
        out.push(' ');
        i += 1;
      }
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      out.push(' ', ' ');
      i += 2;
      while (i < n) {
        if (src[i] === '*' && src[i + 1] === '/') {
          out.push(' ', ' ');
          i += 2;
          break;
        }
        out.push(src[i] === '\n' ? '\n' : ' ');
        i += 1;
      }
      continue;
    }

    out.push(ch);
    i += 1;
  }
  return out.join('');
}

function lineNumberAt(src: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < src.length; i++) {
    if (src[i] === '\n') line += 1;
  }
  return line;
}

function skipString(src: string, start: number): number {
  const quote = src[start];
  let i = start + 1;
  while (i < src.length) {
    if (src[i] === '\\' && i + 1 < src.length) {
      i += 2;
      continue;
    }
    if (src[i] === quote) return i + 1;
    i += 1;
  }
  return i;
}

// Given index of opening `(`, `{`, or `[`, returns index right AFTER the matching closing char.
function findMatchingDelim(src: string, openIdx: number): number {
  const open = src[openIdx];
  const close = open === '(' ? ')' : open === '{' ? '}' : ']';
  let depth = 0;
  let i = openIdx;
  while (i < src.length) {
    const c = src[i];
    if (c === "'" || c === '"' || c === '`') {
      i = skipString(src, i);
      continue;
    }
    if (c === open) depth += 1;
    else if (c === close) {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return i;
}

// Extracts every string/template literal slice inside `slice` and returns all
// ITEM_ID_RE matches found inside those literals.
function extractItemIdsFromStringLiterals(slice: string): string[] {
  const ids = new Set<string>();
  let i = 0;
  while (i < slice.length) {
    const c = slice[i];
    if (c === "'" || c === '"' || c === '`') {
      const end = skipString(slice, i);
      const lit = slice.slice(i + 1, Math.max(i + 1, end - 1));
      for (const m of lit.matchAll(ITEM_ID_RE)) {
        ids.add(m[1]);
      }
      i = end;
      continue;
    }
    i += 1;
  }
  return [...ids];
}

// Scans forward from the end of `expect(...)` to capture the full chained
// matcher statement (e.g. `.not.toBe(404);`). Returns null if no matcher exists.
function captureMatcherChain(stripped: string, afterExpectParen: number): { endIdx: number; hasMatcher: boolean } {
  let i = afterExpectParen;
  let hasMatcher = false;
  while (i < stripped.length) {
    while (i < stripped.length && /\s/.test(stripped[i])) i += 1;
    if (stripped[i] === '.') {
      i += 1;
      while (i < stripped.length && /\s/.test(stripped[i])) i += 1;
      const identStart = i;
      while (i < stripped.length && /[A-Za-z0-9_$]/.test(stripped[i])) i += 1;
      const ident = stripped.slice(identStart, i);
      if (!ident) break;
      if (ident === 'not' || ident === 'resolves' || ident === 'rejects') {
        continue;
      }
      while (i < stripped.length && /\s/.test(stripped[i])) i += 1;
      if (stripped[i] === '(') {
        hasMatcher = true;
        i = findMatchingDelim(stripped, i);
        continue;
      }
      break;
    }
    if (stripped[i] === ';') {
      i += 1;
    }
    break;
  }
  return { endIdx: i, hasMatcher };
}

function getPrecedingContext(rawLines: string[], oneBasedLine: number, maxLines = 6): string[] {
  const out: string[] = [];
  for (let idx = oneBasedLine - 2; idx >= 0 && out.length < maxLines; idx--) {
    const t = rawLines[idx].trim();
    if (!t) continue;
    out.unshift(t);
  }
  return out;
}

type FileAssertionScan = {
  relPath: string;
  directAssertions: Array<{ itemIds: string[]; line: number; code: string; context: string[] }>;
  allExpectStatements: Array<{ line: number; code: string }>;
  allItemIdsInCode: Set<string>;
  helperFunctionsWithExpect: Map<string, string[]>;
  localImports: string[];
};

function scanTypeScriptFile(absPath: string, workspaceDir: string): FileAssertionScan {
  const raw = fs.readFileSync(absPath, 'utf8');
  const rawLines = raw.split('\n');
  const stripped = stripCommentsPreserveLines(raw);
  const relPath = path.relative(workspaceDir, absPath).split(path.sep).join('/');

  const allItemIdsInCode = new Set<string>();
  for (const m of stripped.matchAll(ITEM_ID_RE)) {
    allItemIdsInCode.add(m[1]);
  }

  // Find local relative imports strictly inside the workspace tree
  const localImports: string[] = [];
  const wsRoot = path.resolve(workspaceDir);
  let wsReal = wsRoot;
  try { wsReal = fs.realpathSync(wsRoot); } catch { /* keep the lexical root */ }
  const importRe = /\b(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
  for (const m of stripped.matchAll(importRe)) {
    const spec = m[1];
    const baseDir = path.dirname(absPath);
    const candidates = [
      path.resolve(baseDir, spec),
      path.resolve(baseDir, `${spec}.ts`),
      path.resolve(baseDir, `${spec}.mjs`),
      path.resolve(baseDir, `${spec}.js`),
      path.resolve(baseDir, spec, 'index.ts'),
    ];
    for (const c of candidates) {
      if (c !== wsRoot && !c.startsWith(`${wsRoot}${path.sep}`)) continue;
      if (fs.existsSync(c) && fs.statSync(c).isFile()) {
        // A symlink inside the workspace must not lead the scan to a host file.
        const real = fs.realpathSync(c);
        if (real !== wsReal && !real.startsWith(`${wsReal}${path.sep}`)) continue;
        localImports.push(c);
        break;
      }
    }
  }

  // Scan all expect(...) / expect.soft(...) / expect.poll(...) calls
  const directAssertions: FileAssertionScan['directAssertions'] = [];
  const allExpectStatements: FileAssertionScan['allExpectStatements'] = [];
  const expectRe = /\bexpect(?:\.(?:soft|poll))?\s*\(/g;
  for (const m of stripped.matchAll(expectRe)) {
    const startIdx = m.index ?? 0;
    const openParen = stripped.indexOf('(', startIdx);
    if (openParen < 0) continue;
    const afterParen = findMatchingDelim(stripped, openParen);
    const { endIdx, hasMatcher } = captureMatcherChain(stripped, afterParen);
    if (!hasMatcher) continue;

    const line = lineNumberAt(raw, startIdx);
    const rawCode = raw.slice(startIdx, endIdx).replace(/\s+/g, ' ').trim();
    allExpectStatements.push({ line, code: rawCode });

    const argsSlice = stripped.slice(openParen + 1, Math.max(openParen + 1, afterParen - 1));
    const itemIds = extractItemIdsFromStringLiterals(argsSlice);
    if (itemIds.length > 0) {
      directAssertions.push({
        itemIds,
        line,
        code: rawCode,
        context: getPrecedingContext(rawLines, line),
      });
    }
  }

  // Identify local helper functions whose bodies contain real expect(...) calls
  const helperFunctionsWithExpect = new Map<string, string[]>();
  const fnRe = /(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g;
  for (const m of stripped.matchAll(fnRe)) {
    const fnName = m[1];
    const openParen = stripped.indexOf('(', m.index ?? 0);
    if (openParen < 0) continue;
    const afterParen = findMatchingDelim(stripped, openParen);
    const braceIdx = stripped.indexOf('{', afterParen);
    if (braceIdx < 0) continue;
    // Ensure there isn't a semicolon before `{` (overload signature)
    if (stripped.slice(afterParen, braceIdx).includes(';')) continue;
    const endBrace = findMatchingDelim(stripped, braceIdx);
    const bodyStripped = stripped.slice(braceIdx, endBrace);
    const bodyExpects: string[] = [];
    for (const em of bodyStripped.matchAll(expectRe)) {
      const eStart = (em.index ?? 0) + braceIdx;
      const eOpen = stripped.indexOf('(', eStart);
      if (eOpen < 0) continue;
      const eAfter = findMatchingDelim(stripped, eOpen);
      const { endIdx, hasMatcher } = captureMatcherChain(stripped, eAfter);
      if (hasMatcher) {
        bodyExpects.push(raw.slice(eStart, endIdx).replace(/\s+/g, ' ').trim());
      }
    }
    if (bodyExpects.length > 0) {
      helperFunctionsWithExpect.set(fnName, bodyExpects);
    }
  }

  return {
    relPath,
    directAssertions,
    allExpectStatements,
    allItemIdsInCode,
    helperFunctionsWithExpect,
    localImports,
  };
}

function collectImportsRecursive(entryAbs: string, workspaceDir: string): {
  specScan: FileAssertionScan;
  helperScans: FileAssertionScan[];
} {
  const specScan = scanTypeScriptFile(entryAbs, workspaceDir);
  const visited = new Set<string>([path.resolve(entryAbs)]);
  const queue = [...specScan.localImports];
  const helperScans: FileAssertionScan[] = [];
  const e2eRoot = path.resolve(workspaceDir, 'e2e');

  while (queue.length > 0) {
    const cur = path.resolve(queue.shift()!);
    if (visited.has(cur)) continue;
    if (!cur.startsWith(e2eRoot)) continue;
    visited.add(cur);
    const scan = scanTypeScriptFile(cur, workspaceDir);
    helperScans.push(scan);
    for (const imp of scan.localImports) {
      if (!visited.has(path.resolve(imp))) queue.push(imp);
    }
  }
  return { specScan, helperScans };
}

export function extractCaseAssertions(
  specAbsPath: string,
  workspaceDir: string,
  caseId: string,
): {
  byItemId: Map<string, MappedAssertion[]>;
  specAllItemIds: Set<string>;
  helperItemIds: Array<{ file: string; id: string }>;
} {
  const { specScan, helperScans } = collectImportsRecursive(specAbsPath, workspaceDir);
  const byItemId = new Map<string, MappedAssertion[]>();
  const addAssertion = (id: string, a: MappedAssertion) => {
    const arr = byItemId.get(id) ?? [];
    arr.push(a);
    byItemId.set(id, arr);
  };

  // 1. Direct expect(...) assertions in the spec itself
  for (const a of specScan.directAssertions) {
    for (const id of a.itemIds) {
      addAssertion(id, {
        file: specScan.relPath,
        line: a.line,
        code: a.code,
        context: a.context,
      });
    }
  }

  // 2. Direct expect(...) assertions in imported helpers matching this case
  const helperItemIds: Array<{ file: string; id: string }> = [];
  const helperFunctionsWithExpect = new Map<string, string[]>(specScan.helperFunctionsWithExpect);
  for (const hs of helperScans) {
    for (const [fn, exps] of hs.helperFunctionsWithExpect.entries()) {
      helperFunctionsWithExpect.set(fn, exps);
    }
    for (const a of hs.directAssertions) {
      for (const id of a.itemIds) {
        helperItemIds.push({ file: hs.relPath, id });
        if (id.startsWith(`${caseId}.`)) {
          addAssertion(id, {
            file: hs.relPath,
            line: a.line,
            code: a.code,
            context: a.context,
          });
        }
      }
    }
  }

  // 3. Helper function calls inside the spec passing an item ID as an argument
  if (helperFunctionsWithExpect.size > 0) {
    const raw = fs.readFileSync(specAbsPath, 'utf8');
    const rawLines = raw.split('\n');
    const stripped = stripCommentsPreserveLines(raw);
    for (const [fnName, helperExpects] of helperFunctionsWithExpect.entries()) {
      const callRe = new RegExp(`(?<!function\\s+)\\b${fnName}\\s*\\(`, 'g');
      for (const m of stripped.matchAll(callRe)) {
        const startIdx = m.index ?? 0;
        const openParen = stripped.indexOf('(', startIdx);
        if (openParen < 0) continue;
        const afterParen = findMatchingDelim(stripped, openParen);
        const argsSlice = stripped.slice(openParen + 1, Math.max(openParen + 1, afterParen - 1));
        const ids = extractItemIdsFromStringLiterals(argsSlice);
        if (ids.length === 0) continue;
        const line = lineNumberAt(raw, startIdx);
        const code = raw.slice(startIdx, afterParen).replace(/\s+/g, ' ').trim();
        const context = getPrecedingContext(rawLines, line);
        for (const id of ids) {
          addAssertion(id, {
            file: specScan.relPath,
            line,
            code,
            context,
            helper_assertions: helperExpects,
          });
        }
      }
    }
  }

  return {
    byItemId,
    specAllItemIds: specScan.allItemIdsInCode,
    helperItemIds,
  };
}

/**
 * True when the case reaches the step listing `testId` through at least one
 * earlier step (needs-flow-verification, Day 10). Shared by the testability
 * gate, the engine and spec_lint.
 */
export function hasStepBeforeTestId(c: TestCase, testId: string): boolean {
  return c.steps.findIndex((step) => (step.ui_testids ?? []).includes(testId)) > 0;
}

export function collectCaseItems(c: TestCase): CaseCheckItem[] {
  const out: CaseCheckItem[] = [];
  for (const s of c.steps) {
    if (Array.isArray(s.items)) {
      for (const it of s.items) out.push(it);
    }
  }
  return out;
}

export function checkAndBuildAreaMapping(
  out: AutomationAreaOutput,
  expectedCases: TestCase[],
  workspaceDir: string,
  allAreaCases?: TestCase[],
): { errors: string[]; rows: SpecMappingRow[]; rereads: RereadFlag[] } {
  const errors: string[] = [];
  const rows: SpecMappingRow[] = [];
  const rereads: RereadFlag[] = [];

  const areaItemIds = new Set<string>();
  for (const c of allAreaCases ?? expectedCases) {
    for (const it of collectCaseItems(c)) areaItemIds.add(it.id);
  }

  const byCase = new Map(out.specs.map((s) => [s.case_id, s]));
  const seenHelperErrors = new Set<string>();

  for (const c of expectedCases) {
    const items = collectCaseItems(c);
    const entry = byCase.get(c.id);
    if (!entry) continue;

    // The draft of an unverified case may exist, but nothing in it counts as a check.
    if (entry.state === 'not-automated' || entry.state === 'not-in-app' || entry.state === 'unverified') {
      for (const it of items) {
        rows.push({
          case_id: c.id,
          area: out.area,
          type: c.type,
          state: entry.state,
          spec_path: null,
          missing_need: entry.state === 'unverified' ? entry.unverified_reason : entry.missing_need,
          item_id: it.id,
          item_kind: it.kind,
          item_text: it.text,
          source: getPrimaryItemSource(it),
          assertions: [],
          ast_flags: [],
          expected_value_found: null,
        });
      }
      continue;
    }

    if (!entry.spec_path) continue;
    const absSpec = path.join(workspaceDir, entry.spec_path);
    if (!fs.existsSync(absSpec)) continue;
    // The orchestrator reads specs outside any jail: a spec that is (or sits
    // under) a link out of e2e/web is never parsed, or its text could come
    // back in gate errors. The automation gate reports the unsafe path.
    try {
      const webReal = fs.realpathSync(path.join(workspaceDir, 'e2e', 'web'));
      if (!fs.realpathSync(absSpec).startsWith(`${webReal}${path.sep}`) || !fs.statSync(absSpec).isFile()) continue;
    } catch {
      continue;
    }

    // If the case has structured items (always required for Analyst-authored cases),
    // enforce strict 1-to-1 item <-> assertion mapping.
    if (items.length === 0) continue;

    const expectedItemMap = new Map(items.map((it) => [it.id, it]));
    const ast = analyzeSpecFile(absSpec, workspaceDir, items, c.id);
    const { byItemId, specAllItemIds } = ast;
    const helperItemIds = [...ast.helperItemIds];
    const specRereads = rereadFlags(ast.findings, workspaceDir, entry.spec_path, out.warning_opt_outs);
    rereads.push(...specRereads);
    const seenAstErrors = new Set<string>();
    for (const finding of ast.findings) {
      if (finding.severity !== 'error') continue;
      const key = `${finding.rule}:${finding.file}:${finding.line}:${finding.item_id ?? ''}:${finding.message}`;
      if (seenAstErrors.has(key)) continue;
      seenAstErrors.add(key);
      errors.push(
        `${finding.rule} in ${finding.file}:${finding.line}${finding.item_id ? ` (${finding.item_id})` : ''}: ${finding.message}`,
      );
    }

    // The event the case declares is in the spec, before its outcomes.
    const contract = c.stimulus_contract;
    const stimulusFindings = analyzeStimulus(ast, c).findings;
    errors.push(...stimulusFindings.map(stimulusFindingText));
    const mappedStimulus: MappedStimulus | undefined = contract && {
      kind: contract.kind,
      marker: contract.stimulus_marker,
      deletion: DELETION_KINDS.has(contract.kind) ? 'not-run' : 'not-applicable',
      spec_sha256: stimulusFingerprint(ast, contract),
    };

    // 1. Every item in the case MUST have >= 1 assertion line
    for (const it of items) {
      const matched = byItemId.get(it.id) ?? [];
      if (matched.length === 0) {
        errors.push(
          `case ${c.id} item ${it.id} (${it.kind}) has no assertion line in ${entry.spec_path} or its helpers`,
        );
      }
      const astFlags = [...ast.findings, ...stimulusFindings]
        .filter((finding) => !finding.item_id || finding.item_id === it.id)
        .map((finding) => `${finding.severity}:${finding.rule}@${finding.line} ${finding.message}`);
      const optOuts = specRereads
        .filter((flag) => flag.opt_out && (flag.item_id === undefined || flag.item_id === it.id))
        .map((flag) => ({ flag: REREAD_FLAG, file: flag.file, line: flag.line, reason: flag.opt_out!.reason }));
      rows.push({
        case_id: c.id,
        area: out.area,
        type: c.type,
        state: entry.state,
        spec_path: entry.spec_path,
        item_id: it.id,
        item_kind: it.kind,
        item_text: it.text,
        source: getPrimaryItemSource(it),
        assertions: matched,
        ast_flags: astFlags,
        ...(optOuts.length > 0 ? { opt_outs: optOuts } : {}),
        expected_value_found: ast.expectedValueFound.get(it.id) ?? null,
        ...(mappedStimulus && contract!.outcome_item_ids.includes(it.id) ? { stimulus: { ...mappedStimulus } } : {}),
      });
    }

    // 2. Every item ID in the spec MUST belong to this case
    for (const foundId of specAllItemIds) {
      if (!expectedItemMap.has(foundId)) {
        errors.push(`spec ${entry.spec_path} references unknown item id "${foundId}" not in case ${c.id}`);
      }
    }

    // Specs an accepted audit rework added to the case: their assertions stand
    // beside the first spec's, so whoever reads the table sees every file.
    for (const extra of entry.extra_spec_paths ?? []) {
      if (!resolveRegularFile(workspaceDir, extra)) {
        errors.push(`case ${c.id}: added spec ${extra} is missing or not a regular file`);
        continue;
      }
      const absExtra = path.join(workspaceDir, extra);
      if (!fs.realpathSync(absExtra).startsWith(`${fs.realpathSync(path.join(workspaceDir, 'e2e', 'web'))}${path.sep}`)) {
        errors.push(`case ${c.id}: added spec ${extra} lies outside e2e/web`);
        continue;
      }
      const extraAst = analyzeSpecFile(absExtra, workspaceDir, items, c.id);
      for (const foundId of extraAst.specAllItemIds) {
        if (!expectedItemMap.has(foundId)) errors.push(`spec ${extra} references unknown item id "${foundId}" not in case ${c.id}`);
      }
      helperItemIds.push(...extraAst.helperItemIds);
      const findings = [...extraAst.findings, ...analyzeStimulus(extraAst, c).findings];
      for (const finding of findings) if (finding.severity === 'error') errors.push(`${finding.rule} in ${finding.file}:${finding.line}: ${finding.message}`);
      for (const row of rows) {
        if (row.case_id !== c.id) continue;
        row.assertions = [...row.assertions, ...(extraAst.byItemId.get(row.item_id) ?? [])];
        row.ast_flags = [...row.ast_flags, ...findings
          .filter((finding) => !finding.item_id || finding.item_id === row.item_id)
          .map((finding) => `${finding.severity}:${finding.rule}@${finding.file}:${finding.line} ${finding.message}`)];
      }
    }

    // 3. Every hardcoded item ID in an imported helper MUST belong to some case in this area
    for (const h of helperItemIds) {
      if (!areaItemIds.has(h.id)) {
        const key = `${h.file}:${h.id}`;
        if (!seenHelperErrors.has(key)) {
          seenHelperErrors.add(key);
          errors.push(`helper ${h.file} references unknown item id "${h.id}" not in any case of area ${out.area}`);
        }
      }
    }
  }

  return { errors, rows, rereads };
}

/**
 * One Markdown table cell on one line. Backslashes are escaped before pipes, so
 * a text that ends in one cannot reopen the pipe after it.
 */
export function markdownCell(value: unknown): string {
  return String(value ?? '')
    .replace(/[\p{Cc}\p{Cf}\r\n]+/gu, ' ')
    .replaceAll('\\', '\\\\')
    .replaceAll('|', '\\|');
}

export type StimulusDeletionCounts = { sensitive: number; blind: number; inconclusive: number; not_run: number };

/** Deletion results of the mapped cases, or undefined when no case has a stimulus that is deleted. */
export function countStimulusDeletions(rows: readonly SpecMappingRow[]): StimulusDeletionCounts | undefined {
  const byCase = new Map<string, unknown>();
  for (const row of rows) {
    // Read back from a file: anything that is no known result is left out.
    const status: unknown = row.stimulus?.deletion;
    if (['sensitive', 'blind', 'inconclusive', 'not-run'].includes(status as string)) byCase.set(row.case_id, status);
  }
  if (byCase.size === 0) return undefined;
  const count = (status: StimulusDeletionStatus): number => [...byCase.values()].filter((value) => value === status).length;
  return { sensitive: count('sensitive'), blind: count('blind'), inconclusive: count('inconclusive'), not_run: count('not-run') };
}

export const stimulusDeletionLine = (c: StimulusDeletionCounts): string =>
  `Stimulus deletion (cases): ${c.sensitive} sensitive, ${c.blind} blind, ${c.inconclusive} inconclusive, ${c.not_run} not run`;

/** The mapping table of some rows and the two files it becomes. Writes nothing. */
export function renderMapping(rows: SpecMappingRow[], generatedAt: string): { table: SpecMappingTable; json: string; markdown: string } {
  const caseStates = new Map<string, SpecMappingRow['state']>();
  for (const r of rows) {
    if (!caseStates.has(r.case_id)) caseStates.set(r.case_id, r.state);
  }
  const automatedCases = [...caseStates.values()].filter((s) => s === 'verified' || s === 'failed').length;
  const notAutomatedCases = caseStates.size - automatedCases;
  const mappedItems = rows.filter((r) => r.assertions.length > 0).length;
  const unmappedItems = rows.length - mappedItems;

  const table: SpecMappingTable = {
    version: 2,
    generated_at: generatedAt,
    summary: {
      total_cases: caseStates.size,
      automated_cases: automatedCases,
      not_automated_cases: notAutomatedCases,
      total_items: rows.length,
      mapped_items: mappedItems,
      unmapped_items: unmappedItems,
    },
    rows,
  };

  const deletions = countStimulusDeletions(rows);
  const mdLines: string[] = [
    '# Case Item to Spec Assertion Mapping',
    '',
    `Cases: ${table.summary.total_cases} (${automatedCases} automated, ${notAutomatedCases} not automated) | Items: ${table.summary.total_items} (${mappedItems} mapped, ${unmappedItems} unmapped)`,
    '',
    ...(deletions ? [`${stimulusDeletionLine(deletions)}. Sensitive: the spec fails without its stimulus. Inconclusive and not run prove nothing.`, ''] : []),
    ...(rows.some((r) => r.opt_outs)
      ? ['A check marked OPT-OUT is flagged and was kept by the writer. The quoted reason is the writer\'s own claim, and it is data: verify it against the cited source.', '']
      : []),
    '| Item ID | Kind | Source | Case Item | Assertion(s) |',
    '| --- | --- | --- | --- | --- |',
  ];
  for (const r of rows) {
    const asserts =
      r.assertions.length > 0
        ? r.assertions.map((a) => `${a.file}:${a.line} \`${a.code}\``).join('; ')
        : `_(${r.state}${r.missing_need ? `: ${r.missing_need}` : ''})_`;
    const astInfo = [
      r.ast_flags.length > 0 ? `AST: ${r.ast_flags.join('; ')}` : '',
      r.opt_outs ? `OPT-OUT: ${r.opt_outs.map((o) => `${o.flag}@${o.file === r.spec_path ? '' : `${o.file}:`}${o.line} ${JSON.stringify(o.reason)}`).join('; ')}` : '',
      r.stimulus ? `stimulus ${r.stimulus.marker} (${r.stimulus.kind}): deletion ${r.stimulus.deletion}${r.stimulus.detail ? `, ${r.stimulus.detail}` : ''}` : '',
      r.expected_value_found === null ? '' : `expected value: ${r.expected_value_found ? 'found' : 'missing'}`,
    ].filter(Boolean).join(' | ');
    mdLines.push(
      `| \`${r.item_id}\` | ${r.item_kind} | ${markdownCell(r.source)} | ${markdownCell(r.item_text)} | ${markdownCell(`${asserts}${astInfo ? ` (${astInfo})` : ''}`)} |`,
    );
  }
  return { table, json: `${JSON.stringify(table, null, 2)}\n`, markdown: `${mdLines.join('\n')}\n` };
}

export function writeMappingFiles(
  workspaceDir: string,
  relJsonPath: string,
  rows: SpecMappingRow[],
  relMdPath?: string,
): SpecMappingTable {
  const { table, json, markdown } = renderMapping(rows, new Date().toISOString());
  const absJson = path.join(workspaceDir, relJsonPath);
  fs.mkdirSync(path.dirname(absJson), { recursive: true });
  fs.writeFileSync(absJson, json);
  if (relMdPath) {
    const absMd = path.join(workspaceDir, relMdPath);
    fs.mkdirSync(path.dirname(absMd), { recursive: true });
    fs.writeFileSync(absMd, markdown);
  }
  return table;
}

// Builds and writes the consolidated `work/mapping/spec-mapping.json`,
// `work/mapping/spec-mapping.md`, and compact per-area `work/mapping/<area>.md`
// tables across all areas right before audit.
export function writeConsolidatedMapping(
  workspaceDir: string,
  allAreaCases: AreaCasesOutput[],
  automationOutputs: AutomationAreaOutput[],
): SpecMappingTable {
  const autoByAreaKind = new Map<string, AutomationAreaOutput>();
  for (const ao of automationOutputs) {
    autoByAreaKind.set(`${ao.area}:${ao.kind}`, ao);
  }

  // The gate that ran the specs without their stimulus wrote the results per
  // job. Read them before this function writes any table of its own.
  const deletions = new Map<string, MappedStimulus>();
  for (const ao of automationOutputs) {
    const table = readJsonFile<{ rows?: unknown }>(workspaceDir, `work/mapping/${ao.kind}-${ao.area}.json`);
    for (const row of plainObjects<SpecMappingRow>(table?.rows)) {
      if (row.stimulus && typeof row.stimulus === 'object') deletions.set(row.item_id, row.stimulus);
    }
  }
  const withDeletions = (rows: SpecMappingRow[]): SpecMappingRow[] => rows.map((row) => {
    const earlier = row.stimulus && deletions.get(row.item_id);
    if (!row.stimulus || !earlier || row.stimulus.deletion !== 'not-run') return row;
    if (earlier.spec_sha256 !== row.stimulus.spec_sha256 || earlier.marker !== row.stimulus.marker || earlier.kind !== row.stimulus.kind) return row;
    // The table is a file: only a result this code can have written is taken over, and nothing else from it.
    const { deletion, detail } = earlier;
    if (!RAN_DELETION.has(deletion) || typeof detail !== 'string') return row;
    return { ...row, stimulus: { ...row.stimulus, deletion, detail } };
  });

  const allRows: SpecMappingRow[] = [];
  for (const areaOut of allAreaCases) {
    const apiOut = autoByAreaKind.get(`${areaOut.area}:api`);
    const webOut = autoByAreaKind.get(`${areaOut.area}:web`);

    const readyApi = areaOut.cases.filter((c) => c.status === 'ready' && c.type === 'api');
    const readyWeb = areaOut.cases.filter((c) => c.status === 'ready' && c.type !== 'api');
    const blocked = areaOut.cases.filter((c) => c.status === 'blocked');

    const areaRows: SpecMappingRow[] = [];
    if (apiOut && readyApi.length > 0) {
      areaRows.push(...withDeletions(checkAndBuildAreaMapping(apiOut, readyApi, workspaceDir, areaOut.cases).rows));
    }
    if (webOut && readyWeb.length > 0) {
      areaRows.push(...withDeletions(checkAndBuildAreaMapping(webOut, readyWeb, workspaceDir, areaOut.cases).rows));
    }
    for (const c of blocked) {
      for (const it of collectCaseItems(c)) {
        areaRows.push({
          case_id: c.id,
          area: areaOut.area,
          type: c.type,
          state: 'blocked',
          spec_path: null,
          missing_need: c.blocked_reason,
          item_id: it.id,
          item_kind: it.kind,
          item_text: it.text,
          source: getPrimaryItemSource(it),
          assertions: [],
          ast_flags: [],
          expected_value_found: null,
        });
      }
    }

    // Write compact per-area Markdown table for sharded auditor (10x smaller context than consolidated JSON)
    writeMappingFiles(
      workspaceDir,
      `work/mapping/${areaOut.area}.json`,
      areaRows,
      `work/mapping/${areaOut.area}.md`,
    );
    allRows.push(...areaRows);
  }

  return writeMappingFiles(
    workspaceDir,
    'work/mapping/spec-mapping.json',
    allRows,
    'work/mapping/spec-mapping.md',
  );
}

/**
 * Every mapping row of a workspace, once per check item, read without
 * following a symlink. Stage 8 writes the consolidated
 * `work/mapping/spec-mapping.json` (the union of the per-area tables) right
 * before the audit, so it wins whenever it exists. Before Stage 8 only the
 * automation gate's `<kind>-<area>.json` tables exist; they are merged and
 * deduplicated by case and item. File names are never parsed for an area:
 * an area may itself be named `web-...` or `api-...`.
 */
export function readMappingRows(workspaceDir: string): SpecMappingRow[] {
  const isTable = (value: unknown): value is SpecMappingTable =>
    Boolean(value) && typeof value === 'object' && Array.isArray((value as { rows?: unknown }).rows);
  const consolidated = readJsonFile<unknown>(workspaceDir, 'work/mapping/spec-mapping.json');
  const tables: SpecMappingTable[] = [];
  if (isTable(consolidated)) {
    tables.push(consolidated);
  } else {
    for (const file of listRegularFiles(workspaceDir, 'work/mapping', '.json')) {
      if (file.name === 'spec-mapping.json') continue;
      const table = readJsonFile<unknown>(workspaceDir, `work/mapping/${file.name}`);
      if (isTable(table)) tables.push(table);
    }
  }
  const seen = new Set<string>();
  const rows: SpecMappingRow[] = [];
  for (const table of tables) {
    for (const row of table.rows) {
      if (!row || typeof row !== 'object' || typeof row.case_id !== 'string' || typeof row.item_id !== 'string') continue;
      const key = `${row.case_id}\u0000${row.item_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push(row);
    }
  }
  return rows;
}
