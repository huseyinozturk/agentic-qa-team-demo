// Does the spec notice when its stimulus is gone? (real)
//
// A test of "after X, Y holds" that still passes without X never tested the
// rule. This check takes the stimulus statement out of a temporary copy of the
// spec, keeps every assertion, and runs the copy on the clean application:
//
//   - an outcome assertion fails: `sensitive`, the check depends on the event;
//   - it still passes: `blind`, a blocking gate error;
//   - anything else (a crash, another item, a check that names no item, a spec
//     that changes meanwhile): `inconclusive`. That proves nothing and is never
//     counted as sensitive.
//
// Only kinds whose outcome must depend on the event are deleted
// (DELETION_KINDS). A refusal leaves everything as it was, so deleting it
// proves nothing; stimulus-gate.ts asks for a receipt there.
//
// The workspace is never edited. The runs go through the caller's runner, so
// they stay in its jail. No model is called.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { parseSpecHeader } from '../../runner/src/webflows.ts';
import { assertNoWorkspaceSymlinkEscape } from '../adapters/sandbox.ts';
import { withWorkspaceBrokerMutex } from '../broker/tools.ts';
import { STIMULUS_MARKER_RE, type TestCase } from '../schemas.ts';
import { escapeRegExp } from './cue-packs.ts';
import { collectCaseItems, type StimulusDeletionStatus } from './mapping.ts';
import { analyzeSpecFile, containsNode, lineAt, type AstAnalysis } from './mapping-ast.ts';
import type { CaseRerunExecutor, RunRecord } from './runner.ts';
import { readRegularFile, walkRegularFiles } from './safe-fs.ts';
import { analyzeStimulus, DELETION_KINDS, stimulusFindingText, type StimulusSpan } from './stimulus-gate.ts';
import { helperOf, scopeOf } from './stimulus-trace.ts';

export type StimulusDeletionResult = {
  case_id: string;
  spec_path: string;
  marker: string;
  status: Exclude<StimulusDeletionStatus, 'not-run' | 'not-applicable'>;
  /** One line for the mapping and the run report. */
  detail: string;
  /** The outcome item whose check failed first without the stimulus. Only with `sensitive`. */
  item_id?: string;
};

export type StimulusDeletionOptions = {
  workspaceDir: string;
  /** Workspace-relative path of the spec. */
  specPath: string;
  testCase: TestCase;
  /** Runs one case in the workspace copy it is given, for example `executeIsolatedWebCase`. */
  specRun: CaseRerunExecutor;
};

export const DELETION_TEMP_PREFIX = 'qa-stimulus-deletion-';
const MAX_DETAIL_CHARS = 300;

/** The spec without its stimulus. Every line after the stimulus keeps its number. */
export function buildStimulusDeletedSpec(sourceText: string, span: StimulusSpan): string {
  if (!(span.start >= 0 && span.start < span.end && span.end <= sourceText.length)) throw new Error('the stimulus span lies outside the spec');
  if (!STIMULUS_MARKER_RE.test(span.marker) || !/^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(span.testRoot)) throw new Error('the stimulus span is malformed');
  const lines = sourceText.slice(span.start, span.end).replace(/[^\n]/g, '');
  const replacement = `await ${span.testRoot}.step('stimulus-deleted: ${span.marker}', async () => { /* stimulus deleted by verification gate */ });`;
  return sourceText.slice(0, span.start) + replacement + lines + sourceText.slice(span.end);
}

export const blindMessage = (marker: string): string =>
  `Deleting stimulus \`${marker}\` still passed on the clean app; this test cannot detect when the rule is ignored`;

const shown = (text: string): string => {
  const line = text.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  return line.length > MAX_DETAIL_CHARS ? `${line.slice(0, MAX_DETAIL_CHARS)}...` : line;
};

// What Playwright prints for a failed assertion: `expect(received).not.toBe(expected)` at the start of a line, with
// its own word for the value, then what it expected. `new Error('expect(x).toBe(1)')` has neither.
const ASSERTION = /^(?:Error: )?expect\((?:received|locator|page|pageOrLocator|response|string|function|Buffer)\)(?:\.(?:not|resolves|rejects))*\.to[A-Z]\w*\(/m;
const ASSERTION_DETAIL = /^\s*[-+]?\s*(?:Expected|Received|Locator|Snapshot|Response|Timeout|Call log)\b/m;
/** The matcher got something it cannot judge, for example `undefined` where a list belongs. */
const MISUSE = /^\s*Matcher error:|^\s*Received promise (?:rejected|resolved) instead of/m;
const CRASH = /\b(?:TypeError|ReferenceError|SyntaxError|RangeError|EvalError|UnhandledPromiseRejection)/;
const TEST_TIMEOUT = /\bTest timeout of \d+ ?ms exceeded|\btest timed out\b/i;
/** The runner's classes (runner/src/classify.ts) for a failure around the check, not of it. */
const NOT_THE_CHECK = new Set(['driver', 'env', 'selector', 'test']);

const withoutColors = (text: string): string => text.replace(/\u001b\[[0-9;]*m/g, '');

/** The error text without stack lines and the quoted source, which names items that did not fail. */
const errorMessage = (error: string): string => withoutColors(error)
  .split('\n')
  .filter((line) => !/^\s*>?\s*\d*\s*\|/.test(line) && !/^\s+at\s/.test(line))
  .join('\n');

/** An assertion inside a helper, and the item ids each call of that helper carries. */
export type HelperCheck = { file: string; line: number; column: number; calls: Array<{ file: string; from: number; to: number; ids: string[] }> };

/** Every assertion of a mapped helper. When it prints no item id, only the stack says which item failed. */
export function helperChecks(ast: AstAnalysis): HelperCheck[] {
  const scope = scopeOf(ast);
  const byAssertion = new Map<ts.Node, { check: HelperCheck; calls: Map<ts.Node, string[]> }>();
  for (const [id, refs] of ast.itemAssertionRefs) {
    for (const { assertion, helper, call } of refs) {
      if (!helper || !call) continue;
      let entry = byAssertion.get(assertion.matcherCall);
      if (!entry) {
        const matcher = (assertion.matcherCall.expression as ts.PropertyAccessExpression).name.getStart(assertion.sourceFile);
        const calls = new Map<ts.Node, string[]>();
        // A call without an item id counts, too: its failure must not be read as one of the others.
        for (const { sourceFile } of ast.sources) containsNode(sourceFile, (n) => {
          if (ts.isCallExpression(n) && helperOf(n, scope)?.fn.declaration === helper.declaration) calls.set(n, []);
          return false;
        });
        const { line, character } = assertion.sourceFile.getLineAndCharacterOfPosition(matcher);
        entry = { check: { file: assertion.file, line: line + 1, column: character + 1, calls: [] }, calls };
        byAssertion.set(assertion.matcherCall, entry);
      }
      entry.calls.set(call, [...(entry.calls.get(call) ?? []), id]);
    }
  }
  const relative = new Map(ast.sources.map((s) => [s.sourceFile, s.relPath]));
  return [...byAssertion.values()].map(({ check, calls }) => ({ ...check, calls: [...calls].map(([call, ids]) => {
    const sf = call.getSourceFile();
    return { file: relative.get(sf) ?? '', from: lineAt(sf, call.getStart(sf)), to: lineAt(sf, call.getEnd()), ids };
  }) }));
}

/** The item ids behind an assertion that printed none, read from its stack; empty when the stack leaves it open. */
function itemsFromStack(error: string, checks: readonly HelperCheck[]): string[] {
  const frames = [...withoutColors(error).matchAll(/^\s+at (?:.*\()?(\S.*?):(\d+):(\d+)\)?$/gm)].map(([, file, line, column]) => ({ file: file.replaceAll('\\', '/'), line: Number(line), column: Number(column) }));
  const isIn = (frame: { file: string }, file: string): boolean => frame.file === file || frame.file.endsWith(`/${file}`);
  const check = checks.find((c) => frames[0] && isIn(frames[0], c.file) && frames[0].line === c.line && frames[0].column === c.column);
  if (!check) return [];
  // Playwright leaves the caller out of some stacks; then every call of the helper has to be of the same kind.
  const callers = check.calls.filter((call) => frames.slice(1).some((frame) => isIn(frame, call.file) && frame.line >= call.from && frame.line <= call.to));
  const possible = callers.length > 0 ? callers : check.calls;
  return possible.some((call) => call.ids.length === 0) ? [] : possible.flatMap((call) => call.ids);
}

/** What one run of the shortened spec says about its checks. */
export function classifyDeletedRun(record: RunRecord, testCase: TestCase, checks: readonly HelperCheck[] = []): Pick<StimulusDeletionResult, 'status' | 'detail' | 'item_id'> {
  const contract = testCase.stimulus_contract!;
  const inconclusive = (detail: string): { status: 'inconclusive'; detail: string } => ({ status: 'inconclusive', detail: shown(detail) });
  if (record.ok) return { status: 'blind', detail: blindMessage(contract.stimulus_marker) };
  if (record.infraError) return inconclusive(`the run failed around the test: ${record.infraError.message}`);
  const error = record.error ?? '';
  const message = errorMessage(error);
  const text = message.trim() || 'no error text';
  if (CRASH.test(message)) return inconclusive(`the spec cannot run without its stimulus: ${text}`);
  if (TEST_TIMEOUT.test(message)) return inconclusive(`the run timed out: ${text}`);
  if (record.failureClass && NOT_THE_CHECK.has(record.failureClass)) return inconclusive(`the run failed as "${record.failureClass}", not on what the application showed: ${text}`);

  // Several errors stand one after the other when a spec uses soft assertions.
  const outcomes = new Set(contract.outcome_item_ids);
  const items = collectCaseItems(testCase).map((item) => item.id);
  let failed = 0;
  const others: string[] = [];
  for (const part of withoutColors(error).split(/^(?=Error: )/m)) {
    const own = errorMessage(part);
    const at = own.search(ASSERTION);
    if (at < 0 || !ASSERTION_DETAIL.test(own.slice(at))) continue;
    failed += 1;
    if (MISUSE.test(own)) return inconclusive(`an assertion got a value it cannot judge: ${text}`);
    // Playwright prints the item id above the assertion. Below it stand values of the application.
    const label = own.slice(0, at);
    const named = items.filter((id) => new RegExp(`(?<![\\w.-])${escapeRegExp(id)}(?![\\w-])`).test(label));
    const ids = named.length > 0 ? named : itemsFromStack(part, checks);
    if (ids.length > 0 && ids.every((id) => outcomes.has(id))) return { status: 'sensitive', detail: shown(`fails on ${ids[0]} without its stimulus`), item_id: ids[0] };
    others.push(...ids.filter((id) => !outcomes.has(id)));
  }
  if (failed === 0) return inconclusive(`the run failed, but not on an assertion: ${text}`);
  if (others.length > 0) return inconclusive(`${others[0]} failed, which is no outcome of the stimulus`);
  return inconclusive(`an assertion that names no item failed, so it shows nothing about an outcome: ${text}`);
}

/**
 * Copies what a spec needs to run. A link in it is refused, not followed. Left out are
 * results, installed packages and what the jobs hand in under `work/`, which a run does
 * without. Jobs of other areas write while this copies, so a file that goes away in
 * between, such as the temporary one of an atomic write, is no error either.
 */
export function copyWorkspace(workspaceDir: string, target: string): void {
  fs.cpSync(workspaceDir, target, {
    recursive: true,
    filter: (src) => {
      const rel = path.relative(workspaceDir, src).split(path.sep);
      if (rel.includes('node_modules') || rel[0] === 'results' || rel[0] === 'work' || rel.includes('.mock-state') || /^\..+\.tmp$/.test(rel.at(-1)!)) return false;
      const stat = fs.lstatSync(src, { throwIfNoEntry: false });
      if (!stat) return false;
      if (src !== workspaceDir && stat.isSymbolicLink()) throw new Error(`refusing symlink in the workspace: ${path.relative(workspaceDir, src)}`);
      return true;
    },
  });
}

/** Takes the other specs of the case out of a copy: the runner starts a case by its id, so they would run and answer, too. */
function removeOtherSpecs(copy: string, specPath: string, caseId: string): void {
  for (const file of walkRegularFiles(copy, 'e2e/web', (name) => name.endsWith('.spec.ts'))) {
    if (path.resolve(file.abs) !== path.resolve(copy, specPath) && parseSpecHeader(fs.readFileSync(file.abs, 'utf8')).caseId === caseId) fs.rmSync(file.abs);
  }
}

/** The files among `sources` whose text in `root` is not the text that was judged. */
function changedSources(root: string, sources: AstAnalysis['sources']): string[] {
  return sources.filter((source) => readRegularFile(root, source.relPath) !== source.raw).map((source) => source.relPath);
}

/**
 * Runs the spec of a case without its stimulus and says whether it noticed.
 * A failure counts only when the unchanged spec passes in the same place, so an
 * application that is down makes no spec look good. The spec and its helpers
 * must stay as they were judged until the last run is over.
 */
export async function runStimulusDeletionCheck(opts: StimulusDeletionOptions): Promise<StimulusDeletionResult> {
  const { testCase, specPath, specRun } = opts;
  const marker = testCase.stimulus_contract?.stimulus_marker ?? '';
  const result = (status: StimulusDeletionResult['status'], detail: string, itemId?: string): StimulusDeletionResult =>
    ({ case_id: testCase.id, spec_path: specPath, marker, status, detail, ...(itemId === undefined ? {} : { item_id: itemId }) });
  if (!testCase.stimulus_contract || !DELETION_KINDS.has(testCase.stimulus_contract.kind)) {
    return result('inconclusive', 'the case declares no stimulus that is deleted');
  }
  let temp: string | null = null;
  try {
    // The runs share the application with the job's own `spec_run` calls. The spec is read under the same lock.
    return await withWorkspaceBrokerMutex(opts.workspaceDir, async () => {
      // The root may be reached through a link of the system (`/var`); nothing below it may.
      const workspaceDir = fs.realpathSync(opts.workspaceDir);
      const specAbs = path.resolve(workspaceDir, specPath);
      if (!specAbs.startsWith(`${path.join(workspaceDir, 'e2e', 'web')}${path.sep}`)) return result('inconclusive', 'the spec lies outside e2e/web');
      assertNoWorkspaceSymlinkEscape(workspaceDir, [specAbs]);
      const ast = analyzeSpecFile(specAbs, workspaceDir, collectCaseItems(testCase), testCase.id);
      const { span, findings } = analyzeStimulus(ast, testCase);
      if (!span || findings.length > 0) return result('inconclusive', shown(findings.map(stimulusFindingText).join('; ') || 'the stimulus was not found'));
      const source = ast.spec.raw;
      const unchanged = (root: string): void => {
        const changed = changedSources(root, ast.sources);
        if (changed.length > 0) throw new Error(`${changed.join(', ')} changed during the check`);
      };

      temp = fs.mkdtempSync(path.join(os.tmpdir(), DELETION_TEMP_PREFIX));
      const root = temp;
      // Each run gets a copy of its own: a spec may write files.
      const run = async (name: string, text: string): Promise<RunRecord> => {
        const copy = path.join(root, name);
        unchanged(workspaceDir);
        copyWorkspace(workspaceDir, copy);
        unchanged(copy);
        unchanged(workspaceDir);
        removeOtherSpecs(copy, specPath, testCase.id);
        fs.writeFileSync(path.join(copy, specPath), text);
        return specRun(copy, testCase.id);
      };
      const verdict = classifyDeletedRun(await run('deleted', buildStimulusDeletedSpec(source, span)), testCase, helperChecks(ast));
      if (verdict.status === 'sensitive') {
        const control = await run('unchanged', source);
        if (!control.ok) return result('inconclusive', shown(`the unchanged spec does not pass either: ${errorMessage(control.error ?? control.infraError?.message ?? '').trim() || 'no error text'}`));
      }
      unchanged(workspaceDir);
      return result(verdict.status, verdict.detail, verdict.item_id);
    });
  } catch (error) {
    return result('inconclusive', shown(`the check could not run: ${error instanceof Error ? error.message : String(error)}`));
  } finally {
    try {
      if (temp) fs.rmSync(temp, { recursive: true, force: true });
    } catch { /* a folder left behind in the system's temp folder changes no result */ }
  }
}
