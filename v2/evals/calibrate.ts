// Calibration for the G-Eval judge: a deterministic stratified sample of
// keyed check items, Cohen's kappa against the human key, and the gate that
// blocks unkeyed judge use until the agreement is high enough.
//
// The sampler is deliberately seeded: a rerun of the same calibration selects
// the same items, whatever order the key file lists them in, so a kappa
// change comes from the judge, not from a new draw.
// The CLI does not call a model by itself. It either prints the sample plan or
// consumes precomputed judge labels from a file, which keeps the Day 13 code
// path at $0 until the owner-approved live phase.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { writeRegularFile } from '../orchestrator/safe-fs.ts';
import {
  JUDGE_RUBRIC_VERSION,
  assertDifferentModelFamily,
  assertModelMatchesFamily,
  normalizeModelFamily,
  runJudgeTask,
  type AnalystFaithfulnessInput,
  type JudgeCaseContext,
  type JudgeRunOptions,
  type JudgeSource,
  type JudgeVerdict,
} from './judge.ts';

export const MIN_CALIBRATED_KAPPA = 0.6;
export const DEFAULT_CALIBRATION_SAMPLE_SIZE = 60;
/** D5 and Day 13: kappa is trusted only on a stratified sample of 60 keyed items. */
export const MIN_CALIBRATION_SAMPLE_SIZE = DEFAULT_CALIBRATION_SAMPLE_SIZE;
export const DEFAULT_CALIBRATION_SEED = 'day13-calibration-v1';

export const CALIBRATION_RULE =
  "Judge may be used on unkeyed scenarios ONLY when kappa >= 0.6 on a stratified keyed sample of at least 60 items with both labels in the key, measured with the current rubric version for the same judge model, using a model family different from the producer's, and with owner approval for external providers";

export type CalibrationLabel = 'supported' | 'unsupported';

/** The only labels a calibration report's agreement matrix may use. */
export const CALIBRATION_LABELS: readonly CalibrationLabel[] = Object.freeze(['supported', 'unsupported']);

export type CalibrationItem = {
  item_id: string;
  area: string;
  expected_label: CalibrationLabel;
  /** Legacy single source; `sources[]` wins when both are present. */
  source_text?: string;
  item_text: string;
  /** When `sources[]` is present, must list the same statement ids in the same order. */
  source_ids?: string[];
  /** Every cited statement with its own text. */
  sources?: JudgeSource[];
  case_id?: string;
  /** Optional scenario condition (case title + step action) under which the check item is evaluated. */
  case_context?: JudgeCaseContext;
  /** Where the item came from and, for a synthetic item, the exact perturbation rule. */
  note?: string;
};

export type CalibrationStratum = {
  area: string;
  expected_label: CalibrationLabel;
  population: number;
  sampled: number;
};

export type StratifiedSample = {
  items: CalibrationItem[];
  requested_size: number;
  sample_size: number;
  seed: string;
  strata: CalibrationStratum[];
  warnings: string[];
};

export type SampleStratifiedOptions = {
  sampleSize?: number;
  seed?: string;
  onWarning?: (message: string) => void;
};

export type KappaMatrix = Record<string, Record<string, number>>;

export type KappaResult = {
  n: number;
  categories: string[];
  /** matrix[humanLabel][judgeLabel] */
  matrix: KappaMatrix;
  observedAgreement: number;
  expectedAgreement: number;
  /**
   * null when chance agreement is 1 (both raters used one and the same
   * category): kappa is 0/0 there, so it measures nothing and is never trusted.
   */
  kappa: number | null;
  degenerate: boolean;
  trusted: boolean;
};

export type CalibrationStratumReport = {
  area: string;
  expected_label: CalibrationLabel;
  n: number;
  agreements: number;
  agreement_rate: number;
};

export type CalibrationDisagreement = {
  item_id: string;
  area: string;
  expected_label: CalibrationLabel;
  judge_label: CalibrationLabel;
  item_text: string;
  source_text: string;
};

export type CalibrationReport = {
  generated_at: string;
  judge_model: string;
  judge_family: string;
  producer_family: string;
  sample_size: number;
  requested_sample_size: number;
  seed: string;
  rubric_version: number;
  /** `hashCalibrationKey` of the whole key the sample was drawn from. */
  key_hash?: string;
  categories: string[];
  matrix: KappaMatrix;
  observed_agreement: number;
  expected_agreement: number;
  kappa: number | null;
  threshold: number;
  min_sample_size: number;
  trusted: boolean;
  /** Why the report is not trusted; empty when trusted. */
  trust_blockers: string[];
  per_stratum: CalibrationStratumReport[];
  disagreements: CalibrationDisagreement[];
  approved_external_provider: boolean;
  rule: string;
};

export type CalibrationJudge = (
  item: CalibrationItem,
) => CalibrationLabel | Promise<CalibrationLabel>;

export type CalibrationOptions = {
  items: CalibrationItem[];
  judge: CalibrationJudge;
  judgeModel: string;
  judgeFamily: string;
  producerFamily: string;
  sampleSize?: number;
  seed?: string;
  approvedExternalProvider?: boolean;
  generatedAt?: string;
  /**
   * The rubric version the judge labels were produced under. Defaults to the
   * current one (a judge called now); precomputed labels must pass the version
   * their file records, so an old label file is never stamped as current.
   */
  rubricVersion?: number;
  onWarning?: (message: string) => void;
};

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic seeded Fisher-Yates shuffle, shared with the held-out sampler. */
export function seededShuffle<T>(items: readonly T[], seed: string): T[] {
  const result = [...items];
  const random = mulberry32(fnv1a(seed));
  for (let index = result.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [result[index], result[swap]] = [result[swap], result[index]];
  }
  return result;
}

function validateSampleSize(sampleSize: number): number {
  if (!Number.isInteger(sampleSize) || sampleSize < 1) {
    throw new Error('sampleSize must be a positive integer');
  }
  return sampleSize;
}

function validateItems(items: readonly CalibrationItem[]): void {
  if (!Array.isArray(items)) throw new Error('items must be an array');
  const seen = new Set<string>();
  for (const [index, item] of items.entries()) {
    if (!item || typeof item !== 'object') throw new Error(`items[${index}] must be an object`);
    if (typeof item.item_id !== 'string' || !item.item_id.trim()) {
      throw new Error(`items[${index}].item_id is required`);
    }
    if (seen.has(item.item_id)) throw new Error(`duplicate calibration item_id: ${item.item_id}`);
    seen.add(item.item_id);
    if (typeof item.area !== 'string' || !item.area.trim()) {
      throw new Error(`items[${index}].area is required`);
    }
    if (item.expected_label !== 'supported' && item.expected_label !== 'unsupported') {
      throw new Error(`items[${index}].expected_label must be supported or unsupported`);
    }
    validateItemSources(item, index);
    if (typeof item.item_text !== 'string' || !item.item_text.trim()) {
      throw new Error(`items[${index}].item_text is required`);
    }
  }
}

function isNonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** An item carries its evidence as `sources[]`, or as the legacy `source_text`. */
function validateItemSources(item: CalibrationItem, index: number): void {
  const label = `items[${index}]`;
  if (item.source_ids !== undefined && (!Array.isArray(item.source_ids) || !item.source_ids.every(isNonBlank))) {
    throw new Error(`${label}.source_ids must be an array of non-empty strings`);
  }
  if (item.sources === undefined) {
    if (!isNonBlank(item.source_text)) throw new Error(`${label}.source_text or ${label}.sources[] is required`);
    return;
  }
  if (!Array.isArray(item.sources) || item.sources.length === 0) {
    throw new Error(`${label}.sources must be a non-empty array`);
  }
  const ids: string[] = [];
  for (const [position, source] of item.sources.entries()) {
    if (!source || typeof source !== 'object' || !isNonBlank(source.statement_id) || !isNonBlank(source.text)) {
      throw new Error(`${label}.sources[${position}] needs a statement_id and text`);
    }
    if (ids.includes(source.statement_id)) {
      throw new Error(`${label}.sources contain duplicate statement_id "${source.statement_id}"`);
    }
    ids.push(source.statement_id);
  }
  if (item.source_ids !== undefined && JSON.stringify(item.source_ids) !== JSON.stringify(ids)) {
    throw new Error(`${label}.source_ids must match ${label}.sources[].statement_id`);
  }
  // A single source has one text; a second, different one would never reach the judge.
  if (ids.length === 1 && item.source_text !== undefined && item.source_text !== item.sources[0].text) {
    throw new Error(`${label}.source_text differs from ${label}.sources[0].text`);
  }
}

/**
 * The judge input of one keyed item, shared by the calibration bridge and the
 * live calibration runner so both send the same sources and case context.
 */
export function calibrationItemToJudgeInput(
  item: CalibrationItem,
  onWarning?: (message: string) => void,
): AnalystFaithfulnessInput {
  let sources: JudgeSource[];
  if (item.sources !== undefined) {
    sources = item.sources.map((source) => ({ statement_id: source.statement_id, text: source.text }));
  } else {
    const ids = item.source_ids ?? [];
    // One legacy text cannot stand for several statements, so it is supplied once.
    if (ids.length > 1) {
      onWarning?.(
        `calibration item ${item.item_id} lists ${ids.length} source_ids but one legacy source_text; ` +
          `only the primary id ${ids[0]} is supplied (add sources[] with each statement's own text)`,
      );
    }
    sources = [{ statement_id: ids[0] ?? item.item_id, text: item.source_text! }];
  }
  return {
    task: 'analyst-faithfulness',
    case_id: item.case_id ?? item.item_id,
    item: {
      id: item.item_id,
      kind: 'expectation',
      text: item.item_text,
      source: sources[0].statement_id,
      ...(item.sources !== undefined ? { sources: sources.map((source) => source.statement_id) } : {}),
    },
    sources,
    ...(item.case_context ? { case_context: item.case_context } : {}),
  };
}

/** The evidence of an item as one string, for disagreement listings. */
function sourceSummary(item: CalibrationItem): string {
  if (item.sources === undefined) return item.source_text!;
  if (item.sources.length === 1) return item.sources[0].text;
  return item.sources.map((source) => `[${source.statement_id}] ${source.text}`).join('\n');
}

/**
 * SHA-256 over everything that decides a calibration result: each item's id,
 * stratum, key label and judge input. Independent of item order, field order
 * and `note`.
 */
export function hashCalibrationKey(items: readonly CalibrationItem[]): string {
  validateItems(items);
  const canonical = [...items]
    .sort((a, b) => compareStrings(a.item_id, b.item_id))
    .map((item) => {
      const input = calibrationItemToJudgeInput(item);
      const context = item.case_context;
      return [
        item.item_id,
        item.area,
        item.expected_label,
        item.item_text,
        input.case_id,
        input.sources.map((source) => [source.statement_id, source.text]),
        [context?.case_title ?? null, context?.step_kind ?? null, context?.step_action ?? null],
      ];
    });
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/**
 * Allocate sample slots to strata. Every stratum gets one slot when there are
 * enough slots, then the remainder follows proportional representation with
 * largest-remainder tie-breaking. No quota can exceed its population. A tie
 * goes to the larger stratum, then to the earlier one in the given order (the
 * callers pass strata sorted alphabetically). Shared with the held-out sampler
 * so both samples use one allocation rule (EVAL-PROTOCOL section 6.2).
 */
export function allocateQuotas(sizes: readonly number[], sampleSize: number): number[] {
  const total = sizes.reduce((sum, size) => sum + size, 0);
  const quotas = sizes.map(() => 0);
  if (sampleSize <= 0 || sizes.length === 0 || total === 0) return quotas;
  if (sampleSize >= total) return [...sizes];
  if (sampleSize < sizes.length) {
    const order = sizes
      .map((size, index) => ({ size, index }))
      .sort((a, b) => b.size - a.size || a.index - b.index)
      .slice(0, sampleSize);
    for (const entry of order) quotas[entry.index] = 1;
    return quotas;
  }
  for (let index = 0; index < sizes.length; index += 1) quotas[index] = 1;
  let remaining = sampleSize - sizes.length;
  while (remaining > 0) {
    let best = -1;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (let index = 0; index < sizes.length; index += 1) {
      if (quotas[index] >= sizes[index]) continue;
      const desired = (sizes[index] * sampleSize) / total;
      const score = desired - quotas[index];
      if (
        best === -1 ||
        score > bestScore + 1e-12 ||
        (Math.abs(score - bestScore) <= 1e-12 && sizes[index] > sizes[best])
      ) {
        best = index;
        bestScore = score;
      }
    }
    if (best === -1) break;
    quotas[best] += 1;
    remaining -= 1;
  }
  return quotas;
}

/**
 * Deterministic stratified sample across (area, expected_label). Repeated runs
 * with the same seed return the same items; different seeds change the draw.
 */
export function sampleStratifiedItems(
  items: readonly CalibrationItem[],
  options: SampleStratifiedOptions = {},
): StratifiedSample {
  validateItems(items);
  const requested = validateSampleSize(options.sampleSize ?? DEFAULT_CALIBRATION_SAMPLE_SIZE);
  const seed = options.seed ?? DEFAULT_CALIBRATION_SEED;
  if (typeof seed !== 'string' || !seed.trim()) throw new Error('seed must be a non-empty string');
  const warnings: string[] = [];
  const warn = (message: string) => {
    warnings.push(message);
    options.onWarning?.(message);
  };

  const buckets = new Map<string, { area: string; label: CalibrationLabel; items: CalibrationItem[] }>();
  for (const item of items) {
    const key = `${item.area}\u0000${item.expected_label}`;
    const bucket = buckets.get(key) ?? {
      area: item.area,
      label: item.expected_label,
      items: [],
    };
    bucket.items.push(item);
    buckets.set(key, bucket);
  }
  const keys = [...buckets.keys()].sort(compareStrings);
  const sizes = keys.map((key) => buckets.get(key)!.items.length);
  const quotas = allocateQuotas(sizes, requested);

  const selected: CalibrationItem[] = [];
  for (const [index, key] of keys.entries()) {
    const bucket = buckets.get(key)!;
    if (quotas[index] > 0) {
      // Sort first: the draw depends on the seed and the item ids, never on
      // the order the key file happens to list them in.
      const ordered = [...bucket.items].sort((a, b) => compareStrings(a.item_id, b.item_id));
      const shuffled = seededShuffle(ordered, `${seed}:${bucket.area}:${bucket.label}`);
      selected.push(...shuffled.slice(0, quotas[index]));
    }
  }
  selected.sort(
    (a, b) =>
      compareStrings(a.area, b.area) ||
      compareStrings(a.expected_label, b.expected_label) ||
      compareStrings(a.item_id, b.item_id),
  );

  if (items.length < requested) {
    warn(
      `requested ${requested} calibration items but only ${items.length} keyed items exist; using all ${items.length}`,
    );
  }
  if (requested < keys.length) {
    warn(
      `requested ${requested} calibration items across ${keys.length} strata; ${keys.length - requested} strata have no sample slot`,
    );
  }

  return {
    items: selected,
    requested_size: requested,
    sample_size: selected.length,
    seed,
    strata: keys.map((key, index) => ({
      area: buckets.get(key)!.area,
      expected_label: buckets.get(key)!.label,
      population: sizes[index],
      sampled: quotas[index],
    })),
    warnings,
  };
}

function validatePairedLabels(
  humanLabels: readonly string[],
  judgeLabels: readonly string[],
): void {
  if (!Array.isArray(humanLabels) || !Array.isArray(judgeLabels)) {
    throw new Error('human and judge labels must be arrays');
  }
  if (humanLabels.length === 0) {
    throw new Error("Cohen's kappa needs at least one paired label");
  }
  if (humanLabels.length !== judgeLabels.length) {
    throw new Error(
      `Cohen's kappa needs equal-length arrays, got ${humanLabels.length} human and ${judgeLabels.length} judge labels`,
    );
  }
  for (const [index, label] of humanLabels.entries()) {
    if (typeof label !== 'string' || !label.trim()) {
      throw new Error(`human label at paired index ${index} must be a non-empty string`);
    }
  }
  for (const [index, label] of judgeLabels.entries()) {
    if (typeof label !== 'string' || !label.trim()) {
      throw new Error(`judge label at paired index ${index} must be a non-empty string`);
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * One count of matrix[row][column], read from own properties only: a label
 * such as "toString" or "__proto__" must never reach an inherited value.
 */
function matrixCell(matrix: KappaMatrix, row: string, column: string): number {
  if (!isPlainObject(matrix) || !Object.hasOwn(matrix, row)) return 0;
  const cells: unknown = matrix[row];
  if (!isPlainObject(cells) || !Object.hasOwn(cells, column)) return 0;
  const value = cells[column];
  return typeof value === 'number' ? value : 0;
}

/** po, pe and kappa from a square count matrix (matrix[human][judge]) over n pairs. */
function kappaFromMatrix(
  categories: readonly string[],
  matrix: KappaMatrix,
  n: number,
): { observedAgreement: number; expectedAgreement: number; kappa: number | null; degenerate: boolean } {
  const cell = (row: string, column: string): number => matrixCell(matrix, row, column);
  let diagonal = 0;
  for (const category of categories) diagonal += cell(category, category);
  const observedAgreement = diagonal / n;
  let expectedAgreement = 0;
  for (const category of categories) {
    const rowTotal = categories.reduce((sum, column) => sum + cell(category, column), 0);
    const columnTotal = categories.reduce((sum, row) => sum + cell(row, category), 0);
    expectedAgreement += (rowTotal / n) * (columnTotal / n);
  }
  // A non-finite agreement measures nothing; it is degenerate, never trusted.
  const degenerate =
    !Number.isFinite(observedAgreement) ||
    !Number.isFinite(expectedAgreement) ||
    1 - expectedAgreement <= 1e-12;
  const kappa = degenerate ? null : (observedAgreement - expectedAgreement) / (1 - expectedAgreement);
  return { observedAgreement, expectedAgreement, kappa, degenerate };
}

/**
 * Cohen's kappa for paired categorical labels: po is the observed agreement,
 * pe = sum over categories of (row share x column share), and
 * kappa = (po - pe) / (1 - pe). When pe = 1 both raters used one and the same
 * category, kappa is 0/0, and a constant judge would otherwise look perfect on
 * a one-class key; that case reports kappa null and is never trusted.
 */
export function computeCohensKappa(
  humanLabels: readonly string[],
  judgeLabels: readonly string[],
): KappaResult {
  validatePairedLabels(humanLabels, judgeLabels);
  const n = humanLabels.length;
  const categories = [...new Set([...humanLabels, ...judgeLabels])].sort(compareStrings);
  // Prototype-free rows: a label such as "__proto__" or "toString" is an own
  // key like any other and cannot reach Object.prototype.
  const matrix: KappaMatrix = Object.create(null) as KappaMatrix;
  for (const row of categories) {
    matrix[row] = Object.create(null) as Record<string, number>;
    for (const column of categories) matrix[row][column] = 0;
  }
  for (let index = 0; index < n; index += 1) {
    matrix[humanLabels[index]][judgeLabels[index]] += 1;
  }
  const { observedAgreement, expectedAgreement, kappa, degenerate } = kappaFromMatrix(categories, matrix, n);
  return {
    n,
    categories,
    matrix,
    observedAgreement,
    expectedAgreement,
    kappa,
    degenerate,
    trusted: kappa !== null && kappa >= MIN_CALIBRATED_KAPPA,
  };
}

function normalizeLabel(value: unknown, label: string): CalibrationLabel {
  if (value !== 'supported' && value !== 'unsupported') {
    throw new Error(`${label} must be supported or unsupported, got ${JSON.stringify(value)}`);
  }
  return value;
}

/** Run the judge on the stratified sample and collect the κ report. */
export async function runCalibration(options: CalibrationOptions): Promise<CalibrationReport> {
  if (!options.judgeModel?.trim()) throw new Error('judgeModel is required');
  if (!options.judgeFamily?.trim()) throw new Error('judgeFamily is required');
  if (!options.producerFamily?.trim()) throw new Error('producerFamily is required');
  assertDifferentModelFamily(options.producerFamily, options.judgeFamily);
  assertModelMatchesFamily(options.judgeModel, options.judgeFamily);
  const rubricVersion = options.rubricVersion ?? JUDGE_RUBRIC_VERSION;
  if (!Number.isInteger(rubricVersion) || rubricVersion < 1) {
    throw new Error('rubricVersion must be a positive integer');
  }
  const sample = sampleStratifiedItems(options.items, {
    sampleSize: options.sampleSize ?? DEFAULT_CALIBRATION_SAMPLE_SIZE,
    seed: options.seed ?? DEFAULT_CALIBRATION_SEED,
    onWarning: options.onWarning,
  });
  if (sample.items.length === 0) throw new Error('calibration sample is empty');

  const humanLabels: CalibrationLabel[] = [];
  const judgeLabels: CalibrationLabel[] = [];
  for (const item of sample.items) {
    const raw = await options.judge(item);
    humanLabels.push(item.expected_label);
    judgeLabels.push(normalizeLabel(raw, `judge label for ${item.item_id}`));
  }
  const kappa = computeCohensKappa(humanLabels, judgeLabels);

  const perStratum = new Map<string, CalibrationStratumReport>();
  for (const stratum of sample.strata) {
    if (stratum.sampled === 0) continue;
    perStratum.set(`${stratum.area}\u0000${stratum.expected_label}`, {
      area: stratum.area,
      expected_label: stratum.expected_label,
      n: 0,
      agreements: 0,
      agreement_rate: 0,
    });
  }
  const disagreements: CalibrationDisagreement[] = [];
  for (const [index, item] of sample.items.entries()) {
    const key = `${item.area}\u0000${item.expected_label}`;
    const entry = perStratum.get(key);
    if (entry) {
      entry.n += 1;
      if (humanLabels[index] === judgeLabels[index]) entry.agreements += 1;
    }
    if (humanLabels[index] !== judgeLabels[index]) {
      disagreements.push({
        item_id: item.item_id,
        area: item.area,
        expected_label: item.expected_label,
        judge_label: judgeLabels[index],
        item_text: item.item_text,
        source_text: sourceSummary(item),
      });
    }
  }
  const per_stratum = [...perStratum.values()]
    .map((entry) => ({
      ...entry,
      agreement_rate: entry.n === 0 ? 0 : entry.agreements / entry.n,
    }))
    .sort(
      (a, b) =>
        compareStrings(a.area, b.area) ||
        compareStrings(a.expected_label, b.expected_label),
    );

  const report: CalibrationReport = {
    generated_at: options.generatedAt ?? new Date().toISOString(),
    judge_model: options.judgeModel,
    judge_family: options.judgeFamily,
    producer_family: options.producerFamily,
    sample_size: sample.sample_size,
    requested_sample_size: sample.requested_size,
    seed: sample.seed,
    rubric_version: rubricVersion,
    key_hash: hashCalibrationKey(options.items),
    categories: kappa.categories,
    matrix: kappa.matrix,
    observed_agreement: kappa.observedAgreement,
    expected_agreement: kappa.expectedAgreement,
    kappa: kappa.kappa,
    threshold: MIN_CALIBRATED_KAPPA,
    min_sample_size: MIN_CALIBRATION_SAMPLE_SIZE,
    trusted: false,
    trust_blockers: [],
    per_stratum,
    disagreements,
    approved_external_provider: options.approvedExternalProvider === true,
    rule: CALIBRATION_RULE,
  };
  report.trust_blockers = calibrationTrustBlockers(report);
  report.trusted = report.trust_blockers.length === 0;
  return report;
}

/**
 * Every reason a calibration report cannot authorize unkeyed judge use,
 * recomputed from the report's own numbers (never from its `trusted` flag):
 * kappa is recomputed from the agreement matrix and must match the reported
 * value, and the judge model id must belong to the reported judge family.
 * The matrix may use only the two calibration labels: an inherited key such
 * as "toString" or an extra category padded in to lift the kappa is refused.
 */
export function calibrationTrustBlockers(report: CalibrationReport): string[] {
  const blockers: string[] = [];
  const allowed = new Set<string>(CALIBRATION_LABELS);
  const rawMatrix: unknown = report.matrix;
  let validStructure = isPlainObject(rawMatrix);
  if (!validStructure) blockers.push('the agreement matrix must be an object of label rows');
  const matrix: KappaMatrix = validStructure ? (rawMatrix as KappaMatrix) : {};
  let paired = 0;
  let validCounts = true;
  const humanLabels = new Set<string>();
  const unknownLabels = new Set<string>();
  for (const [human, row] of Object.entries(matrix)) {
    if (!allowed.has(human)) unknownLabels.add(human);
    if (!isPlainObject(row)) {
      validStructure = false;
      blockers.push(`agreement matrix row ${JSON.stringify(human)} must be an object of counts`);
      continue;
    }
    for (const [judge, count] of Object.entries(row)) {
      if (!allowed.has(judge)) unknownLabels.add(judge);
      if (!Number.isSafeInteger(count) || (count as number) < 0) {
        validCounts = false;
        continue;
      }
      if ((count as number) > 0) {
        paired += count as number;
        humanLabels.add(human);
      }
    }
  }
  if (unknownLabels.size > 0) {
    validStructure = false;
    blockers.push(
      `the agreement matrix may only use the labels ${CALIBRATION_LABELS.join(' and ')}, got ${[...unknownLabels]
        .sort(compareStrings)
        .map((label) => JSON.stringify(label))
        .join(', ')}`,
    );
  }
  if (!validCounts) blockers.push('the agreement matrix must hold non-negative integer counts only');
  // The kappa is recomputed from the matrix over the two calibration labels,
  // so a hand-edited kappa cannot pass a matrix whose agreement is lower.
  const recomputed =
    validStructure && validCounts && paired > 0 ? kappaFromMatrix(CALIBRATION_LABELS, matrix, paired).kappa : null;
  if (typeof report.kappa !== 'number' || !Number.isFinite(report.kappa)) {
    blockers.push('kappa is undefined: the key and the judge used one and the same label, so agreement beyond chance cannot be measured');
  } else {
    if (report.kappa < MIN_CALIBRATED_KAPPA) {
      blockers.push(`kappa ${round(report.kappa)} is below ${MIN_CALIBRATED_KAPPA}`);
    }
    if (recomputed === null || !Number.isFinite(recomputed) || Math.abs(recomputed - report.kappa) > 1e-9) {
      blockers.push(
        `reported kappa ${round(report.kappa)} does not match the agreement matrix (kappa ${recomputed === null || !Number.isFinite(recomputed) ? 'undefined' : round(recomputed)})`,
      );
    }
  }
  if (!Number.isSafeInteger(report.sample_size) || report.sample_size < MIN_CALIBRATION_SAMPLE_SIZE) {
    blockers.push(`sample has ${report.sample_size} items; at least ${MIN_CALIBRATION_SAMPLE_SIZE} keyed items are required`);
  }
  if (paired !== report.sample_size) {
    blockers.push(`the agreement matrix holds ${paired} pairs but the sample size is ${report.sample_size}`);
  }
  for (const label of ['supported', 'unsupported'] as const) {
    if (!humanLabels.has(label)) blockers.push(`the keyed sample has no "${label}" item, so the judge was not tested on that label`);
  }
  if (report.rubric_version !== JUDGE_RUBRIC_VERSION) {
    blockers.push(`report measured rubric version ${String(report.rubric_version)}, the current rubric is version ${JUDGE_RUBRIC_VERSION}`);
  }
  try {
    assertDifferentModelFamily(report.producer_family, report.judge_family);
    assertModelMatchesFamily(report.judge_model, report.judge_family);
  } catch (error) {
    blockers.push(error instanceof Error ? error.message : String(error));
  }
  return blockers;
}

export type CalibratedJudgeUse = {
  judgeModel: string;
  judgeFamily: string;
  producerFamily: string;
};

/**
 * The D5 #4 gate. A judge that did not reach kappa 0.6 on keyed data may not
 * be used on unkeyed scenarios, whatever its rationale looks like. Every
 * condition is recomputed from the report, so a hand-edited `trusted: true`
 * or `kappa` does not pass. With `use`, the report must also belong to the judge model
 * about to run, and that judge must not share the new producer's family.
 */
export function assertJudgeCalibrated(
  report: CalibrationReport,
  use?: CalibratedJudgeUse,
): CalibrationReport {
  const blockers = calibrationTrustBlockers(report);
  if (report.trusted !== true) blockers.push('the report itself is not marked trusted');
  if (use) {
    if (typeof use.judgeModel !== 'string' || !use.judgeModel.trim()) {
      blockers.push('the judge model about to run is required');
    } else if (use.judgeModel !== report.judge_model) {
      blockers.push(`the report calibrated judge model ${report.judge_model}, not ${use.judgeModel}`);
    }
    try {
      if (normalizeModelFamily(use.judgeFamily) !== normalizeModelFamily(report.judge_family)) {
        blockers.push(`the report calibrated the ${report.judge_family} family, not ${use.judgeFamily}`);
      }
      assertDifferentModelFamily(use.producerFamily, use.judgeFamily);
    } catch (error) {
      blockers.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (blockers.length > 0) {
    const kappa = typeof report.kappa === 'number' ? String(round(report.kappa)) : 'undefined';
    throw new Error(
      `judge is not calibrated: kappa ${kappa} on ${report.sample_size} items ` +
        `(judge ${report.judge_model}, seed ${report.seed}): ${[...new Set(blockers)].join('; ')}. ${CALIBRATION_RULE}`,
    );
  }
  return report;
}

/** Bridge the G-Eval judge into the calibration runner. */
export function createGEvalCalibrationJudge(
  options: JudgeRunOptions & { onWarning?: (message: string) => void },
): CalibrationJudge {
  return async (item: CalibrationItem): Promise<CalibrationLabel> => {
    const verdict: JudgeVerdict = await runJudgeTask(calibrationItemToJudgeInput(item, options.onWarning), options);
    if (verdict.task !== 'analyst-faithfulness') {
      throw new Error('calibration judge returned an auditor verdict');
    }
    return verdict.verdict;
  };
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

/** A Markdown table cell: backslashes first, so "\\|" cannot reopen a pipe. */
export function escapeMarkdownCell(value: string): string {
  return String(value).replaceAll('\\', '\\\\').replaceAll('|', '\\|').replace(/\r\n|\r|\n/g, ' ');
}

const escapeCell = escapeMarkdownCell;

export function renderCalibrationMarkdown(report: CalibrationReport): string {
  const categories = report.categories;
  const lines = [
    "# Judge calibration (Cohen's kappa)",
    '',
    `Generated: ${report.generated_at}`,
    `Judge: ${report.judge_model} (${report.judge_family}); producer family: ${report.producer_family}`,
    `Sample: ${report.sample_size} of ${report.requested_sample_size} items (minimum ${report.min_sample_size}); seed: ${report.seed}; rubric version: ${report.rubric_version}`,
    `External provider approved: ${report.approved_external_provider ? 'yes' : 'no'}`,
    `Kappa: ${report.kappa === null ? 'undefined (one label only)' : report.kappa.toFixed(3)} (threshold ${report.threshold}); trusted: ${report.trusted ? 'yes' : 'no'}`,
    ...(report.trust_blockers.length > 0 ? [`Not trusted because: ${report.trust_blockers.join('; ')}`] : []),
    `Observed agreement: ${percent(report.observed_agreement)}; expected agreement: ${percent(report.expected_agreement)}`,
    '',
    '## Agreement matrix',
    '',
    `| Human \\ Judge | ${categories.map(escapeCell).join(' | ')} |`,
    `| --- | ${categories.map(() => '---:').join(' | ')} |`,
    ...categories.map(
      (row) =>
        `| ${escapeCell(row)} | ${categories.map((column) => String(matrixCell(report.matrix, row, column))).join(' | ')} |`,
    ),
    '',
    '## Per stratum',
    '',
    '| Area | Expected label | n | Agreements | Agreement rate |',
    '| --- | --- | ---: | ---: | ---: |',
    ...report.per_stratum.map(
      (entry) =>
        `| ${escapeCell(entry.area)} | ${entry.expected_label} | ${entry.n} | ${entry.agreements} | ${percent(entry.agreement_rate)} |`,
    ),
    '',
    '## Disagreements',
    '',
    ...(report.disagreements.length === 0
      ? ['None']
      : [
          '| Item | Area | Key | Judge |',
          '| --- | --- | --- | --- |',
          ...report.disagreements.map(
            (entry) =>
              `| ${escapeCell(entry.item_id)} | ${escapeCell(entry.area)} | ${entry.expected_label} | ${entry.judge_label} |`,
          ),
        ]),
    '',
    '## Rule',
    '',
    report.rule,
    '',
  ];
  return lines.join('\n');
}

// ------------------------------------------------------------------ CLI

export type CalibrationCliOptions = {
  keyFile: string;
  judgeLabelsFile?: string;
  judgeModel: string;
  judgeFamily: string;
  producerFamily: string;
  sampleSize: number;
  seed: string;
  outDir: string;
  plan: boolean;
  approvedExternalProvider: boolean;
};

export function parseCalibrationArgs(args: string[]): CalibrationCliOptions {
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      key: { type: 'string' },
      'judge-labels': { type: 'string' },
      'judge-model': { type: 'string' },
      'judge-family': { type: 'string' },
      'producer-family': { type: 'string' },
      'sample-size': { type: 'string' },
      seed: { type: 'string' },
      'out-dir': { type: 'string' },
      plan: { type: 'boolean', default: false },
      'approved-external-provider': { type: 'boolean', default: false },
    },
  });
  if (!values.key) {
    throw new Error(
      'usage: calibrate.ts --key <keyed-items.json> --judge-model <id> --judge-family <family> --producer-family <family> ' +
        '[--judge-labels <labels.json>] [--sample-size 60] [--seed day13-calibration-v1] [--out-dir work/eval] [--plan]',
    );
  }
  for (const [name, value] of [
    ['--judge-model', values['judge-model']],
    ['--judge-family', values['judge-family']],
    ['--producer-family', values['producer-family']],
  ] as const) {
    if (!value) throw new Error(`${name} is required`);
  }
  const rawSampleSize = values['sample-size'];
  if (rawSampleSize !== undefined && !/^[1-9][0-9]*$/.test(rawSampleSize)) {
    throw new Error('--sample-size must be a positive integer');
  }
  return {
    keyFile: values.key,
    judgeLabelsFile: values['judge-labels'],
    judgeModel: values['judge-model']!,
    judgeFamily: values['judge-family']!,
    producerFamily: values['producer-family']!,
    sampleSize: rawSampleSize === undefined ? DEFAULT_CALIBRATION_SAMPLE_SIZE : Number(rawSampleSize),
    seed: values.seed ?? DEFAULT_CALIBRATION_SEED,
    outDir: values['out-dir'] ?? path.join('work', 'eval'),
    plan: values.plan === true,
    approvedExternalProvider: values['approved-external-provider'] === true,
  };
}

/** An operator-supplied input file: a regular file, never a symlink or a device. */
function readInputFile(file: string): string {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch {
    throw new Error(`${file} does not exist`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`${file} must be a regular file (symlinks and special files are refused)`);
  }
  return fs.readFileSync(file, 'utf8');
}

export function readCalibrationItems(file: string): CalibrationItem[] {
  const parsed = JSON.parse(readInputFile(file)) as unknown;
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { items?: unknown }).items)
      ? (parsed as { items: unknown[] }).items
      : null;
  if (!list) throw new Error(`${file} must be an array of calibration items or an object with items[]`);
  validateItems(list as CalibrationItem[]);
  return list as CalibrationItem[];
}

export type JudgeLabelFile = {
  labels: Map<string, CalibrationLabel>;
  /** 1 for a legacy file that records no version: it predates version 2. */
  rubric_version: number;
  /** null only for a legacy file. */
  judge_model: string | null;
  key_hash: string | null;
  /** Optional sample hash written by live-judge; verified against the drawn sample when present. */
  sample_hash: string | null;
};

/**
 * Judge labels with the metadata that says what produced them:
 * `{ rubric_version, judge_model, key_hash, labels }` (and optional
 * `sample_hash`). A plain label array or map carries none, so it is read as
 * rubric version 1 and cannot authorize a newer rubric.
 */
export function readJudgeLabelFile(file: string): JudgeLabelFile {
  const parsed = JSON.parse(readInputFile(file)) as unknown;
  const labels = new Map<string, CalibrationLabel>();
  const add = (itemId: unknown, label: unknown) => {
    if (typeof itemId !== 'string' || !itemId.trim()) throw new Error('judge label item id is required');
    labels.set(itemId, normalizeLabel(label, `judge label for ${itemId}`));
  };
  const addList = (list: unknown[]) => {
    for (const [index, entry] of list.entries()) {
      if (!entry || typeof entry !== 'object') throw new Error(`judge label entry ${index} must be an object`);
      const record = entry as Record<string, unknown>;
      add(record.item_id, record.label ?? record.verdict);
    }
  };
  const addMap = (map: object) => {
    for (const [itemId, label] of Object.entries(map)) add(itemId, label);
  };
  let metadata: Pick<JudgeLabelFile, 'rubric_version' | 'judge_model' | 'key_hash' | 'sample_hash'> = {
    rubric_version: 1,
    judge_model: null,
    key_hash: null,
    sample_hash: null,
  };
  if (Array.isArray(parsed)) {
    addList(parsed);
  } else if (isPlainObject(parsed)) {
    const version = parsed.rubric_version;
    const wrapped = parsed.labels !== null && typeof parsed.labels === 'object';
    if (wrapped && version !== undefined) {
      if (!Number.isInteger(version) || (version as number) < 1) {
        throw new Error(`${file}: rubric_version must be a positive integer`);
      }
      if (!isNonBlank(parsed.judge_model) || !isNonBlank(parsed.key_hash)) {
        throw new Error(`${file}: a label file with a rubric_version also needs judge_model and key_hash`);
      }
      if (parsed.sample_hash !== undefined && parsed.sample_hash !== null && !isNonBlank(parsed.sample_hash)) {
        throw new Error(`${file}: sample_hash must be a non-empty string when provided`);
      }
      metadata = {
        rubric_version: version as number,
        judge_model: parsed.judge_model,
        key_hash: parsed.key_hash,
        sample_hash: isNonBlank(parsed.sample_hash) ? parsed.sample_hash : null,
      };
    }
    if (!wrapped) addMap(parsed);
    else if (Array.isArray(parsed.labels)) addList(parsed.labels);
    else addMap(parsed.labels as object);
  } else {
    throw new Error(`${file} must contain a label object or an array of labels`);
  }
  if (labels.size === 0) throw new Error(`${file} contains no judge labels`);
  return { labels, ...metadata };
}

export function readJudgeLabels(file: string): Map<string, CalibrationLabel> {
  return readJudgeLabelFile(file).labels;
}

/** A calibration.json written by `writeCalibrationReport`; `assertJudgeCalibrated` judges it. */
export function readCalibrationReport(file: string): CalibrationReport {
  const parsed = JSON.parse(readInputFile(file)) as unknown;
  if (!isPlainObject(parsed)) throw new Error(`${file} must contain a calibration report object`);
  return parsed as CalibrationReport;
}

function pathWithin(root: string, target: string): boolean {
  return target === root || target.startsWith(`${root}${path.sep}`);
}

/**
 * The real path `target` would have once created: the nearest existing
 * ancestor is resolved through every symlink (a dangling link is followed by
 * its own text), then the missing tail is appended. Null when a link loop
 * or a link chain longer than 40 hops makes it unknowable.
 */
function realPathOfWouldBe(target: string): string | null {
  let current = path.resolve(target);
  const tail: string[] = [];
  for (let hops = 0; hops <= 40; ) {
    try {
      return path.join(fs.realpathSync(current), ...tail);
    } catch {
      // Missing or a dangling link: step to the parent, or follow the link text.
    }
    let stat: fs.Stats | null = null;
    try {
      stat = fs.lstatSync(current);
    } catch {
      stat = null;
    }
    if (stat?.isSymbolicLink()) {
      hops += 1;
      current = path.resolve(path.dirname(current), fs.readlinkSync(current));
      continue;
    }
    const parent = path.dirname(current);
    if (parent === current) return path.join(current, ...tail);
    tail.unshift(path.basename(current));
    current = parent;
  }
  return null;
}

/**
 * True when `target` is inside `root` lexically, or would land inside it
 * through a symlink: the nearest existing ancestor is resolved with
 * `fs.realpathSync` and compared with the real root. A path outside the
 * repository whose parent links back into it is refused before any mkdir.
 * An unknowable real path (a link loop) counts as inside (fail closed).
 */
export function pathResolvesInside(target: string, root: string): boolean {
  const lexicalRoot = path.resolve(root);
  const resolved = path.resolve(target);
  if (pathWithin(lexicalRoot, resolved)) return true;
  let realRoot = lexicalRoot;
  try {
    realRoot = fs.realpathSync(lexicalRoot);
  } catch {
    // A missing root has no real form; the lexical one stands.
  }
  if (pathWithin(realRoot, resolved)) return true;
  const real = realPathOfWouldBe(resolved);
  if (real === null) return true;
  return pathWithin(realRoot, real) || pathWithin(lexicalRoot, real);
}

/**
 * The output folder itself must be a real directory: mkdir -p accepts an
 * existing symlink to a folder, and writeRegularFile only guards the files.
 */
export function ensureRealOutputDir(outDir: string): string {
  const resolved = path.resolve(outDir);
  let stat: fs.Stats | null = null;
  try {
    stat = fs.lstatSync(resolved);
  } catch {
    stat = null;
  }
  if (stat === null) {
    fs.mkdirSync(resolved, { recursive: true });
    stat = fs.lstatSync(resolved);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`output folder must be a real directory, not a symlink or a file: ${resolved}`);
  }
  return resolved;
}

/** Write calibration.json and calibration.md; returns the JSON path. */
export function writeCalibrationReport(outDir: string, report: CalibrationReport): string {
  const resolved = ensureRealOutputDir(outDir);
  // Never write through a planted link in the output folder.
  writeRegularFile(resolved, 'calibration.json', `${JSON.stringify(report, null, 2)}\n`);
  writeRegularFile(resolved, 'calibration.md', renderCalibrationMarkdown(report));
  return path.join(resolved, 'calibration.json');
}

async function main(): Promise<void> {
  const cli = parseCalibrationArgs(process.argv.slice(2));
  const items = readCalibrationItems(cli.keyFile);
  const sample = sampleStratifiedItems(items, { sampleSize: cli.sampleSize, seed: cli.seed });
  if (cli.plan) {
    console.log(
      JSON.stringify(
        {
          plan: true,
          seed: sample.seed,
          requested_size: sample.requested_size,
          sample_size: sample.sample_size,
          strata: sample.strata,
          warnings: sample.warnings,
          note: 'no judge call is made; live calls wait for owner approval (#179)',
        },
        null,
        2,
      ),
    );
    return;
  }
  if (!cli.judgeLabelsFile) {
    throw new Error(
      'no --judge-labels file: this CLI never calls a live provider by itself. Use --plan for a $0 sample plan, or supply labels produced in the approved live phase.',
    );
  }
  const labelFile = readJudgeLabelFile(cli.judgeLabelsFile);
  if (labelFile.judge_model !== null && labelFile.judge_model !== cli.judgeModel) {
    throw new Error(`the labels were produced by ${labelFile.judge_model}, not by --judge-model ${cli.judgeModel}`);
  }
  if (labelFile.key_hash !== null && labelFile.key_hash !== hashCalibrationKey(items)) {
    throw new Error('the labels were produced for a different key: key_hash does not match --key');
  }
  if (labelFile.sample_hash !== null) {
    const expectedSample = sampleStratifiedItems(items, { sampleSize: cli.sampleSize, seed: cli.seed });
    if (labelFile.sample_hash !== hashCalibrationKey(expectedSample.items)) {
      throw new Error('the labels were produced for a different sample: sample_hash does not match --seed and --sample-size');
    }
  }
  const report = await runCalibration({
    items,
    judge: (item) => {
      const label = labelFile.labels.get(item.item_id);
      if (!label) throw new Error(`no judge label for sampled item ${item.item_id}`);
      return label;
    },
    judgeModel: cli.judgeModel,
    judgeFamily: cli.judgeFamily,
    producerFamily: cli.producerFamily,
    sampleSize: cli.sampleSize,
    seed: cli.seed,
    approvedExternalProvider: cli.approvedExternalProvider,
    rubricVersion: labelFile.rubric_version,
    onWarning: (message) => console.error(`[calibrate] ${message}`),
  });
  const written = writeCalibrationReport(cli.outDir, report);
  console.log(
    `kappa: ${report.kappa === null ? 'undefined' : report.kappa.toFixed(3)} (threshold ${report.threshold}); trusted: ${report.trusted}`,
  );
  console.log(`wrote ${written}`);
  if (!report.trusted) {
    console.error(`[calibrate] ${CALIBRATION_RULE}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
