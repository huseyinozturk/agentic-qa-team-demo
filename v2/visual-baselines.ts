// Approved live baselines: a regression reference for the visual check when a
// screen has no current design (real, Phase 2 of
// docs/adr/startup-onboarding-roadmap.md, docs/adr/visual-human-eye-testing.md).
//
// A baseline is a live screenshot that a person accepted. It says how the
// screen looked, not that the screen was correct: Step 2 compares with it under
// its own rubric (v2/visual-compare.ts) and it proves no requirement.
//
//   <workspace>.control/visual-baselines/
//     manifest.json      who approved which bytes, and for which declaration
//     <screen_id>.png    the approved screenshot
//
// Boundaries:
// - The store is in the control folder, outside every agent and runner jail,
//   and never in `inputs/visual-refs/`: a baseline is not a design.
// - Only `approveVisualBaseline` writes, and only for a person (`human:<name>`).
//   No visual check creates or updates a baseline.
// - Fail closed: a PNG without an approval, changed bytes, a symlink, an invalid
//   manifest, or an approval for another route, viewport, masks or actor is an
//   error, not a screen without a baseline. A comparison checks the bytes of
//   every approval in the store, also of screens it does not compare.
// - The PNG is written before the manifest. A crash in between, or a second
//   approval at the same moment, leaves a picture the manifest does not name;
//   that is refused until a person approves again.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { validateAppBuild } from './orchestrator/engine.ts';
import { readOptionalRegularFileBytes, unlinkRegularFile, writeRegularFileAtomic } from './orchestrator/safe-fs.ts';
import { controlDirFor } from './orchestrator/workspace.ts';
import { DEFAULT_APPROVER } from './owner-answer-changes.ts';
import { approverProblem, parseStrictJson, prototypeKeyPath } from './owner-answers.ts';
import { isActorName } from './profile.ts';
import {
  MAX_PNG_BYTES,
  PAGE_SIGNAL_CHECKS,
  SANITY_CHECKS,
  VISUAL_EVIDENCE_DIR,
  VISUAL_REPORT_JSON,
  VISUAL_SCREENS_FILE,
  VisualCheckError,
  assertVisualWorkspace,
  inspectPng,
  loadVisualRefs,
  markdownCode,
  validateMaskSelectors,
  validateRoute,
  validateScreenId,
  validateViewport,
  type LiveBaselineApproval,
  type ScreensVersion,
  type Viewport,
  type VisualScreenSpec,
} from './visual-check.ts';

export const VISUAL_BASELINES_DIR = 'visual-baselines';
export const VISUAL_BASELINES_MANIFEST = `${VISUAL_BASELINES_DIR}/manifest.json`;
export const VISUAL_BASELINE_LABEL = 'regression reference, not correctness oracle';
export const MAX_VISUAL_BASELINES = 500;
export const MAX_BASELINES_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_REPORT_BYTES = 32 * 1024 * 1024;
const MAX_LISTED = 5;

const MANIFEST_KEYS = new Set(['version', 'baselines']);
const ENTRY_KEYS = new Set([
  'screen_id',
  'sha256',
  'approved_by',
  'approved_at',
  'app_build',
  'route',
  'viewport',
  'mask_selectors',
  'actor',
  'label',
]);
const SHA256_RE = /^[0-9a-f]{64}$/;

/** What a screenshot shows. A baseline holds only for the declaration it was approved with. */
type Declaration = { route: string; viewport: Viewport; mask_selectors: string[]; actor?: string };

export type VisualBaselineEntry = LiveBaselineApproval &
  Declaration & {
    screen_id: string;
    label: typeof VISUAL_BASELINE_LABEL;
  };

/** A baseline whose bytes, approval and declaration were checked. */
export type ApprovedBaseline = { png: Buffer; approval: LiveBaselineApproval };

export type ApprovedVisualBaseline = {
  baseline: VisualBaselineEntry;
  /** Both relative to the control folder. */
  png_file: string;
  manifest_file: string;
  replaced: boolean;
  warnings: string[];
};

export type ListedVisualBaseline = VisualBaselineEntry & {
  /** `ready`: the reference of the next comparison. `refused`: a comparison of this screen fails. */
  status: 'ready' | 'not_used' | 'refused';
  detail: string | null;
};

export type VisualBaselineList = {
  baselines: ListedVisualBaseline[];
  /** PNG files that nobody approved; while one is there, every comparison that uses the store is refused. */
  unapproved_files: string[];
};

type Store = { control: string | null; entries: VisualBaselineEntry[]; unapproved: string[] };

function fail(message: string): never {
  throw new VisualCheckError(message);
}

/** Run a shared helper and report its refusal as a visual check error (CLI exit 3). */
function guarded<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof VisualCheckError) throw error;
    fail(error instanceof Error ? error.message : String(error));
  }
}

const pngFile = (screenId: string): string => `${VISUAL_BASELINES_DIR}/${screenId}.png`;

function shortList(values: readonly string[]): string {
  const shown = values.slice(0, MAX_LISTED).map((value) => JSON.stringify(value.slice(0, 80))).join(', ');
  return values.length > MAX_LISTED ? `${shown} and ${values.length - MAX_LISTED} more` : shown;
}

/** True for a real directory, false for an absent one; anything else is refused. */
function isRealDirectory(abs: string, label: string): boolean {
  const stat = guarded(() => fs.lstatSync(abs, { throwIfNoEntry: false }));
  if (!stat) return false;
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail(`${label} must be a real directory, not a symlink (refused)`);
  return true;
}

// ---------------------------------------------------------------- manifest

function timestamp(value: unknown, label: string): string {
  const parsed = typeof value === 'string' ? new Date(value) : null;
  if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString() !== value) fail(`${label} must be an ISO-8601 UTC timestamp`);
  return value as string;
}

function sha256(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SHA256_RE.test(value)) fail(`${label} must be a lowercase hex SHA-256`);
  return value;
}

function validateDeclaration(raw: Record<string, unknown>, maskSelectors: unknown, at: string): Declaration {
  // Both have a default in screens.json; here they are a record and must be there.
  if (raw.viewport === undefined || maskSelectors === undefined) fail(`${at} must have a viewport and its mask selectors`);
  if (raw.actor !== undefined && !isActorName(raw.actor)) fail(`${at}.actor must be an actor name`);
  return {
    route: validateRoute(raw.route, `${at}.route`),
    viewport: validateViewport(raw.viewport, `${at}.viewport`),
    mask_selectors: validateMaskSelectors(maskSelectors, `${at} mask selectors`),
    ...(raw.actor === undefined ? {} : { actor: raw.actor as string }),
  };
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

function parseBoundedJson(bytes: Buffer, label: string): Record<string, unknown> {
  const raw = guarded(() => parseStrictJson(bytes, label));
  const forbidden = prototypeKeyPath(raw);
  if (forbidden) fail(`${label} contains forbidden prototype key ${forbidden}`);
  if (!isObject(raw)) fail(`${label} must be a JSON object`);
  return raw;
}

function onlyKeys(value: Record<string, unknown>, allowed: Set<string>, label: string): void {
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length > 0) fail(`${label} has unknown field(s) ${shortList(unknown)}`);
}

function parseManifest(bytes: Buffer): VisualBaselineEntry[] {
  const label = VISUAL_BASELINES_MANIFEST;
  const raw = parseBoundedJson(bytes, label);
  onlyKeys(raw, MANIFEST_KEYS, label);
  if (raw.version !== 1) fail(`${label} version must be 1`);
  if (!Array.isArray(raw.baselines) || raw.baselines.length > MAX_VISUAL_BASELINES) {
    fail(`${label} baselines must be an array of at most ${MAX_VISUAL_BASELINES} entries`);
  }
  const seen = new Set<string>();
  return raw.baselines.map((entry: unknown, index): VisualBaselineEntry => {
    const at = `${label} baselines[${index}]`;
    if (!isObject(entry)) fail(`${at} must be an object`);
    onlyKeys(entry, ENTRY_KEYS, at);
    const screenId = validateScreenId(entry.screen_id, `${at}.screen_id`);
    if (seen.has(screenId)) fail(`${at}.screen_id ${JSON.stringify(screenId)} is listed twice`);
    seen.add(screenId);
    const approver = approverProblem(entry.approved_by);
    if (approver) fail(`${at}.approved_by ${approver}`);
    if (entry.label !== VISUAL_BASELINE_LABEL) fail(`${at}.label must be ${JSON.stringify(VISUAL_BASELINE_LABEL)}`);
    if (entry.app_build !== undefined && guarded(() => validateAppBuild(entry.app_build as string, `${at}.app_build`)) !== entry.app_build) {
      fail(`${at}.app_build must not start or end with white space`);
    }
    return {
      screen_id: screenId,
      sha256: sha256(entry.sha256, `${at}.sha256`),
      approved_by: entry.approved_by as string,
      approved_at: timestamp(entry.approved_at, `${at}.approved_at`),
      ...(entry.app_build === undefined ? {} : { app_build: entry.app_build as string }),
      ...validateDeclaration(entry, entry.mask_selectors, at),
      label: VISUAL_BASELINE_LABEL,
    };
  });
}

/** Read the manifest and the file names of the store; a link in it is refused. The PNG bytes are read per entry, in `readBaselinePng`. */
function readStore(ws: string): Store {
  const control = controlDirFor(ws);
  if (!isRealDirectory(control, 'the control folder of the workspace')) return { control: null, entries: [], unapproved: [] };
  const folder = path.join(control, VISUAL_BASELINES_DIR);
  if (!isRealDirectory(folder, VISUAL_BASELINES_DIR)) return { control, entries: [], unapproved: [] };
  const bytes = guarded(() => readOptionalRegularFileBytes(control, VISUAL_BASELINES_MANIFEST, { maxBytes: MAX_BASELINES_MANIFEST_BYTES }));
  const entries = bytes === null ? [] : parseManifest(bytes);
  const approved = new Set(entries.map((entry) => `${entry.screen_id}.png`));
  const files = guarded(() => fs.readdirSync(folder, { withFileTypes: true }));
  const links = files.filter((file) => file.isSymbolicLink()).map((file) => file.name).sort();
  if (links.length > 0) fail(`${VISUAL_BASELINES_DIR} must not hold a symlink: ${shortList(links)} (refused); delete the link`);
  const unapproved = files.map((file) => file.name).filter((name) => /\.png$/i.test(name) && !approved.has(name)).sort();
  return { control, entries, unapproved };
}

/** The approved bytes of one entry; anything else at its place is refused. */
function readBaselinePng(control: string, entry: VisualBaselineEntry): Buffer {
  const file = pngFile(entry.screen_id);
  const bytes = guarded(() => readOptionalRegularFileBytes(control, file, { maxBytes: MAX_PNG_BYTES }));
  if (bytes === null) fail(`${file} is missing, but its approval is in the manifest (refused)`);
  const info = inspectPng(bytes, file);
  if (info.sha256 !== entry.sha256) fail(`${file} is not the picture that was approved: its SHA-256 differs from the manifest (refused)`);
  if (info.width !== entry.viewport.width || info.height !== entry.viewport.height) {
    fail(`${file} is ${info.width}x${info.height}, not the approved viewport ${entry.viewport.width}x${entry.viewport.height} (refused)`);
  }
  return bytes;
}

/** The names of the declaration fields that differ. */
function drift(before: Declaration, now: Declaration): string[] {
  const fields: Array<[string, unknown, unknown]> = [
    ['route', before.route, now.route],
    ['viewport', [before.viewport.width, before.viewport.height], [now.viewport.width, now.viewport.height]],
    ['mask_selectors', before.mask_selectors, now.mask_selectors],
    ['actor', before.actor ?? null, now.actor ?? null],
  ];
  return fields.filter(([, a, b]) => JSON.stringify(a) !== JSON.stringify(b)).map(([name]) => name);
}

function driftProblem(entry: VisualBaselineEntry, screen: VisualScreenSpec): string | null {
  const changed = drift(entry, screen);
  return changed.length === 0 ? null : `it was approved for another ${changed.join(', ')} than ${VISUAL_SCREENS_FILE} declares now; approve the screen again`;
}

/** Only a version 2 screen without a current design is compared with a baseline. */
const usesBaseline = (screen: VisualScreenSpec): boolean => screen.design_status === 'stale' || screen.design_status === 'none';

// ---------------------------------------------------------------- comparison

/**
 * The approved baselines for the screens of one comparison: verified bytes for
 * every screen that has a baseline and no current design. A screen without an
 * entry is absent from the map (Step 2 skips it). The bytes of every other
 * entry must still be the approved ones too: next to a current design, of a
 * screen that `--screen` left out, and of one that is no longer declared.
 */
export function approvedBaselinesFor(ws: string, screens: readonly VisualScreenSpec[]): ReadonlyMap<string, ApprovedBaseline> {
  const { control, entries, unapproved } = readStore(ws);
  if (unapproved.length > 0) {
    fail(`${VISUAL_BASELINES_DIR} has PNG file(s) that nobody approved: ${shortList(unapproved)} (refused); approve the screen or delete the file`);
  }
  const compared = new Map(screens.filter(usesBaseline).map((screen) => [screen.screen_id, screen]));
  const baselines = new Map<string, ApprovedBaseline>();
  for (const entry of entries) {
    const png = readBaselinePng(control, entry);
    const screen = compared.get(entry.screen_id);
    if (!screen) continue;
    const problem = driftProblem(entry, screen);
    if (problem) fail(`the live baseline of ${screen.screen_id} is refused: ${problem}`);
    const { sha256: sha, approved_by, approved_at, app_build } = entry;
    baselines.set(screen.screen_id, { png, approval: { sha256: sha, approved_by, approved_at, ...(app_build === undefined ? {} : { app_build }) } });
  }
  return baselines;
}

// ---------------------------------------------------------------- approval

/** What the latest visual check recorded for one screen, and the PNG it wrote. */
function latestCapture(ws: string, screen: VisualScreenSpec, version: ScreensVersion): { png: Buffer; sha256: string; findings: string[] } {
  const again = 'run visual-check again and look at the new screenshot before you approve it';
  const reportBytes = guarded(() => readOptionalRegularFileBytes(ws, VISUAL_REPORT_JSON, { maxBytes: MAX_REPORT_BYTES }));
  if (reportBytes === null) fail(`${VISUAL_REPORT_JSON} does not exist: run visual-check first`);
  const report = parseBoundedJson(reportBytes, VISUAL_REPORT_JSON);
  if (report.schema_version !== version) fail(`${VISUAL_REPORT_JSON} does not belong to the current ${VISUAL_SCREENS_FILE}: ${again}`);
  if (report.status !== 'ok' && report.status !== 'advisory_findings') fail(`${VISUAL_REPORT_JSON} is not the report of a finished check: ${again}`);
  const listed = Array.isArray(report.screens) ? report.screens.filter((entry) => isObject(entry) && entry.screen_id === screen.screen_id) : [];
  if (listed.length !== 1) fail(`${VISUAL_REPORT_JSON} has no single capture of ${screen.screen_id}: ${again}`);
  const entry = listed[0] as Record<string, unknown>;
  const at = `${VISUAL_REPORT_JSON} entry of ${screen.screen_id}`;
  const recorded = sha256(entry.live_sha256, `${at} live_sha256`);
  const masks = Array.isArray(entry.masks_applied) ? entry.masks_applied.map((mask) => (isObject(mask) ? mask.selector : mask)) : undefined;
  const changed = drift(validateDeclaration(entry, masks, at), screen);
  if (changed.length > 0) fail(`${VISUAL_SCREENS_FILE} declares another ${changed.join(', ')} for ${screen.screen_id} than the latest capture: ${again}`);
  if (!Array.isArray(entry.findings)) fail(`${at} findings must be an array`);
  const names: readonly string[] = [...SANITY_CHECKS, ...PAGE_SIGNAL_CHECKS];
  const findings = names.filter((name) => (entry.findings as unknown[]).some((finding) => isObject(finding) && finding.check === name));

  const file = `${VISUAL_EVIDENCE_DIR}/${screen.screen_id}.png`;
  if (entry.live_screenshot_ref !== file) fail(`${at} live_screenshot_ref must be ${file} (refused); ${again}`);
  const png = guarded(() => readOptionalRegularFileBytes(ws, file, { maxBytes: MAX_PNG_BYTES }));
  if (png === null) fail(`${file} does not exist: ${again}`);
  const info = inspectPng(png, file);
  if (info.sha256 !== recorded) fail(`${file} is not the screenshot in ${VISUAL_REPORT_JSON}: its SHA-256 differs (refused); ${again}`);
  if (info.width !== screen.viewport.width || info.height !== screen.viewport.height) {
    fail(`${file} is ${info.width}x${info.height}, not the declared viewport (refused); ${again}`);
  }
  return { png, sha256: info.sha256, findings };
}

/** Put a file back as it was; returns the problem instead of throwing, so the first error stays the reported one. */
function restore(control: string, file: string, previous: Buffer | null): string | null {
  try {
    if (previous === null) unlinkRegularFile(control, file);
    else writeRegularFileAtomic(control, file, previous);
    return null;
  } catch (error) {
    return `${file} could not be restored: ${(error as Error).message}`;
  }
}

/** Remove the folder that a failed approval created, unless somebody else put a file there meanwhile. */
function removeEmptyStore(folder: string): string | null {
  try {
    fs.rmdirSync(folder);
    return null;
  } catch (error) {
    if (['ENOTEMPTY', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) return null;
    return `${VISUAL_BASELINES_DIR} could not be removed: ${(error as Error).message}`;
  }
}

/**
 * Approve the screenshot of the latest visual check as the live baseline of one
 * screen, in the name of a person. It replaces an earlier baseline of the same
 * screen, also a changed or unapproved file at its place. Both files are written
 * or, after an error, neither.
 */
export function approveVisualBaseline(
  workspaceDir: string,
  screenId: string,
  opts: { approvedBy?: string; appBuild?: string; now?: () => Date } = {},
): ApprovedVisualBaseline {
  const approvedBy = opts.approvedBy ?? DEFAULT_APPROVER;
  const approver = approverProblem(approvedBy);
  if (approver) fail(`--by ${approver}`);
  const appBuild = guarded(() => validateAppBuild(opts.appBuild, '--app-build'));
  const ws = assertVisualWorkspace(workspaceDir);
  validateScreenId(screenId, '--screen');
  const refs = loadVisualRefs(ws);
  const screen = refs.status === 'loaded' ? refs.screens.find((entry) => entry.screen_id === screenId) : undefined;
  if (refs.status !== 'loaded' || !screen) fail(`${VISUAL_SCREENS_FILE} does not declare a screen ${JSON.stringify(screenId)}`);
  const capture = latestCapture(ws, screen, refs.schema_version);
  const { control, entries, unapproved } = readStore(ws);
  if (control === null) fail('the workspace has no control folder: create the workspace with the init command first');

  const baseline: VisualBaselineEntry = {
    screen_id: screenId,
    sha256: capture.sha256,
    approved_by: approvedBy,
    approved_at: (opts.now?.() ?? new Date()).toISOString(),
    ...(appBuild === undefined ? {} : { app_build: appBuild }),
    route: screen.route,
    viewport: { width: screen.viewport.width, height: screen.viewport.height },
    mask_selectors: [...screen.mask_selectors],
    ...(screen.actor === undefined ? {} : { actor: screen.actor }),
    label: VISUAL_BASELINE_LABEL,
  };
  const others = entries.filter((entry) => entry.screen_id !== screenId);
  if (others.length >= MAX_VISUAL_BASELINES) fail(`${VISUAL_BASELINES_MANIFEST} already has ${MAX_VISUAL_BASELINES} baselines`);
  const baselines = [...others, baseline].sort((a, b) => (a.screen_id < b.screen_id ? -1 : 1));
  const manifest = Buffer.from(`${JSON.stringify({ version: 1, baselines }, null, 2)}\n`);
  if (manifest.length > MAX_BASELINES_MANIFEST_BYTES) fail(`${VISUAL_BASELINES_MANIFEST} would exceed ${MAX_BASELINES_MANIFEST_BYTES} bytes`);

  const png = pngFile(screenId);
  const folder = path.join(control, VISUAL_BASELINES_DIR);
  const folderExisted = fs.existsSync(folder);
  const previousPng = guarded(() => readOptionalRegularFileBytes(control, png, { maxBytes: MAX_PNG_BYTES }));
  const previousManifest = guarded(() =>
    readOptionalRegularFileBytes(control, VISUAL_BASELINES_MANIFEST, { maxBytes: MAX_BASELINES_MANIFEST_BYTES }),
  );
  try {
    writeRegularFileAtomic(control, png, capture.png);
    writeRegularFileAtomic(control, VISUAL_BASELINES_MANIFEST, manifest);
  } catch (error) {
    const problems = [restore(control, png, previousPng), restore(control, VISUAL_BASELINES_MANIFEST, previousManifest)].filter(Boolean);
    if (!folderExisted && problems.length === 0) problems.push(...[removeEmptyStore(folder)].filter(Boolean));
    fail(`the baseline of ${screenId} was not approved: ${(error as Error).message}${problems.length > 0 ? `; ${problems.join('; ')}` : ''}`);
  }

  const warnings: string[] = [];
  if (capture.findings.length > 0) {
    warnings.push(`Step 1 found problems on this screenshot (${capture.findings.join(', ')}): the baseline shows them too, and no comparison with it will report them`);
  }
  if (!usesBaseline(screen)) warnings.push('the screen has a current design, so Step 2 compares with that design and not with this baseline');
  const otherFiles = unapproved.filter((name) => name !== `${screenId}.png`);
  if (otherFiles.length > 0) warnings.push(`${VISUAL_BASELINES_DIR} still has file(s) that nobody approved, so comparisons are refused: ${shortList(otherFiles)}`);
  return {
    baseline,
    png_file: png,
    manifest_file: VISUAL_BASELINES_MANIFEST,
    replaced: previousPng !== null || others.length !== entries.length,
    warnings,
  };
}

// ---------------------------------------------------------------- list

/** Every approved baseline and whether the next comparison would accept it. Writes nothing. */
export function listVisualBaselines(workspaceDir: string): VisualBaselineList {
  const ws = assertVisualWorkspace(workspaceDir);
  const { control, entries, unapproved } = readStore(ws);
  const refs = loadVisualRefs(ws);
  const screens = new Map((refs.status === 'loaded' ? refs.screens : []).map((screen) => [screen.screen_id, screen]));
  const inspect = (entry: VisualBaselineEntry): Pick<ListedVisualBaseline, 'status' | 'detail'> => {
    try {
      readBaselinePng(control, entry);
    } catch (error) {
      return { status: 'refused', detail: (error as Error).message };
    }
    const screen = screens.get(entry.screen_id);
    if (!screen) return { status: 'not_used', detail: `${VISUAL_SCREENS_FILE} does not declare this screen` };
    if (!usesBaseline(screen)) return { status: 'not_used', detail: 'the screen has a current design' };
    const problem = driftProblem(entry, screen);
    return problem ? { status: 'refused', detail: problem } : { status: 'ready', detail: null };
  };
  return { baselines: entries.map((entry) => ({ ...entry, ...inspect(entry) })), unapproved_files: unapproved };
}

export function renderVisualBaselinesMarkdown(list: VisualBaselineList): string {
  const cell = (value: string): string => markdownCode(value, { cell: true });
  const lines = ['# Approved live baselines', '', `Label: ${VISUAL_BASELINE_LABEL}.`, ''];
  if (list.baselines.length === 0) lines.push('No baseline is approved.');
  else {
    lines.push('| Screen | Status | Route | Viewport | Actor | SHA-256 | Approved by | Approved at | App build | Note |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const entry of list.baselines) {
      lines.push(
        `| ${[
          cell(entry.screen_id),
          entry.status.replace('_', ' '),
          cell(entry.route),
          `${entry.viewport.width}x${entry.viewport.height}`,
          entry.actor === undefined ? 'guest' : cell(entry.actor),
          cell(`${entry.sha256.slice(0, 12)}...`),
          cell(entry.approved_by),
          entry.approved_at,
          entry.app_build === undefined ? '-' : cell(entry.app_build),
          entry.detail === null ? '-' : cell(entry.detail),
        ].join(' | ')} |`,
      );
    }
  }
  if (list.unapproved_files.length > 0) {
    lines.push('', `Refused, nobody approved these files: ${list.unapproved_files.slice(0, 50).map((name) => markdownCode(name)).join(', ')}`);
  }
  return lines.join('\n');
}
