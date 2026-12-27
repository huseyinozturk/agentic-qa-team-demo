// Bounded audit rework (step 3 of docs/adr/95pct-detection-loop-and-stimulus-gates.md).
//
// Before the final audit, the cross-family auditor reads every area once. Its
// grounded high and medium disagreements about a spec go to the automation
// writer, who may only ADD to the specs of the flagged cases. No model decides
// whether the addition stays: this file compares every file with a snapshot
// taken before the writer ran, repeats the static gates, runs the spec several
// times and, on any doubt, puts the old bytes back. The final auditor then
// reads the result cold; nothing it can open mentions the rework.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { parseSpecHeader } from '../../runner/src/webflows.ts';
import type { TargetProfile } from '../profile.ts';
import { resolveShardReadScope, type RoleSpec } from '../roles.ts';
import type { AuditOutput, AutomationAreaOutput, AutomationSpecEntry, TestCase } from '../schemas.ts';
import { auditReworkLimitProblems, DEFAULT_AUDIT_REWORK_ROUNDS, DEFAULT_CLEAN_REPEATS } from './audit-rework-limits.ts';
import { judgeAutomationArea, parseAuditTarget } from './gates.ts';
import { analyzeSpecFile, callbackCall, containsNode, isExpressionAwaitedOrReturned, isPromiseCombinator, testRootsOf, unwrapped } from './mapping-ast.ts';
import { checkAndBuildAreaMapping, collectCaseItems, ITEM_ID_RE, RAN_DELETION, writeMappingFiles, type SpecMappingRow, type StimulusDeletionStatus } from './mapping.ts';
import { expectCallNodes, itemIds, normalizedExpectCalls, parseErrors, tokenText } from './repair.ts';
import type { CaseRerunExecutor } from './runner.ts';
import { ensureRegularDirectory, plainObjects, readJsonFile, readOptionalRegularFileBytes, removeRegularFileIfPresent, walkRegularFiles, writeRegularFileAtomic } from './safe-fs.ts';
import type { AuditReworkArea, AuditReworkDisagreement, AuditReworkRound, AuditReworkSpecRecord, AuditReworkUnit, RunState } from './state.ts';
import { runStimulusDeletionCheck } from './stimulus-deletion.ts';
import { DELETION_KINDS } from './stimulus-gate.ts';

// ---------------------------------------------------------------- configuration

/** Everything the rework stage writes into the workspace lies here; the final auditor never reads it. */
export const AUDIT_REWORK_DIR = 'work/audit-rework';

export type AuditReworkOptions = { enabled?: boolean; maxRounds?: number; cleanRepeats?: number };
export type AuditReworkConfig = { enabled: boolean; maxRounds: number; cleanRepeats: number };

/** The engine option wins over the profile; without either, rework follows `test_design.enforce`. */
export function resolveAuditReworkConfig(profile: Pick<TargetProfile, 'test_design' | 'audit_rework'>, override?: AuditReworkOptions): AuditReworkConfig {
  if (override?.enabled !== undefined && typeof override.enabled !== 'boolean') throw new Error('auditRework.enabled must be a boolean');
  const maxRounds = override?.maxRounds ?? profile.audit_rework?.max_rounds ?? DEFAULT_AUDIT_REWORK_ROUNDS;
  const cleanRepeats = override?.cleanRepeats ?? profile.audit_rework?.clean_repeats ?? DEFAULT_CLEAN_REPEATS;
  const problems = auditReworkLimitProblems(maxRounds, cleanRepeats);
  if (problems.length > 0) throw new Error(problems.map((p) => `auditRework.${p.field} ${p.message}`).join('; '));
  const enabled = override?.enabled ?? profile.audit_rework?.enabled ?? profile.test_design.enforce === true;
  return { enabled: enabled && maxRounds > 0, maxRounds, cleanRepeats };
}

export const reworkAuditJobId = (area: string, round: number): string => `auditor-rework-r${round}:${area}`;
export const reworkAuditPath = (area: string, round: number): string => `${AUDIT_REWORK_DIR}/round-${round}/${area}.json`;
export const reworkWriterJobId = (kind: 'api' | 'web', area: string, round: number): string => `automation-${kind}-rework-r${round}:${area}`;
export const reworkWriterPath = (kind: 'api' | 'web', area: string, round: number): string => `${AUDIT_REWORK_DIR}/round-${round}/writer/${kind}-${area}.json`;

// ---------------------------------------------------------------- isolation of the final audit

/** Throws when a final auditor could see anything of the rework: in its jail, its inputs or its prompt. `shard` is null for one auditor of everything. */
export function assertFinalAuditIsolation(
  workspaceDir: string,
  role: RoleSpec,
  shard: string | null,
  given: { contextFiles: readonly string[]; prompt: string },
): void {
  const root = fs.realpathSync(workspaceDir);
  const hidden = path.join(root, AUDIT_REWORK_DIR);
  const inside = (parent: string, child: string): boolean => child === parent || child.startsWith(`${parent}${path.sep}`);
  const scope = resolveShardReadScope(workspaceDir, role, shard === null ? {} : { area: shard, scope: shard === 'triage' ? 'triage' : 'area' });
  const name = shard ?? 'all areas';
  const files = given.contextFiles.map((file) => path.resolve(root, file.replace(/[*<].*$/, '')));
  const open = [...scope.readSubpaths, ...scope.readLiterals, ...files].find((target) => inside(target, hidden) || inside(hidden, target));
  if (open) throw new Error(`the final audit of ${name} could read ${AUDIT_REWORK_DIR}/ through ${path.relative(root, open) || '.'}`);
  if (given.prompt.toLowerCase().includes(AUDIT_REWORK_DIR)) throw new Error(`the final audit prompt of ${name} mentions ${AUDIT_REWORK_DIR}/`);
}

// ---------------------------------------------------------------- which disagreements a writer may act on

const REWORK_CATEGORIES: ReadonlySet<string> = new Set(['spec-fidelity', 'coverage-gap']);
const REWORK_SEVERITIES: ReadonlySet<string> = new Set(['high', 'medium']);

const specPathsOf = (entry: AutomationSpecEntry): string[] => (entry.spec_path ? [entry.spec_path, ...(entry.extra_spec_paths ?? [])] : []);
const kindOf = (testCase: TestCase): 'api' | 'web' => (testCase.type === 'api' ? 'api' : 'web');

/** The automated specs of an area, per case, from the accepted automation outputs. */
function specsByCase(outputs: readonly AutomationAreaOutput[], area: string): Map<string, string[]> {
  return new Map(outputs.filter((o) => o.area === area).flatMap((o) => o.specs)
    .filter((entry) => entry.state === 'verified' || entry.state === 'failed')
    .map((entry) => [entry.case_id, specPathsOf(entry)]));
}

/** The local files a spec loads, itself included. */
const loadedFiles = (workspaceDir: string, spec: string): string[] => {
  try {
    return analyzeSpecFile(path.join(workspaceDir, spec), workspaceDir).sources.map((source) => source.relPath);
  } catch {
    return [];
  }
};

/**
 * The disagreements a writer may answer by adding to a spec: high or medium,
 * about a spec or a gap, on a case whose spec passes now. Source-fidelity stays
 * out, since acting on it could invent a requirement; a failing case belongs to
 * triage, and no test is changed to make a failure pass.
 */
export function actionableDisagreements(
  audit: AuditOutput,
  ctx: { workspaceDir: string; area: string; cases: readonly TestCase[]; outputs: readonly AutomationAreaOutput[]; caseOutcomes: Readonly<Record<string, string>> },
): { actionable: AuditReworkDisagreement[]; setAside: AuditReworkRound['set_aside'] } {
  const byId = new Map(ctx.cases.map((c) => [c.id, c]));
  const specs = specsByCase(ctx.outputs, ctx.area);
  const caseOf = (ref: string): string | { problem: string } => {
    const target = parseAuditTarget(ref);
    if (!target || target.kind === 'finding') return { problem: 'the target is no case, item or spec' };
    if (target.kind === 'spec') {
      const owners = [...specs].filter(([, files]) => files.includes(target.file));
      const users = owners.length > 0 ? owners : [...specs].filter(([, files]) => files.some((file) => loadedFiles(ctx.workspaceDir, file).includes(target.file)));
      if (users.length !== 1) return { problem: users.length === 0 ? 'no spec of the area uses this file' : 'several cases of the area share this file' };
      return users[0][0];
    }
    const testCase = byId.get(target.caseId);
    if (!testCase) return { problem: 'the case is not in this area' };
    if (target.kind === 'item' && !collectCaseItems(testCase).some((item) => item.id === target.itemId)) return { problem: 'the case has no such check item' };
    return target.caseId;
  };
  const actionable: AuditReworkDisagreement[] = [];
  const setAside: AuditReworkRound['set_aside'] = [];
  for (const d of audit.disagreements) {
    if (!REWORK_CATEGORIES.has(d.category) || !REWORK_SEVERITIES.has(d.severity)) continue;
    const caseId = caseOf(d.target_ref);
    const problem = typeof caseId !== 'string' ? caseId.problem
      : byId.get(caseId)?.status !== 'ready' || !specs.get(caseId)?.length ? 'the case has no automated spec'
      : ctx.caseOutcomes[caseId] === 'failed' ? 'the case fails in this execution, so triage decides about it'
      : ctx.caseOutcomes[caseId] !== 'passed' ? 'the case did not run in this execution'
      : null;
    if (problem !== null) {
      setAside.push({ id: d.id, target_ref: d.target_ref, reason: problem });
      continue;
    }
    actionable.push({
      id: d.id, severity: d.severity as 'high' | 'medium', category: d.category as 'spec-fidelity' | 'coverage-gap',
      target_ref: d.target_ref, reason: d.reason, suggested_fix: d.suggested_fix, case_id: caseId as string,
    });
  }
  return { actionable, setAside };
}

// ---------------------------------------------------------------- snapshot and rollback

const TREE_ROOT = 'e2e';
/** The runner's own output. Every run writes there, so only what a spec could load as code matters in it. */
const RUNNER_OUTPUT = 'e2e/web/.mock-state';
const SCRIPT_RE = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const sha256 = (data: string | Uint8Array): string => crypto.createHash('sha256').update(data).digest('hex');

export type ReworkSpecSnapshot = {
  relPath: string;
  caseId: string;
  beforeSha256: string;
  beforeContent: string;
  beforeExpects: string[];
  beforeItemIds: string[];
};

export type ReworkSnapshot = {
  version: 1;
  /** Every file below `e2e/`, so nothing the writer touched can hide. */
  files: Record<string, { sha256: string; base64: string }>;
  /** Every folder there: a rollback removes new empty ones and brings lost ones back. */
  dirs: string[];
  /** The specs of the flagged cases. */
  specs: ReworkSpecSnapshot[];
  /** Files an accepted rework rewrites below `work/`, as base64; null for one that did not exist. */
  derived?: Record<string, string | null>;
};

export type ReworkDiff = { modified: string[]; created: string[]; deleted: string[]; refused: string[] };

/**
 * Regular files and folders below `e2e/`, and what is refused there: everything
 * that is neither, and a script in the runner's output. Nothing is left out by
 * its name alone, since an import would find it.
 */
function listTree(workspaceDir: string): { files: string[]; dirs: string[]; refused: string[] } {
  const files: string[] = [];
  const dirs: string[] = [];
  const refused: string[] = [];
  const visit = (relative: string, inOutput: boolean): void => {
    const stat = fs.lstatSync(path.join(workspaceDir, relative), { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isDirectory()) {
      const output = inOutput || relative === RUNNER_OUTPUT;
      if (!output) dirs.push(relative);
      for (const name of fs.readdirSync(path.join(workspaceDir, relative)).sort()) visit(`${relative}/${name}`, output);
    } else if (!stat.isFile() || stat.nlink !== 1 || (inOutput && SCRIPT_RE.test(relative))) refused.push(relative);
    else if (!inOutput) files.push(relative);
  };
  visit(TREE_ROOT, false);
  return { files, dirs, refused };
}

const readBytes = (workspaceDir: string, relative: string): Buffer => {
  const bytes = readOptionalRegularFileBytes(workspaceDir, relative);
  if (bytes === null) throw new Error(`${relative} is missing`);
  return bytes;
};

/** Records `e2e/` before a writer runs. A link anywhere below it is refused: nothing could be restored through it. */
export function takeReworkSnapshot(workspaceDir: string, flagged: ReadonlyArray<{ caseId: string; specPaths: readonly string[] }>): ReworkSnapshot {
  const tree = listTree(workspaceDir);
  if (tree.refused.length > 0) throw new Error(`links and special files are refused, and so are scripts in ${RUNNER_OUTPUT}: ${tree.refused.join(', ')}`);
  const files: ReworkSnapshot['files'] = Object.create(null) as ReworkSnapshot['files'];
  for (const relative of tree.files) {
    const bytes = readBytes(workspaceDir, relative);
    files[relative] = { sha256: sha256(bytes), base64: bytes.toString('base64') };
  }
  const specs = flagged.flatMap(({ caseId, specPaths }) => specPaths.map((relPath): ReworkSpecSnapshot => {
    if (!files[relPath]) throw new Error(`${relPath} is missing`);
    const beforeContent = Buffer.from(files[relPath].base64, 'base64').toString('utf8');
    return {
      relPath, caseId, beforeSha256: files[relPath].sha256, beforeContent,
      beforeExpects: normalizedExpectCalls(beforeContent), beforeItemIds: itemIds(beforeContent),
    };
  }));
  return { version: 1, files, dirs: tree.dirs, specs };
}

export function diffReworkSnapshot(workspaceDir: string, snapshot: ReworkSnapshot): ReworkDiff {
  const tree = listTree(workspaceDir);
  const now = new Set(tree.files);
  return {
    modified: tree.files.filter((file) => snapshot.files[file] && sha256(readBytes(workspaceDir, file)) !== snapshot.files[file].sha256),
    created: tree.files.filter((file) => !snapshot.files[file]),
    deleted: Object.keys(snapshot.files).filter((file) => !now.has(file)).sort(),
    refused: tree.refused,
  };
}

const changedPaths = (diff: ReworkDiff): string[] => [...diff.modified, ...diff.created, ...diff.deleted, ...diff.refused];

/** Removes the folders the snapshot does not know and that hold nothing, the deepest first. */
function pruneNewFolders(workspaceDir: string, snapshot: ReworkSnapshot): void {
  const known = new Set(snapshot.dirs);
  for (const dir of listTree(workspaceDir).dirs.reverse()) {
    if (!known.has(dir) && fs.readdirSync(path.join(workspaceDir, dir)).length === 0) fs.rmdirSync(path.join(workspaceDir, dir));
  }
}

/**
 * Puts files back to their snapshot: all of them, or only `only`. Bytes are
 * written, never merged. When a link or a file in `only` stands where a folder
 * was, all that the folder held comes back with it.
 */
export function restoreReworkSnapshot(workspaceDir: string, snapshot: ReworkSnapshot, only?: ReadonlySet<string>): void {
  const diff = diffReworkSnapshot(workspaceDir, snapshot);
  const replaced = [...diff.refused, ...diff.created].filter((file) => only?.has(file)).map((file) => `${file}/`);
  const wanted = (file: string): boolean => only === undefined || only.has(file) || replaced.some((folder) => file.startsWith(folder));
  // The tree walk never followed a link, so the parents of these are real folders.
  for (const link of diff.refused.filter(wanted)) fs.unlinkSync(path.join(workspaceDir, link));
  for (const file of diff.created.filter(wanted)) removeRegularFileIfPresent(workspaceDir, file);
  pruneNewFolders(workspaceDir, snapshot);
  // A second look: what stood behind a removed link shows up as deleted now.
  const rest = diffReworkSnapshot(workspaceDir, snapshot);
  for (const file of [...rest.modified, ...rest.deleted].filter(wanted)) {
    const abs = path.join(workspaceDir, file);
    if (fs.lstatSync(abs, { throwIfNoEntry: false })?.isDirectory()) fs.rmSync(abs, { recursive: true });
    writeRegularFileAtomic(workspaceDir, file, Buffer.from(snapshot.files[file].base64, 'base64'));
  }
  for (const dir of snapshot.dirs) {
    if (!fs.lstatSync(path.join(workspaceDir, dir), { throwIfNoEntry: false })) ensureRegularDirectory(workspaceDir, dir);
  }
  const left = changedPaths(diffReworkSnapshot(workspaceDir, snapshot)).filter(wanted);
  if (left.length > 0) throw new Error(`rollback failed, these files are not as before: ${left.join(', ')}`);
}

function readSnapshot(controlDir: string, relative: string): ReworkSnapshot {
  const value = readJsonFile<ReworkSnapshot>(controlDir, relative);
  const files = value?.version === 1 && value.files && typeof value.files === 'object' && !Array.isArray(value.files) ? value.files : null;
  const dirs: unknown = value?.dirs;
  if (!value || !files || !Array.isArray(value.specs) || !Array.isArray(dirs) || dirs.some((dir) => typeof dir !== 'string' || !`${dir}/`.startsWith(`${TREE_ROOT}/`))) throw new Error(`audit rework snapshot ${relative} is missing or damaged; restore e2e/ by hand`);
  for (const [file, entry] of Object.entries(files)) {
    if (!file.startsWith(`${TREE_ROOT}/`) || typeof entry?.base64 !== 'string' || sha256(Buffer.from(entry.base64, 'base64')) !== entry.sha256) {
      throw new Error(`audit rework snapshot ${relative} is damaged at ${file}; restore e2e/ by hand`);
    }
  }
  const derived = value.derived ?? {};
  if (Object.entries(derived).some(([file, bytes]) => !file.startsWith('work/') || (bytes !== null && typeof bytes !== 'string'))) {
    throw new Error(`audit rework snapshot ${relative} is damaged; restore e2e/ by hand`);
  }
  return { version: 1, files: Object.assign(Object.create(null) as ReworkSnapshot['files'], files), dirs: value.dirs, specs: value.specs, derived };
}

/**
 * Undoes a rework that a crash interrupted, before any stage hashes or runs the
 * specs: nobody judged those edits. The writer job runs again.
 */
export function recoverPendingRework(workspaceDir: string, controlDir: string, state: RunState): string[] {
  const recovered: string[] = [];
  for (const [area, record] of Object.entries(state.auditRework?.areas ?? {})) {
    const pending = record.pending;
    if (!pending) continue;
    const snapshot = readSnapshot(controlDir, pending.snapshot);
    restoreReworkSnapshot(workspaceDir, snapshot);
    // The run state is saved after these files, so it still describes the old ones.
    for (const [file, bytes] of Object.entries(snapshot.derived ?? {})) {
      if (bytes === null) removeRegularFileIfPresent(workspaceDir, file);
      else writeRegularFileAtomic(workspaceDir, file, Buffer.from(bytes, 'base64'));
    }
    const job = state.jobs[pending.job_id];
    if (job) {
      // As a job that never ran: what is left of the last attempt, its answer included, belongs to edits that are gone.
      removeRegularFileIfPresent(workspaceDir, job.outputPath);
      Object.assign(job, {
        status: 'pending', inputHash: undefined, outputHash: undefined, sourceHashes: undefined, sourceContextFiles: undefined,
        priorRetries: (job.priorRetries ?? 0) + Math.max(0, job.attempts - 1), attempts: 0,
        gateErrors: [], gateWarnings: [], warningAttempts: undefined, lastError: undefined, startedAt: undefined, finishedAt: undefined,
      });
    }
    delete record.pending;
    recovered.push(area);
  }
  return recovered;
}

// ---------------------------------------------------------------- the additive-only rule

/** What `after` lacks of `before`, each entry counted. */
export function missingFrom(before: readonly string[], after: readonly string[]): string[] {
  const left = new Map<string, number>();
  for (const entry of after) left.set(entry, (left.get(entry) ?? 0) + 1);
  return before.filter((entry) => {
    const count = left.get(entry) ?? 0;
    left.set(entry, count - 1);
    return count <= 0;
  });
}

export const parse = (source: string): ts.SourceFile => ts.createSourceFile('spec.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

export function walk(root: ts.Node, visit: (node: ts.Node) => void): void {
  visit(root);
  ts.forEachChild(root, (child) => walk(child, visit));
}

/** The key of `a.b` and `a['b']`; `*` when only a run would tell. */
const accessKey = (node: ts.PropertyAccessExpression | ts.ElementAccessExpression): string =>
  ts.isPropertyAccessExpression(node) ? node.name.text
    : ts.isStringLiteralLike(node.argumentExpression) || ts.isNumericLiteral(node.argumentExpression) ? node.argumentExpression.text : '*';

/** The name an expression starts from: `test` in `(test as any).describe['fail']()`. */
export function rootName(expr: ts.Expression): string | null {
  let current = unwrapped(expr);
  while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current) || ts.isCallExpression(current) || ts.isAwaitExpression(current)) {
    current = unwrapped(current.expression);
  }
  return ts.isIdentifier(current) ? current.text : null;
}

/**
 * Where a node runs, from the inside out up to the test or the named function
 * around it: the callbacks, and every statement that decides whether, or how
 * often, it runs. An awaited `test.step` decides nothing and is left out; one
 * whose promise is stored or chained can swallow a failure, so it counts.
 */
export function placement(node: ts.Node, sf: ts.SourceFile, roots: ReadonlySet<string>): string {
  const chain: string[] = [];
  const text = (part: ts.Node | undefined): string => (part ? tokenText(part, sf) : '');
  for (let child = node, parent = node.parent; parent; child = parent, parent = parent.parent) {
    if (ts.isIfStatement(parent) && child !== parent.expression) chain.push(`${child === parent.thenStatement ? 'if' : 'else of'} ( ${text(parent.expression)} )`);
    else if (ts.isConditionalExpression(parent) && child !== parent.condition) chain.push(`${child === parent.whenTrue ? '?' : ':'} ( ${text(parent.condition)} )`);
    else if (ts.isBinaryExpression(parent) && child === parent.right && ['&&', '||', '??', '&&=', '||=', '??='].includes(parent.operatorToken.getText(sf))) chain.push(`${text(parent.left)} ${parent.operatorToken.getText(sf)}`);
    else if (ts.isCaseClause(parent)) chain.push(`case ${text(parent.expression)}`);
    else if (ts.isDefaultClause(parent)) chain.push('default');
    else if (ts.isSwitchStatement(parent) && child !== parent.expression) chain.push(`switch ( ${text(parent.expression)} )`);
    else if (ts.isWhileStatement(parent) && child !== parent.expression) chain.push(`while ( ${text(parent.expression)} )`);
    else if (ts.isDoStatement(parent)) chain.push(`do while ( ${text(parent.expression)} )`);
    else if (ts.isForStatement(parent) && child !== parent.initializer) chain.push(`for ( ${text(parent.initializer)} ; ${text(parent.condition)} ; ${text(parent.incrementor)} )`);
    else if ((ts.isForInStatement(parent) || ts.isForOfStatement(parent)) && child !== parent.expression) chain.push(`for ( ${text(parent.initializer)} ${ts.isForInStatement(parent) ? 'in' : 'of'} ${text(parent.expression)} )`);
    else if (ts.isTryStatement(parent) && child !== parent.catchClause) chain.push(child === parent.tryBlock ? `try${parent.catchClause ? ' catch' : ''}` : 'finally');
    else if (ts.isCatchClause(parent)) chain.push('catch');
    else if (ts.isLabeledStatement(parent)) chain.push(`label ${parent.label.text}`);
    else if (isPromiseCombinator(parent) && ts.isPropertyAccessExpression(parent.expression) && parent.expression.name.text !== 'all') chain.push(text(parent.expression));
    else if (ts.isPropertyAccessExpression(parent) && child === parent.expression && ['then', 'catch', 'finally'].includes(parent.name.text)) chain.push(`.${parent.name.text}`);
    if (!ts.isFunctionLike(parent)) continue;
    const call = callbackCall(parent);
    if (!call) {
      const { name } = parent as ts.FunctionLikeDeclaration;
      chain.push(`function ${name ? name.getText(sf) : ts.isVariableDeclaration(parent.parent) ? parent.parent.name.getText(sf) : '?'}`);
      break;
    }
    const isStep = ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === 'step' && roots.has(rootName(call.expression) ?? '');
    if (!isStep || !isExpressionAwaitedOrReturned(call)) chain.push(tokenText(call.expression, sf));
  }
  return chain.join(' in ');
}

/**
 * Each assertion with the place it runs in, up to the test. An assertion moved
 * into a function nobody calls or a loop that never turns, or a test that
 * became `test.fail`, keeps its text but not this place.
 */
function placedExpects(sf: ts.SourceFile): string[] {
  const roots = testRootsOf(sf);
  return expectCallNodes(sf).map((node) => `${tokenText(node, sf)} @ ${placement(node, sf, roots)}`);
}

/** Names of this file whose call runs an assertion: functions, and objects and classes that hold one, also through each other. */
export function assertingNames(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const asserts = new Set<ts.Node>(expectCallNodes(sf));
  const candidates: Array<{ name: string; body: ts.Node; alias?: string }> = [];
  walk(sf, (node) => {
    if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name) candidates.push({ name: node.name.text, body: node });
    else if ((ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) ||
      (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left))) {
      const name = (ts.isVariableDeclaration(node) ? node.name : node.left) as ts.Identifier;
      const value = unwrapped(ts.isVariableDeclaration(node) ? node.initializer! : node.right);
      if (ts.isIdentifier(value)) candidates.push({ name: name.text, body: value, alias: value.text });
      // `const row = await check(...)` is an answer, not something to call.
      else if (!ts.isAwaitExpression(value) && containsNode(value, (n) => ts.isFunctionLike(n))) candidates.push({ name: name.text, body: value });
    }
  });
  const roots = testRootsOf(sf);
  for (let size = -1; size !== names.size;) {
    size = names.size;
    for (const { name, body, alias } of candidates) {
      if (names.has(name) || name === 'expect' || roots.has(name)) continue;
      if (alias !== undefined ? names.has(alias) : containsNode(body, (n) => asserts.has(n) || (ts.isIdentifier(n) && n !== (body as ts.FunctionDeclaration).name && names.has(n.text)))) names.add(name);
    }
  }
  return names;
}

/**
 * Calls whose assertions stand elsewhere, each with its place: one that hands a
 * check item id to a helper, and one of (or with) a function of this file that
 * asserts. The assertion itself stays where it is when such a call goes.
 */
export function helperCallNodes(sf: ts.SourceFile, helpers: ReadonlySet<string>): ts.CallExpression[] {
  const out: ts.CallExpression[] = [];
  walk(sf, (node) => {
    if (!ts.isCallExpression(node)) return;
    const root = rootName(node.expression);
    if (ts.isIdentifier(node.expression) && node.expression.text === 'expect') return;
    const byName = (root !== null && helpers.has(root)) || node.arguments.some((arg) => ts.isIdentifier(arg) && helpers.has(arg.text));
    const isStep = ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'step';
    if (!byName && (isStep || !node.arguments.some((arg) => ts.isStringLiteralLike(arg) && arg.text.match(ITEM_ID_RE)))) return;
    out.push(node);
  });
  return out;
}

function helperCalls(sf: ts.SourceFile, helpers: ReadonlySet<string>): string[] {
  const roots = testRootsOf(sf);
  return helperCallNodes(sf, helpers).map((node) => {
    const args = node.arguments.filter((arg) => !ts.isFunctionLike(arg)).map((arg) => tokenText(arg, sf));
    return `${isExpressionAwaitedOrReturned(node) ? 'await ' : ''}${tokenText(node.expression, sf)} ( ${args.join(' , ')} ) @ ${placement(node, sf, roots)}`;
  });
}

/** What inverts, repeats or leaves out a test, on the test object or its `testInfo`. */
const TEST_CONTROLS: ReadonlySet<string> = new Set(['fail', 'configure', 'fixme', 'skip', 'expectedStatus', '*']);

/** Names that stand for the test object, a `testInfo` or the info of a step: the imports, the parameter of the callback, and what is taken from them. */
export function testHandles(sf: ts.SourceFile): Set<string> {
  const handles = new Set(testRootsOf(sf));
  /** The call on the test object that runs this function, inline or by its name. */
  const runBy = (fn: ts.SignatureDeclaration): ts.CallExpression | undefined => {
    const name = fn.name ?? (ts.isVariableDeclaration(fn.parent) ? fn.parent.name : undefined);
    let found = callbackCall(fn) ?? undefined;
    if (!found && name && ts.isIdentifier(name)) walk(sf, (n) => {
      if (ts.isCallExpression(n) && n.arguments.some((arg) => ts.isIdentifier(arg) && arg.text === name.text)) found ??= n;
    });
    return found && handles.has(rootName(found.expression) ?? '') ? found : undefined;
  };
  for (let size = -1; size !== handles.size;) {
    size = handles.size;
    walk(sf, (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const value = unwrapped(node.initializer);
        // `const { body } = await test.step(...)` and `test.extend(...)` give something else.
        const step = containsNode(value, (n) => ts.isFunctionLike(n));
        if (!step && handles.has(rootName(value) ?? '')) handles.add(node.name.text);
      } else if (ts.isParameter(node) && ts.isIdentifier(node.name) && ts.isFunctionLike(node.parent)) {
        const typed = node.type !== undefined && /\bTestInfo\b/.test(node.type.getText(sf));
        const call = typed ? undefined : runBy(node.parent);
        const isStep = call !== undefined && ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === 'step';
        if (typed || (call && node.parent.parameters[isStep ? 0 : 1] === node)) handles.add(node.name.text);
      }
    });
  }
  return handles;
}

/** Everything that gives `expect`, the test object or one of `helpers` its meaning, and every use of a test control. */
export function testMachinery(sf: ts.SourceFile, helpers: ReadonlySet<string> = new Set()): string[] {
  const roots = testRootsOf(sf);
  const handles = testHandles(sf);
  const names = new Set([...roots, 'expect']);
  const out: string[] = [];
  walk(sf, (node) => {
    if ((ts.isImportSpecifier(node) || ts.isImportClause(node) || ts.isNamespaceImport(node)) && node.name && (names.has(node.name.text) || helpers.has(node.name.text))) {
      let statement: ts.Node = node;
      while (!ts.isImportDeclaration(statement)) statement = statement.parent;
      out.push(`import ${tokenText(node.name, sf)} from ${tokenText(statement.moduleSpecifier, sf)}`);
    } else if ((ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)) &&
      node.name && ts.isIdentifier(node.name)) {
      if (names.has(node.name.text)) out.push(`own ${tokenText(node, sf)}`);
      // Its body may grow; a second one of the same name would take its place.
      else if (helpers.has(node.name.text)) out.push(`declares ${node.name.text}`);
      if (ts.isBindingElement(node) && TEST_CONTROLS.has((node.propertyName ?? node.name).getText(sf))) {
        const owner = node.parent.parent;
        const fromTest = ts.isVariableDeclaration(owner) ? owner.initializer !== undefined && handles.has(rootName(owner.initializer) ?? '')
          : ts.isParameter(owner) && ts.isFunctionLike(owner.parent) && owner.parent.parameters[1] === owner;
        if (fromTest) out.push(`takes ${tokenText(node, sf)}`);
      }
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && (names.has(rootName(node.left) ?? '') || helpers.has(rootName(node.left) ?? ''))) {
      out.push(`assigns ${tokenText(node.left, sf)}`);
    } else if (ts.isPropertyAccessExpression(node) && node.name.text === 'extend' && rootName(node) === 'expect') {
      out.push(tokenText(node.parent, sf));
    } else if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && TEST_CONTROLS.has(accessKey(node)) && handles.has(rootName(node) ?? '')) {
      out.push(tokenText(node, sf));
    }
  });
  return out;
}

export const shortCode = (text: string): string => (text.length > 160 ? `${text.slice(0, 157)}...` : text);

/** Why a changed spec is not the old one plus something. Empty when it is. */
export function additiveProblems(before: string, after: string): string[] {
  const broken = parseErrors(after);
  if (broken.length > 0) return [`the spec does not parse: ${broken[0]}`];
  const problems: string[] = [];
  const old = parse(before);
  const now = parse(after);
  const gone = missingFrom(normalizedExpectCalls(before), normalizedExpectCalls(after));
  for (const call of gone) problems.push(`an assertion was removed or changed: ${shortCode(call)}`);
  const lostIds = missingFrom(itemIds(before), itemIds(after));
  if (lostIds.length > 0) problems.push(`check item ids were removed: ${lostIds.join(', ')}`);
  if (gone.length === 0) {
    for (const call of missingFrom(placedExpects(old), placedExpects(now))) problems.push(`an assertion no longer runs where it ran: ${shortCode(call)}`);
  }
  const helpers = assertingNames(old);
  for (const call of missingFrom(helperCalls(old, helpers), helperCalls(now, helpers))) problems.push(`a helper call that checks something was removed, moved or changed: ${shortCode(call)}`);
  for (const entry of missingFrom(testMachinery(now, helpers), testMachinery(old, helpers))) problems.push(`the meaning of expect or test was changed: ${shortCode(entry)}`);
  const header = (text: string): string => JSON.stringify(parseSpecHeader(text));
  if (header(before) !== header(after)) problems.push('the spec header was changed');
  if (problems.length === 0 && tokenText(old, old) === tokenText(now, now)) problems.push('only comments or formatting changed');
  return problems;
}

/** A new spec of a case carries the tickets and tags of the first one, and the same `expect` and `test`. */
function siblingProblems(first: string, added: string, caseId: string): string[] {
  const broken = parseErrors(added);
  if (broken.length > 0) return [`the spec does not parse: ${broken[0]}`];
  const problems: string[] = [];
  const old = parseSpecHeader(first);
  const now = parseSpecHeader(added);
  if (now.caseId !== caseId) problems.push(`the header names case ${JSON.stringify(now.caseId)}, not ${caseId}`);
  if (JSON.stringify([now.tickets, now.tags]) !== JSON.stringify([old.tickets, old.tags])) problems.push('tickets and tags must be those of the first spec of the case');
  for (const entry of new Set(missingFrom([...new Set(testMachinery(parse(added)))], [...new Set(testMachinery(parse(first)))]))) problems.push(`expect and test must come from where the first spec takes them: ${shortCode(entry)}`);
  return problems;
}

const REWORK_TALK_RE = /\b(?:audit(?:or)?(?:'s)?[ -]?(?:rework|finding|disagreement|feedback|critique|flag|remark|note)s?|rework(?:ed)?|independent[ -]+review|review[ -]+remarks?|reviewer(?:'?s)?|review[ -]+asked)\b/gi;
const plain = (text: string): string => text.replace(/\s+/g, ' ').trim().toLowerCase();
const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** This many words in a row are a quote, not a coincidence. */
const QUOTE_WORDS = 6;
/** Below this many words of its own, a remark cannot be told from any other text about the case. */
const MIN_OWN_WORDS = 4;
const SHARED_WORDS = 0.6;

/** Whether a text repeats a remark: a run of its words, or most of the words that only the remark has. */
function repeats(text: string, remark: string, known: string): boolean {
  const words = wordsOf(text);
  const knownWords = wordsOf(known);
  const knownRuns = ` ${knownWords.join(' ')} `;
  const said = ` ${wordsOf(remark).join(' ')} `;
  for (let at = 0; at + QUOTE_WORDS <= words.length; at += 1) {
    const run = ` ${words.slice(at, at + QUOTE_WORDS).join(' ')} `;
    if (said.includes(run) && !knownRuns.includes(run)) return true;
  }
  const vocabulary = new Set(knownWords);
  const own = [...new Set(wordsOf(remark))].filter((word) => word.length > 3 && !vocabulary.has(word));
  const used = new Set(words);
  const shared = own.filter((word) => used.has(word)).length;
  return shared >= MIN_OWN_WORDS && shared >= own.length * SHARED_WORDS;
}

/** Comments and string literals of a source: what a reader takes for words, not code. */
function textsOf(source: string): string[] {
  const sf = parse(source);
  const comments = new Map<number, string>();
  const literals: string[] = [];
  walk(sf, (node) => {
    for (const range of [...(ts.getLeadingCommentRanges(source, node.getFullStart()) ?? []), ...(ts.getTrailingCommentRanges(source, node.getEnd()) ?? [])]) {
      comments.set(range.pos, source.slice(range.pos, range.end));
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) literals.push(node.text);
  });
  return [...comments.values(), ...literals];
}

/**
 * The final auditor reads the spec, so the spec must not tell it what an
 * earlier audit said: in a comment, a string, or the name of a new spec. What
 * the case itself says is no leak, for example of a case about a reviewer.
 */
function leakProblems(before: string, after: string, critique: readonly AuditReworkDisagreement[], testCase: TestCase, newFile?: string): string[] {
  const known = `${JSON.stringify(testCase)} ${before}`;
  const remarks = critique.flatMap((d) => [d.reason, d.suggested_fix]);
  const quoted = remarks.map(plain).some((text) => text.length >= 20 && plain(after).includes(text) && !plain(before).includes(text));
  const added = [
    ...missingFrom(textsOf(after), textsOf(before)),
    ...(newFile === undefined ? [] : [path.posix.basename(newFile, '.spec.ts').replaceAll('-', ' ')]),
  ];
  const caseText = plain(JSON.stringify(testCase));
  const talks = added.some((text) => [...text.matchAll(REWORK_TALK_RE)].some(([match]) => !caseText.includes(plain(match))));
  if (!quoted && !talks && !added.some((text) => remarks.some((remark) => repeats(text, remark, known)))) return [];
  return ['the spec mentions the audit it answers, or repeats a remark, in a comment, a string or its name; the final auditor must read it without that, so say what the test checks in the words of the case'];
}

// ---------------------------------------------------------------- the verification gate

export type FlaggedCase = { caseId: string; specPaths: string[] };

export type ReworkUnitContext = {
  workspaceDir: string;
  kind: 'api' | 'web';
  area: string;
  snapshot: ReworkSnapshot;
  flagged: readonly FlaggedCase[];
  /** Every case of the area. */
  cases: readonly TestCase[];
  critique: readonly AuditReworkDisagreement[];
  profile?: TargetProfile;
  flowVerifiedTestIds?: ReadonlyMap<string, ReadonlySet<string>>;
};

const SPEC_FILE_RE = /^e2e\/web\/([a-z0-9-]+)\.spec\.ts$/;

/** The changed files, split into those a flagged case may have and those nobody may have. */
function scopeOf(ctx: ReworkUnitContext, diff: ReworkDiff): { byCase: Map<string, { modified: string[]; created: string[]; deleted: string[] }>; unauthorized: string[] } {
  const owner = new Map(ctx.flagged.flatMap((f) => f.specPaths.map((spec) => [spec, f.caseId] as const)));
  const otherCases = ctx.cases.map((c) => c.id).filter((id) => !ctx.flagged.some((f) => f.caseId === id));
  const byCase = new Map(ctx.flagged.map((f) => [f.caseId, { modified: [] as string[], created: [] as string[], deleted: [] as string[] }]));
  const unauthorized = [...diff.refused];
  for (const kind of ['modified', 'created', 'deleted'] as const) {
    for (const file of diff[kind]) {
      const name = SPEC_FILE_RE.exec(file)?.[1];
      const sibling = kind === 'created' && name !== undefined && !otherCases.some((id) => name.startsWith(id))
        ? ctx.flagged.filter((f) => name.startsWith(`${f.caseId}-`)).sort((a, b) => b.caseId.length - a.caseId.length)[0]?.caseId
        : undefined;
      const caseId = kind === 'created' ? sibling : owner.get(file);
      if (caseId === undefined) unauthorized.push(file);
      else byCase.get(caseId)![kind].push(file);
    }
  }
  return { byCase, unauthorized };
}

/** Checks 2 and 3 for the changed files of one case: only additions, and every static gate a first spec passes. */
function staticProblems(ctx: ReworkUnitContext, caseId: string, change: { modified: string[]; created: string[]; deleted: string[] }): string[] {
  const testCase = ctx.cases.find((c) => c.id === caseId)!;
  const first = ctx.snapshot.specs.find((s) => s.caseId === caseId)!;
  const problems = change.deleted.map((file) => `${file} was deleted`);
  for (const file of [...change.modified, ...change.created]) {
    const after = readBytes(ctx.workspaceDir, file).toString('utf8');
    const before = ctx.snapshot.specs.find((s) => s.relPath === file)?.beforeContent;
    const own = before === undefined ? siblingProblems(first.beforeContent, after, caseId) : additiveProblems(before, after);
    own.push(...leakProblems(before ?? first.beforeContent, after, ctx.critique, testCase, before === undefined ? file : undefined));
    if (loadedFiles(ctx.workspaceDir, file).some((source) => source.startsWith(`${RUNNER_OUTPUT}/`))) own.push(`a spec must not load a file from ${RUNNER_OUTPUT}, where every run writes`);
    const judged = judgeAutomationArea(
      { kind: ctx.kind, area: ctx.area, specs: [{ case_id: caseId, spec_path: file, state: 'verified', evidence: 'audit rework', checked_rules: testCase.covers_rules ?? [] }] },
      [testCase], ctx.workspaceDir, [...ctx.cases],
      { ...(ctx.profile ? { profile: ctx.profile } : {}), ...(ctx.flowVerifiedTestIds ? { flowVerifiedTestIds: ctx.flowVerifiedTestIds } : {}) },
    );
    problems.push(...[...own, ...judged.result.errors].map((problem) => (problem.includes(file) ? problem : `${file}: ${problem}`)));
  }
  return problems;
}

/**
 * The checks that run nothing, for the writer's own retries. Files the writer
 * had no right to touch are put back at once, so a later attempt starts clean.
 */
export function reworkFeedback(ctx: ReworkUnitContext): string[] {
  const { byCase, unauthorized } = scopeOf(ctx, diffReworkSnapshot(ctx.workspaceDir, ctx.snapshot));
  if (unauthorized.length > 0) restoreReworkSnapshot(ctx.workspaceDir, ctx.snapshot, new Set(unauthorized));
  return [
    ...unauthorized.map((file) => `${file} is outside the flagged specs; it was put back`),
    ...[...byCase].flatMap(([caseId, change]) => staticProblems(ctx, caseId, change)),
  ];
}

export type AcceptedRework = { caseId: string; added: string[]; deletion?: { status: StimulusDeletionStatus; detail: string } };
export type ReworkVerification = { specs: AuditReworkSpecRecord[]; accepted: AcceptedRework[] };

const brief = (value: unknown): string => shortCode(String(value instanceof Error ? value.message : value ?? '').replace(/\s+/g, ' ').trim()) || 'no error text';

/**
 * Decides about every edit of one writer job and leaves no undecided byte in
 * `e2e/`. A file outside the flagged specs undoes the whole job; any other
 * failed check undoes all files of that case. Fails closed: a runner that
 * throws, or a failure around the test, is a failed run.
 */
export async function verifyAuditRework(ctx: ReworkUnitContext & {
  cleanRepeats: number;
  specRun: CaseRerunExecutor;
  /** Runs a spec copy without its stimulus; absent when the profile does not enforce test design. */
  deletionRun?: CaseRerunExecutor;
  /** Deletion results of the specs as they were, per case. */
  priorDeletion?: ReadonlyMap<string, string>;
}): Promise<ReworkVerification> {
  const { workspaceDir, snapshot } = ctx;
  const mainSpec = (caseId: string): string => snapshot.specs.find((s) => s.caseId === caseId)!.relPath;
  const rollBackAll = (reason: string): ReworkVerification => {
    restoreReworkSnapshot(workspaceDir, snapshot);
    return { accepted: [], specs: ctx.flagged.map((f) => ({ case_id: f.caseId, spec_path: mainSpec(f.caseId), status: 'rolled-back', reasons: [reason] })) };
  };
  try {
    const { byCase, unauthorized } = scopeOf(ctx, diffReworkSnapshot(workspaceDir, snapshot));
    if (unauthorized.length > 0) return rollBackAll(`the writer touched files outside the flagged specs: ${unauthorized.join(', ')}`);

    const specs: AuditReworkSpecRecord[] = [];
    const accepted: AcceptedRework[] = [];
    for (const { caseId } of ctx.flagged) {
      const change = byCase.get(caseId)!;
      const files = [...change.modified, ...change.created];
      const record = { case_id: caseId, spec_path: mainSpec(caseId) };
      if (files.length + change.deleted.length === 0) {
        specs.push({ ...record, status: 'unchanged', reasons: ['the writer changed nothing'] });
        continue;
      }
      const reasons = staticProblems(ctx, caseId, change);
      const testCase = ctx.cases.find((c) => c.id === caseId)!;
      const expected = new Map(files.map((file) => [file, sha256(readBytes(workspaceDir, file))]));
      for (let run = 1; run <= ctx.cleanRepeats && reasons.length === 0; run += 1) {
        let failure: string | null = null;
        try {
          const result = await ctx.specRun(workspaceDir, caseId);
          if (result?.ok !== true || result.infraError || result.caseId !== caseId) failure = brief(result?.infraError?.message ?? result?.error);
        } catch (error) {
          failure = brief(error);
        }
        if (failure !== null) reasons.push(`run ${run} of ${ctx.cleanRepeats} against the clean application failed: ${failure}`);
      }
      let deletion: AcceptedRework['deletion'];
      const contract = testCase.stimulus_contract;
      if (reasons.length === 0 && contract && DELETION_KINDS.has(contract.kind) && ctx.deletionRun) {
        for (const file of files) {
          const result = await runStimulusDeletionCheck({ workspaceDir, specPath: file, testCase, specRun: ctx.deletionRun });
          if (result.status === 'blind') reasons.push(`${file} passes without its stimulus: ${result.detail}`);
          else if (result.status !== 'sensitive' && ctx.priorDeletion?.get(caseId) === 'sensitive') reasons.push(`${file} was sensitive to its stimulus, and now that is not shown: ${result.detail}`);
          if (file === mainSpec(caseId)) deletion = { status: result.status, detail: result.detail };
        }
      }
      // What was judged is what stays: spec code ran in between.
      const moved = files.filter((file) => {
        try { return sha256(readBytes(workspaceDir, file)) !== expected.get(file); } catch { return true; }
      });
      if (moved.length > 0) reasons.push(`${moved.join(', ')} changed during the check`);
      if (reasons.length > 0) {
        restoreReworkSnapshot(workspaceDir, snapshot, new Set([...files, ...change.deleted]));
        specs.push({ ...record, status: 'rolled-back', reasons });
        continue;
      }
      const count = (text: string): number => normalizedExpectCalls(text).length;
      specs.push({
        ...record, status: 'accepted', reasons: [],
        ...(change.created.length > 0 ? { added_specs: change.created } : {}),
        added_assertions: files.reduce((sum, file) =>
          sum + count(readBytes(workspaceDir, file).toString('utf8')) - (snapshot.specs.find((s) => s.relPath === file)?.beforeExpects.length ?? 0), 0),
      });
      accepted.push({ caseId, added: change.created, ...(deletion ? { deletion } : {}) });
    }
    // Nothing but the accepted files may differ from the snapshot.
    const kept = new Set(ctx.flagged.filter((f) => accepted.some((a) => a.caseId === f.caseId)).flatMap((f) => [...f.specPaths, ...(accepted.find((a) => a.caseId === f.caseId)?.added ?? [])]));
    const stray = changedPaths(diffReworkSnapshot(workspaceDir, snapshot)).filter((file) => !kept.has(file));
    if (stray.length > 0) return rollBackAll(`files changed during the check: ${stray.join(', ')}`);
    pruneNewFolders(workspaceDir, snapshot);
    return { specs, accepted };
  } catch (error) {
    return rollBackAll(`the check could not finish: ${brief(error)}`);
  }
}

// ---------------------------------------------------------------- the stage

type ReworkJobOutcome =
  | { kind: 'done'; value: unknown }
  | { kind: 'paused_rate_limit' | 'paused_budget' | 'failed'; reason: string }
  | { kind: 'pending_external'; requestPath: string };

export type AuditReworkPause = { kind: 'paused_rate_limit' | 'paused_budget' | 'pending_external'; reason: string; jobIds: string[] };

export type AuditReworkStage = {
  workspaceDir: string;
  controlDir: string;
  state: RunState;
  config: AuditReworkConfig;
  areas: ReadonlyArray<{ area: string; cases: TestCase[] }>;
  /** The accepted automation outputs; an accepted new spec is added to its entry in place. */
  outputs: AutomationAreaOutput[];
  caseOutcomes: Readonly<Record<string, string>>;
  profile: TargetProfile;
  flowVerifiedTestIds?: ReadonlyMap<string, ReadonlySet<string>>;
  specRun: CaseRerunExecutor;
  deletionRun?: CaseRerunExecutor;
  runAudit: (area: string, round: number) => Promise<ReworkJobOutcome>;
  runWriter: (unit: { kind: 'api' | 'web'; area: string; round: number; flagged: FlaggedCase[]; disagreements: AuditReworkDisagreement[]; feedback: () => string[] }) => Promise<ReworkJobOutcome>;
  /** Runs the audits of a round, several areas at a time. */
  pool: <T, R>(items: T[], worker: (item: T) => Promise<R>) => Promise<R[]>;
  /** Specs changed for good: rebuild what is derived from them. */
  onAccepted: () => void;
  save: () => void;
};

/** One value for the specs' origin: a new analysis or automation of the area starts its rework again, an approved repair does not. */
export function reworkCycle(state: RunState, area: string): string {
  return sha256(JSON.stringify(['analyst', 'automation-api', 'automation-web'].map((role) => {
    const job = state.jobs[`${role}:${area}`];
    return job ? [role, job.inputHash ?? null, job.finishedAt ?? null] : null;
  })));
}

/** New specs of an earlier cycle do not belong to the area's new automation output. */
export function removeStaleSiblings(workspaceDir: string, record: AuditReworkArea | undefined, output: AutomationAreaOutput): void {
  const named = new Set(output.specs.flatMap(specPathsOf));
  for (const spec of (record?.rounds ?? []).flatMap((r) => r.units).filter((u) => u.kind === output.kind).flatMap((u) => u.specs).flatMap((s) => s.added_specs ?? [])) {
    if (SPEC_FILE_RE.test(spec) && !named.has(spec)) removeRegularFileIfPresent(workspaceDir, spec);
  }
}

/** Writes an accepted rework into the area's automation output and mapping table. */
function recordAccepted(stage: AuditReworkStage, kind: 'api' | 'web', area: { area: string; cases: TestCase[] }, accepted: readonly AcceptedRework[]): void {
  const output = stage.outputs.find((o) => o.kind === kind && o.area === area.area)!;
  const outputPath = `work/automation/${kind}-${area.area}.json`;
  if (accepted.some((a) => a.added.length > 0)) {
    for (const { caseId, added } of accepted) {
      const entry = output.specs.find((s) => s.case_id === caseId)!;
      if (added.length > 0) entry.extra_spec_paths = [...(entry.extra_spec_paths ?? []), ...added];
    }
    const text = `${JSON.stringify(output, null, 2)}\n`;
    writeRegularFileAtomic(stage.workspaceDir, outputPath, text);
    const job = stage.state.jobs[`automation-${kind}:${area.area}`];
    if (job) job.outputHash = sha256(text);
  }
  // The consolidated mapping takes deletion results over from this table, so the new ones go here.
  const table = `work/mapping/${kind}-${area.area}`;
  const changed = new Set(accepted.map((a) => a.caseId));
  const earlier = plainObjects<SpecMappingRow>(readJsonFile<{ rows?: unknown }>(stage.workspaceDir, `${table}.json`)?.rows);
  const fresh = checkAndBuildAreaMapping(output, area.cases.filter((c) => changed.has(c.id)), stage.workspaceDir, area.cases).rows;
  for (const row of fresh) {
    const deletion = accepted.find((a) => a.caseId === row.case_id)?.deletion;
    if (!row.stimulus) continue;
    if (deletion) {
      Object.assign(row.stimulus, { deletion: deletion.status, detail: deletion.detail });
      continue;
    }
    // Only a new spec beside it was accepted: the result of the first spec still stands for the same bytes.
    const prior = earlier.find((r) => r.case_id === row.case_id && r.item_id === row.item_id)?.stimulus;
    if (prior && RAN_DELETION.has(prior.deletion) && typeof prior.detail === 'string' && prior.spec_sha256 === row.stimulus.spec_sha256 && prior.marker === row.stimulus.marker && prior.kind === row.stimulus.kind) {
      Object.assign(row.stimulus, { deletion: prior.deletion, detail: prior.detail });
    }
  }
  const kept = earlier.filter((row) => !changed.has(row.case_id));
  writeMappingFiles(stage.workspaceDir, `${table}.json`, [...kept, ...fresh], `${table}.md`);
}

async function settleUnit(stage: AuditReworkStage, record: AuditReworkArea, round: AuditReworkRound, kind: 'api' | 'web', area: { area: string; cases: TestCase[] }): Promise<AuditReworkPause | null> {
  const { workspaceDir, controlDir, state } = stage;
  const specs = specsByCase(stage.outputs, area.area);
  const disagreements = round.actionable.filter((d) => kindOf(area.cases.find((c) => c.id === d.case_id)!) === kind);
  const flagged = [...new Set(disagreements.map((d) => d.case_id))].map((caseId): FlaggedCase => ({ caseId, specPaths: specs.get(caseId) ?? [] }));
  const settle = (unit: AuditReworkUnit): void => {
    round.units.push(unit);
    delete record.pending;
    stage.save();
  };
  const nothing = (status: 'rolled-back' | 'unchanged', reason: string): AuditReworkUnit =>
    ({ kind, specs: flagged.map((f) => ({ case_id: f.caseId, spec_path: f.specPaths[0] ?? '', status, reasons: [reason] })) });

  let snapshot: ReworkSnapshot;
  try {
    const tables = [`${kind}-${area.area}`, area.area, 'spec-mapping'];
    const derived = [`work/automation/${kind}-${area.area}.json`, ...tables.flatMap((table) => ['json', 'md'].map((ext) => `work/mapping/${table}.${ext}`))];
    snapshot = {
      ...takeReworkSnapshot(workspaceDir, flagged),
      derived: Object.fromEntries(derived.map((file) => [file, readOptionalRegularFileBytes(workspaceDir, file)?.toString('base64') ?? null])),
    };
  } catch (error) {
    settle(nothing('unchanged', `no rework: ${brief(error)}`));
    return null;
  }
  const jobId = reworkWriterJobId(kind, area.area, round.round);
  const snapshotPath = `audit-rework/round-${round.round}/${kind}-${area.area}.json`;
  writeRegularFileAtomic(controlDir, snapshotPath, JSON.stringify(snapshot));
  record.pending = { round: round.round, kind, job_id: jobId, snapshot: snapshotPath };
  stage.save();

  const ctx: ReworkUnitContext = {
    workspaceDir, kind, area: area.area, snapshot, flagged, cases: area.cases, critique: disagreements, profile: stage.profile,
    ...(stage.flowVerifiedTestIds ? { flowVerifiedTestIds: stage.flowVerifiedTestIds } : {}),
  };
  const outcome = await stage.runWriter({ kind, area: area.area, round: round.round, flagged, disagreements, feedback: () => reworkFeedback(ctx) });
  const pause: AuditReworkPause | null = outcome.kind === 'paused_budget' || outcome.kind === 'paused_rate_limit' ? { ...outcome, kind: outcome.kind, jobIds: [jobId] } : null;
  // The last call may finish the job and reach the cap: judging its edits costs nothing.
  if (outcome.kind !== 'done' && !(outcome.kind === 'paused_budget' && state.jobs[jobId]?.status === 'done')) {
    const touched = changedPaths(diffReworkSnapshot(workspaceDir, snapshot)).length > 0;
    restoreReworkSnapshot(workspaceDir, snapshot);
    if (pause) {
      delete record.pending;
      stage.save();
      return pause;
    }
    if (outcome.kind === 'pending_external' && state.jobs[jobId]) Object.assign(state.jobs[jobId], { status: 'skipped', skipReason: 'external-writer' });
    settle(nothing(touched ? 'rolled-back' : 'unchanged', outcome.kind === 'pending_external'
      ? 'an external writer cannot rework specs: its edits would arrive after the check'
      : `the writer job failed: ${brief((outcome as { reason?: string }).reason)}`));
    return null;
  }

  const priorDeletion = new Map(plainObjects<SpecMappingRow>(readJsonFile<{ rows?: unknown }>(workspaceDir, `work/mapping/${kind}-${area.area}.json`)?.rows)
    .flatMap((row) => (row.stimulus ? [[row.case_id, String(row.stimulus.deletion)] as const] : [])));
  const result = await verifyAuditRework({
    ...ctx, cleanRepeats: stage.config.cleanRepeats, specRun: stage.specRun, priorDeletion,
    ...(stage.deletionRun ? { deletionRun: stage.deletionRun } : {}),
  });
  if (result.accepted.length > 0) {
    recordAccepted(stage, kind, area, result.accepted);
    stage.onAccepted();
  }
  settle({ kind, specs: result.specs });
  return pause;
}

/**
 * Up to `maxRounds` times per area: audit, let the writer add to the flagged
 * specs, judge the additions. Everything done is in the run state, so a resumed
 * run repeats nothing. Audits run side by side; writers one after the other,
 * since every snapshot covers the shared spec folder. Returns why the run has
 * to pause, or null when the final audit may start.
 */
export async function runAuditReworkStage(stage: AuditReworkStage): Promise<AuditReworkPause | null> {
  const { state, config } = stage;
  const earlier = state.auditRework?.areas ?? {};
  const areas: Record<string, AuditReworkArea> = Object.create(null) as Record<string, AuditReworkArea>;
  for (const { area } of stage.areas) {
    const cycle = reworkCycle(state, area);
    const known = Object.hasOwn(earlier, area) ? earlier[area] : undefined;
    if (known?.cycle === cycle) {
      areas[area] = known;
      continue;
    }
    areas[area] = { cycle, rounds: [] };
    for (const file of walkRegularFiles(stage.workspaceDir, AUDIT_REWORK_DIR, (name) => [`${area}.json`, `api-${area}.json`, `web-${area}.json`].includes(name))) {
      removeRegularFileIfPresent(stage.workspaceDir, file.relative);
    }
  }
  state.auditRework = { max_rounds: config.maxRounds, clean_repeats: config.cleanRepeats, areas };
  stage.save();

  for (let number = 1; number <= config.maxRounds; number += 1) {
    const active = stage.areas.filter(({ area }) => !areas[area].stopped && !areas[area].rounds[number - 1]?.settled);
    const outcomes = await stage.pool(active.filter(({ area }) => !areas[area].rounds[number - 1]), async (entry) => {
      const record = areas[entry.area];
      const outcome = await stage.runAudit(entry.area, number);
      if (outcome.kind === 'done') {
        const audit = outcome.value as AuditOutput;
        const { actionable, setAside } = actionableDisagreements(audit, { ...entry, workspaceDir: stage.workspaceDir, outputs: stage.outputs, caseOutcomes: stage.caseOutcomes });
        const settled = actionable.length === 0;
        record.rounds.push({ round: number, disagreements: audit.disagreements.length, actionable, set_aside: setAside, units: [], settled });
        if (settled) record.stopped = 'the audit had nothing for the writer';
      } else if (outcome.kind === 'failed') {
        // The final audit still decides; only the rework of this area ends.
        record.stopped = `the rework audit failed: ${brief(outcome.reason)}`;
      }
      stage.save();
      return { area: entry.area, kind: outcome.kind, outcome };
    });
    for (const kind of ['paused_budget', 'paused_rate_limit', 'pending_external'] as const) {
      const hit = outcomes.filter((o) => o.kind === kind);
      if (hit.length === 0) continue;
      const jobIds = hit.map((o) => reworkAuditJobId(o.area, number));
      const first = hit[0].outcome;
      return { kind, jobIds, reason: 'reason' in first ? first.reason : `awaiting external audit jobs: ${jobIds.join(', ')}` };
    }
    for (const entry of active) {
      const record = areas[entry.area];
      const round = record.rounds[number - 1];
      if (!round || round.settled) continue;
      for (const kind of ['api', 'web'] as const) {
        const due = round.actionable.some((d) => kindOf(entry.cases.find((c) => c.id === d.case_id)!) === kind);
        if (!due || round.units.some((unit) => unit.kind === kind)) continue;
        const pause = await settleUnit(stage, record, round, kind, entry);
        if (pause) return pause;
      }
      round.settled = true;
      if (!round.units.some((unit) => unit.specs.some((spec) => spec.status === 'accepted'))) record.stopped = 'no rework was accepted';
      stage.save();
    }
  }
  return null;
}
