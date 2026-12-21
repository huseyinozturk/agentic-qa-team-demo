// Deterministic, $0 calibration-key builder.
//
// It reads only a completed `baseline-clean` workspace's `work/cases/*.json`
// and `inputs/statement-inventory.json`; it never reads an answer key or a
// scenario's expected file. Three sources are combined:
//   - real check items with their cited statement text, labelled `supported`
//     for owner review (the owner signs off, the tool does not decide truth);
//   - synthetic `unsupported` perturbations of those items: a source statement
//     from another source file (seeded pick), an inverted modality, or an
//     altered numeric boundary, each tagged in `note` with the exact rule.
//     A perturbation is unsupported by construction only as far as its rule
//     goes; the owner reviews every label before the key is used.
// The result is written as `<file>.json` for `v2/evals/calibrate.ts --key`,
// with both labels so the stratified sample can satisfy the kappa gate.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { ROOT } from '../../control/lib.ts';
import { listRegularFiles, readRegularFile, writeRegularFile } from '../orchestrator/safe-fs.ts';
import { getPrimaryItemSource, type CaseCheckItem } from '../schemas.ts';
import { isFixtureSetupItem } from '../schemas-v3.ts';
import {
  DEFAULT_CALIBRATION_SEED,
  ensureRealOutputDir,
  pathResolvesInside,
  seededShuffle,
  type CalibrationItem,
} from './calibrate.ts';
import type { JudgeCaseContext } from './judge.ts';

export const DEFAULT_CALIBRATION_CANDIDATE_COUNT = 80;

export type BuildCalibrationOptions = {
  count?: number;
  seed?: string;
  onWarning?: (message: string) => void;
};

export type CalibrationCandidateSet = {
  seed: string;
  requested_count: number;
  count: number;
  items: CalibrationItem[];
  warnings: string[];
};

type RealCandidate = {
  area: string;
  case_id: string;
  item: CaseCheckItem;
  source_id: string;
  source_text: string;
  case_context?: JudgeCaseContext;
};

function buildCaseContext(rawCase: Record<string, unknown>, rawStep: Record<string, unknown>): JudgeCaseContext | undefined {
  const ctx: JudgeCaseContext = {};
  if (typeof rawCase.title === 'string' && rawCase.title.trim()) ctx.case_title = rawCase.title.trim();
  if (typeof rawStep.kind === 'string' && rawStep.kind.trim()) ctx.step_kind = rawStep.kind.trim();
  if (typeof rawStep.action === 'string' && rawStep.action.trim()) ctx.step_action = rawStep.action.trim();
  return Object.keys(ctx).length > 0 ? ctx : undefined;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

type StatementRecord = { id: string; text: string; file: string };

function readStatementTexts(workspaceDir: string): Map<string, StatementRecord> {
  const texts = new Map<string, StatementRecord>();
  const text = readRegularFile(workspaceDir, 'inputs/statement-inventory.json');
  if (text === null) throw new Error(`${workspaceDir} has no readable inputs/statement-inventory.json`);
  const parsed = JSON.parse(text) as { statements?: Array<{ id?: unknown; text?: unknown; file?: unknown }> };
  for (const statement of Array.isArray(parsed.statements) ? parsed.statements : []) {
    if (typeof statement?.id === 'string' && typeof statement.text === 'string' && statement.text.trim()) {
      texts.set(statement.id, {
        id: statement.id,
        text: statement.text,
        file: typeof statement.file === 'string' ? statement.file : '',
      });
    }
  }
  return texts;
}

function collectRealCandidates(
  workspaceDir: string,
  statements: Map<string, StatementRecord>,
  warn: (message: string) => void,
): RealCandidate[] {
  const candidates: RealCandidate[] = [];
  const seen = new Set<string>();
  const unresolved: string[] = [];
  for (const file of listRegularFiles(workspaceDir, 'work/cases', '.json')) {
    const text = readRegularFile(workspaceDir, `work/cases/${file.name}`);
    if (text === null) {
      warn(`could not read work/cases/${file.name}; it is not a regular workspace file`);
      continue;
    }
    let parsed: { area?: unknown; cases?: unknown; schema_version?: unknown };
    try {
      parsed = JSON.parse(text) as { area?: unknown; cases?: unknown; schema_version?: unknown };
    } catch {
      warn(`work/cases/${file.name} is not valid JSON; its items are not used`);
      continue;
    }
    const area =
      typeof parsed.area === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(parsed.area)
        ? parsed.area
        : file.name.replace(/\.json$/, '');
    for (const rawCase of Array.isArray(parsed.cases) ? parsed.cases : []) {
      if (!rawCase || typeof rawCase !== 'object') continue;
      const caseDef = rawCase as { id?: unknown; steps?: unknown };
      if (typeof caseDef.id !== 'string' || !caseDef.id.trim()) continue;
      for (const rawStep of Array.isArray(caseDef.steps) ? caseDef.steps : []) {
        if (!rawStep || typeof rawStep !== 'object') continue;
        const rawItems = Array.isArray((rawStep as { items?: unknown }).items)
          ? ((rawStep as { items: unknown[] }).items)
          : [];
        for (const rawItem of rawItems) {
          if (!rawItem || typeof rawItem !== 'object') continue;
          const item = rawItem as CaseCheckItem;
          if (isFixtureSetupItem(item, parsed.schema_version)) continue;
          const sourceId = getPrimaryItemSource(item);
          if (
            typeof item.id !== 'string' ||
            !item.id.trim() ||
            typeof item.text !== 'string' ||
            !item.text.trim() ||
            !sourceId.trim()
          ) {
            continue;
          }
          if (seen.has(item.id)) {
            warn(`duplicate check item id ${item.id}; kept the first`);
            continue;
          }
          seen.add(item.id);
          const sourceText = statements.get(sourceId)?.text;
          if (!sourceText) {
            unresolved.push(item.id);
            continue;
          }
          const case_context = buildCaseContext(rawCase as Record<string, unknown>, rawStep as Record<string, unknown>);
          candidates.push({
            area,
            case_id: caseDef.id,
            item,
            source_id: sourceId,
            source_text: sourceText,
            ...(case_context ? { case_context } : {}),
          });
        }
      }
    }
  }
  if (unresolved.length > 0) {
    const preview = unresolved.slice(0, 5).join(', ');
    warn(
      `${unresolved.length} check item(s) cite a source with no statement-inventory text and are not used` +
        ` (first: ${preview}${unresolved.length > 5 ? ', ...' : ''})`,
    );
  }
  return candidates.sort(
    (a, b) =>
      compareStrings(a.area, b.area) ||
      compareStrings(a.case_id, b.case_id) ||
      compareStrings(a.item.id, b.item.id),
  );
}

/**
 * A seeded pick of another statement, preferring one from a different source
 * file: the next id in sorted order is usually the same document's next
 * paragraph, which can still support the item. A statement with the same text
 * is never picked.
 */
function mismatchSource(
  candidate: RealCandidate,
  statements: readonly StatementRecord[],
  seed: string,
): { statement: StatementRecord; otherFile: boolean } | null {
  const ownFile = statements.find((statement) => statement.id === candidate.source_id)?.file ?? '';
  const differentText = statements.filter(
    (statement) => statement.id !== candidate.source_id && statement.text.trim() !== candidate.source_text.trim(),
  );
  const otherFile = differentText.filter((statement) => statement.file !== ownFile);
  const pool = otherFile.length > 0 ? otherFile : differentText;
  if (pool.length === 0) return null;
  const [statement] = seededShuffle(pool, `${seed}:mismatched-source:${candidate.item.id}`);
  return { statement, otherFile: otherFile.length > 0 };
}

function invertModality(text: string): string {
  const lower = text.trim();
  const first = lower.charAt(0).toLowerCase() + lower.slice(1);
  return `It is not the case that ${first.replace(/\.$/, '')}`;
}

function alterBoundary(item: CaseCheckItem): { text: string; rule: string } {
  const value = item.expected_value;
  if (typeof value === 'number' && Number.isFinite(value)) {
    const next = value + 1;
    const asText = String(value);
    // Only the number itself: "2" must not change the "2" inside "12" or "2.5".
    // A finite number prints as digits with at most ".", "-", "+" and "e".
    const escaped = asText.replace(/[.+-]/g, (char) => `\\${char}`);
    const standalone = new RegExp(`(?<![0-9.])${escaped}(?![0-9]|\\.[0-9])`);
    if (standalone.test(item.text)) {
      return {
        text: item.text.replace(standalone, String(next)),
        rule: `numeric boundary ${asText} changed to ${String(next)}`,
      };
    }
    return { text: `${item.text} (changed from ${asText} to ${String(next)})`, rule: `numeric boundary ${asText} changed to ${String(next)}` };
  }
  if (/\bat least\b/i.test(item.text)) {
    return { text: item.text.replace(/\bat least\b/i, 'at most'), rule: 'boundary "at least" changed to "at most"' };
  }
  if (/\bup to\b/i.test(item.text)) {
    return { text: item.text.replace(/\bup to\b/i, 'more than'), rule: 'boundary "up to" changed to "more than"' };
  }
  return { text: `${item.text}, and the opposite boundary applies`, rule: 'opposite-boundary clause appended' };
}

function syntheticUnsupported(
  candidate: RealCandidate,
  rule: 'mismatched-source' | 'inverted-modality' | 'altered-boundary',
  statements: readonly StatementRecord[],
  seed: string,
): CalibrationItem | null {
  const base: CalibrationItem = {
    item_id: `${candidate.item.id}~unsupported-${rule}`,
    area: candidate.area,
    expected_label: 'unsupported',
    source_text: candidate.source_text,
    item_text: candidate.item.text,
    source_ids: [candidate.source_id],
    case_id: candidate.case_id,
    ...(candidate.case_context ? { case_context: candidate.case_context } : {}),
  };
  if (rule === 'mismatched-source') {
    const other = mismatchSource(candidate, statements, seed);
    if (!other) return null;
    const where = other.otherFile
      ? `from another source file (${other.statement.file || 'unknown file'})`
      : 'from the same source file (no other file has a statement)';
    return {
      ...base,
      source_text: other.statement.text,
      source_ids: [other.statement.id],
      note:
        `synthetic unsupported: source statement ${candidate.source_id} replaced with ${other.statement.id} ` +
        `${where}, seeded pick; item text unchanged; owner confirms ${other.statement.id} does not support the item`,
    };
  }
  if (rule === 'inverted-modality') {
    return {
      ...base,
      item_text: invertModality(candidate.item.text),
      note: 'synthetic unsupported: modality inverted by prefixing "It is not the case that"; source unchanged',
    };
  }
  const altered = alterBoundary(candidate.item);
  return {
    ...base,
    item_text: altered.text,
    note: `synthetic unsupported: ${altered.rule}; source unchanged`,
  };
}

/**
 * Build a reviewable key with both labels. A real item is labelled `supported`
 * as a candidate for the owner to confirm; a perturbation is `unsupported` by
 * construction. Both are deterministic for the given seed.
 */
export function buildCalibrationCandidates(
  workspaceDir: string,
  options: BuildCalibrationOptions = {},
): CalibrationCandidateSet {
  if (typeof workspaceDir !== 'string' || !workspaceDir.trim()) throw new Error('workspaceDir is required');
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(workspaceDir);
  } catch {
    throw new Error(`workspace does not exist: ${workspaceDir}`);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`workspace must be a real directory, not a symlink or a file: ${workspaceDir}`);
  }
  const requested = options.count ?? DEFAULT_CALIBRATION_CANDIDATE_COUNT;
  if (!Number.isInteger(requested) || requested < 1) throw new Error('count must be a positive integer');
  const seed = options.seed ?? DEFAULT_CALIBRATION_SEED;
  if (typeof seed !== 'string' || !seed.trim()) throw new Error('seed must be a non-empty string');
  const warnings: string[] = [];
  const warn = (message: string) => {
    warnings.push(message);
    options.onWarning?.(message);
  };

  const statements = readStatementTexts(workspaceDir);
  const real = collectRealCandidates(workspaceDir, statements, warn);
  const statementList = [...statements.values()].sort((left, right) => compareStrings(left.id, right.id));
  const realCount = real.length;
  const supportedQuota = Math.min(realCount, Math.max(1, Math.floor(requested / 2)));
  const unsupportedQuota = Math.min(realCount * 3, Math.max(0, requested - supportedQuota));

  const supported = seededShuffle(real, `${seed}:calibration-candidates:supported`)
    .slice(0, supportedQuota)
    .map((candidate): CalibrationItem => ({
      item_id: candidate.item.id,
      area: candidate.area,
      expected_label: 'supported',
      source_text: candidate.source_text,
      item_text: candidate.item.text,
      source_ids: [candidate.source_id],
      case_id: candidate.case_id,
      ...(candidate.case_context ? { case_context: candidate.case_context } : {}),
      note: `extracted from work/cases/${candidate.area}.json; owner must review the label before calibration`,
    }));

  const unsupported: CalibrationItem[] = [];
  const rules: Array<'mismatched-source' | 'inverted-modality' | 'altered-boundary'> = [
    'mismatched-source',
    'inverted-modality',
    'altered-boundary',
  ];
  const shuffledForUnsupported = seededShuffle(real, `${seed}:calibration-candidates:unsupported`);
  for (const rule of rules) {
    for (const candidate of shuffledForUnsupported) {
      if (unsupported.length >= unsupportedQuota) break;
      const item = syntheticUnsupported(candidate, rule, statementList, seed);
      if (item) unsupported.push(item);
    }
    if (unsupported.length >= unsupportedQuota) break;
  }
  if (unsupportedQuota > 0 && unsupported.length < unsupportedQuota) {
    warn(`requested ${unsupportedQuota} unsupported items but only ${unsupported.length} perturbations could be built`);
  }
  if (supportedQuota === 0) warn('the workspace has no usable check item with a cited statement');
  if (realCount > 0 && (supportedQuota === 0 || unsupportedQuota === 0)) {
    warn('the candidate key needs at least one supported and one unsupported item');
  }

  const items = [...supported, ...unsupported].sort(
    (a, b) =>
      compareStrings(a.area, b.area) ||
      compareStrings(a.expected_label, b.expected_label) ||
      compareStrings(a.item_id, b.item_id),
  );
  if (items.length < requested) {
    warn(`requested ${requested} items but only ${items.length} could be built from this workspace`);
  }
  return { seed, requested_count: requested, count: items.length, items, warnings };
}

// ------------------------------------------------------------------ CLI

export type BuildCalibrationCliOptions = {
  workspaceDir: string;
  outFile: string;
  count: number;
  seed: string;
  allowInRepo: boolean;
};

const REPO_ROOT = path.resolve(ROOT);

/** Inside the repository lexically or through a symlinked ancestor (see `pathResolvesInside`). */
export function pathInsideRepository(target: string): boolean {
  return pathResolvesInside(target, REPO_ROOT);
}

export function parseBuildCalibrationArgs(args: string[]): BuildCalibrationCliOptions {
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      workspace: { type: 'string' },
      out: { type: 'string' },
      count: { type: 'string' },
      seed: { type: 'string' },
      'allow-in-repo': { type: 'boolean', default: false },
    },
  });
  if (!values.workspace || !values.out) {
    throw new Error(
      'usage: build-calibration-key.ts --workspace <dir> --out <file.json> [--count 80] [--seed day13-calibration-v1]',
    );
  }
  if (values.count !== undefined && !/^[1-9][0-9]*$/.test(values.count)) {
    throw new Error('--count must be a positive integer');
  }
  return {
    workspaceDir: values.workspace,
    outFile: values.out,
    count: values.count === undefined ? DEFAULT_CALIBRATION_CANDIDATE_COUNT : Number(values.count),
    seed: values.seed ?? DEFAULT_CALIBRATION_SEED,
    allowInRepo: values['allow-in-repo'] === true,
  };
}

function main(): void {
  const cli = parseBuildCalibrationArgs(process.argv.slice(2));
  if (!cli.allowInRepo && pathInsideRepository(cli.outFile)) {
    throw new Error(`--out must be outside the repository (${cli.outFile}); pass --allow-in-repo only in a test`);
  }
  const set = buildCalibrationCandidates(cli.workspaceDir, {
    count: cli.count,
    seed: cli.seed,
    onWarning: (message) => console.error(`[build-calibration-key] ${message}`),
  });
  const outFile = path.resolve(cli.outFile);
  const outDir = ensureRealOutputDir(path.dirname(outFile));
  writeRegularFile(outDir, path.basename(outFile), `${JSON.stringify(set, null, 2)}\n`);
  console.log(`wrote ${outFile} (${set.count} items; seed ${set.seed})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
