// Publishes approved, lint-clean specs from a v2 workspace into an application
// repository (docs/real-world-adoption.md section 1 "Specs", section 2 and
// section 3 "Specs in the application repository").
//
// The agent workspace stays outside the application repository
// (`assertOutsideRepo` in v2/orchestrator/workspace.ts): agents never see
// scenarios, bugs or answer keys. Only this orchestrator module reads the
// approved strategy, verified automation outputs and specs from the workspace
// and writes the eligible spec files into the target repository.
//
// Fail-closed guarantees:
// - workspace, control directory, target repository (and its git top-level)
//   and the proposal output directory must not overlap, and the first three
//   must be real non-symlink directories;
// - decisions.json is read without creating it and must hold an approved or
//   edited strategy item;
// - a spec is a candidate only when its automation output was accepted by the
//   orchestrator gate (`state.json` job `done` with a matching `outputHash`),
//   its case is a known `ready` case whose header names it, no other
//   automation entry contradicts it, and its latest execution did not fail;
// - a pending `audit-flag` or `repair-proposal` that can be tied to a candidate
//   spec (or cannot be tied to anything), and any other pending decision that
//   names a candidate case, blocks publication (the spec is never silently
//   dropped or published);
// - work JSON files, specs and target files are read through lstat / safe-fs,
//   so a symlink or special file in any segment is refused;
// - only files staged explicitly by this module are committed locally on the
//   requested branch; nothing is ever sent to a remote.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { controlDirFor } from './orchestrator/workspace.ts';
import {
  readOptionalRegularFileBytes,
  resolveRegularFile,
  writeRegularFile,
} from './orchestrator/safe-fs.ts';
import { parseAuditTarget } from './orchestrator/gates.ts';
import { getItemSources } from './schemas.ts';
import { hashSpecInputs } from './orchestrator/engine.ts';
import { diffSourceHashes } from './orchestrator/stages.ts';
import { extractRelativeModuleSpecifiersAst, relativeImportCandidates } from './orchestrator/mapping-ast.ts';
import { lintSpecFile } from './broker/tools.ts';
import { PROTECTED_WEB_HARNESS_FILES } from './adapters/sandbox.ts';
import { loadBuiltinTokenMartProfile, loadEffectiveProfile, type TargetProfile } from './profile.ts';
import { activeAnswerHashes, casesWithChangedAnswers, loadOwnerAnswersFailClosed } from './owner-answers.ts';
import { locatorPolicy, pendingTestIdRequestIsDebt, type LocatorPolicy } from './orchestrator/locator-policy.ts';
import { parseSpecHeader } from '../runner/src/webflows.ts';
import { redact } from '../scripts/redact.ts';
import {
  validateAreaCasesOutput,
  validateAutomationAreaOutput,
  validateDecisionInbox,
  validateStrategyOutput,
  type AreaCasesOutput,
  type AutomationAreaOutput,
  type DecisionInbox,
  type DecisionItem,
  type TestCase,
} from './schemas.ts';

// ---------------------------------------------------------------- errors

/**
 * Publication is waiting for a human decision (unapproved/rejected strategy,
 * or a pending audit-flag / repair-proposal that blocks a selected spec).
 * The CLI maps this error to exit code 2.
 */
export class SpecPublicationBlockedError extends Error {
  code: 'awaiting_decision';
  blockingIds: string[];
  constructor(message: string, blockingIds: string[]) {
    super(message);
    this.name = 'SpecPublicationBlockedError';
    this.code = 'awaiting_decision';
    this.blockingIds = [...new Set(blockingIds)].sort();
  }
}

// ---------------------------------------------------------------- shared helpers

const FORBIDDEN_TEXT_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]|[^\S ]/u;
const DEFAULT_BRANCH_NAMES = new Set(['main', 'master', 'head']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sha256Hex(value: Buffer | string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].filter((value) => value.length > 0).sort();
}

/** Redacted, single-line plain text with invisible/control characters removed. */
function cleanText(value: unknown, max = 400): string {
  if (typeof value !== 'string') return '';
  const { text } = redact(value);
  return text
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** Markdown-safe single-line cell text, matching decision-delivery.ts conventions. */
function markdownText(value: unknown, max = 400): string {
  return cleanText(value, max)
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/`/g, '\\`')
    .replace(/\*/g, '\\*')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');
}

function inlineCodeMarkdown(value: unknown, max = 200): string {
  const text = cleanText(value, max)
    .replace(/`/g, "'")
    .replace(/\|/g, '\\|')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return `\`${text}\``;
}

function canonicalize(value: unknown): unknown {
  if (typeof value === 'number' && Object.is(value, -0)) return 0;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const record = value as Record<string, unknown>;
  const sorted = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(record).sort()) sorted[key] = canonicalize(record[key]);
  return sorted;
}

function contentHashFor(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex');
}

function isInsideOrEqual(parent: string, child: string): boolean {
  if (parent === child) return true;
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel);
}

function requireRealDirectory(abs: string, label: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(abs);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') throw new Error(`${label} does not exist: ${abs}`);
    throw new Error(`${label} is unreadable: ${(error as Error).message}`);
  }
  if (stat.isSymbolicLink()) throw new Error(`${label} must not be a symlink: ${abs}`);
  if (!stat.isDirectory()) throw new Error(`${label} is not a directory: ${abs}`);
}

// ---------------------------------------------------------------- input validation

/**
 * Validate a branch name strictly. Default branches (`main`, `master`, `HEAD`)
 * are refused unless `allowDefaultBranch` is set.
 */
export function validateGitBranchName(
  raw: unknown,
  opts: { allowDefaultBranch?: boolean; label?: string } = {},
): string {
  const label = opts.label ?? 'branch';
  if (typeof raw !== 'string') throw new Error(`${label} must be a string`);
  if (raw.length === 0) throw new Error(`${label} must not be empty`);
  if (raw.length > 200) throw new Error(`${label} must be at most 200 characters`);
  if (/\s/.test(raw) || FORBIDDEN_TEXT_RE.test(raw)) {
    throw new Error(`${label} must not contain whitespace, control or invisible characters`);
  }
  if (raw.startsWith('-')) throw new Error(`${label} must not start with "-"`);
  if (raw.startsWith('/') || raw.endsWith('/')) throw new Error(`${label} must not start or end with "/"`);
  if (raw.startsWith('.') || raw.endsWith('.')) throw new Error(`${label} must not start or end with "."`);
  if (raw.includes('..')) throw new Error(`${label} must not contain ".."`);
  if (raw.includes('@{')) throw new Error(`${label} must not contain "@{"`);
  if (raw.includes('//')) throw new Error(`${label} must not contain "//"`);
  if (/[~^:?*[\\]/.test(raw)) throw new Error(`${label} contains a forbidden character`);
  if (raw.endsWith('.lock') || raw.split('/').some((segment) => segment === '' || segment === '.' || segment === '..' || segment.endsWith('.lock'))) {
    throw new Error(`${label} must not contain empty, dot or ".lock" segments`);
  }
  if (raw === '@') throw new Error(`${label} must not be "@"`);
  if (!opts.allowDefaultBranch && DEFAULT_BRANCH_NAMES.has(raw.toLowerCase())) {
    throw new Error(`${label} must not be the default branch "${raw}" (set allowDefaultBranch to override)`);
  }
  return raw;
}

/** Validate an optional relative directory prefix inside the target repository. */
export function validateSpecPrefix(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') throw new Error('specPrefix must be a string');
  if (raw.length === 0) throw new Error('specPrefix must not be empty');
  if (raw.length > 500) throw new Error('specPrefix must be at most 500 characters');
  if (raw.includes('\0') || FORBIDDEN_TEXT_RE.test(raw) || /\s/.test(raw)) {
    throw new Error('specPrefix must not contain whitespace, control or invisible characters');
  }
  if (raw.trim() !== raw) throw new Error('specPrefix must not start or end with whitespace');
  if (raw.includes('\\')) throw new Error('specPrefix must use forward slashes');
  if (raw.startsWith('/') || path.isAbsolute(raw) || /^[A-Za-z]:/.test(raw)) {
    throw new Error('specPrefix must be a relative path');
  }
  if (raw.endsWith('/') || raw.includes('//')) throw new Error('specPrefix must not have empty path segments');
  const segments = raw.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new Error('specPrefix must not contain "." or ".." segments');
    }
    if (segment.toLowerCase() === '.git') throw new Error('specPrefix must not reference .git');
  }
  return segments.join('/');
}

function validateNameList(raw: unknown, label: string): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new Error(`${label} must be an array of strings`);
  const out: string[] = [];
  for (const value of raw) {
    if (typeof value !== 'string' || value === '') throw new Error(`${label} entries must be non-empty strings`);
    if (/\s/.test(value) || FORBIDDEN_TEXT_RE.test(value)) {
      throw new Error(`${label} entries must not contain whitespace, control or invisible characters`);
    }
    out.push(value);
  }
  return uniqueSorted(out);
}

// ---------------------------------------------------------------- workspace inspection

function readStrictOptional(root: string, relative: string, label: string): Buffer | null {
  try {
    return readOptionalRegularFileBytes(root, relative);
  } catch (error) {
    throw new Error(`${label} is fail-closed: ${(error as Error).message}`);
  }
}

function parseJsonBuffer(bytes: Buffer, label: string): unknown {
  try {
    return JSON.parse(bytes.toString('utf8')) as unknown;
  } catch {
    throw new Error(`${label} is not valid JSON (fail-closed)`);
  }
}

function readDecisionsFailClosed(controlDir: string): DecisionInbox | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(path.join(controlDir, 'decisions.json'));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return null;
    throw new Error(`decision inbox is unreadable (fail-closed): ${(error as Error).message}`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('decision inbox is a symlink or not a regular file (fail-closed)');
  }
  const bytes = readStrictOptional(controlDir, 'decisions.json', 'decision inbox');
  if (bytes === null) throw new Error('decision inbox is missing (fail-closed)');
  const parsed = parseJsonBuffer(bytes, 'decision inbox');
  const check = validateDecisionInbox(parsed);
  if (!check.ok) throw new Error(`decision inbox is corrupt or invalid (fail-closed): ${check.errors.slice(0, 5).join('; ')}`);
  return parsed as DecisionInbox;
}

function requireApprovedStrategy(inbox: DecisionInbox | null): DecisionItem {
  if (inbox === null) {
    throw new SpecPublicationBlockedError(
      'spec publication blocked: no approved strategy (decision inbox is missing, fail-closed)',
      ['dec-strategy'],
    );
  }
  const strategyItems = inbox.items.filter((item) => item.stage === 'strategy' && item.kind === 'strategy');
  const open = strategyItems.filter((item) => item.status === 'pending' || item.status === 'rejected');
  const approved = strategyItems.filter((item) => item.status === 'approved' || item.status === 'edited');
  if (open.length > 0 || approved.length === 0) {
    const ids = open.length > 0 ? open.map((item) => item.id) : strategyItems.map((item) => item.id);
    const states = strategyItems.length > 0
      ? strategyItems.map((item) => `${item.id}=${item.status}`).join(', ')
      : 'no strategy decision item';
    throw new SpecPublicationBlockedError(
      `spec publication blocked: strategy is not approved (${states})`,
      ids.length > 0 ? ids : ['strategy'],
    );
  }
  return approved[0];
}

function readStateOptional(controlDir: string): Record<string, unknown> | null {
  const bytes = readStrictOptional(controlDir, 'state.json', 'run state');
  if (bytes === null) return null;
  const parsed = parseJsonBuffer(bytes, 'run state');
  if (!isPlainObject(parsed)) throw new Error('run state must be a JSON object (fail-closed)');
  return parsed;
}

function readWorkJsonDir<T>(
  workspaceDir: string,
  relativeDir: string,
  validate: (value: unknown) => { ok: boolean; errors?: string[] },
  label: string,
): Array<{ name: string; relative: string; bytes: Buffer; value: T }> {
  const root = path.resolve(workspaceDir);
  let current = root;
  for (const segment of relativeDir.split('/')) {
    current = path.join(current, segment);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new Error(`${label} directory is missing: ${relativeDir}`);
      }
      throw new Error(`${label} directory is unreadable: ${(error as Error).message}`);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`${label} path is a symlink or not a directory: ${path.relative(root, current).split(path.sep).join('/')}`);
    }
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(current, { withFileTypes: true });
  } catch (error) {
    throw new Error(`${label} directory is unreadable: ${(error as Error).message}`);
  }
  const names = entries.map((entry) => entry.name).filter((name) => name.endsWith('.json')).sort();
  const out: Array<{ name: string; relative: string; bytes: Buffer; value: T }> = [];
  for (const name of names) {
    const relative = `${relativeDir}/${name}`;
    const abs = path.join(current, name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(abs);
    } catch (error) {
      throw new Error(`${label} file is unreadable (${relative}): ${(error as Error).message}`);
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`${label} file must be a regular non-symlink file: ${relative}`);
    }
    const bytes = readStrictOptional(workspaceDir, relative, `${label} file ${relative}`);
    if (bytes === null) throw new Error(`${label} file is missing: ${relative}`);
    const parsed = parseJsonBuffer(bytes, `${label} file ${relative}`);
    const check = validate(parsed);
    if (!check.ok) {
      throw new Error(`${label} file is invalid (${relative}): ${(check.errors ?? []).slice(0, 5).join('; ')}`);
    }
    out.push({ name, relative, bytes, value: parsed as T });
  }
  return out;
}

function walkWorkArtifactPaths(workspaceDir: string): string[] {
  const workDir = path.join(path.resolve(workspaceDir), 'work');
  const found: string[] = [];
  const walk = (dir: string, relPrefix: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
      throw new Error(`verify stamp check failed: work directory is unreadable: ${(error as Error).message}`);
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(dir, entry.name);
      const rel = `${relPrefix}/${entry.name}`;
      let st: fs.Stats;
      try {
        st = fs.lstatSync(abs);
      } catch (error) {
        throw new Error(`verify stamp check failed: ${rel} is unreadable: ${(error as Error).message}`);
      }
      if (st.isSymbolicLink()) {
        throw new Error(`verify stamp check failed: ${rel} is a symlink (fail-closed)`);
      }
      if (st.isDirectory()) {
        walk(abs, rel);
      } else if (st.isFile() && (entry.name.endsWith('.json') || entry.name.endsWith('.md'))) {
        found.push(rel);
      }
    }
  };
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(workDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    throw new Error(`verify stamp check failed: work/ is unreadable: ${(error as Error).message}`);
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('verify stamp check failed: work/ is a symlink or not a directory (fail-closed)');
  }
  walk(workDir, 'work');
  return found;
}

function verifyWorkspaceMetaHashes(controlDir: string, workspaceDir: string, checkTracker: boolean): void {
  const bytes = readStrictOptional(controlDir, 'meta.json', 'meta.json');
  if (bytes === null) return;
  const parsed = parseJsonBuffer(bytes, 'meta.json');
  if (!isPlainObject(parsed)) throw new Error('meta.json must be a JSON object (fail-closed)');
  const checkMap = (field: 'protectedFileHashes' | 'trackerHashes'): void => {
    const raw = parsed[field];
    if (raw === undefined) return;
    if (!isPlainObject(raw)) throw new Error(`meta.json ${field} must be an object (fail-closed)`);
    for (const [relative, expected] of Object.entries(raw)) {
      if (typeof expected !== 'string' || !/^[0-9a-f]{64}$/i.test(expected)) {
        throw new Error(`meta.json ${field} has invalid hash for ${relative} (fail-closed)`);
      }
      const actual = readStrictOptional(workspaceDir, relative, `meta ${field} ${relative}`);
      if (actual === null) throw new Error(`workspace integrity check failed: ${relative} is missing (${field})`);
      if (sha256Hex(actual) !== expected.toLowerCase()) {
        throw new Error(`workspace integrity check failed: ${relative} was modified (${field})`);
      }
    }
  };
  checkMap('protectedFileHashes');
  if (checkTracker) checkMap('trackerHashes');
}

function loadTrustedFlowVerifiedIds(
  controlDir: string,
  workspaceDir: string,
  state: Record<string, unknown> | null,
): Map<string, Set<string>> {
  // Validate lint configuration files fail-closed before calling lintSpecFile:
  // a symlinked or corrupt config/facts file must never silently disable rules.
  const factsBytes = readStrictOptional(workspaceDir, 'app-facts/testids.json', 'app-facts/testids.json');
  if (factsBytes === null) {
    throw new Error('app-facts/testids.json is missing (fail-closed)');
  }
  const factsParsed = parseJsonBuffer(factsBytes, 'app-facts/testids.json');
  if (!isPlainObject(factsParsed)) throw new Error('app-facts/testids.json must be a JSON object (fail-closed)');

  for (const rel of ['e2e/e2e.config.json', 'e2e/smoke-allowlist.json'] as const) {
    const cfgBytes = readStrictOptional(workspaceDir, rel, rel);
    if (cfgBytes !== null) {
      const parsed = parseJsonBuffer(cfgBytes, rel);
      if (!isPlainObject(parsed)) throw new Error(`${rel} must be a JSON object (fail-closed)`);
    }
  }

  // Always check workspace testability files for symlinks or corruption.
  const workTestabilityBytes = readStrictOptional(workspaceDir, 'work/testability.json', 'work/testability.json');
  const workTestabilityRaw = workTestabilityBytes !== null ? parseJsonBuffer(workTestabilityBytes, 'work/testability.json') : null;
  if (workTestabilityRaw !== null && !isPlainObject(workTestabilityRaw)) {
    throw new Error('work/testability.json must be a JSON object (fail-closed)');
  }
  const workTestability = workTestabilityRaw as Record<string, unknown> | null;

  const postFlowBytes = readStrictOptional(workspaceDir, 'work/testability-post-flow.json', 'work/testability-post-flow.json');
  const postFlowRaw = postFlowBytes !== null ? parseJsonBuffer(postFlowBytes, 'work/testability-post-flow.json') : null;
  if (postFlowRaw !== null && !isPlainObject(postFlowRaw)) {
    throw new Error('work/testability-post-flow.json must be a JSON object (fail-closed)');
  }
  const postFlow = postFlowRaw as Record<string, unknown> | null;

  const preFlowBytes = readStrictOptional(controlDir, 'testability/pre-flow.json', 'controlDir/testability/pre-flow.json');
  const preFlowRaw = preFlowBytes !== null ? parseJsonBuffer(preFlowBytes, 'controlDir/testability/pre-flow.json') : null;
  if (preFlowRaw !== null && !isPlainObject(preFlowRaw)) {
    throw new Error('controlDir/testability/pre-flow.json must be a JSON object (fail-closed)');
  }
  const preFlow = preFlowRaw as Record<string, unknown> | null;

  // Build settled-rejection set from post-flow testability (testid-request or
  // missing-feature-bug revokes any pre-flow exemption for that test_id).
  const revokedByPostFlow = new Set<string>();
  if (postFlow && Array.isArray(postFlow.decisions)) {
    for (const dec of postFlow.decisions) {
      if (!isPlainObject(dec)) continue;
      if ((dec.verdict === 'testid-request' || dec.verdict === 'missing-feature-bug') && typeof dec.test_id === 'string') {
        revokedByPostFlow.add(dec.test_id);
      }
    }
  }

  // Prefer trusted controlDir/testability/pre-flow.json; fall back to
  // work/testability.json only when pre-flow.json is absent AND
  // state.jobs['testability-judge'] is done.
  const jobs = state && isPlainObject(state.jobs) ? state.jobs : null;
  const judgeJob = jobs && isPlainObject(jobs['testability-judge']) ? jobs['testability-judge'] : null;
  const sourceDoc = preFlow !== null
    ? preFlow
    : judgeJob?.status === 'done'
      ? workTestability
      : null;

  const byCase = new Map<string, Set<string>>();
  if (sourceDoc && Array.isArray(sourceDoc.decisions)) {
    for (const dec of sourceDoc.decisions) {
      if (!isPlainObject(dec)) continue;
      if (dec.verdict !== 'needs-flow-verification') continue;
      if (typeof dec.test_id !== 'string' || dec.test_id === '' || revokedByPostFlow.has(dec.test_id)) continue;
      if (!Array.isArray(dec.blocks_cases)) continue;
      for (const caseId of dec.blocks_cases) {
        if (typeof caseId !== 'string' || caseId === '') continue;
        let set = byCase.get(caseId);
        if (!set) {
          set = new Set<string>();
          byCase.set(caseId, set);
        }
        set.add(dec.test_id);
      }
    }
  }
  return byCase;
}

function checkVerifyStamp(
  controlDir: string,
  workspaceDir: string,
  requiredArtifacts: Array<{ relative: string; sha256: string }>,
): { verifiedAt: string } {
  const bytes = readStrictOptional(controlDir, 'verify-stamp.json', 'verify-stamp.json');
  if (bytes === null) {
    throw new Error('verify stamp is missing: <controlDir>/verify-stamp.json (required by requireVerified)');
  }
  const parsed = parseJsonBuffer(bytes, 'verify-stamp.json');
  if (!isPlainObject(parsed)) throw new Error('verify stamp must be a JSON object (fail-closed)');
  if (parsed.version !== 2) throw new Error('verify stamp version must be 2 (fail-closed)');
  if (typeof parsed.verifiedAt !== 'string' || parsed.verifiedAt.trim() === '') {
    throw new Error('verify stamp verifiedAt is invalid (fail-closed)');
  }
  if (parsed.trackerIntact !== true) {
    throw new Error('verify stamp does not record an intact tracker (fail-closed)');
  }
  if (!isPlainObject(parsed.artifactHashes)) {
    throw new Error('verify stamp artifactHashes must be an object (fail-closed)');
  }
  const hashes: Record<string, string> = {};
  for (const [relative, hash] of Object.entries(parsed.artifactHashes)) {
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/i.test(hash)) {
      throw new Error(`verify stamp hash for ${relative} is invalid (fail-closed)`);
    }
    if (
      relative === '' ||
      relative.includes('\0') ||
      relative.includes('\\') ||
      path.isAbsolute(relative) ||
      relative.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
    ) {
      throw new Error(`verify stamp artifact path is unsafe: ${relative}`);
    }
    hashes[relative] = hash.toLowerCase();
  }
  for (const [relative, expected] of Object.entries(hashes)) {
    const artifact = readStrictOptional(workspaceDir, relative, `verify-stamp artifact ${relative}`);
    if (artifact === null) throw new Error(`verify stamp is stale: artifact is missing: ${relative}`);
    if (sha256Hex(artifact) !== expected) throw new Error(`verify stamp is stale: artifact changed: ${relative}`);
  }
  for (const artifact of requiredArtifacts) {
    const expected = hashes[artifact.relative];
    if (expected === undefined) throw new Error(`verify stamp does not cover ${artifact.relative}`);
    if (expected !== artifact.sha256.toLowerCase()) {
      throw new Error(`verify stamp is stale: ${artifact.relative} does not match`);
    }
  }
  // Every current .json/.md artifact under work/ must be covered by the stamp:
  // unstamped additions (e.g. a newly added work/triage.json or work/audit.json)
  // fail closed.
  for (const existing of walkWorkArtifactPaths(workspaceDir)) {
    if (hashes[existing] === undefined) {
      throw new Error(`verify stamp is stale: unstamped work artifact present: ${existing}`);
    }
  }
  verifyWorkspaceMetaHashes(controlDir, workspaceDir, true);
  return { verifiedAt: parsed.verifiedAt };
}

// ---------------------------------------------------------------- spec eligibility

// The automation gate's spec path rule (`SPEC_PATH_RE` in
// v2/orchestrator/gates.ts): both automation roles write one spec per case
// directly in e2e/web (v2/roles.yaml `writes:`), so nothing else was ever
// gated, linted or executed by the pipeline.
const PUBLISHABLE_SPEC_PATH_RE = /^e2e\/web\/[a-z0-9-]+\.spec\.ts$/;
// A spec target of an audit flag names exactly one publishable spec; any
// other file (a local helper or the protected harness) can change every spec
// that imports it.
const AUDIT_SPEC_TARGET_RE = /\.spec\.ts$/;
// Ticket keys that may appear in the single-line PR title / commit subject.
const TITLE_TICKET_RE = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;

function isProtectedSpecPath(relative: string): boolean {
  const exact = new Set<string>(PROTECTED_WEB_HARNESS_FILES);
  if (exact.has(relative)) return true;
  const base = path.posix.basename(relative);
  if (base === 'support.ts' || base === 'support.js') return true;
  if (base.startsWith('playwright.config.')) return true;
  return PROTECTED_WEB_HARNESS_FILES.some((protectedPath) => path.posix.basename(protectedPath) === base);
}

function validateCandidateSpecPath(relative: unknown, context: string): string {
  if (typeof relative !== 'string' || relative === '') {
    throw new Error(`${context}: spec_path must be a non-empty string`);
  }
  if (relative.includes('\0') || FORBIDDEN_TEXT_RE.test(relative) || relative.includes('\\')) {
    throw new Error(`${context}: spec_path contains unsafe characters: ${relative}`);
  }
  if (!PUBLISHABLE_SPEC_PATH_RE.test(relative) || isProtectedSpecPath(relative)) {
    throw new Error(`${context}: invalid or protected spec_path: ${relative}`);
  }
  return relative;
}

type CaseMeta = {
  testCase: TestCase;
  area: string;
  rules: Array<{ rule_id: string; source: string }>;
};

type CandidateSpec = {
  sourcePath: string;
  sha256: string;
  caseIds: string[];
  areas: string[];
  tickets: string[];
  flows: string[];
  sources: string[];
};

type PendingBlocker = { decisionId: string; reason: string; targetRef?: string };

function auditFlagMatches(entry: CandidateSpec, item: DecisionItem): { matches: boolean; reason: string } {
  const payload = isPlainObject(item.payload) ? item.payload : {};
  const rawRef = payload.target_ref;
  if (typeof rawRef !== 'string' || rawRef.trim() === '') {
    return { matches: true, reason: 'unparseable/global audit-flag target' };
  }
  const ref = rawRef.trim();
  const areaMatch = /^area:([a-z0-9][a-z0-9-]*)$/.exec(ref);
  if (areaMatch) {
    return { matches: entry.areas.includes(areaMatch[1]), reason: `area:${areaMatch[1]}` };
  }
  const parsed = parseAuditTarget(ref);
  if (!parsed) return { matches: true, reason: `unparseable/global audit-flag target ${ref}` };
  switch (parsed.kind) {
    case 'case':
      return { matches: entry.caseIds.includes(parsed.caseId), reason: ref };
    case 'item':
      return { matches: entry.caseIds.includes(parsed.caseId), reason: ref };
    case 'spec':
      // A helper or harness file can taint every spec that imports it.
      if (!AUDIT_SPEC_TARGET_RE.test(parsed.file)) return { matches: true, reason: `${ref} (helper or harness file)` };
      return { matches: entry.sourcePath === parsed.file, reason: ref };
    case 'finding':
      // A triage finding reference is not one of the scoped spec targets;
      // fail closed and treat it as global.
      return { matches: true, reason: ref };
    default:
      return { matches: true, reason: ref };
  }
}

type ClarificationIndex = {
  byId: Map<string, { sources: string[]; blocksCases: string[] }>;
};

function parseStringArrayStrict(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim() === '') return null;
    out.push(entry.trim());
  }
  return out;
}

function pendingBlockersFor(
  entry: CandidateSpec,
  pending: DecisionItem[],
  clarIndex: ClarificationIndex,
  policy: LocatorPolicy,
): PendingBlocker[] {
  const blockers: PendingBlocker[] = [];
  for (const item of pending) {
    if (item.kind === 'strategy') continue;
    if (!isPlainObject(item.payload)) {
      blockers.push({ decisionId: item.id, reason: `malformed ${item.kind} payload (fail-closed)` });
      continue;
    }
    const payload = item.payload;
    if (item.kind === 'audit-flag') {
      const result = auditFlagMatches(entry, item);
      if (result.matches) blockers.push({ decisionId: item.id, reason: result.reason, targetRef: result.reason });
      continue;
    }
    if (item.kind === 'repair-proposal') {
      const rawCaseId = payload.case_id;
      const rawSpecFile = payload.spec_file;
      if (
        (rawCaseId !== undefined && (typeof rawCaseId !== 'string' || rawCaseId.trim() === '')) ||
        (rawSpecFile !== undefined && (typeof rawSpecFile !== 'string' || rawSpecFile.trim() === ''))
      ) {
        blockers.push({ decisionId: item.id, reason: 'malformed repair-proposal target (fail-closed)' });
        continue;
      }
      const caseId = typeof rawCaseId === 'string' ? rawCaseId.trim() : null;
      const specFile = typeof rawSpecFile === 'string' ? rawSpecFile.trim() : null;
      if (caseId === null && specFile === null) {
        blockers.push({ decisionId: item.id, reason: 'unparseable/global repair-proposal target' });
        continue;
      }
      const caseMatches = caseId !== null && entry.caseIds.includes(caseId);
      const specMatches = specFile !== null && entry.sourcePath === specFile;
      if (caseMatches || specMatches) {
        blockers.push({
          decisionId: item.id,
          reason: caseId !== null ? `case:${caseId}` : `spec:${specFile}`,
        });
      }
      continue;
    }
    if (item.kind === 'testid-request') {
      // The published spec does not use the test id: a semantic-first request
      // is testability debt. Every other pending kind still blocks.
      if (pendingTestIdRequestIsDebt(policy, payload)) continue;
      const blocksCases = parseStringArrayStrict(payload.blocks_cases);
      if (blocksCases === null || blocksCases.length === 0) {
        blockers.push({ decisionId: item.id, reason: 'malformed testid-request blocks_cases (fail-closed)' });
        continue;
      }
      const hit = entry.caseIds.filter((caseId) => blocksCases.includes(caseId));
      if (hit.length > 0) blockers.push({ decisionId: item.id, reason: `testid-request naming case ${hit.join(', ')}` });
      continue;
    }
    // bug, env-note, clarification
    const failingCases = payload.failing_cases !== undefined ? parseStringArrayStrict(payload.failing_cases) : [];
    const blocksCases = payload.blocks_cases !== undefined ? parseStringArrayStrict(payload.blocks_cases) : [];
    const violatedSources = payload.violated_sources !== undefined ? parseStringArrayStrict(payload.violated_sources) : [];
    if (failingCases === null || blocksCases === null || violatedSources === null) {
      blockers.push({ decisionId: item.id, reason: `malformed ${item.kind} references (fail-closed)` });
      continue;
    }
    const namedCases = new Set<string>([...failingCases, ...blocksCases]);
    const caseHit = entry.caseIds.filter((caseId) => namedCases.has(caseId));
    if (caseHit.length > 0) {
      blockers.push({ decisionId: item.id, reason: `${item.kind} naming case ${caseHit.join(', ')}` });
      continue;
    }
    if (item.kind === 'clarification') {
      if (payload.clarification_id !== undefined && (typeof payload.clarification_id !== 'string' || payload.clarification_id.trim() === '')) {
        blockers.push({ decisionId: item.id, reason: 'malformed clarification_id (fail-closed)' });
        continue;
      }
      const clarId = typeof payload.clarification_id === 'string' ? payload.clarification_id.trim() : null;
      const sourceMatches = violatedSources.filter((src) => entry.sources.includes(src));
      if (sourceMatches.length > 0) {
        blockers.push({ decisionId: item.id, reason: `clarification citing source ${sourceMatches.join(', ')}` });
        continue;
      }
      if (clarId !== null) {
        if (entry.sources.includes(`Clarification ${clarId}`) || entry.sources.includes(clarId)) {
          blockers.push({ decisionId: item.id, reason: `clarification ${clarId}` });
          continue;
        }
        const meta = clarIndex.byId.get(clarId);
        if (meta) {
          const clarCaseHit = entry.caseIds.filter((cid) => meta.blocksCases.includes(cid));
          const clarSrcHit = meta.sources.filter((src) => entry.sources.includes(src));
          if (clarCaseHit.length > 0 || clarSrcHit.length > 0) {
            blockers.push({ decisionId: item.id, reason: `clarification ${clarId}` });
            continue;
          }
        }
      }
    }
    if (item.kind === 'bug') {
      if (payload.ticket_key !== undefined && (typeof payload.ticket_key !== 'string' || payload.ticket_key.trim() === '')) {
        blockers.push({ decisionId: item.id, reason: 'malformed bug ticket_key (fail-closed)' });
        continue;
      }
      const ticketKey = typeof payload.ticket_key === 'string' ? payload.ticket_key.trim() : null;
      if (ticketKey !== null && entry.tickets.includes(ticketKey)) {
        blockers.push({ decisionId: item.id, reason: `bug naming ticket ${ticketKey}` });
        continue;
      }
      const sourceMatches = violatedSources.filter((src) => entry.sources.includes(src));
      if (sourceMatches.length > 0) {
        blockers.push({ decisionId: item.id, reason: `bug citing source ${sourceMatches.join(', ')}` });
        continue;
      }
    }
  }
  return blockers;
}

/**
 * Verify that any relative import in a candidate spec outside the protected
 * harness (`PROTECTED_WEB_HARNESS_FILES`) already exists as a regular file in
 * the target repository (so we never publish a spec with a broken local helper
 * import).
 */
function checkLocalHelperImports(
  workspaceDir: string,
  specRelative: string,
  specText: string,
  targetRepo: string,
  specPrefix: string,
): void {
  const wsAbs = path.resolve(workspaceDir);
  const specAbs = path.join(wsAbs, specRelative);
  const protectedAbs = new Set(PROTECTED_WEB_HARNESS_FILES.map((rel) => path.resolve(wsAbs, rel)));
  for (const specifier of extractRelativeModuleSpecifiersAst(specText, specAbs)) {
    if (!specifier) continue;
    const candidates = relativeImportCandidates(specAbs, specifier);
    let resolvedRel: string | null = null;
    for (const candAbs of candidates) {
      const rel = path.relative(wsAbs, candAbs).split(path.sep).join('/');
      if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) continue;
      if (protectedAbs.has(path.resolve(wsAbs, rel))) {
        resolvedRel = null;
        break;
      }
      if (resolveRegularFile(wsAbs, rel)) {
        resolvedRel = rel;
        break;
      }
    }
    if (resolvedRel === null) continue;
    const targetHelperRel = assertSafeTargetRelative(specPrefix ? `${specPrefix}/${resolvedRel}` : resolvedRel);
    const helperInTarget = inspectTargetPath(targetRepo, targetHelperRel);
    if (!helperInTarget.exists) {
      throw new Error(
        `spec ${specRelative} imports local helper "${specifier}" (${resolvedRel}) which is not present in target repository at ${targetHelperRel}`,
      );
    }
  }
}

// ---------------------------------------------------------------- target repository inspection

function assertSafeTargetRelative(relative: string): string {
  if (
    relative === '' ||
    relative.includes('\0') ||
    relative.includes('\\') ||
    path.isAbsolute(relative) ||
    relative.startsWith('/')
  ) {
    throw new Error(`unsafe target path: ${relative}`);
  }
  const segments = relative.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..' || segment.toLowerCase() === '.git')) {
    throw new Error(`unsafe target path: ${relative}`);
  }
  return relative;
}

function inspectTargetPath(targetRepo: string, targetPath: string): { targetSha256: string | null; exists: boolean } {
  let bytes: Buffer | null;
  try {
    bytes = readOptionalRegularFileBytes(targetRepo, targetPath);
  } catch (error) {
    throw new Error(`target path ${targetPath} is unsafe or unreadable: ${(error as Error).message}`);
  }
  if (bytes === null) return { targetSha256: null, exists: false };
  return { targetSha256: sha256Hex(bytes), exists: true };
}

// ---------------------------------------------------------------- proposal

export type SpecPublicationAction = 'add' | 'update' | 'unchanged';

export type SpecPublicationEntry = {
  sourcePath: string;
  targetPath: string;
  sha256: string;
  targetSha256: string | null;
  action: SpecPublicationAction;
  caseIds: string[];
  areas: string[];
  tickets: string[];
  flows: string[];
  sources: string[];
};

export type SpecPublicationSummary = {
  total: number;
  added: number;
  updated: number;
  unchanged: number;
  areas: string[];
  cases: string[];
  tickets: string[];
  areaCount: number;
  caseCount: number;
  ticketCount: number;
  appBuild: string | null;
};

export type SpecPullRequestProposal = {
  version: 1;
  title: string;
  branch: string | null;
  baseBranch: string | null;
  summary: SpecPublicationSummary;
  specs: SpecPublicationEntry[];
  markdown: string;
  contentHash: string;
};

export type SpecPublicationPlan = {
  workspaceDir: string;
  controlDir: string;
  targetRepo: string;
  specPrefix: string;
  branch: string | null;
  baseBranch: string | null;
  strategyDecisionId: string;
  appBuild: string | null;
  specs: SpecPublicationEntry[];
  proposal: SpecPullRequestProposal;
};

export type PullRequestReceipt = {
  provider?: string;
  url?: string;
  id?: string | number;
  branch?: string;
  baseBranch?: string;
  [key: string]: unknown;
};

export type PullRequestConnector = {
  createPullRequest(proposal: SpecPullRequestProposal): Promise<PullRequestReceipt>;
};

export type SpecPublishOptions = {
  targetRepo: string;
  branch?: string;
  baseBranch?: string;
  specPrefix?: string;
  cases?: string[];
  areas?: string[];
  requireVerified?: boolean;
  allowDirty?: boolean;
  noGit?: boolean;
  commit?: boolean;
  allowExistingBranch?: boolean;
  allowDefaultBranch?: boolean;
  dryRun?: boolean;
  outDir?: string;
  prConnector?: PullRequestConnector;
};

export type SpecPublicationLedgerRecord = {
  publishedAt: string;
  targetRepo: string;
  branch: string | null;
  baseBranch: string | null;
  commitSha: string | null;
  contentHash: string;
  title: string;
  specCount: number;
  added: number;
  updated: number;
  unchanged: number;
  files: Array<{
    sourcePath: string;
    targetPath: string;
    action: SpecPublicationAction;
    sha256: string;
    targetSha256: string | null;
  }>;
  prReceipt?: PullRequestReceipt;
  /** Set when the pull request connector failed after the specs were written. */
  prError?: string;
};

export type SpecPublicationLedger = {
  version: 1;
  publications: SpecPublicationLedgerRecord[];
};

export type PublishSpecsResult = {
  applied: boolean;
  dryRun: boolean;
  plan: SpecPublicationPlan;
  proposal: SpecPullRequestProposal;
  writtenFiles: string[];
  commitSha: string | null;
  prResult: PullRequestReceipt | null;
  ledgerPath?: string;
  outDir?: string;
};

function renderProposalMarkdown(input: {
  title: string;
  branch: string | null;
  baseBranch: string | null;
  summary: SpecPublicationSummary;
  specs: SpecPublicationEntry[];
}): string {
  const { summary, specs } = input;
  const lines: string[] = [];
  lines.push(`# ${markdownText(input.title, 250)}`, '');
  lines.push(
    `Publishes ${summary.total} approved spec${summary.total === 1 ? '' : 's'}: ${summary.added} added, ${summary.updated} updated, ${summary.unchanged} unchanged across ${summary.areaCount} area${summary.areaCount === 1 ? '' : 's'}, ${summary.caseCount} case${summary.caseCount === 1 ? '' : 's'} and ${summary.ticketCount} ticket${summary.ticketCount === 1 ? '' : 's'}.`,
  );
  if (input.branch) lines.push(`Target branch: ${inlineCodeMarkdown(input.branch, 200)}`);
  if (input.baseBranch) lines.push(`Base branch: ${inlineCodeMarkdown(input.baseBranch, 200)}`);
  if (summary.appBuild) lines.push(`App build: ${inlineCodeMarkdown(summary.appBuild, 160)}`);
  lines.push(
    '',
    '> These specs were generated and verified by the QA pipeline. They require human code review before merge.',
    '',
  );
  lines.push('## Published specs', '');
  lines.push('| Action | Target | Source | Cases | Flows | Tickets | Sources | SHA-256 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const spec of specs) {
    const cellList = (values: string[], max = 120): string =>
      values.length > 0 ? values.map((value) => inlineCodeMarkdown(value, max)).join('<br>') : '-';
    lines.push(
      `| ${markdownText(spec.action, 20)} | ${inlineCodeMarkdown(spec.targetPath, 240)} | ${inlineCodeMarkdown(spec.sourcePath, 240)} | ${cellList(spec.caseIds)} | ${cellList(spec.flows)} | ${cellList(spec.tickets)} | ${cellList(spec.sources, 160)} | ${inlineCodeMarkdown(spec.sha256, 64)} |`,
    );
  }
  lines.push('', '## Linked tickets', '');
  if (summary.tickets.length === 0) {
    lines.push('_No linked tickets._');
  } else {
    for (const ticket of summary.tickets) lines.push(`- ${inlineCodeMarkdown(ticket, 120)}`);
  }
  lines.push('', '## Areas and cases', '');
  lines.push(`- Areas: ${summary.areas.length > 0 ? summary.areas.map((area) => inlineCodeMarkdown(area, 120)).join(', ') : '_none_'}`);
  lines.push(`- Cases: ${summary.cases.length > 0 ? summary.cases.map((caseId) => inlineCodeMarkdown(caseId, 120)).join(', ') : '_none_'}`);
  return `${lines.join('\n')}\n`;
}

function buildProposal(input: {
  branch: string | null;
  baseBranch: string | null;
  summary: SpecPublicationSummary;
  specs: SpecPublicationEntry[];
}): SpecPullRequestProposal {
  // Case tickets are free text (validateAreaCasesOutput only requires
  // strings): only plain ticket keys reach the PR title and commit subject;
  // every ticket still appears escaped in the body.
  const safeTickets = input.summary.tickets.filter((ticket) => TITLE_TICKET_RE.test(ticket) && ticket.length <= 40);
  const baseTitle = `qa: publish ${input.summary.total} approved spec${input.summary.total === 1 ? '' : 's'}${safeTickets.length > 0 ? ` (${safeTickets.join(', ')})` : ''}`;
  const title = cleanText(baseTitle, 250);
  const markdown = renderProposalMarkdown({
    title,
    branch: input.branch,
    baseBranch: input.baseBranch,
    summary: input.summary,
    specs: input.specs,
  });
  const contentForHash = {
    version: 1,
    title,
    branch: input.branch,
    baseBranch: input.baseBranch,
    summary: input.summary,
    specs: input.specs,
    markdown,
  };
  const contentHash = contentHashFor(contentForHash);
  return {
    version: 1,
    title,
    branch: input.branch,
    baseBranch: input.baseBranch,
    summary: input.summary,
    specs: input.specs,
    markdown,
    contentHash,
  };
}

// ---------------------------------------------------------------- plan

/** Nearest existing ancestor's real path joined with the missing tail. */
function realPathOfMaybeMissing(abs: string): string {
  const missing: string[] = [];
  let current = path.resolve(abs);
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...missing.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(abs);
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

function automationJobId(kind: AutomationAreaOutput['kind'], area: string): string {
  return `${kind === 'api' ? 'automation-api' : 'automation-web'}:${area}`;
}

/**
 * The automation output an agent wrote is trusted only when the orchestrator
 * accepted it: its job finished (`done`, i.e. the automation gate passed) and
 * the file still has the bytes the job recorded. A failed, running or paused
 * job, or an output edited afterwards, never yields a publishable spec.
 */
function requireAcceptedAutomationOutput(
  workspaceDir: string,
  state: Record<string, unknown> | null,
  file: { name: string; relative: string; bytes: Buffer; value: AutomationAreaOutput },
): void {
  const expectedName = `${file.value.kind}-${file.value.area}.json`;
  if (file.name !== expectedName) {
    throw new Error(`automation output ${file.relative} names ${file.value.kind}/${file.value.area}, expected file ${expectedName}`);
  }
  const jobId = automationJobId(file.value.kind, file.value.area);
  if (state === null) {
    throw new Error(`automation output ${file.relative} has no run state: job ${jobId} is not recorded as done (fail-closed)`);
  }
  const jobs = state.jobs;
  const job = isPlainObject(jobs) ? jobs[jobId] : undefined;
  if (!isPlainObject(job)) {
    throw new Error(`automation output ${file.relative} was not accepted: job ${jobId} is missing from state.json (fail-closed)`);
  }
  if (job.status !== 'done') {
    throw new Error(`automation output ${file.relative} was not accepted: job ${jobId} is ${cleanText(String(job.status), 40) || 'unknown'}, not done`);
  }
  if (job.outputPath !== file.relative) {
    throw new Error(`automation output ${file.relative} was not accepted: job ${jobId} records a different output path`);
  }
  if (typeof job.outputHash !== 'string' || job.outputHash.toLowerCase() !== sha256Hex(file.bytes)) {
    throw new Error(`automation output ${file.relative} changed after job ${jobId} completed (output hash mismatch, fail-closed)`);
  }
  if (Array.isArray(job.sourceContextFiles) && isPlainObject(job.sourceHashes)) {
    const contextFiles = job.sourceContextFiles.filter((p): p is string => typeof p === 'string');
    const recorded: Record<string, string> = {};
    for (const [k, v] of Object.entries(job.sourceHashes)) {
      if (typeof v === 'string') recorded[k] = v;
    }
    const changed = diffSourceHashes(workspaceDir, contextFiles, recorded);
    if (changed.length > 0) {
      throw new Error(`automation output ${file.relative} is stale: upstream source(s) changed (${changed.join(', ')})`);
    }
  }
  // If a cross-model auditor job exists in state.json for this area (or global)
  // and was reopened (e.g. after an approved repair), do not publish until the
  // auditor finishes again.
  if (isPlainObject(jobs)) {
    for (const auditJobId of [`auditor:${file.value.area}`, 'auditor']) {
      const auditJob = jobs[auditJobId];
      if (isPlainObject(auditJob) && auditJob.status !== 'done' && auditJob.status !== 'skipped') {
        throw new Error(
          `spec publication blocked: ${auditJobId} is ${cleanText(String(auditJob.status), 40) || 'pending'} (re-run audit before publishing)`,
        );
      }
    }
  }
}

function computeSpecEntries(targetAbs: string, specPrefix: string, selected: CandidateSpec[]): SpecPublicationEntry[] {
  return selected.map((candidate) => {
    const targetPath = assertSafeTargetRelative(specPrefix ? `${specPrefix}/${candidate.sourcePath}` : candidate.sourcePath);
    const target = inspectTargetPath(targetAbs, targetPath);
    const action: SpecPublicationAction = target.targetSha256 === null
      ? 'add'
      : target.targetSha256 === candidate.sha256
        ? 'unchanged'
        : 'update';
    return {
      sourcePath: candidate.sourcePath,
      targetPath,
      sha256: candidate.sha256,
      targetSha256: target.targetSha256,
      action,
      caseIds: candidate.caseIds,
      areas: candidate.areas,
      tickets: candidate.tickets,
      flows: candidate.flows,
      sources: candidate.sources,
    };
  });
}

function buildSummary(entries: SpecPublicationEntry[], appBuild: string | null): SpecPublicationSummary {
  const areas = uniqueSorted(entries.flatMap((entry) => entry.areas));
  const caseIds = uniqueSorted(entries.flatMap((entry) => entry.caseIds));
  const tickets = uniqueSorted(entries.flatMap((entry) => entry.tickets));
  return {
    total: entries.length,
    added: entries.filter((entry) => entry.action === 'add').length,
    updated: entries.filter((entry) => entry.action === 'update').length,
    unchanged: entries.filter((entry) => entry.action === 'unchanged').length,
    areas,
    cases: caseIds,
    tickets,
    areaCount: areas.length,
    caseCount: caseIds.length,
    ticketCount: tickets.length,
    appBuild,
  };
}

function gitBlobSha256(targetRepo: string, gitTopReal: string, ref: string, targetPath: string): string | null {
  const targetReal = fs.realpathSync(targetRepo);
  const fullTarget = path.join(targetReal, targetPath);
  const repoRel = path.relative(gitTopReal, fullTarget).split(path.sep).join('/');
  const res = spawnSync('git', ['-C', targetRepo, 'show', `${ref}:${repoRel}`], {
    env: gitEnv(),
    timeout: 60_000,
    maxBuffer: 20 * 1024 * 1024,
  });
  if (res.error) throw new Error(`git show failed: ${res.error.message}`);
  if (res.status !== 0) return null;
  const buf = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout ?? '', 'utf8');
  return sha256Hex(buf);
}

function computeBaseEntries(
  targetRepo: string,
  gitTopReal: string,
  baseBranch: string,
  specs: SpecPublicationEntry[],
): SpecPublicationEntry[] {
  return specs.map((spec) => {
    const baseSha = gitBlobSha256(targetRepo, gitTopReal, baseBranch, spec.targetPath);
    const action: SpecPublicationAction = baseSha === null
      ? 'add'
      : baseSha === spec.sha256
        ? 'unchanged'
        : 'update';
    return {
      ...spec,
      targetSha256: baseSha,
      action,
    };
  });
}

/**
 * Re-inspect the target repository (for example after switching to the
 * publication branch, whose files can differ from the checkout that was
 * planned) and rebuild the add/update/unchanged entries and the proposal.
 * When `baseBranch` is set, the PR proposal diffs against `baseBranch` while
 * `plan.specs` keeps the working-tree diff on `branch` for writing/committing.
 */
function refreshPlanAgainstTarget(
  plan: SpecPublicationPlan,
  gitTopReal: string | null = null,
): SpecPublicationPlan {
  const specs = computeSpecEntries(plan.targetRepo, plan.specPrefix, plan.specs.map((spec) => ({
    sourcePath: spec.sourcePath,
    sha256: spec.sha256,
    caseIds: spec.caseIds,
    areas: spec.areas,
    tickets: spec.tickets,
    flows: spec.flows,
    sources: spec.sources,
  })));
  const proposalSpecs = plan.baseBranch !== null && gitTopReal !== null
    ? computeBaseEntries(plan.targetRepo, gitTopReal, plan.baseBranch, specs)
    : specs;
  const proposal = buildProposal({
    branch: plan.branch,
    baseBranch: plan.baseBranch,
    summary: buildSummary(proposalSpecs, plan.appBuild),
    specs: proposalSpecs,
  });
  return { ...plan, specs, proposal };
}

export function planSpecPublication(workspaceDir: string, opts: SpecPublishOptions): SpecPublicationPlan {
  if (!isPlainObject(opts)) throw new Error('spec publication options must be an object');
  if (typeof workspaceDir !== 'string' || workspaceDir.trim() === '' || workspaceDir.includes('\0')) {
    throw new Error('workspaceDir must be a non-empty path');
  }
  if (typeof opts.targetRepo !== 'string' || opts.targetRepo.trim() === '' || opts.targetRepo.includes('\0')) {
    throw new Error('targetRepo must be a non-empty path');
  }
  if (opts.outDir !== undefined) {
    if (typeof opts.outDir !== 'string' || opts.outDir.trim() === '' || opts.outDir.includes('\0')) {
      throw new Error('outDir must be a non-empty path');
    }
  }

  // Options that would otherwise be silently ignored are refused.
  if (opts.commit === true && opts.noGit === true) {
    throw new Error('commit cannot be combined with noGit: a plain directory has no git history');
  }
  if (opts.commit === true && opts.dryRun === true) {
    throw new Error('commit cannot be combined with dryRun: a dry run never writes or commits');
  }
  if (opts.noGit === true) {
    for (const [flag, value] of [
      ['allowDirty', opts.allowDirty],
      ['allowExistingBranch', opts.allowExistingBranch],
      ['allowDefaultBranch', opts.allowDefaultBranch],
    ] as const) {
      if (value === true) throw new Error(`${flag} cannot be combined with noGit: it only applies to a git target`);
    }
    if (opts.branch !== undefined) {
      throw new Error('branch cannot be combined with noGit: a plain directory has no git branches');
    }
    if (opts.baseBranch !== undefined) {
      throw new Error('baseBranch cannot be combined with noGit: a plain directory has no git branches');
    }
  }
  if (opts.allowDefaultBranch === true && opts.branch === undefined) {
    throw new Error('allowDefaultBranch needs a branch');
  }

  const wsAbs = path.resolve(workspaceDir);
  const controlDir = controlDirFor(wsAbs);
  requireRealDirectory(wsAbs, 'workspace directory');
  requireRealDirectory(controlDir, 'control directory');

  const targetAbs = path.resolve(opts.targetRepo);
  requireRealDirectory(targetAbs, 'target repository');

  const wsReal = fs.realpathSync(wsAbs);
  const controlReal = fs.realpathSync(controlDir);
  const targetReal = fs.realpathSync(targetAbs);
  for (const [leftLabel, left, rightLabel, right] of [
    ['target repository', targetReal, 'workspace', wsReal],
    ['target repository', targetReal, 'control directory', controlReal],
  ] as const) {
    if (isInsideOrEqual(left, right) || isInsideOrEqual(right, left)) {
      throw new Error(`${leftLabel} must not overlap ${rightLabel}: ${targetAbs}`);
    }
  }
  const outReal = opts.outDir !== undefined ? realPathOfMaybeMissing(opts.outDir) : null;
  if (outReal !== null) {
    // Proposal files must not land in the application repository (they would
    // dirty or be committed with it), the workspace, or the control directory.
    for (const [label, other] of [
      ['target repository', targetReal],
      ['workspace', wsReal],
      ['control directory', controlReal],
    ] as const) {
      if (isInsideOrEqual(other, outReal) || isInsideOrEqual(outReal, other)) {
        throw new Error(`outDir must not overlap the ${label}: ${path.resolve(opts.outDir!)}`);
      }
    }
  }
  // If targetRepo sits inside a git worktree (e.g. a monorepo subfolder),
  // ensure workspace, controlDir and outDir are outside that whole git repo.
  if (opts.noGit !== true) {
    const inside = runGit(targetAbs, ['rev-parse', '--is-inside-work-tree']);
    if (inside.status === 0 && inside.stdout.trim() === 'true') {
      const top = runGit(targetAbs, ['rev-parse', '--show-toplevel']);
      if (top.status === 0 && top.stdout.trim() !== '') {
        let topReal: string | null = null;
        try { topReal = fs.realpathSync(path.resolve(top.stdout.trim())); } catch { topReal = null; }
        if (topReal !== null) {
          const checks: Array<[string, string]> = [
            ['workspace', wsReal],
            ['control directory', controlReal],
          ];
          if (outReal !== null) checks.push(['outDir', outReal]);
          for (const [label, other] of checks) {
            if (isInsideOrEqual(topReal, other) || isInsideOrEqual(other, topReal)) {
              throw new Error(`${label} must not be inside the target git repository`);
            }
          }
        }
      }
    }
  }

  let branch: string | null = null;
  if (opts.branch !== undefined) {
    branch = validateGitBranchName(opts.branch, {
      allowDefaultBranch: opts.allowDefaultBranch === true,
      label: 'branch',
    });
  }
  if (branch === null && opts.dryRun !== true && opts.noGit !== true) {
    throw new Error('branch is required when applying to a git repository (or pass noGit/dryRun)');
  }
  let baseBranch: string | null = null;
  if (opts.baseBranch !== undefined) {
    baseBranch = validateGitBranchName(opts.baseBranch, { allowDefaultBranch: true, label: 'baseBranch' });
  }
  const specPrefix = validateSpecPrefix(opts.specPrefix);
  const requestedCases = validateNameList(opts.cases, 'cases');
  const requestedAreas = validateNameList(opts.areas, 'areas');

  const casesFiles = readWorkJsonDir<AreaCasesOutput>(
    wsAbs,
    'work/cases',
    validateAreaCasesOutput,
    'cases',
  );
  const automationFiles = readWorkJsonDir<AutomationAreaOutput>(
    wsAbs,
    'work/automation',
    validateAutomationAreaOutput,
    'automation',
  );

  const decisions = readDecisionsFailClosed(controlDir);
  const strategyItem = requireApprovedStrategy(decisions);
  let approvedAreas: Set<string> | null = null;
  if (strategyItem.status === 'edited') {
    const check = validateStrategyOutput(strategyItem.payload);
    if (!check.ok) {
      throw new Error(`edited strategy payload is invalid (fail-closed): ${check.errors.slice(0, 5).join('; ')}`);
    }
  }
  if (isPlainObject(strategyItem.payload) && Array.isArray(strategyItem.payload.groups) && strategyItem.payload.groups.length > 0) {
    const areas = new Set<string>();
    for (const g of strategyItem.payload.groups) {
      if (isPlainObject(g) && typeof g.area === 'string' && g.area.trim() !== '') areas.add(g.area.trim());
    }
    if (areas.size > 0) approvedAreas = areas;
  }

  const state = readStateOptional(controlDir);
  if (state !== null && state.executionSummary !== undefined && !isPlainObject(state.executionSummary)) {
    throw new Error('run state executionSummary is corrupt (fail-closed)');
  }
  const executionSummary = state && isPlainObject(state.executionSummary) ? state.executionSummary : null;
  let appBuild: string | null = null;
  if (executionSummary && typeof executionSummary.appBuild === 'string' && executionSummary.appBuild.trim() !== '') {
    appBuild = executionSummary.appBuild;
  }

  // Validate protected harness integrity and lint config files fail-closed.
  verifyWorkspaceMetaHashes(controlDir, wsAbs, false);
  const publicationProfile: TargetProfile = loadEffectiveProfile(controlDir) ?? loadBuiltinTokenMartProfile();
  const trustedFlowVerifiedByCase = loadTrustedFlowVerifiedIds(controlDir, wsAbs, state);

  if (opts.requireVerified === true) {
    const requiredArtifacts = [...casesFiles, ...automationFiles].map((file) => ({
      relative: file.relative,
      sha256: sha256Hex(file.bytes),
    }));
    checkVerifyStamp(controlDir, wsAbs, requiredArtifacts);
    // The stamp hashes work/ only: the specs must also be the ones the latest
    // execution ran (the engine's own staleness rule for Stage 6).
    if (executionSummary === null || typeof executionSummary.specHash !== 'string' || executionSummary.specHash === '') {
      throw new Error('requireVerified needs a recorded execution: state.json has no execution spec hash (fail-closed)');
    }
    if (executionSummary.specHash !== hashSpecInputs(wsAbs)) {
      throw new Error('verify stamp is stale: specs under e2e/web changed after the latest execution');
    }
  }

  const caseOutcomes: Record<string, 'passed' | 'failed'> = {};
  if (executionSummary?.caseOutcomes !== undefined) {
    if (!isPlainObject(executionSummary.caseOutcomes)) {
      throw new Error('run state executionSummary.caseOutcomes is corrupt (fail-closed)');
    }
    for (const [k, v] of Object.entries(executionSummary.caseOutcomes)) {
      if (v !== 'passed' && v !== 'failed') {
        throw new Error(`run state executionSummary.caseOutcomes[${k}] is invalid (fail-closed)`);
      }
      caseOutcomes[k] = v;
    }
  }
  const failingCasesSet = new Set<string>();
  if (executionSummary?.failingCases !== undefined) {
    const parsedFailing = parseStringArrayStrict(executionSummary.failingCases);
    if (parsedFailing === null) {
      throw new Error('run state executionSummary.failingCases is corrupt (fail-closed)');
    }
    for (const cid of parsedFailing) failingCasesSet.add(cid);
  }
  const executionId = executionSummary && typeof executionSummary.executionId === 'string' ? executionSummary.executionId : 'unknown';

  const stateJobs = state && isPlainObject(state.jobs) ? state.jobs : null;
  const caseMeta = new Map<string, CaseMeta>();
  const allCases: TestCase[] = [];
  const clarIndex: ClarificationIndex = { byId: new Map() };
  // Cases whose cited owner answers were changed or revoked after the Analyst read them.
  const changedAnswers = new Map<string, string[]>();
  const activeAnswers = activeAnswerHashes(loadOwnerAnswersFailClosed(wsAbs));
  for (const file of casesFiles) {
    const areaOutput = file.value;
    const expectedCasesFile = `${areaOutput.area}.json`;
    if (file.name !== expectedCasesFile) {
      throw new Error(`cases file ${file.relative} names area ${areaOutput.area}, expected file ${expectedCasesFile}`);
    }
    const analystJob = stateJobs && isPlainObject(stateJobs[`analyst:${areaOutput.area}`])
      ? stateJobs[`analyst:${areaOutput.area}`] as Record<string, unknown>
      : null;
    if (analystJob !== null) {
      if (analystJob.status !== 'done') {
        throw new Error(`cases file ${file.relative} was not accepted: job analyst:${areaOutput.area} is ${cleanText(String(analystJob.status), 40) || 'unknown'}, not done`);
      }
      if (typeof analystJob.outputHash === 'string' && analystJob.outputHash.toLowerCase() !== sha256Hex(file.bytes)) {
        throw new Error(`cases file ${file.relative} changed after job analyst:${areaOutput.area} completed (output hash mismatch, fail-closed)`);
      }
    }
    for (const [caseId, ids] of casesWithChangedAnswers(areaOutput, analystJob?.ownerAnswerHashes, activeAnswers)) {
      changedAnswers.set(caseId, ids);
    }
    for (const clar of areaOutput.clarifications ?? []) {
      const sources: string[] = [];
      for (const s of clar.sources ?? []) if (typeof s === 'string' && s.trim() !== '') sources.push(s.trim());
      const blocksCases: string[] = [];
      for (const cid of clar.blocks_cases ?? []) if (typeof cid === 'string' && cid.trim() !== '') blocksCases.push(cid.trim());
      clarIndex.byId.set(clar.id, { sources, blocksCases });
    }
    for (const testCase of areaOutput.cases) {
      if (caseMeta.has(testCase.id)) throw new Error(`duplicate case id across work/cases files: ${testCase.id}`);
      const meta: CaseMeta = {
        testCase,
        area: areaOutput.area,
        rules: areaOutput.rules.map((rule) => ({ rule_id: rule.rule_id, source: rule.source })),
      };
      caseMeta.set(testCase.id, meta);
      allCases.push(testCase);
    }
  }

  // Every automation entry, in any state: a verified spec that another entry
  // contradicts (same spec path or same case in another state) is ambiguous.
  const entriesBySpec = new Map<string, string[]>();
  const entriesByCase = new Map<string, string[]>();
  for (const file of automationFiles) {
    for (const specEntry of file.value.specs) {
      const label = `${file.relative} ${specEntry.case_id}=${specEntry.state}`;
      entriesByCase.set(specEntry.case_id, [...(entriesByCase.get(specEntry.case_id) ?? []), label]);
      if (typeof specEntry.spec_path === 'string' && specEntry.spec_path !== '') {
        const key = specEntry.spec_path.trim().replaceAll('\\', '/').replace(/^\.\/+/, '');
        entriesBySpec.set(key, [...(entriesBySpec.get(key) ?? []), label]);
      }
      for (const extra of specEntry.extra_spec_paths ?? []) entriesBySpec.set(extra, [...(entriesBySpec.get(extra) ?? []), label]);
    }
  }

  const candidates = new Map<string, CandidateSpec>();
  for (const file of automationFiles) {
    const areaOutput = file.value;
    const verifiedEntries = areaOutput.specs.filter((specEntry) => specEntry.state === 'verified');
    if (verifiedEntries.length === 0) continue;
    requireAcceptedAutomationOutput(wsAbs, state, file);
    // A case may have more specs, which an accepted audit rework added; each is checked like the first.
    const publishable = verifiedEntries.flatMap((entry) =>
      [entry.spec_path, ...(entry.extra_spec_paths ?? [])].map((specPath) => ({ ...entry, spec_path: specPath })));
    for (const specEntry of publishable) {
      const context = `automation area ${areaOutput.area} case ${specEntry.case_id}`;
      if (approvedAreas !== null && !approvedAreas.has(areaOutput.area)) {
        throw new Error(`${context}: area ${areaOutput.area} is not in the approved strategy`);
      }
      const sourcePath = validateCandidateSpecPath(specEntry.spec_path, context);
      const sameCase = entriesByCase.get(specEntry.case_id) ?? [];
      const sameSpec = entriesBySpec.get(sourcePath) ?? [];
      if (sameCase.length > 1 || sameSpec.length > 1) {
        throw new Error(`${context}: conflicting automation entries for ${sourcePath}: ${uniqueSorted([...sameCase, ...sameSpec]).join('; ')}`);
      }
      const meta = caseMeta.get(specEntry.case_id);
      if (!meta) throw new Error(`${context}: case is not defined in work/cases (fail-closed)`);
      if (meta.testCase.status !== 'ready') {
        throw new Error(`${context}: case status is ${cleanText(meta.testCase.status, 40)}, not ready`);
      }
      if (meta.area !== areaOutput.area) {
        throw new Error(`${context}: case belongs to area ${meta.area}, not ${areaOutput.area}`);
      }
      if (caseOutcomes[specEntry.case_id] === 'failed' || failingCasesSet.has(specEntry.case_id)) {
        throw new Error(`${context}: spec failed its latest execution (${cleanText(executionId, 80)}); resolve the failure or exclude the case`);
      }
      if (opts.requireVerified === true && caseOutcomes[specEntry.case_id] !== 'passed') {
        throw new Error(`${context}: requireVerified demands a passing execution outcome (case did not pass in ${cleanText(executionId, 80)})`);
      }
      if (!resolveRegularFile(wsAbs, sourcePath)) {
        throw new Error(`${context}: spec file is missing, is not a regular file, or is a symlink: ${sourcePath}`);
      }
      const firstBytes = readStrictOptional(wsAbs, sourcePath, `spec file ${sourcePath}`);
      if (firstBytes === null) throw new Error(`${context}: spec file is missing: ${sourcePath}`);
      // The allowed case set binds the spec header to this entry's case, so
      // the item mapping check always runs against the right case. Trusted
      // flow-verified testids come from controlDir/testability/pre-flow.json.
      const flowVerifiedTestIds = trustedFlowVerifiedByCase.get(specEntry.case_id) ?? new Set<string>();
      const lint = lintSpecFile(wsAbs, sourcePath, allCases, new Set([specEntry.case_id]), {
        flowVerifiedTestIds,
        profile: publicationProfile,
      });
      if (!lint.ok || lint.problems.length > 0) {
        const details = lint.problems
          .slice(0, 8)
          .map((problem) => `${sourcePath}:${problem.line} ${problem.rule}: ${problem.message}`)
          .join('; ');
        throw new Error(`${context}: spec failed lint: ${details}`);
      }
      const bytes = readStrictOptional(wsAbs, sourcePath, `spec file ${sourcePath}`);
      if (bytes === null) throw new Error(`${context}: spec file disappeared: ${sourcePath}`);
      if (sha256Hex(bytes) !== sha256Hex(firstBytes)) throw new Error(`${context}: spec file changed while linting: ${sourcePath}`);
      const specText = bytes.toString('utf8');
      checkLocalHelperImports(wsAbs, sourcePath, specText, targetAbs, specPrefix);
      const header = parseSpecHeader(specText);
      if (header.caseId !== specEntry.case_id) {
        throw new Error(`${context}: spec header names case ${cleanText(header.caseId, 80) || '(missing)'}`);
      }
      const tickets: string[] = [];
      for (const ticket of meta.testCase.tickets) if (typeof ticket === 'string') tickets.push(ticket);
      for (const ticket of header.tickets) if (ticket !== 'none') tickets.push(ticket);
      const sources: string[] = [];
      const flows: string[] = [];
      if (meta.testCase.flow) flows.push(meta.testCase.flow);
      for (const step of meta.testCase.steps) {
        for (const source of step.sources ?? []) if (typeof source === 'string') sources.push(source);
        for (const item of step.items ?? []) for (const source of getItemSources(item)) sources.push(source);
      }
      const ruleIds = new Set(meta.testCase.covers_rules ?? []);
      for (const rule of meta.rules) if (ruleIds.has(rule.rule_id)) sources.push(rule.source);
      if (candidates.has(sourcePath)) throw new Error(`${context}: duplicate spec path ${sourcePath}`);
      candidates.set(sourcePath, {
        sourcePath,
        sha256: sha256Hex(bytes),
        caseIds: [specEntry.case_id],
        areas: [areaOutput.area],
        tickets: uniqueSorted(tickets),
        flows: uniqueSorted(flows),
        sources: uniqueSorted(sources),
      });
    }
  }

  const orderedCandidates = [...candidates.values()].sort((a, b) => a.sourcePath.localeCompare(b.sourcePath));
  if (requestedCases) {
    for (const caseId of requestedCases) {
      if (!orderedCandidates.some((candidate) => candidate.caseIds.includes(caseId))) {
        throw new Error(`requested case "${caseId}" has no eligible spec to publish`);
      }
    }
  }
  if (requestedAreas) {
    for (const area of requestedAreas) {
      if (!orderedCandidates.some((candidate) => candidate.areas.includes(area))) {
        throw new Error(`requested area "${area}" has no eligible spec to publish`);
      }
    }
  }

  let selected = orderedCandidates;
  if (requestedCases) {
    const wanted = new Set(requestedCases);
    selected = selected.filter((candidate) => candidate.caseIds.some((caseId) => wanted.has(caseId)));
  }
  if (requestedAreas) {
    const wanted = new Set(requestedAreas);
    selected = selected.filter((candidate) => candidate.areas.some((area) => wanted.has(area)));
  }
  if (selected.length === 0) throw new Error('no eligible specs to publish');
  for (const candidate of selected) {
    for (const caseId of candidate.caseIds) {
      const ids = changedAnswers.get(caseId);
      if (ids) {
        throw new Error(
          `case ${caseId} is stale: owner answer(s) ${ids.join(', ')} changed or were revoked after its area was analysed; run the area again from the analyst before publishing`,
        );
      }
    }
  }

  const pending = (decisions?.items ?? []).filter((item) => item.status === 'pending');
  const blockedLines: string[] = [];
  const blockingIds = new Set<string>();
  const publicationPolicy = locatorPolicy(publicationProfile);
  for (const candidate of selected) {
    const blockers = pendingBlockersFor(candidate, pending, clarIndex, publicationPolicy);
    if (blockers.length === 0) continue;
    for (const blocker of blockers) blockingIds.add(blocker.decisionId);
    const details = blockers.map((blocker) => `${blocker.decisionId} (${cleanText(blocker.reason, 200)})`).join(', ');
    blockedLines.push(`${candidate.sourcePath} [cases: ${candidate.caseIds.join(', ') || 'none'}] blocked by ${details}`);
  }
  if (blockedLines.length > 0) {
    throw new SpecPublicationBlockedError(
      `spec publication blocked by pending decision(s): ${blockedLines.join('; ')}`,
      [...blockingIds],
    );
  }

  const entries = computeSpecEntries(targetAbs, specPrefix, selected);
  const summary = buildSummary(entries, appBuild);
  const proposal = buildProposal({ branch, baseBranch, summary, specs: entries });
  return {
    workspaceDir: wsAbs,
    controlDir,
    targetRepo: targetAbs,
    specPrefix,
    branch,
    baseBranch,
    strategyDecisionId: strategyItem.id,
    appBuild,
    specs: entries,
    proposal,
  };
}

// ---------------------------------------------------------------- apply helpers

function ensureSafeDirectory(dir: string): string {
  if (typeof dir !== 'string' || dir.trim() === '' || dir.includes('\0')) {
    throw new Error('output directory must be a non-empty path');
  }
  const resolved = path.resolve(dir);
  let status: fs.Stats | null = null;
  try {
    status = fs.lstatSync(resolved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw new Error('output directory is unreadable');
  }
  if (status === null) fs.mkdirSync(resolved, { recursive: true });
  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error('output directory must not be a symlink and must be a directory');
  }
  return resolved;
}

/** Create `<root>/<segments...>` one segment at a time, refusing any symlink or non-directory. */
function ensureDirectoryUnder(root: string, segments: string[]): string {
  let current = path.resolve(root);
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat: fs.Stats | null = null;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw new Error('output directory is unreadable');
    }
    if (stat === null) {
      fs.mkdirSync(current);
      stat = fs.lstatSync(current);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`output directory segment is a symlink or not a directory: ${segment}`);
    }
  }
  return current;
}

function writeFileAtomic(dir: string, filename: string, content: string): string {
  const target = path.join(dir, filename);
  try {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`unsafe output target: ${filename} is a symlink or not a regular file`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
  }
  const tmp = path.join(dir, `.${filename}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, content, { flag: 'wx', mode: 0o644 });
    fs.renameSync(tmp, target);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
  return target;
}

function writeTargetAtomically(targetRepo: string, targetPath: string, bytes: Buffer): string {
  assertSafeTargetRelative(targetPath);
  const root = path.resolve(targetRepo);
  const canonicalRoot = fs.realpathSync(root);
  const segments = targetPath.split('/');
  const filename = segments.pop()!;
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat: fs.Stats | null = null;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw new Error(`target path is unreadable: ${(error as Error).message}`);
      }
    }
    if (stat === null) {
      fs.mkdirSync(current);
      stat = fs.lstatSync(current);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`target path contains a symlink or non-directory segment: ${path.relative(root, current).split(path.sep).join('/')}`);
    }
    const real = fs.realpathSync(current);
    if (!isInsideOrEqual(canonicalRoot, real)) {
      throw new Error(`target path escapes the target repository: ${targetPath}`);
    }
  }
  const target = path.join(current, filename);
  try {
    const existing = fs.lstatSync(target);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`target path is a symlink or not a regular file: ${targetPath}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
  }
  const tmp = path.join(current, `.${filename}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o644 });
    fs.renameSync(tmp, target);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
  const written = readOptionalRegularFileBytes(root, targetPath);
  if (written === null || sha256Hex(written) !== sha256Hex(bytes)) {
    throw new Error(`target file verification failed after write: ${targetPath}`);
  }
  return target;
}

// Environment variables that point git at another repository, index or
// object store than `-C <targetRepo>` (for example when the CLI runs inside a
// git hook): every git call here must act on the target repository only.
const GIT_REDIRECT_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
] as const;

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const key of GIT_REDIRECT_ENV) delete env[key];
  return env;
}

function runGit(cwd: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const result = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: gitEnv(),
    timeout: 60_000,
  });
  if (result.error) throw new Error(`git ${args[0]} failed: ${result.error.message}`);
  return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function gitOrThrow(cwd: string, args: string[], label: string): string {
  const result = runGit(cwd, args);
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout).trim().slice(0, 400);
    throw new Error(`git ${label} failed${detail ? `: ${detail}` : ''}`);
  }
  return result.stdout.trim();
}

function assertGitWorktree(targetRepo: string, isolated: Array<{ label: string; dir: string }>): string {
  const inside = runGit(targetRepo, ['rev-parse', '--is-inside-work-tree']);
  if (inside.status !== 0 || inside.stdout.trim() !== 'true') {
    throw new Error(`target repository is not a git worktree: ${targetRepo}`);
  }
  const top = runGit(targetRepo, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0 || top.stdout.trim() === '') {
    throw new Error('could not resolve target repository top-level');
  }
  let topReal: string;
  try {
    topReal = fs.realpathSync(path.resolve(top.stdout.trim()));
  } catch {
    throw new Error('target repository top-level does not resolve');
  }
  const targetReal = fs.realpathSync(targetRepo);
  if (!isInsideOrEqual(topReal, targetReal)) {
    throw new Error('target repository is outside its git top-level');
  }
  // The target may be a folder inside a larger repository (a monorepo app):
  // the agent workspace, control directory, and outDir must sit outside that
  // whole repository.
  for (const { label, dir } of isolated) {
    const real = realPathOfMaybeMissing(dir);
    if (isInsideOrEqual(topReal, real) || isInsideOrEqual(real, topReal)) {
      throw new Error(`${label} must not be inside the target git repository`);
    }
  }
  // A pull request needs a base commit: an unborn HEAD (no commits yet) is refused.
  const head = runGit(targetRepo, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  if (head.status !== 0) {
    throw new Error('target repository has no commits (unborn HEAD); create a base commit first');
  }
  return topReal;
}

function assertTargetPathsCleanInGit(targetRepo: string, targetPaths: string[]): void {
  if (targetPaths.length === 0) return;
  const dirty = gitOrThrow(targetRepo, ['status', '--porcelain', '--', ...targetPaths], 'status target paths');
  if (dirty !== '') {
    throw new Error(
      `target spec path(s) have uncommitted or untracked changes in target repository (refusing to overwrite or silently skip): ${dirty.split('\n').slice(0, 5).join('; ')}`,
    );
  }
}

function ensureGitBranch(
  targetRepo: string,
  branch: string,
  opts: { baseBranch: string | null; allowExistingBranch: boolean },
): { reusedExisting: boolean } {
  // Branch names were validated (no leading "-"); `--` still ends option
  // parsing so a name can never be read as a flag or a path.
  if (opts.baseBranch !== null) {
    const baseCheck = runGit(targetRepo, ['rev-parse', '--verify', '--quiet', `${opts.baseBranch}^{commit}`]);
    if (baseCheck.status !== 0) throw new Error(`base branch does not resolve in target repository: ${opts.baseBranch}`);
  }
  const exists = runGit(targetRepo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
  if (exists.status === 0) {
    if (!opts.allowExistingBranch) {
      throw new Error(`branch already exists in target repository: ${branch} (pass allowExistingBranch to reuse it)`);
    }
    if (opts.baseBranch !== null) {
      // An existing branch is reused as it is; the proposal's base branch is
      // only truthful when that branch already contains it.
      const ancestor = runGit(targetRepo, ['merge-base', '--is-ancestor', `${opts.baseBranch}^{commit}`, `refs/heads/${branch}`]);
      if (ancestor.status === 1) {
        throw new Error(`existing branch ${branch} does not contain base branch ${opts.baseBranch}; rebase or delete it first`);
      }
      if (ancestor.status !== 0) {
        const detail = (ancestor.stderr || ancestor.stdout).trim().slice(0, 400);
        throw new Error(`could not compare ${branch} with base branch ${opts.baseBranch}${detail ? `: ${detail}` : ''}`);
      }
    }
    gitOrThrow(targetRepo, ['checkout', '-q', branch, '--'], `checkout ${branch}`);
    return { reusedExisting: true };
  }
  if (exists.status !== 1) {
    const detail = (exists.stderr || exists.stdout).trim().slice(0, 400);
    throw new Error(`could not inspect branches in target repository${detail ? `: ${detail}` : ''}`);
  }
  if (opts.baseBranch !== null) {
    gitOrThrow(targetRepo, ['checkout', '-q', '-b', branch, opts.baseBranch, '--'], `create branch ${branch} from ${opts.baseBranch}`);
  } else {
    gitOrThrow(targetRepo, ['checkout', '-q', '-b', branch, '--'], `create branch ${branch}`);
  }
  return { reusedExisting: false };
}

function publicationSlug(branch: string | null): string {
  const raw = branch ?? 'run';
  const slug = raw
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+/, '')
    .replace(/[.-]+$/, '');
  if (!slug || slug === '.' || slug === '..' || slug.includes('..')) return 'run';
  return slug.slice(0, 100);
}

export function specPublicationsPath(workspaceDir: string): string {
  return path.join(controlDirFor(workspaceDir), 'spec-publications.json');
}

function loadSpecPublicationLedgerFailClosed(controlDir: string): SpecPublicationLedger {
  let bytes: Buffer | null;
  try {
    bytes = readOptionalRegularFileBytes(controlDir, 'spec-publications.json');
  } catch (error) {
    throw new Error(`spec publication ledger is fail-closed: ${(error as Error).message}`);
  }
  if (bytes === null) return { version: 1, publications: [] };
  const parsed = parseJsonBuffer(bytes, 'spec publication ledger');
  if (!isPlainObject(parsed) || parsed.version !== 1 || !Array.isArray(parsed.publications)) {
    throw new Error('spec publication ledger is corrupt or invalid (fail-closed)');
  }
  for (const record of parsed.publications) {
    if (
      !isPlainObject(record) ||
      typeof record.contentHash !== 'string' ||
      !/^[0-9a-f]{64}$/i.test(record.contentHash) ||
      typeof record.publishedAt !== 'string' ||
      record.publishedAt.trim() === '' ||
      typeof record.targetRepo !== 'string' ||
      record.targetRepo.trim() === '' ||
      typeof record.title !== 'string' ||
      record.title.trim() === '' ||
      typeof record.specCount !== 'number' ||
      !Number.isInteger(record.specCount) ||
      record.specCount < 0 ||
      typeof record.added !== 'number' ||
      !Number.isInteger(record.added) ||
      record.added < 0 ||
      typeof record.updated !== 'number' ||
      !Number.isInteger(record.updated) ||
      record.updated < 0 ||
      typeof record.unchanged !== 'number' ||
      !Number.isInteger(record.unchanged) ||
      record.unchanged < 0 ||
      !Array.isArray(record.files)
    ) {
      throw new Error('spec publication ledger is corrupt or invalid (fail-closed)');
    }
  }
  return parsed as unknown as SpecPublicationLedger;
}

function saveSpecPublicationLedgerAtomic(controlDir: string, ledger: SpecPublicationLedger): string {
  const tmpName = `.spec-publications.json.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const tmpAbs = path.join(controlDir, tmpName);
  try {
    writeRegularFile(controlDir, tmpName, JSON.stringify(ledger, null, 2) + '\n');
    fs.renameSync(tmpAbs, path.join(controlDir, 'spec-publications.json'));
  } catch (error) {
    fs.rmSync(tmpAbs, { force: true });
    throw error;
  }
  return path.join(controlDir, 'spec-publications.json');
}

// ---------------------------------------------------------------- publish

function stripUrlCredentials(raw: string): string {
  try {
    const parsed = new URL(raw);
    if (parsed.username !== '' || parsed.password !== '') {
      parsed.username = '';
      parsed.password = '';
      return parsed.toString();
    }
  } catch {
    // Non-URL strings are still redacted by cleanText below.
  }
  return raw;
}

/** Keep only the documented receipt fields, as redacted single-line text. */
function sanitizeReceipt(receipt: unknown): PullRequestReceipt {
  if (!isPlainObject(receipt)) throw new Error('pull request connector returned an invalid receipt');
  const out: PullRequestReceipt = {};
  for (const key of ['provider', 'url', 'branch', 'baseBranch'] as const) {
    const raw = receipt[key];
    if (typeof raw !== 'string') continue;
    const stripped = key === 'url' ? stripUrlCredentials(raw) : raw;
    const cleaned = cleanText(stripped, 500);
    if (cleaned !== '') out[key] = cleaned;
  }
  const id = receipt.id;
  if (typeof id === 'string' && cleanText(id, 200) !== '') out.id = cleanText(id, 200);
  else if (typeof id === 'number' && Number.isFinite(id)) out.id = id;
  return out;
}

function preflightOutDirWithoutCreate(dir: string): void {
  if (typeof dir !== 'string' || dir.trim() === '' || dir.includes('\0')) {
    throw new Error('output directory must be a non-empty path');
  }
  const resolved = path.resolve(dir);
  try {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error('output directory must not be a symlink and must be a directory');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
  }
}

export async function publishApprovedSpecs(workspaceDir: string, opts: SpecPublishOptions): Promise<PublishSpecsResult> {
  let plan = planSpecPublication(workspaceDir, opts);
  const dryRun = opts.dryRun === true;

  if (dryRun) {
    const proposal = plan.proposal;
    const writtenFiles: string[] = [];
    let outDir: string | undefined;
    if (opts.outDir !== undefined) {
      outDir = ensureSafeDirectory(opts.outDir);
      writtenFiles.push(writeFileAtomic(outDir, 'pr-proposal.json', JSON.stringify(proposal, null, 2) + '\n'));
      writtenFiles.push(writeFileAtomic(outDir, 'pr-proposal.md', proposal.markdown));
    }
    return {
      applied: false,
      dryRun: true,
      plan,
      proposal,
      writtenFiles,
      commitSha: null,
      prResult: null,
      ...(outDir !== undefined ? { outDir } : {}),
    };
  }

  const controlDir = plan.controlDir;
  const targetRepo = plan.targetRepo;

  // Preflight every fail-closed input before touching the target repository:
  // a corrupt ledger, unsafe output directory or invalid connector must not
  // leave a branch, commit or file behind.
  const ledger = loadSpecPublicationLedgerFailClosed(controlDir);
  if (opts.outDir !== undefined) preflightOutDirWithoutCreate(opts.outDir);
  if (opts.prConnector !== undefined) {
    const connector = opts.prConnector;
    if (!connector || typeof connector !== 'object' || typeof connector.createPullRequest !== 'function') {
      throw new Error('prConnector must provide createPullRequest(proposal)');
    }
  }

  // Re-read every workspace spec before touching the target repository: the
  // bytes that were hashed in the plan are the bytes that are published.
  const specBytes = new Map<string, Buffer>();
  for (const entry of plan.specs) {
    const bytes = readStrictOptional(plan.workspaceDir, entry.sourcePath, `spec file ${entry.sourcePath}`);
    if (bytes === null) throw new Error(`workspace spec disappeared before publish: ${entry.sourcePath}`);
    if (sha256Hex(bytes) !== entry.sha256) throw new Error(`workspace spec changed before publish: ${entry.sourcePath}`);
    specBytes.set(entry.sourcePath, bytes);
  }

  const branch: string | null = plan.branch;
  let gitTopReal: string | null = null;
  let reusedExistingBranch = false;
  if (opts.noGit !== true) {
    if (branch === null) throw new Error('branch is required when applying to a git repository');
    const isolated: Array<{ label: string; dir: string }> = [
      { label: 'workspace', dir: plan.workspaceDir },
      { label: 'control directory', dir: controlDir },
    ];
    if (opts.outDir !== undefined) isolated.push({ label: 'outDir', dir: opts.outDir });
    gitTopReal = assertGitWorktree(targetRepo, isolated);
    const status = gitOrThrow(targetRepo, ['status', '--porcelain'], 'status');
    if (status !== '' && opts.allowDirty !== true) {
      throw new Error('target repository has uncommitted changes (pass allowDirty to override)');
    }
    // Even with allowDirty, never clobber uncommitted/untracked changes on the
    // target spec paths themselves.
    assertTargetPathsCleanInGit(targetRepo, plan.specs.map((entry) => entry.targetPath));
    const branchRes = ensureGitBranch(targetRepo, branch, {
      baseBranch: plan.baseBranch,
      allowExistingBranch: opts.allowExistingBranch === true,
    });
    reusedExistingBranch = branchRes.reusedExisting;
  }

  // Defer creating outDir until git preflight succeeds so a failed preflight
  // never leaves an empty directory behind.
  const outDir = opts.outDir !== undefined
    ? ensureSafeDirectory(opts.outDir)
    : ensureDirectoryUnder(controlDir, ['spec-publications', publicationSlug(plan.branch)]);

  // From here on the target repository may already be on the publication
  // branch: report that state with any failure, never roll back silently.
  const writtenFiles: string[] = [];
  let writtenSpecCount = 0;
  let commitSha: string | null = null;
  try {
    // The branch that was just checked out (an existing branch or a new one
    // from baseBranch) can hold different files than the checkout that was
    // planned: re-inspect so no spec is wrongly skipped as unchanged.
    if (opts.noGit !== true) {
      plan = refreshPlanAgainstTarget(plan, gitTopReal);
      assertTargetPathsCleanInGit(targetRepo, plan.specs.map((entry) => entry.targetPath));
    }

    for (const entry of plan.specs) {
      if (entry.action === 'unchanged') continue;
      const bytes = specBytes.get(entry.sourcePath)!;
      const targetAbs = writeTargetAtomically(targetRepo, entry.targetPath, bytes);
      writtenFiles.push(targetAbs);
      writtenSpecCount += 1;
    }

    if (opts.commit === true) {
      const changed = plan.specs.filter((entry) => entry.action !== 'unchanged').map((entry) => entry.targetPath);
      if (changed.length > 0) {
        // `git commit -- <paths>` commits only these paths, so changes the
        // owner staged before (allowDirty) stay staged and uncommitted.
        gitOrThrow(targetRepo, ['add', '--', ...changed], 'add');
        gitOrThrow(targetRepo, ['commit', '-q', '-m', plan.proposal.title, '--', ...changed], 'commit');
        commitSha = gitOrThrow(targetRepo, ['rev-parse', 'HEAD'], 'rev-parse HEAD');
        if (!/^[0-9a-f]{40}$/i.test(commitSha)) throw new Error('git rev-parse HEAD did not return a commit SHA');
      }
    }
  } catch (error) {
    const where = opts.noGit === true ? 'target directory' : `target repository (now on branch ${branch})`;
    const files = writtenFiles.length > 0 ? `; files written: ${writtenFiles.join(', ')}` : '; no spec file written';
    throw new Error(`${(error as Error).message} [${where}${files}; nothing was pushed]`);
  }

  const proposal = plan.proposal;
  writtenFiles.push(writeFileAtomic(outDir, 'pr-proposal.json', JSON.stringify(proposal, null, 2) + '\n'));
  writtenFiles.push(writeFileAtomic(outDir, 'pr-proposal.md', proposal.markdown));

  const record: SpecPublicationLedgerRecord = {
    publishedAt: new Date().toISOString(),
    targetRepo,
    branch,
    baseBranch: plan.baseBranch,
    commitSha,
    contentHash: proposal.contentHash,
    title: proposal.title,
    specCount: proposal.specs.length,
    added: proposal.summary.added,
    updated: proposal.summary.updated,
    unchanged: proposal.summary.unchanged,
    files: proposal.specs.map((spec) => ({
      sourcePath: spec.sourcePath,
      targetPath: spec.targetPath,
      action: spec.action,
      sha256: spec.sha256,
      targetSha256: spec.targetSha256,
    })),
  };

  let prResult: PullRequestReceipt | null = null;
  if (opts.prConnector !== undefined) {
    // In git mode, do not ask a PR connector to open a 0-commit empty PR when
    // nothing was written and the branch has zero commits ahead of base.
    let shouldInvokePr = true;
    if (opts.noGit !== true && writtenSpecCount === 0) {
      if (plan.baseBranch !== null) {
        const ahead = Number(gitOrThrow(targetRepo, ['rev-list', '--count', `${plan.baseBranch}..HEAD`], 'rev-list'));
        if (ahead === 0) shouldInvokePr = false;
      } else if (!reusedExistingBranch) {
        shouldInvokePr = false;
      }
    }
    if (shouldInvokePr) {
      try {
        prResult = sanitizeReceipt(await opts.prConnector.createPullRequest(proposal));
      } catch (error) {
        // The specs are already written (and maybe committed): the ledger keeps
        // that publication, with the connector failure, before the error surfaces.
        ledger.publications.push({ ...record, prError: cleanText((error as Error)?.message ?? String(error), 400) });
        saveSpecPublicationLedgerAtomic(controlDir, ledger);
        throw new Error(`pull request connector failed: ${cleanText((error as Error)?.message ?? String(error), 400)} (publication recorded in the ledger)`);
      }
      record.prReceipt = prResult;
    }
  }

  ledger.publications.push(record);
  const ledgerPath = saveSpecPublicationLedgerAtomic(controlDir, ledger);

  return {
    applied: true,
    dryRun: false,
    plan,
    proposal,
    writtenFiles,
    commitSha,
    prResult,
    ledgerPath,
    outDir,
  };
}
