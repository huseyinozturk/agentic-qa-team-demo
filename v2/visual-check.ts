// Standalone, design-driven visual ("human-eye") testing, Step 1: capture and
// three zero-token sanity checks (docs/adr/visual-human-eye-testing.md).
//
// Real: a team declares the screens to inspect in
// `<workspace>/inputs/visual-refs/screens.json`, each with a reference design
// PNG exported from its design tool. For every declared screen a sandboxed
// Playwright worker (v2/visual-capture-worker.ts, inside the runner jail)
// opens the route at the declared viewport and captures a live PNG; the host
// ingests it into `<workspace>/work/visual-evidence/` and evaluates three
// sanity checks (broken images, horizontal overflow, blank page) on raw page
// telemetry. Step 1 makes zero model calls.
//
// `screens.json` version 2 (Phase 2 of docs/adr/startup-onboarding-roadmap.md)
// adds `design_status` per screen: `current` (the design counts), `stale` (it is
// kept, and never compared) or `none`. Every version 2 screen gets the sanity
// checks plus two more, console errors and 5xx responses. Version 1 behaves as
// before: every screen has a design and gets the three checks.
//
// Boundaries:
// - Standalone: the 9-role functional pipeline, its schemas, AST mapping and
//   the frozen e2e harness are untouched; nothing here writes outside
//   `work/visual-evidence/` (never `work/evidence/`).
// - A live baseline (v2/visual-baselines.ts) is only read here, and only for
//   Step 2. A visual check never creates, changes or approves one.
// - No visual references means a clean `$0` skip. A symlinked, special or
//   corrupt `inputs/visual-refs/` or `screens.json` fails closed.
// - Advisory only: findings never change a functional run's result, never
//   create inbox decisions and never fail an exit code. Exit 3 is reserved
//   for invalid input, a security refusal or a capture infrastructure error.
// - A screen may name an `actor` of the target profile: it is then captured
//   signed in (v2/orchestrator/capture-session.ts), or the check fails. No
//   session data and no credential reaches the evidence folder.
// - Step 2 (v2/visual-compare.ts) is opt-in through `compare`: without it
//   nothing here loads the comparison module and the check stays `$0`.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { ROOT } from '../control/lib.ts';
import { redact } from '../scripts/redact.ts';
import { runSandboxedCommand, selectSandboxBackend } from './adapters/sandbox-backend.ts';
import { buildRunnerEnv, runnerJailSpec } from './broker/tools.ts';
import { scrubSecrets } from './orchestrator/actor-env.ts';
import { CAPTURE_WORKER_FILES, resolveCaptureActor, runSignedInWorker, type CaptureActor } from './orchestrator/capture-session.ts';
import type { EngineOutcome } from './orchestrator/engine.ts';
import { readOptionalRegularFileBytes, writeRegularFile } from './orchestrator/safe-fs.ts';
import { stageIndex } from './orchestrator/stages.ts';
import { assertTargetEgress, startTargetProxy, type ActiveTargetProxy } from './orchestrator/target-egress.ts';
import { isActorName, loadBuiltinTokenMartProfile, loadEffectiveProfile, type TargetProfile } from './profile.ts';
import { cleanPageText, safePagePath, safePageText } from './visual-page-text.ts';
// Types only: the comparison and baseline modules import this one, so they are
// loaded lazily (and only when `compare` is set) to keep the import graph acyclic.
import type { ApprovedBaseline } from './visual-baselines.ts';
import type {
  VisualComparisonRecord,
  VisualComparisonResult,
  VisualCompareRunOptions,
  VisualCompareScreenInput,
} from './visual-compare.ts';

// ---------------------------------------------------------------- constants

export const VISUAL_REFS_DIR = 'inputs/visual-refs';
export const VISUAL_SCREENS_FILE = `${VISUAL_REFS_DIR}/screens.json`;
export const VISUAL_EVIDENCE_DIR = 'work/visual-evidence';
export const VISUAL_REPORT_JSON = `${VISUAL_EVIDENCE_DIR}/report.json`;
export const VISUAL_REPORT_MD = `${VISUAL_EVIDENCE_DIR}/report.md`;
export const VISUAL_CAPTURE_WORKER = path.join(ROOT, 'v2', 'visual-capture-worker.ts');

export const MAX_SCREENS_JSON_BYTES = 2 * 1024 * 1024;
export const MAX_PNG_BYTES = 10 * 1024 * 1024;
export const MAX_PNG_DIMENSION = 10_000;
export const MAX_SCREENS = 50;
export const MAX_SCREEN_ID_LENGTH = 64;
export const MAX_ROUTE_LENGTH = 2048;
export const MAX_DESIGN_REF_LENGTH = 255;
export const MAX_DESIGN_REF_DEPTH = 8;
export const MAX_TITLE_LENGTH = 120;
export const MAX_MASK_SELECTORS = 32;
export const MAX_MASK_SELECTOR_LENGTH = 512;
export const MIN_VIEWPORT_SIDE = 240;
export const MAX_VIEWPORT_SIDE = 4096;
export const DEFAULT_VIEWPORT: Readonly<Viewport> = Object.freeze({ width: 1280, height: 800 });
export const DEFAULT_OVERFLOW_TOLERANCE_PX = 2;
export const MAX_TELEMETRY_ELEMENTS = 500;
export const MAX_TELEMETRY_SRC_LENGTH = 2048;
export const MAX_FINDING_EVIDENCE = 10;
/** Different console errors or failed requests a capture may hand over per screen; the counts can be higher. */
export const MAX_PAGE_SIGNALS = 20;
const MAX_PAGE_SIGNAL_COUNT = 10_000;
/** Before it is cleaned and cut; a placeholder can be longer than the value it replaced. */
const MAX_RAW_SIGNAL_LENGTH = 40_000;
export const VISUAL_CAPTURE_TIMEOUT_MS = 120_000;

const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
// Control, format, surrogate, line/paragraph separators, default-ignorable
// (invisible) characters and any whitespace other than a plain space.
const FORBIDDEN_TEXT_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]|[^\S ]/u;
const SCREEN_ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const DESIGN_REF_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const TELEMETRY_TAG_RE = /^[a-z][a-z0-9-]*$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const TOP_LEVEL_KEYS = new Set(['schema_version', 'screens']);
const SCREEN_KEYS = new Set(['screen_id', 'route', 'design_ref', 'viewport', 'mask_selectors', 'title', 'actor']);
const SCREEN_KEYS_V2 = new Set([...SCREEN_KEYS, 'design_status']);
const VIEWPORT_KEYS = new Set(['width', 'height']);

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND_CHUNK = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
// Allowed bit depths per PNG color type (PNG specification, IHDR).
const PNG_BIT_DEPTHS = new Map<number, number[]>([
  [0, [1, 2, 4, 8, 16]],
  [2, [8, 16]],
  [3, [1, 2, 4, 8]],
  [4, [8, 16]],
  [6, [8, 16]],
]);

// ---------------------------------------------------------------- types

export type Viewport = { width: number; height: number };

export const DESIGN_STATUSES = ['current', 'stale', 'none'] as const;
/** Whether a screen's design still says how the screen should look. Only a `current` one is ever compared. */
export type DesignStatus = (typeof DESIGN_STATUSES)[number];

/** One validated `screens.json` entry. */
export type VisualScreenSpec = {
  screen_id: string;
  route: string;
  /** Set for every screen of a version 2 file, absent in version 1, where every design is current. */
  design_status?: DesignStatus;
  /** Relative to `inputs/visual-refs/`, as declared. Version 2: absent for `none`, optional for `stale`. */
  design_ref?: string;
  viewport: Viewport;
  mask_selectors: string[];
  title: string | null;
  /** Signs in as this actor of the target profile first; absent for a guest screen. */
  actor?: string;
};

export type PngInfo = { width: number; height: number; bytes: number; sha256: string };

export type LoadedVisualScreen = VisualScreenSpec & { design?: PngInfo };

export type ScreensVersion = 1 | 2;

export type VisualRefsLoad =
  | { status: 'skipped'; reason: 'no_visual_refs' }
  | { status: 'loaded'; schema_version: ScreensVersion; screens: LoadedVisualScreen[] };

export type SanityCheckName = 'broken_images' | 'horizontal_overflow' | 'blank_page';
export const SANITY_CHECKS: readonly SanityCheckName[] = ['broken_images', 'horizontal_overflow', 'blank_page'];

/** The Step 1 checks that only version 2 screens get. */
export type PageSignalCheckName = 'console_errors' | 'server_errors';
export const PAGE_SIGNAL_CHECKS: readonly PageSignalCheckName[] = ['console_errors', 'server_errors'];
export type VisualCheckName = SanityCheckName | PageSignalCheckName;

/** What a page logged and which of its requests failed. The counts include what the bounded lists leave out. */
export type PageSignals = {
  /** `console.error` messages and uncaught exceptions. */
  console_errors: { count: number; messages: string[] };
  /** Responses with status 500 or higher: never a query, a header or a body. */
  server_errors: { count: number; responses: Array<{ method: string; path: string; status: number }> };
};

export type SanityTelemetry = {
  images: Array<{
    width: number;
    height: number;
    hidden: boolean;
    current_src: string;
    complete: boolean;
    natural_width: number;
  }>;
  media: Array<{ tag: string; width: number; height: number; hidden: boolean; empty: boolean }>;
  scroll_width: number;
  client_width: number;
  visible_text_length: number;
  root_element_count: number;
};

export type SanityCheckStatus = 'pass' | 'advisory';

export type SanityChecks = {
  broken_images: { status: SanityCheckStatus; visible_images: number; broken_count: number };
  horizontal_overflow: {
    status: SanityCheckStatus;
    scroll_width: number;
    client_width: number;
    tolerance_px: number;
    overflow_px: number;
  };
  blank_page: {
    status: SanityCheckStatus;
    visible_text_length: number;
    visible_media_count: number;
    root_element_count: number;
  };
};

export type PageSignalChecks = {
  console_errors: { status: SanityCheckStatus; error_count: number };
  server_errors: { status: SanityCheckStatus; response_count: number };
};

export type VisualFinding = {
  check: VisualCheckName;
  severity: 'advisory';
  message: string;
  evidence: string[];
};

export type MaskApplied = { selector: string; matched: number };

/** What a capture hands back; the PNG itself is read by the host from `screenshotPath`. */
export type CaptureOutput = {
  final_url: string;
  telemetry: unknown;
  masks_applied: MaskApplied[];
  /** Required for a version 2 screen and refused for a version 1 one. */
  page_signals?: PageSignals;
};

export type CaptureRequest = {
  workspaceDir: string;
  webUrl: string;
  targetUrl: string;
  screen: VisualScreenSpec;
  /** A job-private temporary directory (the capture jail's only writable folder besides the runner's). */
  outDir: string;
  /** Where the capture must write the live PNG; the host reads exactly this file. */
  screenshotPath: string;
  /** Present for a screen with an actor: the capture signs in or fails. */
  signIn?: { profile: TargetProfile; actor: CaptureActor; apiUrl?: string };
  /** The run's egress proxy; present only for an approved remote target. */
  proxy?: ActiveTargetProxy;
};

export type CaptureScreenFn = (request: CaptureRequest) => Promise<unknown>;

/** Who approved which live screenshot as a baseline (v2/visual-baselines.ts). */
export type LiveBaselineApproval = { sha256: string; approved_by: string; approved_at: string; app_build?: string };

export type VisualReportStatus = 'ok' | 'advisory_findings' | 'skipped';

export type VisualScreenReport = {
  screen_id: string;
  title: string | null;
  route: string;
  /** The profile actor the screen was captured as; absent for a guest screen. */
  actor?: string;
  viewport: Viewport;
  /** Present in a version 2 report. */
  design_status?: DesignStatus;
  /** The declared design, if any; compared only when it is current (always in version 1). */
  design_ref?: string;
  design_sha256?: string;
  design_size?: { width: number; height: number };
  /** The approved live baseline that was the reference of Step 2. */
  live_baseline?: LiveBaselineApproval;
  live_screenshot_ref: string;
  live_sha256: string;
  live_size: { width: number; height: number };
  masks_applied: MaskApplied[];
  checks: SanityChecks & Partial<PageSignalChecks>;
  findings: VisualFinding[];
};

export type VisualCheckReport = {
  /** The version of the `screens.json` it reports on. */
  schema_version: ScreensVersion;
  status: VisualReportStatus;
  reason?: 'no_visual_refs';
  advisory_only: true;
  web_url: string | null;
  generated_at: string;
  summary: {
    screens_declared: number;
    screens_checked: number;
    screens_with_findings: number;
    findings_total: number;
    /** The page signal checks are listed in version 2 only. */
    findings_by_check: Record<SanityCheckName, number> & Partial<Record<PageSignalCheckName, number>>;
  };
  screens: VisualScreenReport[];
  /** Step 2 automated comparison (advisory); present only when it was requested and screens were checked. */
  comparison?: VisualComparisonResult;
};

export type VisualCheckResult = {
  status: VisualReportStatus;
  reason?: 'no_visual_refs';
  report: VisualCheckReport;
  markdown: string;
  /** Workspace-relative. */
  reportJsonPath: string;
  /** Workspace-relative. */
  reportMarkdownPath: string;
};

export type RunVisualCheckOptions = {
  workspaceDir: string;
  /** Defaults to `WEB_URL`, else `http://127.0.0.1:${WEB_PORT ?? 5173}`. */
  webUrl?: string;
  /** Screen ids to check; every one must be declared. Empty or omitted: all. */
  screens?: string[];
  /** Allow an https target that the target profile allowlists; without it only loopback is reachable. */
  allowRemoteTarget?: boolean;
  /** Injected capture (tests); defaults to the jailed Playwright worker. */
  captureScreen?: CaptureScreenFn;
  overflowTolerancePx?: number;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  /**
   * Step 2: compare each live PNG with its current design or its approved live
   * baseline through a pluggable adapter (v2/visual-compare.ts). Omitted: Step 1
   * only, `$0`.
   */
  compare?: VisualCompareRunOptions;
};

/** Invalid input, a security refusal or a capture infrastructure error (CLI exit 3). */
export class VisualCheckError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VisualCheckError';
  }
}

// ---------------------------------------------------------------- small helpers

function fail(message: string): never {
  throw new VisualCheckError(message);
}

function quote(value: unknown): string {
  return JSON.stringify(String(value).slice(0, 80));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function findPrototypeKey(value: unknown, label: string): string | null {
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

function assertOnlyKeys(value: Record<string, unknown>, allowed: Set<string>, label: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(`${label} has unknown field ${quote(key)} (allowed: ${[...allowed].join(', ')})`);
  }
}

function sha256Hex(bytes: Buffer | string): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function isInsideOrEqual(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The Step 1 checks a report of this version lists. */
function checksOf(version: ScreensVersion): readonly VisualCheckName[] {
  return version === 1 ? SANITY_CHECKS : [...SANITY_CHECKS, ...PAGE_SIGNAL_CHECKS];
}

// ---------------------------------------------------------------- PNG

/**
 * Prove `bytes` is a complete PNG: the 8-byte signature, a first 13-byte IHDR
 * chunk with a matching CRC, legal header fields, both sides in
 * `1..MAX_PNG_DIMENSION`, and a final IEND chunk (a truncated file fails).
 */
export function inspectPng(bytes: Buffer, label: string, opts: { maxBytes?: number } = {}): PngInfo {
  const maxBytes = opts.maxBytes ?? MAX_PNG_BYTES;
  if (!Buffer.isBuffer(bytes)) fail(`${label} is not a byte buffer`);
  if (bytes.length > maxBytes) fail(`${label} exceeds the ${maxBytes} byte limit`);
  // signature + IHDR (4 length + 4 type + 13 data + 4 CRC) + IEND (12)
  if (bytes.length < PNG_SIGNATURE.length + 25 + PNG_IEND_CHUNK.length) fail(`${label} is too small to be a PNG`);
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) fail(`${label} is not a PNG (bad signature)`);
  if (bytes.readUInt32BE(8) !== 13 || bytes.toString('latin1', 12, 16) !== 'IHDR') {
    fail(`${label} is not a PNG (the first chunk must be a 13-byte IHDR)`);
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (width < 1 || width > MAX_PNG_DIMENSION || height < 1 || height > MAX_PNG_DIMENSION) {
    fail(`${label} has unsupported dimensions ${width}x${height} (each side must be 1..${MAX_PNG_DIMENSION})`);
  }
  const bitDepth = bytes[24];
  const colorType = bytes[25];
  if (!(PNG_BIT_DEPTHS.get(colorType) ?? []).includes(bitDepth)) {
    fail(`${label} has an invalid IHDR color type ${colorType} / bit depth ${bitDepth}`);
  }
  if (bytes[26] !== 0 || bytes[27] !== 0 || (bytes[28] !== 0 && bytes[28] !== 1)) {
    fail(`${label} has an invalid IHDR compression, filter or interlace method`);
  }
  if (zlib.crc32(bytes.subarray(12, 29)) !== bytes.readUInt32BE(29)) fail(`${label} has a corrupt IHDR chunk (CRC mismatch)`);
  if (!bytes.subarray(bytes.length - PNG_IEND_CHUNK.length).equals(PNG_IEND_CHUNK)) {
    fail(`${label} does not end with an IEND chunk (truncated or trailing data)`);
  }
  return { width, height, bytes: bytes.length, sha256: sha256Hex(bytes) };
}

// ---------------------------------------------------------------- screens.json

function validateSingleLine(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== 'string') fail(`${label} must be a string`);
  if (value.trim() === '') fail(`${label} must not be empty`);
  if (value.length > maxLength) fail(`${label} must be at most ${maxLength} characters`);
  if (FORBIDDEN_TEXT_RE.test(value)) fail(`${label} must be a single line without control or invisible characters`);
  return value;
}

export function validateScreenId(value: unknown, label = 'screen_id'): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_SCREEN_ID_LENGTH || !SCREEN_ID_RE.test(value)) {
    fail(`${label} must be lowercase kebab-case (${SCREEN_ID_RE.source}), at most ${MAX_SCREEN_ID_LENGTH} characters (got ${quote(value)})`);
  }
  return value;
}

/** A single-line, app-relative path: one leading "/", no traversal, protocol or host. */
export function validateRoute(value: unknown, label = 'route'): string {
  validateSingleLine(value, label, MAX_ROUTE_LENGTH);
  const route = value as string;
  if (route.includes(' ')) fail(`${label} must not contain spaces`);
  if (!route.startsWith('/') || route.startsWith('//')) fail(`${label} must be an app-relative path starting with a single "/"`);
  if (route.includes('\\')) fail(`${label} must not contain a backslash`);
  if (route.includes('..') || /%(?:2e|2f|5c)/i.test(route)) fail(`${label} must not contain ".." or encoded dots or slashes`);
  if (route.includes('://')) fail(`${label} must not contain a protocol or host`);
  return route;
}

export function validateDesignRef(value: unknown, label = 'design_ref'): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_DESIGN_REF_LENGTH) {
    fail(`${label} must be a non-empty relative path of at most ${MAX_DESIGN_REF_LENGTH} characters`);
  }
  const segments = value.split('/');
  if (segments.length > MAX_DESIGN_REF_DEPTH || !segments.every((segment) => DESIGN_REF_SEGMENT_RE.test(segment))) {
    fail(`${label} must be a relative path inside ${VISUAL_REFS_DIR}/ made of [A-Za-z0-9._-] segments (no "..", no leading dot, got ${quote(value)})`);
  }
  if (!/\.png$/i.test(value)) fail(`${label} must name a .png file (got ${quote(value)})`);
  return value;
}

export function validateViewport(value: unknown, label: string): Viewport {
  if (value === undefined) return { ...DEFAULT_VIEWPORT };
  if (!isPlainObject(value)) fail(`${label} must be an object { width, height }`);
  assertOnlyKeys(value, VIEWPORT_KEYS, label);
  const side = (name: 'width' | 'height'): number => {
    const raw = value[name];
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < MIN_VIEWPORT_SIDE || raw > MAX_VIEWPORT_SIDE) {
      fail(`${label}.${name} must be an integer in ${MIN_VIEWPORT_SIDE}..${MAX_VIEWPORT_SIDE}`);
    }
    return raw;
  };
  return { width: side('width'), height: side('height') };
}

export function validateMaskSelectors(value: unknown, label: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail(`${label} must be an array of CSS selector strings`);
  if (value.length > MAX_MASK_SELECTORS) fail(`${label} must list at most ${MAX_MASK_SELECTORS} selectors`);
  return value.map((item, index) => {
    const selector = validateSingleLine(item, `${label}[${index}]`, MAX_MASK_SELECTOR_LENGTH);
    // Masks are plain CSS: a Playwright engine chain (">>") is refused.
    if (selector.includes('>>')) fail(`${label}[${index}] must be a plain CSS selector (no ">>" engine chains)`);
    return selector.trim();
  });
}

/**
 * `design_status` and `design_ref` of a version 2 screen. A current design must
 * be there and a missing one must not be named, so nothing is left to guess; a
 * stale one may stay in the folder.
 */
function validateDesignFields(entry: Record<string, unknown>, at: string): Pick<VisualScreenSpec, 'design_status' | 'design_ref'> {
  const status = entry.design_status as DesignStatus;
  if (status === undefined) {
    fail(`${at}.design_status is required in version 2: ${DESIGN_STATUSES.join(', ')} (schema_version must be 1 for a file without it)`);
  }
  if (!DESIGN_STATUSES.includes(status)) fail(`${at}.design_status must be one of ${DESIGN_STATUSES.join(', ')} (got ${quote(status)})`);
  if (entry.design_ref === undefined) {
    if (status === 'current') fail(`${at}.design_ref is required when design_status is "current"`);
    return { design_status: status };
  }
  if (status === 'none') fail(`${at}.design_ref must not be set when design_status is "none"; use "stale" to keep an outdated design`);
  return { design_status: status, design_ref: validateDesignRef(entry.design_ref, `${at}.design_ref`) };
}

/** Validate a parsed `screens.json` document of version 1 or 2 (pure; no file access). */
export function validateScreensConfig(raw: unknown, label = 'screens.json'): VisualScreenSpec[] {
  const protoKey = findPrototypeKey(raw, label);
  if (protoKey) fail(`${label} contains forbidden prototype key ${protoKey}`);
  if (!isPlainObject(raw)) fail(`${label} must be a JSON object`);
  assertOnlyKeys(raw, TOP_LEVEL_KEYS, label);
  const version = raw.schema_version;
  if (version !== 1 && version !== 2) fail(`${label} schema_version must be 1 or 2`);
  const screens = raw.screens;
  if (!Array.isArray(screens) || screens.length === 0) fail(`${label} screens must be a non-empty array`);
  if (screens.length > MAX_SCREENS) fail(`${label} declares ${screens.length} screens (at most ${MAX_SCREENS})`);
  const seen = new Set<string>();
  return screens.map((entry, index) => {
    const at = `${label} screens[${index}]`;
    if (!isPlainObject(entry)) fail(`${at} must be an object`);
    assertOnlyKeys(entry, version === 1 ? SCREEN_KEYS : SCREEN_KEYS_V2, at);
    const screenId = validateScreenId(entry.screen_id, `${at}.screen_id`);
    if (seen.has(screenId)) fail(`${at}.screen_id ${quote(screenId)} is declared twice`);
    seen.add(screenId);
    const title = entry.title === undefined ? null : validateSingleLine(entry.title, `${at}.title`, MAX_TITLE_LENGTH).trim();
    if (entry.actor !== undefined && !isActorName(entry.actor)) fail(`${at}.actor must be the name of an actor in the target profile`);
    return {
      screen_id: screenId,
      route: validateRoute(entry.route, `${at}.route`),
      ...(version === 1 ? { design_ref: validateDesignRef(entry.design_ref, `${at}.design_ref`) } : validateDesignFields(entry, at)),
      viewport: validateViewport(entry.viewport, `${at}.viewport`),
      mask_selectors: validateMaskSelectors(entry.mask_selectors, `${at}.mask_selectors`),
      title,
      ...(entry.actor === undefined ? {} : { actor: entry.actor as string }),
    };
  });
}

// ---------------------------------------------------------------- workspace

/** An existing, real (non-symlink) workspace directory outside the repository. */
export function assertVisualWorkspace(workspaceDir: string): string {
  if (typeof workspaceDir !== 'string' || workspaceDir.trim() === '' || workspaceDir.includes('\0')) {
    fail('--workspace must be a non-empty path');
  }
  const abs = path.resolve(workspaceDir);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(abs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') fail(`workspace does not exist: ${abs}`);
    fail(`workspace is unreadable: ${errorMessage(error)}`);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail(`workspace must be a real directory, not a symlink: ${abs}`);
  const repoReal = fs.realpathSync(ROOT);
  const wsReal = fs.realpathSync(abs);
  if (isInsideOrEqual(repoReal, wsReal) || isInsideOrEqual(wsReal, repoReal)) {
    fail(`workspace must be outside the repository and must not contain it (got ${abs})`);
  }
  return abs;
}

function readWorkspaceBytes(ws: string, relative: string, maxBytes: number): Buffer | null {
  try {
    return readOptionalRegularFileBytes(ws, relative, { maxBytes });
  } catch (error) {
    fail(`${errorMessage(error)} (refused, fail-closed)`);
  }
}

/**
 * Load and validate `inputs/visual-refs/screens.json` and every design PNG it
 * names, a stale one too. A missing `inputs/`, `inputs/visual-refs/` or `screens.json` is a
 * clean skip; a symlink or non-regular entry in that path, corrupt JSON,
 * invalid UTF-8, an oversize file or an invalid design PNG throws.
 */
export function loadVisualRefs(workspaceDir: string): VisualRefsLoad {
  const ws = assertVisualWorkspace(workspaceDir);
  const bytes = readWorkspaceBytes(ws, VISUAL_SCREENS_FILE, MAX_SCREENS_JSON_BYTES);
  if (bytes === null) return { status: 'skipped', reason: 'no_visual_refs' };
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    fail(`${VISUAL_SCREENS_FILE} is not valid UTF-8`);
  }
  if (text.startsWith('﻿')) fail(`${VISUAL_SCREENS_FILE} must not start with a byte order mark`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    fail(`${VISUAL_SCREENS_FILE} is not valid JSON (corrupt, fail-closed)`);
  }
  const specs = validateScreensConfig(parsed, VISUAL_SCREENS_FILE);
  const screens = specs.map((spec): LoadedVisualScreen => {
    if (spec.design_ref === undefined) return spec;
    const relative = `${VISUAL_REFS_DIR}/${spec.design_ref}`;
    const designBytes = readWorkspaceBytes(ws, relative, MAX_PNG_BYTES);
    if (designBytes === null) fail(`${relative} (design_ref of ${spec.screen_id}) does not exist`);
    return { ...spec, design: inspectPng(designBytes, relative) };
  });
  return { status: 'loaded', schema_version: specs[0].design_status === undefined ? 1 : 2, screens };
}

/**
 * Resolve and validate the app's base URL. The runner jail reaches loopback
 * hosts only; `allowRemote` leaves that decision to `assertTargetEgress`.
 */
export function resolveVisualWebUrl(
  raw: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  opts: { allowRemote?: boolean; fallback?: string } = {},
): string {
  const envUrl = env.WEB_URL !== undefined && env.WEB_URL.trim() !== '' ? env.WEB_URL : undefined;
  const envPort = env.WEB_PORT !== undefined && env.WEB_PORT.trim() !== '' ? env.WEB_PORT : undefined;
  const value = raw ?? envUrl ?? (envPort === undefined ? opts.fallback : undefined) ?? `http://127.0.0.1:${envPort ?? '5173'}`;
  const label = raw !== undefined ? '--web-url' : 'WEB_URL';
  validateSingleLine(value, label, MAX_ROUTE_LENGTH);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    fail(`${label} is not a valid URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') fail(`${label} must use http or https`);
  if (url.username || url.password) fail(`${label} must not carry credentials`);
  if (url.search || url.hash) fail(`${label} must not carry a query or fragment`);
  if (!opts.allowRemote && !LOOPBACK_HOSTS.has(url.hostname)) {
    fail(`${label} must be a loopback host (127.0.0.1, localhost or [::1]): capture runs in the runner jail, which reaches loopback only`);
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/** The absolute URL of a route on the app; it must stay on the app's origin. */
export function resolveScreenUrl(webUrl: string, route: string): string {
  const base = new URL(webUrl);
  let target: URL;
  try {
    target = new URL(`${base.origin}${base.pathname.replace(/\/+$/, '')}${validateRoute(route)}`);
  } catch (error) {
    if (error instanceof VisualCheckError) throw error;
    fail(`route ${quote(route)} does not form a valid URL`);
  }
  if (target.origin !== base.origin || target.username || target.password) {
    fail(`security refusal: route ${quote(route)} leaves the app origin ${base.origin}`);
  }
  return target.href;
}

// ---------------------------------------------------------------- evaluator (pure)

function finiteNonNegative(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) fail(`telemetry ${label} must be a finite non-negative number`);
  return value;
}

function nonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) fail(`telemetry ${label} must be a non-negative integer`);
  return value;
}

function bool(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') fail(`telemetry ${label} must be a boolean`);
  return value;
}

function telemetryArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) fail(`telemetry ${label} must be an array`);
  if (value.length > MAX_TELEMETRY_ELEMENTS) fail(`telemetry ${label} lists more than ${MAX_TELEMETRY_ELEMENTS} elements`);
  return value;
}

/** Strictly validate raw capture telemetry (it comes from a jailed browser). */
export function parseSanityTelemetry(raw: unknown): SanityTelemetry {
  const protoKey = findPrototypeKey(raw, 'telemetry');
  if (protoKey) fail(`telemetry contains forbidden prototype key ${protoKey}`);
  if (!isPlainObject(raw)) fail('telemetry must be an object');
  assertOnlyKeys(
    raw,
    new Set(['images', 'media', 'scroll_width', 'client_width', 'visible_text_length', 'root_element_count']),
    'telemetry',
  );
  const images = telemetryArray(raw.images, 'images').map((item, index) => {
    const at = `images[${index}]`;
    if (!isPlainObject(item)) fail(`telemetry ${at} must be an object`);
    assertOnlyKeys(item, new Set(['width', 'height', 'hidden', 'current_src', 'complete', 'natural_width']), `telemetry ${at}`);
    if (typeof item.current_src !== 'string' || item.current_src.length > MAX_TELEMETRY_SRC_LENGTH) {
      fail(`telemetry ${at}.current_src must be a string of at most ${MAX_TELEMETRY_SRC_LENGTH} characters`);
    }
    return {
      width: finiteNonNegative(item.width, `${at}.width`),
      height: finiteNonNegative(item.height, `${at}.height`),
      hidden: bool(item.hidden, `${at}.hidden`),
      current_src: item.current_src,
      complete: bool(item.complete, `${at}.complete`),
      natural_width: nonNegativeInteger(item.natural_width, `${at}.natural_width`),
    };
  });
  const media = telemetryArray(raw.media, 'media').map((item, index) => {
    const at = `media[${index}]`;
    if (!isPlainObject(item)) fail(`telemetry ${at} must be an object`);
    assertOnlyKeys(item, new Set(['tag', 'width', 'height', 'hidden', 'empty']), `telemetry ${at}`);
    if (typeof item.tag !== 'string' || item.tag.length > 32 || !TELEMETRY_TAG_RE.test(item.tag)) {
      fail(`telemetry ${at}.tag must be a lowercase element name`);
    }
    return {
      tag: item.tag,
      width: finiteNonNegative(item.width, `${at}.width`),
      height: finiteNonNegative(item.height, `${at}.height`),
      hidden: bool(item.hidden, `${at}.hidden`),
      empty: bool(item.empty, `${at}.empty`),
    };
  });
  return {
    images,
    media,
    scroll_width: finiteNonNegative(raw.scroll_width, 'scroll_width'),
    client_width: finiteNonNegative(raw.client_width, 'client_width'),
    visible_text_length: nonNegativeInteger(raw.visible_text_length, 'visible_text_length'),
    root_element_count: nonNegativeInteger(raw.root_element_count, 'root_element_count'),
  };
}

/**
 * A broken image's source for a report: no query, fragment or credentials
 * (they can carry signed tokens), redacted, bounded; inline data is summarized.
 */
export function sanitizeImageSource(src: string): string {
  if (/^data:/i.test(src)) return 'data:(inline image)';
  let shown: string;
  try {
    const url = new URL(src);
    shown = `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    shown = '(unparsable source)';
  }
  const redacted = redact(shown).text;
  return redacted.length > 200 ? `${redacted.slice(0, 197)}...` : redacted;
}

const isShown = (item: { width: number; height: number; hidden: boolean }): boolean =>
  item.width > 0 && item.height > 0 && !item.hidden;

/**
 * Evaluate the three zero-token sanity checks on validated telemetry:
 * 1. broken_images: a visible image (box > 0) with a non-empty currentSrc
 *    that finished loading with naturalWidth 0.
 * 2. horizontal_overflow: document scrollWidth > clientWidth + tolerance
 *    (never innerWidth, which includes the scrollbar).
 * 3. blank_page: no visible text and no visible non-empty media, canvas, svg
 *    or form element (an empty root has neither).
 */
export function evaluateSanityChecks(
  raw: unknown,
  opts: { overflowTolerancePx?: number } = {},
): { checks: SanityChecks; findings: VisualFinding[] } {
  const tolerance = opts.overflowTolerancePx ?? DEFAULT_OVERFLOW_TOLERANCE_PX;
  if (typeof tolerance !== 'number' || !Number.isFinite(tolerance) || tolerance < 0) {
    fail('overflow tolerance must be a finite non-negative number of pixels');
  }
  const telemetry = parseSanityTelemetry(raw);
  const findings: VisualFinding[] = [];

  const visibleImages = telemetry.images.filter(isShown);
  const broken = visibleImages.filter((image) => image.current_src.trim() !== '' && image.complete && image.natural_width === 0);
  if (broken.length > 0) {
    findings.push({
      check: 'broken_images',
      severity: 'advisory',
      message: `${broken.length} visible image(s) failed to load (complete with naturalWidth 0)`,
      evidence: [...new Set(broken.map((image) => sanitizeImageSource(image.current_src)))].slice(0, MAX_FINDING_EVIDENCE),
    });
  }

  const overflowPx = Math.max(0, telemetry.scroll_width - telemetry.client_width);
  const overflowing = telemetry.scroll_width > telemetry.client_width + tolerance;
  if (overflowing) {
    findings.push({
      check: 'horizontal_overflow',
      severity: 'advisory',
      message: `the page scrolls horizontally: scrollWidth ${telemetry.scroll_width}px > clientWidth ${telemetry.client_width}px (+${tolerance}px tolerance)`,
      evidence: [],
    });
  }

  const visibleMedia = telemetry.media.filter((item) => isShown(item) && !item.empty);
  const blank = telemetry.visible_text_length === 0 && visibleMedia.length === 0;
  if (blank) {
    findings.push({
      check: 'blank_page',
      severity: 'advisory',
      message:
        telemetry.root_element_count === 0
          ? 'the page looks blank: the document body has no content'
          : 'the page looks blank: no visible text and no visible media, canvas, svg or form element',
      evidence: [],
    });
  }

  return {
    checks: {
      broken_images: { status: broken.length > 0 ? 'advisory' : 'pass', visible_images: visibleImages.length, broken_count: broken.length },
      horizontal_overflow: {
        status: overflowing ? 'advisory' : 'pass',
        scroll_width: telemetry.scroll_width,
        client_width: telemetry.client_width,
        tolerance_px: tolerance,
        overflow_px: overflowPx,
      },
      blank_page: {
        status: blank ? 'advisory' : 'pass',
        visible_text_length: telemetry.visible_text_length,
        visible_media_count: visibleMedia.length,
        root_element_count: telemetry.root_element_count,
      },
    },
    findings,
  };
}

function signalEntries<T>(value: unknown, listKey: string, label: string, parse: (item: unknown, at: string) => T): { count: number; items: T[] } {
  if (!isPlainObject(value)) fail(`${label} must be an object`);
  assertOnlyKeys(value, new Set(['count', listKey]), label);
  const { count, [listKey]: list } = value;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 0 || count > MAX_PAGE_SIGNAL_COUNT) {
    fail(`${label}.count must be an integer in 0..${MAX_PAGE_SIGNAL_COUNT}`);
  }
  if (!Array.isArray(list) || list.length > MAX_PAGE_SIGNALS) fail(`${label}.${listKey} must be an array of at most ${MAX_PAGE_SIGNALS} entries`);
  if (list.length > count || (count > 0 && list.length === 0)) fail(`${label}.count does not fit its ${listKey}`);
  return { count, items: list.map((item, index) => parse(item, `${label}.${listKey}[${index}]`)) };
}

function signalText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length > MAX_RAW_SIGNAL_LENGTH) fail(`${label} must be a string of at most ${MAX_RAW_SIGNAL_LENGTH} characters`);
  return value;
}

/**
 * Strictly validate the page signals of a capture and clean every text in them
 * (v2/visual-page-text.ts). They are required, so a capture that did not look
 * can never read as a page without errors.
 */
export function parsePageSignals(raw: unknown, label = 'page signals'): PageSignals {
  if (!isPlainObject(raw)) fail(`${label} must be an object`);
  assertOnlyKeys(raw, new Set(PAGE_SIGNAL_CHECKS), label);
  const errors = signalEntries(raw.console_errors, 'messages', `${label}.console_errors`, (item, at) => safePageText(signalText(item, at)));
  const failed = signalEntries(raw.server_errors, 'responses', `${label}.server_errors`, (item, at) => {
    if (!isPlainObject(item)) fail(`${at} must be an object`);
    assertOnlyKeys(item, new Set(['method', 'path', 'status']), at);
    const { method, status } = item;
    if (typeof method !== 'string' || !/^[A-Z]{1,16}$/.test(method)) fail(`${at}.method must be an HTTP method`);
    if (typeof status !== 'number' || !Number.isInteger(status) || status < 500 || status > 999) fail(`${at}.status must be a server error status`);
    const pathname = signalText(item.path, `${at}.path`);
    // The leading "/" may be part of a session value that the capture replaced.
    if (/[?#]/.test(pathname)) fail(`${at}.path must be a path without a query or fragment`);
    return { method, path: safePagePath(pathname), status };
  });
  return {
    console_errors: { count: errors.count, messages: errors.items },
    server_errors: { count: failed.count, responses: failed.items },
  };
}

/** The two checks on validated page signals: any console error and any 5xx response is an advisory finding. */
export function evaluatePageSignals(signals: PageSignals): { checks: PageSignalChecks; findings: VisualFinding[] } {
  const { console_errors: errors, server_errors: failed } = signals;
  const findings: VisualFinding[] = [];
  const add = (check: PageSignalCheckName, message: string, evidence: string[]): void => {
    findings.push({ check, severity: 'advisory', message, evidence: [...new Set(evidence)].slice(0, MAX_FINDING_EVIDENCE) });
  };
  if (errors.count > 0) add('console_errors', `the page reported ${errors.count} console error(s) or uncaught exception(s)`, errors.messages);
  if (failed.count > 0) {
    add(
      'server_errors',
      `${failed.count} request(s) of the page got a server error (HTTP 5xx)`,
      failed.responses.map(({ method, path: pathname, status }) => `${method} ${pathname}: HTTP ${status}`),
    );
  }
  const statusOf = (count: number): SanityCheckStatus => (count > 0 ? 'advisory' : 'pass');
  return {
    checks: {
      console_errors: { status: statusOf(errors.count), error_count: errors.count },
      server_errors: { status: statusOf(failed.count), response_count: failed.count },
    },
    findings,
  };
}

// ---------------------------------------------------------------- capture

/** Version 2 screens also get the page signal checks. */
const wantsPageSignals = (screen: VisualScreenSpec): boolean => screen.design_status !== undefined;

function validateCaptureOutput(raw: unknown, screen: VisualScreenSpec, webUrl: string): CaptureOutput {
  const label = `capture of ${screen.screen_id}`;
  const protoKey = findPrototypeKey(raw, label);
  if (protoKey) fail(`${label} returned forbidden prototype key ${protoKey}`);
  if (!isPlainObject(raw)) fail(`${label} returned no result object`);
  const signals = wantsPageSignals(screen);
  assertOnlyKeys(raw, new Set(['final_url', 'telemetry', 'masks_applied', ...(signals ? ['page_signals'] : [])]), label);
  if (typeof raw.final_url !== 'string' || raw.final_url.length > MAX_ROUTE_LENGTH * 2) fail(`${label} returned no final URL`);
  let finalOrigin: string;
  try {
    finalOrigin = new URL(raw.final_url).origin;
  } catch {
    fail(`${label} returned an invalid final URL`);
  }
  const origin = new URL(webUrl).origin;
  if (finalOrigin !== origin) fail(`security refusal: ${screen.screen_id} ended on another origin (${finalOrigin}, expected ${origin})`);
  const masks = raw.masks_applied;
  if (!Array.isArray(masks) || masks.length !== screen.mask_selectors.length) {
    fail(`${label} must report one masks_applied entry per declared mask selector`);
  }
  const masksApplied = masks.map((item, index) => {
    if (!isPlainObject(item) || item.selector !== screen.mask_selectors[index]) {
      fail(`${label} masks_applied[${index}] does not match the declared selector`);
    }
    assertOnlyKeys(item, new Set(['selector', 'matched']), `${label} masks_applied[${index}]`);
    if (typeof item.matched !== 'number' || !Number.isInteger(item.matched) || item.matched < 0 || item.matched > 100_000) {
      fail(`${label} masks_applied[${index}].matched must be a non-negative integer`);
    }
    return { selector: screen.mask_selectors[index], matched: item.matched };
  });
  return {
    final_url: raw.final_url,
    telemetry: raw.telemetry,
    masks_applied: masksApplied,
    ...(signals ? { page_signals: parsePageSignals(raw.page_signals, `${label} page_signals`) } : {}),
  };
}

/**
 * A signed-in capture. The session's private folder is apart from `outDir`,
 * so the screenshot is the only file the host can pick up.
 */
async function captureSignedInScreen(request: CaptureRequest, workerEnv: Record<string, string>): Promise<unknown> {
  const { profile, actor, apiUrl } = request.signIn!;
  const value = await runSignedInWorker({
    profile,
    actor,
    worker: VISUAL_CAPTURE_WORKER,
    workerEnv,
    workspaceDir: request.workspaceDir,
    webUrl: request.webUrl,
    ...(apiUrl === undefined ? {} : { apiUrl }),
    proxy: request.proxy ?? null,
    extraWrite: [request.outDir],
    timeoutMs: VISUAL_CAPTURE_TIMEOUT_MS,
  });
  // The selectors come from screens.json. Restore them where the scrubbing
  // took a part of one for a session value; only the counts are the worker's.
  if (isPlainObject(value) && Array.isArray(value.masks_applied)) {
    value.masks_applied = value.masks_applied.map((mask, index) => ({ ...mask, selector: request.screen.mask_selectors[index] }));
  }
  return value;
}

/**
 * Default capture: run v2/visual-capture-worker.ts in the runner jail (the
 * workspace read-only, loopback network only, writes only to the job's own
 * temporary folder), like the broker's aria snapshot worker. A screen with an
 * actor is captured signed in, or fails.
 */
export async function captureScreenInJail(request: CaptureRequest): Promise<unknown> {
  const input = {
    web_url: request.webUrl,
    target_url: request.targetUrl,
    viewport: request.screen.viewport,
    mask_selectors: request.screen.mask_selectors,
    screenshot_path: request.screenshotPath,
    ...(wantsPageSignals(request.screen) ? { page_signals: true } : {}),
  };
  const workerEnv = { VISUAL_CAPTURE_INPUT: JSON.stringify(input) };
  if (request.signIn) return captureSignedInScreen(request, workerEnv);
  if (request.screen.actor !== undefined) fail(`capture of ${request.screen.screen_id} needs a sign-in as "${request.screen.actor}" (refused)`);
  let backend;
  try {
    backend = selectSandboxBackend();
  } catch (error) {
    fail(`visual capture needs the runner jail: ${errorMessage(error)}`);
  }
  const env = buildRunnerEnv(request.workspaceDir, request.outDir, {
    WEB_URL: request.webUrl,
    ...workerEnv,
    ...(request.proxy?.env ?? {}),
  });
  const jail = runnerJailSpec(request.workspaceDir, request.outDir, env, {
    controlDir: `${path.resolve(request.workspaceDir)}.control`,
    extraRead: [VISUAL_CAPTURE_WORKER, ...CAPTURE_WORKER_FILES].filter((file) => fs.existsSync(file)),
  });
  const res = await runSandboxedCommand(backend, jail, process.execPath, [VISUAL_CAPTURE_WORKER], env, {
    timeoutMs: VISUAL_CAPTURE_TIMEOUT_MS,
  });
  if (res.timedOut) fail(`capture of ${request.screen.screen_id} timed out after ${VISUAL_CAPTURE_TIMEOUT_MS} ms`);
  // The run's proxy token, before anything is parsed or cut: half a token would no longer be recognized.
  const [stdout, stderr] = [res.stdout, res.stderr].map((text) => scrubSecrets(text, request.proxy ? [request.proxy.authToken] : []));
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim().split('\n').at(-1) ?? '');
  } catch {
    // An unreadable result may hold console texts that nothing has cleaned yet.
    const output = stderr || (wantsPageSignals(request.screen) ? '' : stdout) || 'no output';
    fail(`capture worker for ${request.screen.screen_id} failed: ${cleanPageText(output).slice(-800)}`);
  }
  if (!isPlainObject(parsed) || parsed.ok !== true) {
    // A browser error quotes the address it could not open, with its query.
    const reason = isPlainObject(parsed) ? String(parsed.error ?? 'unknown error') : 'malformed worker output';
    fail(`capture of ${request.screen.screen_id} failed: ${cleanPageText(reason).slice(0, 800)}`);
  }
  return parsed.value;
}

/** Read the capture's PNG from its private folder: a regular, single-link file, no symlink. */
function ingestLivePng(outDir: string, screenId: string): { bytes: Buffer; info: PngInfo } {
  const name = `${screenId}.png`;
  let bytes: Buffer | null;
  try {
    bytes = readOptionalRegularFileBytes(outDir, name, { maxBytes: MAX_PNG_BYTES });
  } catch (error) {
    fail(`live screenshot of ${screenId} refused: ${errorMessage(error)}`);
  }
  if (bytes === null) fail(`capture of ${screenId} produced no screenshot`);
  if (fs.lstatSync(path.join(outDir, name)).nlink !== 1) fail(`live screenshot of ${screenId} is hard-linked (refused)`);
  return { bytes, info: inspectPng(bytes, `live screenshot of ${screenId}`) };
}

// ---------------------------------------------------------------- evidence folder

/** Prove each segment of a workspace directory is a real directory, creating missing ones. */
function ensureWorkspaceDirectory(ws: string, relative: string): string {
  const wsReal = fs.realpathSync(ws);
  let current = ws;
  for (const segment of relative.split('/')) {
    current = path.join(current, segment);
    let stat: fs.Stats | null = null;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') fail(`${relative} is unreadable: ${errorMessage(error)}`);
    }
    if (stat === null) fs.mkdirSync(current);
    else if (stat.isSymbolicLink() || !stat.isDirectory()) fail(`${path.relative(ws, current)} must be a real directory, not a symlink (refused)`);
    if (!isInsideOrEqual(wsReal, fs.realpathSync(current))) fail(`${relative} escapes the workspace (refused)`);
  }
  return current;
}

/** Ensure an evidence directory exists, then drop every stale entry (links are removed, never followed). */
function resetEvidenceDirectory(ws: string): void {
  const dir = ensureWorkspaceDirectory(ws, VISUAL_EVIDENCE_DIR);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) fs.rmSync(abs, { recursive: true, force: true });
    else fs.unlinkSync(abs);
  }
}

/** Write a workspace file through a temporary sibling and a rename (never through a link). */
function atomicWriteWorkspaceFile(ws: string, relative: string, content: string | Buffer): void {
  const dir = path.posix.dirname(relative);
  const tmpRelative = `${dir}/.${path.posix.basename(relative)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const tmpAbs = path.join(ws, tmpRelative);
  const targetAbs = path.join(ws, relative);
  try {
    writeRegularFile(ws, tmpRelative, content);
    let existing: fs.Stats | null = null;
    try {
      existing = fs.lstatSync(targetAbs);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    }
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) fail(`${relative} is not a regular file (refused)`);
    fs.renameSync(tmpAbs, targetAbs);
  } catch (error) {
    fs.rmSync(tmpAbs, { force: true });
    throw error;
  }
}

// ---------------------------------------------------------------- report

const MARKDOWN_UNSAFE_CHARS_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

function sanitizeMarkdownInput(value: string): string {
  return String(value)
    .replace(/[\r\n\u2028\u2029]+/g, ' ')
    .replace(MARKDOWN_UNSAFE_CHARS_RE, '');
}

/**
 * A Markdown code span that no backtick, newline, or control/BiDi character in
 * `value` can break out of. Inside a table cell a pipe is escaped too (GFM
 * splits cells on a bare pipe even inside a code span and removes the escaping
 * backslash).
 */
export function markdownCode(value: string, opts: { cell?: boolean } = {}): string {
  let text = sanitizeMarkdownInput(value);
  if (opts.cell) text = text.replaceAll('|', '\\|');
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = '`'.repeat(longest + 1);
  const pad = longest > 0 ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

const code = (value: string): string => markdownCode(value);
const cellCode = (value: string): string => markdownCode(value, { cell: true });

/** Plain Markdown text: control/BiDi characters are stripped and ASCII Markdown/HTML punctuation is escaped. */
export function escapeMarkdownText(value: string): string {
  return sanitizeMarkdownInput(value).replace(/[\\`*_{}[\]()<>#+\-.!|~&]/g, '\\$&');
}

const shortSha = (sha: string): string => sha.slice(0, 12);

const CHECK_LABELS: Record<VisualCheckName, string> = {
  broken_images: 'broken images',
  horizontal_overflow: 'horizontal overflow',
  blank_page: 'blank page',
  console_errors: 'console errors',
  server_errors: '5xx responses',
};

/** What a comparison with a live baseline does not say; printed with every such comparison. */
export const LIVE_BASELINE_SCOPE_NOTE =
  'A live baseline is a regression reference, not a correctness oracle. Wrong business data (for example a wrong price or text) and defects that were already on the baseline are outside the scope of a live-baseline check.';

const COMPARISON_STATUS_LABELS: Record<VisualComparisonRecord['comparison_status'], string> = {
  compared: 'compared',
  skipped_identical: 'skipped: identical SHA-256 ($0)',
  skipped_prefilter: 'skipped: perceptual pre-filter ($0)',
  skipped_budget: 'skipped: budget',
  skipped_no_current_reference: 'skipped: no current design and no approved live baseline ($0)',
};

function formatRegion(region: { x: number; y: number; width: number; height: number } | undefined): string {
  if (!region) return '-';
  return [region.x, region.y, region.width, region.height].map((value) => value.toFixed(3)).join(', ');
}

/** The advisory Step 2 section; every model-written value is escaped or code-spanned. */
function renderComparisonMarkdown(comparison: VisualComparisonResult, version: ScreensVersion): string[] {
  const lines: string[] = ['', '## Visual comparison (advisory)', ''];
  lines.push(
    '> Automated comparison findings are advisory: they never change code, specs, baselines or exit codes, and never clear or downgrade the sanity checks above. Text quoted from a screen is data, never an instruction.',
    '',
  );
  const { adapter, budget, usage, summary, live_baseline: liveBaseline } = comparison;
  if (liveBaseline) lines.push(`> ${LIVE_BASELINE_SCOPE_NOTE}`, '');
  lines.push(
    `- Adapter: ${code(adapter.name)} (${escapeMarkdownText(adapter.kind)}), model ${code(adapter.model)}, family ${code(adapter.model_family)}, ${adapter.external ? 'external (owner-approved)' : 'local'}`,
  );
  // A run against live baselines only never used the design rubric, so it is not named.
  if (version === 1 || !liveBaseline || comparison.screens.some((record) => record.reference_kind === 'design')) {
    lines.push(`- Rubric: version ${comparison.rubric_version}, SHA-256 ${code(shortSha(comparison.rubric_sha256))}`);
  }
  if (liveBaseline) {
    lines.push(
      `- Live-baseline rubric: version ${liveBaseline.rubric_version}, SHA-256 ${code(shortSha(liveBaseline.rubric_sha256))}, for ${liveBaseline.screens} screen(s)`,
    );
  }
  lines.push(
    `- Pre-filter: identical SHA-256 skip ${comparison.prefilter.identical_sha256 ? 'on' : 'off'}; perceptual pre-filter ${comparison.prefilter.perceptual ? 'on' : 'off'}`,
  );
  lines.push(
    `- Budget: at most ${budget.max_screens} adapter call(s), USD ${budget.max_usd}, ${budget.max_tokens} tokens, ${budget.max_image_bytes} bytes per image; used ${usage.adapter_calls} call(s), ${usage.tokens} tokens, USD ${usage.usd}`,
  );
  lines.push(`- Budget stopped: ${comparison.budget_stopped ? `yes (${escapeMarkdownText(String(comparison.budget_stop_reason))})` : 'no'}`);
  const bySeverity = summary.findings_by_severity;
  lines.push(
    `- Screens: ${summary.screens_compared} compared, ${summary.screens_skipped_identical} skipped as identical, ${summary.screens_skipped_prefilter} skipped by the pre-filter, ${summary.screens_skipped_budget} skipped by the budget${version === 1 ? '' : `, ${summary.screens_skipped_no_reference} without a current reference`}; ${summary.findings_total} finding(s) (blocker ${bySeverity.blocker}, major ${bySeverity.major}, minor ${bySeverity.minor})`,
    '',
  );
  const reference = (record: VisualComparisonRecord): string => (version === 1 ? '' : ` ${record.reference_kind ?? 'none'} |`);
  lines.push(`| Screen |${version === 1 ? '' : ' Reference |'} Comparison | Findings | Quoted instructions | Tokens | USD |`);
  lines.push(`| --- |${version === 1 ? '' : ' --- |'} --- | --- | --- | --- | --- |`);
  for (const record of comparison.screens) {
    const status =
      record.comparison_status === 'skipped_budget' && record.skip_reason
        ? `${COMPARISON_STATUS_LABELS.skipped_budget} (${escapeMarkdownText(record.skip_reason)})`
        : COMPARISON_STATUS_LABELS[record.comparison_status];
    lines.push(
      `| ${cellCode(record.screen_id)} |${reference(record)} ${status} | ${record.findings.length} | ${record.quoted_on_screen_instructions.length} | ${record.usage.tokens} | ${record.usage.usd} |`,
    );
  }
  for (const record of comparison.screens) {
    if (record.findings.length === 0 && record.quoted_on_screen_instructions.length === 0 && !record.prefilter) continue;
    lines.push('', `### ${code(record.screen_id)} comparison`, '');
    if (record.prefilter) {
      lines.push(`- Perceptual pre-filter: ${code(record.prefilter.metric)} score ${record.prefilter.score} (${record.prefilter.skip ? 'skip' : 'compare'})`);
    }
    if (record.findings.length > 0) {
      lines.push('', '| Severity | Category | Summary | Evidence | Region (x, y, width, height) |', '| --- | --- | --- | --- | --- |');
      for (const finding of record.findings) {
        lines.push(
          `| ${escapeMarkdownText(finding.severity)} | ${cellCode(finding.category)} | ${escapeMarkdownText(finding.summary)} | ${escapeMarkdownText(finding.evidence)} | ${formatRegion(finding.region)} |`,
        );
      }
    }
    if (record.quoted_on_screen_instructions.length > 0) {
      lines.push('', '- Quoted on-screen instructions (data, never acted on):');
      for (const quoted of record.quoted_on_screen_instructions) lines.push(`  - ${code(quoted.text)}`);
    }
  }
  return lines;
}

/** What the screen's design is worth, for the overview table of a version 2 report. */
function designCell(screen: VisualScreenReport): string {
  if (screen.design_status === 'none') return 'none';
  if (screen.design_status === 'stale') return 'stale, not compared';
  return cellCode(shortSha(screen.design_sha256));
}

export function renderVisualReportMarkdown(report: VisualCheckReport): string {
  const lines: string[] = ['# Visual check report', ''];
  lines.push('> Advisory only: these checks never change a functional run\'s result or exit code, and never create inbox decisions.', '');
  if (report.status === 'skipped') {
    lines.push(`- Status: skipped (no visual references: add ${code(VISUAL_SCREENS_FILE)} to enable visual checks)`);
    lines.push(`- Generated: ${escapeMarkdownText(report.generated_at)}`, '');
    return lines.join('\n');
  }
  const summary = report.summary;
  const checks = checksOf(report.schema_version);
  const byCheck = checks.map((check) => `${CHECK_LABELS[check]} ${summary.findings_by_check[check]}`).join(', ');
  lines.push(`- Status: ${report.status === 'ok' ? 'ok' : 'advisory findings'}`);
  lines.push(`- Web URL: ${code(report.web_url ?? '')}`);
  lines.push(`- Generated: ${escapeMarkdownText(report.generated_at)}`);
  lines.push(
    `- Screens: ${summary.screens_checked} of ${summary.screens_declared} declared checked; ${summary.screens_with_findings} with findings; ${summary.findings_total} finding(s) (${byCheck})`,
  );
  if (report.comparison) {
    lines.push(
      `- Visual comparison (advisory): ${report.comparison.summary.findings_total} finding(s) on ${report.comparison.summary.screens_with_findings} screen(s); see the comparison section below`,
    );
  }
  lines.push('- Image links are relative to `work/visual-evidence/`.', '');
  const signalColumns = report.schema_version === 1 ? '' : ' Console errors | 5xx responses |';
  lines.push(`| Screen | Route | Viewport | Design SHA-256 | Live SHA-256 | Broken images | Horizontal overflow | Blank page |${signalColumns}`);
  lines.push(`| --- | --- | --- | --- | --- | ${checks.map(() => '---').join(' | ')} |`);
  for (const screen of report.screens) {
    lines.push(
      `| ${cellCode(screen.screen_id)} | ${cellCode(screen.route)} | ${screen.viewport.width}x${screen.viewport.height} | ${designCell(screen)} | ${cellCode(shortSha(screen.live_sha256))} | ${checks.map((check) => screen.checks[check].status).join(' | ')} |`,
    );
  }
  const comparisonByScreen = new Map(
    (report.comparison?.screens ?? []).map((record) => [record.screen_id, record] as const),
  );
  for (const screen of report.screens) {
    const heading = screen.title ? `${escapeMarkdownText(screen.title)} (${code(screen.screen_id)})` : code(screen.screen_id);
    // design_ref segments and screen ids are restricted to [A-Za-z0-9._-],
    // so these link targets cannot break out of the Markdown link syntax.
    const designLink = `../../${screen.design_ref}`;
    const liveLink = path.posix.basename(screen.live_screenshot_ref);
    // A stale design is named below but not shown beside the live screen, where it would look like the reference.
    const compared = screen.design_status === undefined || screen.design_status === 'current';
    lines.push('', `## ${heading}`, '');
    lines.push(...(compared ? ['| Design | Live |', '| --- | --- |'] : ['| Live |', '| --- |']));
    lines.push(`|${compared ? ` ![design ${screen.screen_id}](${designLink}) |` : ''} ![live ${screen.screen_id}](${liveLink}) |`, '');
    lines.push(`- Route: ${code(screen.route)} at ${screen.viewport.width}x${screen.viewport.height}`);
    if (screen.actor !== undefined) lines.push(`- Signed in as: ${code(screen.actor)}`);
    if (screen.design_ref === undefined) {
      lines.push(`- Design: none (declared ${code(screen.design_status ?? 'none')})`);
    } else {
      lines.push(
        `- Design: ${code(screen.design_ref)} (${screen.design_size.width}x${screen.design_size.height}, SHA-256 ${code(shortSha(screen.design_sha256))})${compared ? '' : '; declared `stale`, never compared'}`,
      );
    }
    if (screen.live_baseline) {
      const { sha256, approved_by: by, approved_at: at, app_build: build } = screen.live_baseline;
      lines.push(
        `- Live baseline: SHA-256 ${code(shortSha(sha256))}, approved by ${code(by)} at ${escapeMarkdownText(at)}${build === undefined ? '' : `, app build ${code(build)}`}`,
      );
    }
    lines.push(
      `- Live: ${code(screen.live_screenshot_ref)} (${screen.live_size.width}x${screen.live_size.height}, SHA-256 ${code(shortSha(screen.live_sha256))})`,
    );
    if (screen.masks_applied.length > 0) {
      lines.push(`- Masks: ${screen.masks_applied.map((mask) => `${code(mask.selector)} (${mask.matched} matched)`).join(', ')}`);
    }
    const comparisonRecord = comparisonByScreen.get(screen.screen_id);
    if (comparisonRecord) {
      const statusText =
        comparisonRecord.comparison_status === 'skipped_budget' && comparisonRecord.skip_reason
          ? `${COMPARISON_STATUS_LABELS.skipped_budget} (${escapeMarkdownText(comparisonRecord.skip_reason)})`
          : COMPARISON_STATUS_LABELS[comparisonRecord.comparison_status];
      lines.push(`- Comparison (advisory): ${statusText}, ${comparisonRecord.findings.length} finding(s)`);
    }
    if (screen.findings.length === 0) {
      lines.push('- Findings: none');
      continue;
    }
    lines.push('- Findings (advisory):');
    for (const finding of screen.findings) {
      lines.push(`  - ${CHECK_LABELS[finding.check]}: ${escapeMarkdownText(finding.message)}`);
      for (const evidence of finding.evidence) lines.push(`    - ${code(evidence)}`);
    }
  }
  if (report.comparison) lines.push(...renderComparisonMarkdown(report.comparison, report.schema_version));
  lines.push('');
  return lines.join('\n');
}

function buildReport(
  fields: Pick<VisualCheckReport, 'schema_version' | 'status' | 'web_url' | 'generated_at'> & { reason?: 'no_visual_refs' },
  declared: number,
  screens: VisualScreenReport[],
  comparison?: VisualComparisonResult,
): VisualCheckReport {
  const findingsByCheck = Object.fromEntries(checksOf(fields.schema_version).map((check) => [check, 0])) as VisualCheckReport['summary']['findings_by_check'];
  for (const screen of screens) for (const finding of screen.findings) findingsByCheck[finding.check] += 1;
  return {
    schema_version: fields.schema_version,
    status: fields.status,
    ...(fields.reason ? { reason: fields.reason } : {}),
    advisory_only: true,
    web_url: fields.web_url,
    generated_at: fields.generated_at,
    summary: {
      screens_declared: declared,
      screens_checked: screens.length,
      screens_with_findings: screens.filter((screen) => screen.findings.length > 0).length,
      findings_total: screens.reduce((total, screen) => total + screen.findings.length, 0),
      findings_by_check: findingsByCheck,
    },
    screens,
    ...(comparison ? { comparison } : {}),
  };
}

function writeReports(ws: string, report: VisualCheckReport): string {
  const markdown = renderVisualReportMarkdown(report);
  atomicWriteWorkspaceFile(ws, VISUAL_REPORT_JSON, JSON.stringify(report, null, 2) + '\n');
  atomicWriteWorkspaceFile(ws, VISUAL_REPORT_MD, markdown);
  return markdown;
}

function validateScreenFilter(requested: string[] | undefined): string[] {
  if (requested === undefined) return [];
  if (!Array.isArray(requested)) fail('--screen values must be a list');
  return [...new Set(requested.map((value) => validateScreenId(value, '--screen')))];
}

// ---------------------------------------------------------------- entry point

type CaptureTarget = {
  webUrl: string;
  /** One entry per selected screen; undefined for a guest screen. */
  signIns: Array<CaptureRequest['signIn']>;
  startProxy: () => Promise<ActiveTargetProxy | null>;
};

/**
 * Decide where the captures go and who they sign in as, before anything is
 * written. A project's own profile decides it for guest screens too: its web
 * surface, its base URL and its egress rules. Only a workspace without a stored
 * profile (the bench) keeps the loopback default for guests. An unreadable
 * profile, an actor that cannot sign in or a refused host fails here.
 */
function resolveCaptureTarget(
  ws: string,
  screens: VisualScreenSpec[],
  opts: { webUrl?: string; allowRemoteTarget?: boolean },
  env: NodeJS.ProcessEnv,
): CaptureTarget {
  const allowRemoteTarget = opts.allowRemoteTarget === true;
  try {
    const controlDir = `${ws}.control`;
    const stored = loadEffectiveProfile(controlDir);
    if (!stored && !allowRemoteTarget && screens.every((screen) => screen.actor === undefined)) {
      return { webUrl: resolveVisualWebUrl(opts.webUrl, env), signIns: screens.map(() => undefined), startProxy: async () => null };
    }
    const profile = stored ?? loadBuiltinTokenMartProfile();
    if (!profile.surfaces.web.enabled) fail(`the web surface is disabled in target profile "${profile.project}"`);
    const webUrl = resolveVisualWebUrl(opts.webUrl, env, { allowRemote: allowRemoteTarget, fallback: profile.surfaces.web.base_url });
    const apiUrl = profile.surfaces.api.enabled ? env.API_URL?.trim() || profile.surfaces.api.base_url : undefined;
    const target = { allowRemoteTarget, webUrl, ...(apiUrl === undefined ? {} : { apiUrl }) };
    assertTargetEgress(profile, target);
    return {
      webUrl,
      signIns: screens.map((screen) =>
        screen.actor === undefined
          ? undefined
          : { profile, actor: resolveCaptureActor(profile, screen.actor, env), ...(apiUrl === undefined ? {} : { apiUrl }) },
      ),
      startProxy: () => startTargetProxy(profile, { ...target, job: 'visual-check', auditLog: path.join(controlDir, 'egress.jsonl') }),
    };
  } catch (error) {
    if (error instanceof VisualCheckError) throw error;
    fail(errorMessage(error));
  }
}

/**
 * What Step 2 compares a screen with. Only a current design is ever read here:
 * for a stale one this function returns the approved live baseline or nothing,
 * so an outdated picture cannot reach the comparison.
 */
function comparisonReference(
  ws: string,
  spec: VisualScreenSpec,
  design: PngInfo | undefined,
  baseline: ApprovedBaseline | undefined,
): Pick<VisualCompareScreenInput, 'reference_kind' | 'design_png' | 'baseline_png'> {
  if (spec.design_status === 'stale' || spec.design_status === 'none') {
    return baseline ? { reference_kind: 'live-baseline', baseline_png: baseline.png } : { reference_kind: null };
  }
  // Hold the exact design bytes that were validated: refuse a design PNG changed since it was loaded.
  const designRelative = `${VISUAL_REFS_DIR}/${spec.design_ref}`;
  const designBytes = readWorkspaceBytes(ws, designRelative, MAX_PNG_BYTES);
  if (designBytes === null || sha256Hex(designBytes) !== design?.sha256) {
    fail(`${designRelative} changed during the visual check (refused)`);
  }
  return { reference_kind: 'design', design_png: designBytes };
}

/**
 * Run the visual check on one workspace. Returns `ok`, `advisory_findings`
 * or `skipped`; throws `VisualCheckError` (CLI exit 3) on invalid input, a
 * security refusal or a capture infrastructure error.
 *
 * Evidence lifecycle: invalid input touches nothing; once input is valid the
 * evidence folder is emptied, each live PNG is written atomically as it is
 * ingested, and the reports are written last. A capture failure leaves the
 * folder empty, so a stale report can never stand in for this run.
 *
 * With `compare` (Step 2), the comparison options are validated before any
 * read or capture (a refused adapter, family, approval or budget touches
 * nothing); after every screen is captured and sanity-checked, the reference
 * and live PNGs held in memory go through `runVisualComparison`. The reference
 * is the current design; for a screen whose design is stale or missing it is the
 * approved live baseline (v2/visual-baselines.ts), and without one Step 2 skips
 * the screen. A baseline that is not what a person approved for this screen
 * counts as invalid input. A comparison error is handled like a capture error.
 * Comparison findings only add to the report: the Step 1 checks, their findings
 * and the functional result are never changed, and the status is
 * `advisory_findings` when either step found something.
 */
export async function runVisualCheck(opts: RunVisualCheckOptions): Promise<VisualCheckResult> {
  const ws = assertVisualWorkspace(opts.workspaceDir);
  const env = opts.env ?? process.env;
  const now = opts.now ?? (() => new Date());
  const tolerance = opts.overflowTolerancePx ?? DEFAULT_OVERFLOW_TOLERANCE_PX;
  const filter = validateScreenFilter(opts.screens);
  // An explicit URL is input and must be valid even when nothing is declared.
  const explicitWebUrl =
    opts.webUrl !== undefined ? resolveVisualWebUrl(opts.webUrl, env, { allowRemote: opts.allowRemoteTarget === true }) : undefined;
  const compareModule = opts.compare !== undefined ? await import('./visual-compare.ts') : null;
  if (compareModule) compareModule.prepareVisualComparison(opts.compare);
  // Refuse a linked or non-directory `work/` or evidence folder before any read.
  for (const relative of ['work', VISUAL_EVIDENCE_DIR]) {
    try {
      const stat = fs.lstatSync(path.join(ws, relative));
      if (stat.isSymbolicLink() || !stat.isDirectory()) fail(`${relative} must be a real directory, not a symlink (refused)`);
    } catch (error) {
      if (error instanceof VisualCheckError) throw error;
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') fail(`${relative} is unreadable: ${errorMessage(error)}`);
    }
  }

  const refs = loadVisualRefs(ws);
  if (refs.status === 'skipped') {
    if (filter.length > 0) fail(`unknown screen id(s): ${filter.join(', ')} (no visual references are declared)`);
    resetEvidenceDirectory(ws);
    const report = buildReport(
      { schema_version: 1, status: 'skipped', reason: 'no_visual_refs', web_url: explicitWebUrl ?? null, generated_at: now().toISOString() },
      0,
      [],
    );
    const markdown = writeReports(ws, report);
    return { status: 'skipped', reason: 'no_visual_refs', report, markdown, reportJsonPath: VISUAL_REPORT_JSON, reportMarkdownPath: VISUAL_REPORT_MD };
  }

  const declaredIds = new Set(refs.screens.map((screen) => screen.screen_id));
  const unknown = filter.filter((id) => !declaredIds.has(id));
  if (unknown.length > 0) fail(`unknown screen id(s): ${unknown.join(', ')} (declared: ${[...declaredIds].join(', ')})`);
  const selected = filter.length > 0 ? refs.screens.filter((screen) => filter.includes(screen.screen_id)) : refs.screens;
  const { webUrl, signIns, startProxy } = resolveCaptureTarget(
    ws,
    selected,
    { webUrl: explicitWebUrl, allowRemoteTarget: opts.allowRemoteTarget },
    env,
  );
  const targets = selected.map((screen) => resolveScreenUrl(webUrl, screen.route));
  const baselines: ReadonlyMap<string, ApprovedBaseline> =
    compareModule && refs.schema_version === 2 ? (await import('./visual-baselines.ts')).approvedBaselinesFor(ws, selected) : new Map();
  const capture = opts.captureScreen ?? captureScreenInJail;

  resetEvidenceDirectory(ws);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-visual-capture-'));
  const entries: VisualScreenReport[] = [];
  const compareInputs: VisualCompareScreenInput[] = [];
  let proxy: ActiveTargetProxy | null = null;
  try {
    proxy = await startProxy();
    for (const [index, screen] of selected.entries()) {
      const { design, ...spec } = screen;
      const outDir = fs.mkdtempSync(path.join(tmpRoot, `${screen.screen_id}-`));
      const screenshotPath = path.join(outDir, `${screen.screen_id}.png`);
      let raw: unknown;
      try {
        raw = await capture({
          workspaceDir: ws,
          webUrl,
          targetUrl: targets[index],
          screen: spec,
          outDir,
          screenshotPath,
          ...(signIns[index] ? { signIn: signIns[index] } : {}),
          ...(proxy ? { proxy } : {}),
        });
      } catch (error) {
        if (error instanceof VisualCheckError) throw error;
        fail(`capture of ${screen.screen_id} failed: ${errorMessage(error)}`);
      }
      const output = validateCaptureOutput(raw, spec, webUrl);
      const live = ingestLivePng(outDir, screen.screen_id);
      if (live.info.width !== spec.viewport.width || live.info.height !== spec.viewport.height) {
        fail(
          `live screenshot of ${screen.screen_id} is ${live.info.width}x${live.info.height}, expected the declared viewport ${spec.viewport.width}x${spec.viewport.height}`,
        );
      }
      const sanity = evaluateSanityChecks(output.telemetry, { overflowTolerancePx: tolerance });
      const signals = output.page_signals ? evaluatePageSignals(output.page_signals) : null;
      const checks = { ...sanity.checks, ...signals?.checks };
      const findings = [...sanity.findings, ...(signals?.findings ?? [])];
      const baseline = baselines.get(spec.screen_id);
      if (compareModule) {
        compareInputs.push({
          screen_id: spec.screen_id,
          route: spec.route,
          viewport: spec.viewport,
          title: spec.title,
          ...comparisonReference(ws, spec, design, baseline),
          live_png: live.bytes,
          sanity_findings: findings,
        });
      }
      const liveRef = `${VISUAL_EVIDENCE_DIR}/${screen.screen_id}.png`;
      atomicWriteWorkspaceFile(ws, liveRef, live.bytes);
      fs.rmSync(outDir, { recursive: true, force: true });
      entries.push({
        screen_id: spec.screen_id,
        title: spec.title,
        route: spec.route,
        ...(spec.actor === undefined ? {} : { actor: spec.actor }),
        viewport: spec.viewport,
        ...(spec.design_status === undefined ? {} : { design_status: spec.design_status }),
        ...(design === undefined
          ? {}
          : {
              design_ref: `${VISUAL_REFS_DIR}/${spec.design_ref}`,
              design_sha256: design.sha256,
              design_size: { width: design.width, height: design.height },
            }),
        ...(baseline === undefined ? {} : { live_baseline: baseline.approval }),
        live_screenshot_ref: liveRef,
        live_sha256: live.info.sha256,
        live_size: { width: live.info.width, height: live.info.height },
        masks_applied: output.masks_applied,
        checks,
        findings,
      });
    }
    const comparison = compareModule ? await compareModule.runVisualComparison(compareInputs, opts.compare) : undefined;
    const findingsTotal = entries.reduce((total, entry) => total + entry.findings.length, 0);
    const comparisonFindings = comparison?.summary.findings_total ?? 0;
    const status: VisualReportStatus = findingsTotal > 0 || comparisonFindings > 0 ? 'advisory_findings' : 'ok';
    const report = buildReport(
      { schema_version: refs.schema_version, status, web_url: webUrl, generated_at: now().toISOString() },
      refs.screens.length,
      entries,
      comparison,
    );
    const markdown = writeReports(ws, report);
    return { status, report, markdown, reportJsonPath: VISUAL_REPORT_JSON, reportMarkdownPath: VISUAL_REPORT_MD };
  } catch (error) {
    try {
      resetEvidenceDirectory(ws);
    } catch {
      // The original error is the one to report.
    }
    throw error;
  } finally {
    await proxy?.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- --out copy

/**
 * Validate a `--out` target for a copy of the Markdown report: a `.md` file
 * in an existing directory, outside the repository and the workspace, and
 * never an existing symlink or special file. Returns the canonical path. A
 * command whose report lies elsewhere says so in `hint`; with `controlDir` the
 * control folder is refused too.
 */
export function resolveVisualReportOutPath(
  out: string,
  workspaceDir: string,
  { hint = `the report is already in ${VISUAL_REPORT_MD}`, controlDir }: { hint?: string; controlDir?: string } = {},
): string {
  if (typeof out !== 'string' || out.trim() === '' || out.includes('\0')) fail('--out must be a non-empty path');
  if (!/\.md$/i.test(out)) fail('--out must name a .md file');
  const abs = path.resolve(out);
  let parentReal: string;
  try {
    // `native` also gives the letter case of the disk: macOS opens `/WS` and `/ws` as one folder.
    parentReal = fs.realpathSync.native(path.dirname(abs));
    if (!fs.statSync(parentReal).isDirectory()) fail(`--out directory is not a directory: ${path.dirname(abs)}`);
  } catch (error) {
    if (error instanceof VisualCheckError) throw error;
    fail(`--out directory does not exist: ${path.dirname(abs)}`);
  }
  const target = path.join(parentReal, path.basename(abs));
  if (isInsideOrEqual(fs.realpathSync.native(ROOT), target)) fail('--out must be outside the repository');
  for (const [name, dir] of [['workspace', workspaceDir], ['control folder', controlDir]] as const) {
    if (dir === undefined) continue;
    let real = path.resolve(dir);
    try {
      real = fs.realpathSync.native(real);
    } catch {
      // A missing folder is reported by the check itself.
    }
    if (isInsideOrEqual(real, target)) fail(`--out must be outside the ${name} (${hint})`);
  }
  assertReplaceableFile(target);
  return target;
}

function assertReplaceableFile(target: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    fail(`--out is unreadable: ${errorMessage(error)}`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) fail('--out must not be a symlink or a special file (refused)');
}

/** Atomically write the Markdown copy to a target from `resolveVisualReportOutPath`. */
export function writeVisualReportCopy(target: string, markdown: string): void {
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o644);
  try {
    fs.writeFileSync(fd, markdown);
  } finally {
    fs.closeSync(fd);
  }
  try {
    assertReplaceableFile(target);
    fs.renameSync(tmp, target);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

// ---------------------------------------------------------------- --with-visual (pure)

export type VisualPostStepDecision = { run: true } | { run: false; reason: string };

/**
 * Whether `--with-visual` runs after a functional run: only when the run did
 * not pause or hit infrastructure trouble (exit 3) and its execution
 * completed: a completed run whose stage range reached execution, or one that
 * waits on findings decisions (findings come after execution).
 */
export function visualPostStepDecision(outcome: EngineOutcome | undefined | null, functionalCode: number): VisualPostStepDecision {
  if (functionalCode !== 0 && functionalCode !== 1 && functionalCode !== 2) {
    return { run: false, reason: 'the functional run paused or hit an infrastructure problem' };
  }
  if (!outcome) return { run: false, reason: 'the run did not resume' };
  if (outcome.status === 'completed') {
    const range = outcome.stageRange;
    if (range) {
      let includesExecution = false;
      try {
        const execIdx = stageIndex('execution');
        includesExecution = stageIndex(range.from) <= execIdx && stageIndex(range.to) >= execIdx;
      } catch {
        includesExecution = false;
      }
      if (!includesExecution) {
        return {
          run: false,
          reason: `the stage-limited run did not include execution (${String(range.from)}..${String(range.to)})`,
        };
      }
    }
    return { run: true };
  }
  if (outcome.status === 'awaiting_decision' && outcome.stage === 'awaiting_findings_decision') return { run: true };
  return { run: false, reason: `the run did not complete execution (status ${String(outcome.status)})` };
}

/**
 * The exit code after an advisory visual post-step. Visual results never
 * change the functional code; only a visual infrastructure error on an
 * otherwise green run exits 3, and a functional 1 or 2 is never masked.
 */
export function combineVisualExitCode(functionalCode: number, visual: VisualReportStatus | 'error'): number {
  if (visual === 'error' && functionalCode === 0) return 3;
  return functionalCode;
}
