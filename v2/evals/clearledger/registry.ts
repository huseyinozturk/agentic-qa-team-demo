// ClearLedger seeded bug registry (bench-only): the strict loader of
// `seeded-bugs.yaml`. Every entry is one small patch of the demo application that
// breaks one documented rule, and the application test that must notice it.
//
// The registry is an answer key. No role, prompt, workspace or served file may
// ever show it (see `leak-scan.ts`), and it is loaded fail-closed: one unknown
// field, linked file or unsafe pattern refuses the whole registry.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { ROOT } from '../../../control/lib.ts';
import { readOptionalRegularFileBytes, resolveRegularFile } from '../../orchestrator/safe-fs.ts';
import { nestedRegexProblem, UNSAFE_TEXT_RE } from '../../profile.ts';
import { isInside, refuseLinks } from './outputs.ts';

export const SEEDED_BUGS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'seeded-bugs.yaml');
export const APP_DIR = path.join(ROOT, 'demo-app');

export const BUG_SURFACES = ['api', 'web'] as const;
export type BugSurface = (typeof BUG_SURFACES)[number];
export const BUG_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export type BugSeverity = (typeof BUG_SEVERITIES)[number];

export type SeededBug = {
  id: string;
  surface: BugSurface;
  rule_ref: string;
  severity: BugSeverity;
  summary: string;
  clean_behavior: string;
  buggy_behavior: string;
  /** `file` is relative to `demo-app/`; `find` must occur exactly once in it. */
  patch: { file: string; find: string; replace: string };
  /** The application tests that must fail, by file (relative to `demo-app/`) and exact name. */
  target_tests: Array<{ file: string; name: string }>;
  /** Pattern of the error the target test fails with. */
  expected_failure: string;
};

export type SeededBugRegistry = { bugs: SeededBug[]; sha256: string };

const MAX_REGISTRY_BYTES = 256 * 1024;
const MAX_TEXT_CHARS = 400;
const MAX_PATCH_CHARS = 4000;
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const BUG_ID_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/;
const RULE_REF_RE = /^(?:PRD|API|DESIGN) \d+(?:\.\d+)?$/;
const TEST_FILE_RE = /^test\/[a-z0-9][a-z0-9.-]*\.test\.ts$/;
/** Application source only: a patch of a test or a document would be no application bug. */
const SOURCE_FILE_RE = /^(?:server\.ts|lib\/[A-Za-z0-9_-]+\.ts|public\/[A-Za-z0-9_-]+\.(?:js|css|html))$/;
const BUG_KEYS = [
  'id', 'surface', 'rule_ref', 'severity', 'summary', 'clean_behavior', 'buggy_behavior', 'patch', 'target_tests', 'expected_failure',
] as const;

const sha256 = (value: Buffer | string): string => crypto.createHash('sha256').update(value).digest('hex');

function fail(label: string, message: string): never {
  throw new Error(`seeded bug registry: ${label} ${message}`);
}

function assertNoPrototypeKeys(value: unknown, label: string): void {
  if (!value || typeof value !== 'object') return;
  for (const key of Object.keys(value)) {
    if (PROTOTYPE_KEYS.has(key)) fail(label, `contains the forbidden prototype key "${key}"`);
    assertNoPrototypeKeys((value as Record<string, unknown>)[key], `${label}.${key}`);
  }
}

/** A plain object with exactly these keys: a missing and an unknown field are both refused. */
function record(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(label, 'must be an object');
  const given = Object.keys(value);
  const unknown = given.filter((key) => !keys.includes(key));
  if (unknown.length > 0) fail(label, `has unknown field(s): ${unknown.join(', ')}`);
  const missing = keys.filter((key) => !given.includes(key));
  if (missing.length > 0) fail(label, `lacks required field(s): ${missing.join(', ')}`);
  return value as Record<string, unknown>;
}

function line(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() !== value || value === '' || UNSAFE_TEXT_RE.test(value)) {
    fail(label, 'must be a non-empty single-line string without control characters');
  }
  if (value.length > MAX_TEXT_CHARS) fail(label, `must be at most ${MAX_TEXT_CHARS} characters`);
  return value;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (!allowed.includes(value as T)) fail(label, `must be one of: ${allowed.join(', ')}`);
  return value as T;
}

/** A path below `demo-app/`: relative, normalized, no `..`, and a regular file behind no link. */
function appFile(value: unknown, shape: RegExp, appDir: string, label: string): string {
  if (typeof value !== 'string' || value === '') fail(label, 'must be a path relative to demo-app/');
  if (path.posix.isAbsolute(value) || path.win32.isAbsolute(value) || value.split(/[\\/]/).includes('..')) {
    fail(label, 'must stay inside demo-app/ (relative, without "..")');
  }
  if (!shape.test(value)) fail(label, `is not an allowed file: ${JSON.stringify(value)}`);
  if (resolveRegularFile(appDir, value) === null) fail(label, `is no regular file of demo-app/, or lies behind a symlink: ${value}`);
  return value;
}

function patchText(value: unknown, label: string): string {
  if (typeof value !== 'string') fail(label, 'must be a string');
  if (value.length > MAX_PATCH_CHARS) fail(label, `must be at most ${MAX_PATCH_CHARS} characters`);
  if (/[^\P{C}\n\t]/u.test(value)) fail(label, 'must not contain control characters other than a line break or a tab');
  return value;
}

function failurePattern(value: unknown, label: string): string {
  const pattern = line(value, label);
  let compiled: RegExp;
  try {
    compiled = new RegExp(pattern);
  } catch (error) {
    fail(label, `is not a valid regular expression (${(error as Error).message})`);
  }
  const slow = nestedRegexProblem(pattern);
  if (slow) fail(label, slow);
  if (compiled.test('')) fail(label, 'matches an empty error, so it would accept every failure');
  return pattern;
}

function parseBug(raw: unknown, index: number, appDir: string): SeededBug {
  const at = `bugs[${index}]`;
  const bug = record(raw, BUG_KEYS, at);
  const id = line(bug.id, `${at}.id`);
  if (!BUG_ID_RE.test(id)) fail(`${at}.id`, `must be a lowercase slug of at least two words: ${JSON.stringify(id)}`);
  const surface = oneOf(bug.surface, BUG_SURFACES, `${id}.surface`);
  const ruleRef = line(bug.rule_ref, `${id}.rule_ref`);
  if (!RULE_REF_RE.test(ruleRef)) fail(`${id}.rule_ref`, 'must name a document section such as "PRD 5.2"');

  const patch = record(bug.patch, ['file', 'find', 'replace'], `${id}.patch`);
  const file = appFile(patch.file, SOURCE_FILE_RE, appDir, `${id}.patch.file`);
  if (file.startsWith('public/') !== (surface === 'web')) {
    fail(`${id}.patch.file`, `does not fit surface "${surface}": only a web bug patches public/`);
  }
  const find = patchText(patch.find, `${id}.patch.find`);
  const replace = patchText(patch.replace, `${id}.patch.replace`);
  if (find.trim() === '') fail(`${id}.patch.find`, 'must not be empty');
  if (find === replace) fail(`${id}.patch`, 'changes nothing: find and replace are the same');

  if (!Array.isArray(bug.target_tests) || bug.target_tests.length === 0) {
    fail(`${id}.target_tests`, 'must name at least one test');
  }
  const targets = bug.target_tests.map((entry, position) => {
    const label = `${id}.target_tests[${position}]`;
    const target = record(entry, ['file', 'name'], label);
    const testFile = appFile(target.file, TEST_FILE_RE, appDir, `${label}.file`);
    const name = line(target.name, `${label}.name`);
    if (!fs.readFileSync(path.join(appDir, testFile), 'utf8').includes(`test(${JSON.stringify(name)}`)) {
      fail(`${label}.name`, `is no test of ${testFile}: ${JSON.stringify(name)}`);
    }
    return { file: testFile, name };
  });
  if (new Set(targets.map((target) => `${target.file}\n${target.name}`)).size !== targets.length) {
    fail(`${id}.target_tests`, 'names the same test twice');
  }

  return {
    id,
    surface,
    rule_ref: ruleRef,
    severity: oneOf(bug.severity, BUG_SEVERITIES, `${id}.severity`),
    summary: line(bug.summary, `${id}.summary`),
    clean_behavior: line(bug.clean_behavior, `${id}.clean_behavior`),
    buggy_behavior: line(bug.buggy_behavior, `${id}.buggy_behavior`),
    patch: { file, find, replace },
    target_tests: targets,
    expected_failure: failurePattern(bug.expected_failure, `${id}.expected_failure`),
  };
}

export function parseSeededBugs(text: string, opts: { appDir?: string } = {}): SeededBug[] {
  const doc = YAML.parseDocument(text, { uniqueKeys: true });
  if (doc.errors.length > 0) fail('file', `is not valid YAML (${doc.errors[0].message})`);
  let raw: unknown;
  try {
    raw = doc.toJS({ maxAliasCount: 0 });
  } catch (error) {
    fail('file', `is not valid YAML (${(error as Error).message})`);
  }
  assertNoPrototypeKeys(raw, 'file');
  const top = record(raw, ['version', 'label', 'bugs'], 'file');
  if (top.version !== 1) fail('version', 'must be 1');
  if (top.label !== 'bench-only') fail('label', 'must be "bench-only"');
  if (!Array.isArray(top.bugs) || top.bugs.length === 0) fail('bugs', 'must be a non-empty list');
  const appDir = opts.appDir ?? APP_DIR;
  const bugs = top.bugs.map((entry, index) => parseBug(entry, index, appDir));
  const seen = new Set<string>();
  for (const { id } of bugs) {
    if (seen.has(id)) fail('bugs', `repeat the id "${id}"`);
    seen.add(id);
  }
  return bugs;
}

/**
 * The bytes of the registry file. A symlink in its path is refused: below the
 * repository for a file of it, anywhere below the root for any other file.
 */
function readRegistryBytes(file: string): Buffer {
  const abs = path.resolve(file);
  const inRepo = isInside(ROOT, abs);
  const root = inRepo ? ROOT : path.dirname(abs);
  let bytes: Buffer | null;
  try {
    if (!inRepo) refuseLinks(abs, 'the file');
    bytes = readOptionalRegularFileBytes(root, path.relative(root, abs), { maxBytes: MAX_REGISTRY_BYTES });
  } catch (error) {
    fail('file', `cannot be read safely: ${(error as Error).message}`);
  }
  if (bytes === null) fail('file', 'does not exist');
  return bytes;
}

export function loadSeededBugs(file: string = SEEDED_BUGS_FILE, opts: { appDir?: string } = {}): SeededBugRegistry {
  const bytes = readRegistryBytes(file);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    fail('file', 'is not valid UTF-8');
  }
  return { bugs: parseSeededBugs(text, opts), sha256: sha256(bytes) };
}

/** SHA-256 of the registry file, as `shasum -a 256` prints it. */
export function registrySha256(file: string = SEEDED_BUGS_FILE): string {
  return sha256(readRegistryBytes(file));
}
