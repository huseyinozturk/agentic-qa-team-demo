import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import type { MappedAssertion } from './mapping.ts';
import { extractCaseAssertions } from './mapping.ts';
import type { CaseCheckItem } from '../schemas.ts';

const ITEM_ID_RE = /\b([a-z][a-z0-9-]*-\d{3}\.\d+\.[a-z]+)\b/g;
const ASYNC_MATCHERS = new Set([
  'toBeVisible', 'toBeHidden', 'toBeEnabled', 'toBeDisabled', 'toBeEditable',
  'toBeEmpty', 'toBeFocused', 'toBeChecked', 'toBeAttached', 'toBeInViewport',
  'toContainText', 'toHaveText', 'toHaveValue', 'toHaveValues', 'toHaveAttribute',
  'toHaveClass', 'toHaveCount', 'toHaveCSS', 'toHaveId', 'toHaveJSProperty',
  'toHaveRole', 'toHaveAccessibleName', 'toHaveAccessibleDescription', 'toHaveTitle',
  'toHaveURL', 'toHaveScreenshot', 'toMatchAriaSnapshot', 'toBeOK', 'toPass',
]);
const TEXT_MATCHERS = new Set(['toHaveText', 'toContainText', 'toHaveValue', 'toContain']);
// Negated, these pass on a page that has not loaded (about:blank).
const EMPTY_MATCHERS = new Set(['toBeVisible', 'toBeAttached', 'toHaveCount', 'toHaveText', 'toContainText', 'toHaveValue', 'toHaveURL', 'toHaveTitle']);
const LOOP_METHODS = new Set(['forEach', 'map', 'every']);
const CHAIN_MODIFIERS = new Set(['not', 'resolves', 'rejects']);
// These ignore the promise a callback returns, so an assertion inside an
// async callback never reaches the test.
const DROPPING_METHODS = new Set(['forEach', 'every', 'some', 'filter', 'find', 'findIndex']);
const COLLECTION_READS = new Set(['all', 'allTextContents', 'allInnerTexts']);
const HOOK_NAMES = new Set(['beforeEach', 'afterEach', 'beforeAll', 'afterAll']);
const FORBIDDEN_MODIFIERS = new Set(['skip', 'fixme', 'only']);
const STATIC_OUTCOME_MATCHERS = new Set(['toBeTruthy', 'toBeFalsy', 'toBeDefined', 'toBeUndefined', 'toBeNull', 'toBeNaN']);
const SELF_TAUTOLOGY_MATCHERS = new Set(['toBe', 'toEqual', 'toStrictEqual', 'toContain', 'toBeGreaterThanOrEqual', 'toBeLessThanOrEqual', 'toMatchObject', 'toBeCloseTo']);
const TRUE_STATE_MATCHERS = new Set(['toBeTruthy', 'toBeVisible', 'toBeEnabled', 'toBeChecked', 'toBeAttached', 'toBeEditable', 'toBeFocused', 'toBeInViewport', 'toBeOK']);
const FALSE_STATE_MATCHERS = new Set(['toBeFalsy', 'toBeHidden', 'toBeDisabled']);
const SHORT_CIRCUIT_OPERATORS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken,
]);

export type AstRuleId =
  | 'missing-expected-value'
  | 'unawaited-async-matcher'
  | 'conditional-or-unreachable-assertion'
  | 'unguarded-collection-loop'
  | 'forbidden-test-modifier'
  | 'empty-page-assertion'
  | 'ambiguous-substring'
  | 'tautology-assertion'
  | 'soft-assertion';

export type AstFinding = {
  rule: AstRuleId;
  severity: 'error' | 'flag';
  file: string;
  line: number;
  message: string;
  item_id?: string;
  code?: string;
};

export type AstAssertion = {
  file: string;
  line: number;
  code: string;
  context: string[];
  itemIds: string[];
  matcher: string;
  matcherArgs: ts.NodeArray<ts.Expression>;
  matcherCall: ts.CallExpression;
  expectCall: ts.CallExpression;
  sourceFile: ts.SourceFile;
  soft: boolean;
  poll: boolean;
  resolves: boolean;
  rejects: boolean;
  not: boolean;
  helperName?: string;
};

type SourceInfo = {
  absPath: string;
  relPath: string;
  raw: string;
  lines: string[];
  sourceFile: ts.SourceFile;
  assertions: AstAssertion[];
  imports: string[];
  helpers: Map<string, HelperInfo>;
  testRoots: Set<string>;
};

type HelperInfo = {
  name: string;
  declaration: ts.Node;
  body: ts.Block | ts.Expression;
  params: ts.NodeArray<ts.ParameterDeclaration>;
  assertions: AstAssertion[];
  calls: Set<string>;
  loadsPage: boolean;
  isAsync: boolean;
};

type AssertionRef = {
  assertion: AstAssertion;
  helper?: HelperInfo;
  call?: ts.CallExpression;
  callSource?: SourceInfo;
};

export type AstAnalysis = {
  findings: AstFinding[];
  assertions: AstAssertion[];
  byItemId: Map<string, MappedAssertion[]>;
  itemAssertionRefs: Map<string, AssertionRef[]>;
  specAllItemIds: Set<string>;
  helperItemIds: Array<{ file: string; id: string }>;
  expectedValueFound: Map<string, boolean | null>;
  loadedHelpers: Set<string>;
};

function lineAt(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function contextAt(lines: string[], line: number, max = 6): string[] {
  const out: string[] = [];
  for (let i = line - 2; i >= 0 && out.length < max; i -= 1) {
    const text = lines[i]?.trim() ?? '';
    if (text) out.unshift(text);
  }
  return out;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function nodeText(node: ts.Node, sf: ts.SourceFile): string {
  return sf.text.slice(node.getStart(sf), node.getEnd());
}

function expressionKey(node: ts.Node, sf: ts.SourceFile): string {
  return nodeText(node, sf).replace(/\s+/g, '');
}

/** `expect`, `expect.soft` or `expect.poll`: the callee of an assertion's root call. */
export function isExpectFactory(node: ts.LeftHandSideExpression): { soft: boolean; poll: boolean } | null {
  if (ts.isIdentifier(node) && node.text === 'expect') return { soft: false, poll: false };
  if (!ts.isPropertyAccessExpression(node) || !ts.isIdentifier(node.expression)) return null;
  if (node.expression.text !== 'expect') return null;
  if (node.name.text === 'soft') return { soft: true, poll: false };
  if (node.name.text === 'poll') return { soft: false, poll: true };
  return null;
}

// The matcher is the call made directly on `expect(...)`, through `.not`,
// `.resolves` or `.rejects` only. A wrapper such as `.catch(() => {})` or
// `.then(...)` on the matcher's promise is not the matcher.
function rootExpectFromExpression(node: ts.Expression): {
  expectCall: ts.CallExpression;
  soft: boolean;
  poll: boolean;
  resolves: boolean;
  rejects: boolean;
  matcher: string;
  matcherCall: ts.CallExpression;
} | null {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return null;
  const matcher = node.expression.name.text;
  if (CHAIN_MODIFIERS.has(matcher)) return null;
  const names = new Set<string>();
  let current: ts.Expression = node.expression.expression;
  while (ts.isPropertyAccessExpression(current) && CHAIN_MODIFIERS.has(current.name.text)) {
    names.add(current.name.text);
    current = current.expression;
  }
  if (!ts.isCallExpression(current)) return null;
  const factory = isExpectFactory(current.expression);
  if (!factory) return null;
  return {
    expectCall: current,
    soft: factory.soft,
    poll: factory.poll,
    resolves: names.has('resolves'),
    rejects: names.has('rejects'),
    matcher,
    matcherCall: node,
  };
}

function literalParts(node: ts.Node): string[] {
  const values: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) values.push(n.text);
    else if (ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) values.push(n.text);
    ts.forEachChild(n, visit);
  };
  visit(node);
  return values;
}

function itemIdsInNode(node: ts.Node | readonly ts.Node[]): string[] {
  const out = new Set<string>();
  const nodes = Array.isArray(node) ? node : [node];
  for (const item of nodes) {
    for (const part of literalParts(item)) {
      for (const match of part.matchAll(ITEM_ID_RE)) out.add(match[1]);
    }
  }
  return [...out];
}

function allItemIds(sf: ts.SourceFile): Set<string> {
  return new Set(itemIdsInNode(sf));
}

function collectAssertions(info: SourceInfo): AstAssertion[] {
  const out: AstAssertion[] = [];
  const seen = new Set<number>();
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const found = rootExpectFromExpression(node);
      if (found && !seen.has(found.matcherCall.getStart(info.sourceFile))) {
        seen.add(found.matcherCall.getStart(info.sourceFile));
        const line = lineAt(info.sourceFile, found.expectCall.getStart(info.sourceFile));
        out.push({
          file: info.relPath,
          line,
          code: oneLine(info.raw.slice(found.expectCall.getStart(info.sourceFile), found.matcherCall.getEnd())),
          context: contextAt(info.lines, line),
          itemIds: itemIdsInNode(found.expectCall.arguments),
          matcher: found.matcher,
          matcherArgs: found.matcherCall.arguments,
          matcherCall: found.matcherCall,
          expectCall: found.expectCall,
          sourceFile: info.sourceFile,
          soft: found.soft,
          poll: found.poll,
          resolves: found.resolves,
          rejects: found.rejects,
          not: chainHasNot(found.matcherCall),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(info.sourceFile);
  return out.sort((a, b) => a.matcherCall.getStart() - b.matcherCall.getStart());
}

function chainHasNot(call: ts.CallExpression): boolean {
  let current: ts.Node = call.expression;
  while (ts.isPropertyAccessExpression(current)) {
    if (current.name.text === 'not') return true;
    current = current.expression;
  }
  return false;
}

function isRelativeImport(value: string): boolean {
  return value === '.' || value === '..' || value.startsWith('./') || value.startsWith('../');
}

type RelativeModuleSpecifierNode = { specifier: string; node: ts.Node };

function moduleSpecifierText(node: ts.Node | undefined): string | null {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

/**
 * Every static relative module specifier from the AST: `import ... from`,
 * `export ... from`, `require(...)` and dynamic `import(...)` with a string or
 * no-substitution template literal. Comments and formatting cannot hide a
 * specifier from the parser, unlike a regex scan.
 */
function collectRelativeModuleSpecifiers(sourceFile: ts.SourceFile): RelativeModuleSpecifierNode[] {
  const out: RelativeModuleSpecifierNode[] = [];
  const add = (node: ts.Node | undefined): void => {
    if (!node) return;
    const specifier = moduleSpecifierText(node);
    if (specifier !== null && isRelativeImport(specifier)) out.push({ specifier, node });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier) add(node.moduleSpecifier);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      add(node.moduleReference.expression);
    } else if (ts.isCallExpression(node)) {
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      if (isRequire || isDynamicImport) add(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return out;
}

export type RelativeModuleSpecifier = { specifier: string; line: number };

/** Relative module specifiers with their 1-based source lines (every occurrence, in source order). */
export function extractRelativeModuleSpecifiersWithLines(sourceText: string, fileName = 'spec.ts'): RelativeModuleSpecifier[] {
  const sf = ts.createSourceFile(fileName || 'spec.ts', sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  return collectRelativeModuleSpecifiers(sf).map(({ specifier, node }) => ({
    specifier,
    line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
  }));
}

/** Unique static relative module specifiers of one source file, extracted from the AST. */
export function extractRelativeModuleSpecifiersAst(sourceText: string, fileName = 'spec.ts'): string[] {
  return [...new Set(extractRelativeModuleSpecifiersWithLines(sourceText, fileName).map((entry) => entry.specifier))];
}

// Matches Playwright 1.65.1's `kExtLookups` resolution order so the static
// linter and AST mapper always inspect the exact file Playwright executes.
const PW_EXT_LOOKUPS: Record<string, string[]> = {
  '.js': ['.jsx', '.ts', '.tsx'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts'],
};
const PW_EXTENSIONLESS_ORDER = ['.js', '.ts', '.jsx', '.tsx', '.cjs', '.mjs', '.cts', '.mts'];

export function relativeImportCandidates(fromFile: string, specifier: string): string[] {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const ext = path.extname(specifier);
  const mapped = PW_EXT_LOOKUPS[ext];
  if (mapped) {
    const stem = base.slice(0, -ext.length);
    return [base, ...mapped.map((nextExt) => `${stem}${nextExt}`)];
  }
  return [
    base,
    ...PW_EXTENSIONLESS_ORDER.map((nextExt) => `${base}${nextExt}`),
    ...PW_EXTENSIONLESS_ORDER.map((nextExt) => path.join(base, `index${nextExt}`)),
  ];
}

function resolveLocalImport(absPath: string, specifier: string, workspaceDir: string): string | null {
  const root = path.resolve(workspaceDir);
  const e2eRoot = path.join(root, 'e2e');
  const candidates = relativeImportCandidates(absPath, specifier);
  let realRoot: string;
  let realE2eRoot: string;
  try { realRoot = fs.realpathSync(root); } catch { realRoot = root; }
  try { realE2eRoot = fs.realpathSync(e2eRoot); } catch { realE2eRoot = e2eRoot; }
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (resolved === root || !resolved.startsWith(`${root}${path.sep}`)) continue;
    if (!resolved.startsWith(`${e2eRoot}${path.sep}`)) continue;
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) continue;
    let real: string;
    try { real = fs.realpathSync(resolved); } catch { continue; }
    if (real !== realRoot && !real.startsWith(`${realRoot}${path.sep}`)) continue;
    if (!real.startsWith(`${realE2eRoot}${path.sep}`)) continue;
    return resolved;
  }
  return null;
}

function importsOf(sf: ts.SourceFile, absPath: string, workspaceDir: string): string[] {
  const out: string[] = [];
  for (const { specifier } of collectRelativeModuleSpecifiers(sf)) {
    const resolved = resolveLocalImport(absPath, specifier, workspaceDir);
    if (resolved && !out.includes(resolved)) out.push(resolved);
  }
  return out;
}

type FunctionParts = { body: ts.Block | ts.Expression; params: ts.NodeArray<ts.ParameterDeclaration>; isAsync: boolean };

function hasAsyncModifier(node: ts.Node): boolean {
  return ts.canHaveModifiers(node) && Boolean(ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword));
}

function functionParts(node: ts.Node): FunctionParts | null {
  if (ts.isFunctionDeclaration(node) && node.body) return { body: node.body, params: node.parameters, isAsync: hasAsyncModifier(node) };
  if (ts.isVariableDeclaration(node) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
    return { body: node.initializer.body, params: node.initializer.parameters, isAsync: hasAsyncModifier(node.initializer) };
  }
  return null;
}

function isAsyncAssertion(assertion: AstAssertion): boolean {
  return ASYNC_MATCHERS.has(assertion.matcher) || assertion.poll || assertion.resolves || assertion.rejects;
}

function helperDeclarations(info: SourceInfo): Map<string, HelperInfo> {
  const helpers = new Map<string, HelperInfo>();
  const declarations: Array<{ name: string; declaration: ts.Node; parts: FunctionParts }> = [];
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      declarations.push({ name: node.name.text, declaration: node, parts: functionParts(node)! });
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const parts = functionParts(node);
      if (parts) declarations.push({ name: node.name.text, declaration: node, parts });
    }
    ts.forEachChild(node, visit);
  };
  visit(info.sourceFile);
  for (const d of declarations) {
    const assertions = info.assertions.filter((a) => d.parts.body.getStart(info.sourceFile) <= a.expectCall.getStart(info.sourceFile) && a.expectCall.getEnd() <= d.parts.body.getEnd());
    const calls = new Set<string>();
    let loadsPage = false;
    const visitBody = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text;
        if ((method === 'goto' || method === 'setContent') && node.expression.expression.getText(info.sourceFile).includes('page')) loadsPage = true;
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) calls.add(node.expression.text);
      ts.forEachChild(node, visitBody);
    };
    visitBody(d.parts.body);
    helpers.set(d.name, {
      name: d.name,
      declaration: d.declaration,
      body: d.parts.body,
      params: d.parts.params,
      assertions,
      calls,
      loadsPage,
      isAsync: d.parts.isAsync || assertions.some(isAsyncAssertion),
    });
  }
  return helpers;
}

// Names that refer to the Playwright test object in this file: `test`, `it`,
// `describe`, aliases imported from @playwright/test, and `x.extend(...)`.
function testRootsOf(sf: ts.SourceFile): Set<string> {
  const roots = new Set(['test', 'it', 'describe']);
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (statement.moduleSpecifier.text !== '@playwright/test') continue;
    const named = statement.importClause?.namedBindings;
    if (!named || !ts.isNamedImports(named)) continue;
    for (const element of named.elements) {
      if ((element.propertyName ?? element.name).text === 'test') roots.add(element.name.text);
    }
  }
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
      ts.isCallExpression(node.initializer) && ts.isPropertyAccessExpression(node.initializer.expression) &&
      node.initializer.expression.name.text === 'extend'
    ) {
      const root = chainRoot(node.initializer.expression);
      if (ts.isIdentifier(root) && roots.has(root.text)) roots.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return roots;
}

function chainRoot(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current) || ts.isCallExpression(current)) {
    current = current.expression;
  }
  return current;
}

function readSource(absPath: string, workspaceDir: string): SourceInfo {
  const raw = fs.readFileSync(absPath, 'utf8');
  const sf = ts.createSourceFile(absPath, raw, ts.ScriptTarget.Latest, true);
  const info = {
    absPath,
    relPath: path.relative(workspaceDir, absPath).split(path.sep).join('/'),
    raw,
    lines: raw.split('\n'),
    sourceFile: sf,
    assertions: [] as AstAssertion[],
    imports: importsOf(sf, absPath, workspaceDir),
    helpers: new Map<string, HelperInfo>(),
    testRoots: testRootsOf(sf),
  };
  info.assertions = collectAssertions(info);
  info.helpers = helperDeclarations(info);
  return info;
}

function collectSources(entry: string, workspaceDir: string): { spec: SourceInfo; helpers: SourceInfo[] } {
  const spec = readSource(entry, workspaceDir);
  const helpers: SourceInfo[] = [];
  const queue = [...spec.imports];
  const visited = new Set<string>([path.resolve(entry)]);
  const e2eRoot = path.resolve(workspaceDir, 'e2e');
  while (queue.length) {
    const current = path.resolve(queue.shift()!);
    if (visited.has(current) || !current.startsWith(`${e2eRoot}${path.sep}`)) continue;
    visited.add(current);
    const source = readSource(current, workspaceDir);
    helpers.push(source);
    queue.push(...source.imports);
  }
  return { spec, helpers };
}

function ancestors(node: ts.Node): ts.Node[] {
  const out: ts.Node[] = [];
  for (let current: ts.Node | undefined = node.parent; current; current = current.parent) out.push(current);
  return out;
}

function enclosingFunction(node: ts.Node): ts.Node | null {
  return ancestors(node).find((parent) => ts.isFunctionLike(parent)) ?? null;
}

function outerExpression(expr: ts.Node): ts.Node {
  let current: ts.Node = expr;
  while (current.parent && ts.isParenthesizedExpression(current.parent)) current = current.parent;
  return current;
}

function isPromiseCombinator(node: ts.Node): node is ts.CallExpression {
  return ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === 'Promise' &&
    ['all', 'allSettled', 'race', 'any'].includes(node.expression.name.text);
}

function isExpressionAwaitedOrReturned(expr: ts.Node): boolean {
  const current = outerExpression(expr);
  const parent = current.parent;
  if (!parent) return false;
  if (ts.isAwaitExpression(parent) && parent.expression === current) return true;
  if (ts.isReturnStatement(parent) && parent.expression === current) return true;
  if (ts.isArrowFunction(parent) && !ts.isBlock(parent.body) && parent.body === current) return true;
  if (ts.isArrayLiteralExpression(parent) && parent.parent && isPromiseCombinator(parent.parent)) {
    return isExpressionAwaitedOrReturned(parent.parent);
  }
  // `await Promise.all(rows.map(...))`
  if (isPromiseCombinator(parent) && parent.arguments.some((arg) => arg === current)) return isExpressionAwaitedOrReturned(parent);
  return false;
}

// The call that receives `fn` as a callback argument, if any.
function callbackCall(fn: ts.Node): ts.CallExpression | null {
  if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return null;
  const current = outerExpression(fn);
  const parent = current.parent;
  if (parent && ts.isCallExpression(parent) && parent.arguments.some((arg) => arg === current)) return parent;
  return null;
}

function isRegistrationCall(call: ts.CallExpression, roots: Set<string>): boolean {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return roots.has(callee.text) || HOOK_NAMES.has(callee.text);
  const name = ts.isPropertyAccessExpression(callee)
    ? callee.name.text
    : ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression)
      ? callee.argumentExpression.text
      : undefined;
  if (name === undefined) return false;
  const root = chainRoot(callee);
  // `test.step(...)` returns a promise the test must await; the others register.
  return ts.isIdentifier(root) && roots.has(root.text) && name !== 'step';
}

function isDiscarded(expr: ts.Node): boolean {
  const parent = outerExpression(expr).parent;
  return Boolean(parent && (ts.isExpressionStatement(parent) || ts.isVoidExpression(parent)));
}

// Why the outcome of `start` never reaches the test, or null when it does.
// `mustConsume` means `start` produces a promise (an async matcher or an
// async helper call). Outer async callbacks are followed too: an awaited
// matcher inside `rows.forEach(async ...)`, an event handler, or an
// unawaited `test.step` still never fails the test.
function droppedReason(start: ts.Node, mustConsume: boolean, roots: Set<string>): string | null {
  if (mustConsume && !isExpressionAwaitedOrReturned(start)) {
    const parent = outerExpression(start).parent;
    if (parent && ts.isPropertyAccessExpression(parent) && ['catch', 'then', 'finally'].includes(parent.name.text)) {
      return `is chained with .${parent.name.text}(...), which can swallow its failure`;
    }
    return 'must be awaited or returned';
  }
  let consume = mustConsume;
  for (let fn = enclosingFunction(start); fn; fn = enclosingFunction(fn)) {
    if (!consume && !hasAsyncModifier(fn)) continue;
    const call = callbackCall(fn);
    if (!call) return null;
    if (ts.isPropertyAccessExpression(call.expression) && DROPPING_METHODS.has(call.expression.name.text)) {
      return `runs in an async callback whose promise .${call.expression.name.text}(...) ignores`;
    }
    if (isRegistrationCall(call, roots)) return null;
    if (isDiscarded(call)) return 'runs in an async callback whose promise is never awaited';
    // The promise is stored or passed on; assume the code that has it awaits it.
    if (!isExpressionAwaitedOrReturned(call)) return null;
    consume = true;
  }
  return null;
}

// Stops at nested functions and classes: their statements run elsewhere.
function containsInScope(root: ts.Node, predicate: (node: ts.Node) => boolean): boolean {
  let found = false;
  const visit = (node: ts.Node) => {
    if (found || ts.isFunctionLike(node) || ts.isClassLike(node)) return;
    if (predicate(node)) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

function conditionalReason(node: ts.Node): string | null {
  let child: ts.Node = node;
  for (let parent = node.parent; parent; child = parent, parent = parent.parent) {
    if (ts.isIfStatement(parent) || ts.isConditionalExpression(parent) || ts.isCatchClause(parent) || ts.isSwitchStatement(parent)) {
      return 'runs only on one branch (if, ?:, switch or catch)';
    }
    if (ts.isBinaryExpression(parent) && SHORT_CIRCUIT_OPERATORS.has(parent.operatorToken.kind) && parent.right === child) {
      return `runs only when the left side of ${parent.operatorToken.getText()} allows it`;
    }
    if (ts.isTryStatement(parent) && parent.tryBlock === child && parent.catchClause && !containsInScope(parent.catchClause.block, ts.isThrowStatement)) {
      return 'is inside a try whose catch does not rethrow, so its failure is swallowed';
    }
    if (ts.isBlock(parent)) {
      for (const prior of parent.statements) {
        if (prior === child) break;
        if (ts.isReturnStatement(prior) || ts.isThrowStatement(prior)) return 'is unreachable after return or throw';
        // `if (!ready) return;` skips everything after it. A guard that
        // throws instead fails the test, so only return counts here.
        if (containsInScope(prior, ts.isReturnStatement)) return 'is skipped when an earlier return runs';
      }
    }
  }
  return null;
}

function modifierFindings(info: SourceInfo): AstFinding[] {
  const out: AstFinding[] = [];
  const seen = new Set<number>();
  const visit = (node: ts.Node) => {
    const name = ts.isPropertyAccessExpression(node)
      ? node.name.text
      : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)
        ? node.argumentExpression.text
        : undefined;
    if (name && FORBIDDEN_MODIFIERS.has(name) && (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))) {
      const root = chainRoot(node.expression);
      const rooted = ts.isIdentifier(root) && info.testRoots.has(root.text);
      // Any `.only(` call, as the earlier regex check did.
      const onlyCall = name === 'only' && Boolean(node.parent && ts.isCallExpression(node.parent) && node.parent.expression === node);
      const pos = node.getStart(info.sourceFile);
      if ((rooted || onlyCall) && !seen.has(pos)) {
        seen.add(pos);
        out.push({
          rule: 'forbidden-test-modifier',
          severity: 'error',
          file: info.relPath,
          line: lineAt(info.sourceFile, pos),
          message: `${ts.isIdentifier(root) ? root.text : 'test'}.${name} is not allowed`,
          code: oneLine(nodeText(node, info.sourceFile)),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(info.sourceFile);
  return out;
}

function isPageExpression(node: ts.Node | undefined, sf: ts.SourceFile, env?: Map<string, ts.Expression>, seen = new Set<string>()): boolean {
  if (!node) return false;
  const text = nodeText(node, sf).replace(/\s+/g, '');
  if (text === 'page' || text.startsWith('page.')) return true;
  if (env && ts.isIdentifier(node) && env.has(node.text) && !seen.has(node.text)) {
    const next = new Set(seen);
    next.add(node.text);
    return isPageExpression(env.get(node.text), sf, env, next);
  }
  return false;
}

function isNegativeMatcher(assertion: AstAssertion, sf: ts.SourceFile): boolean {
  if (assertion.not && EMPTY_MATCHERS.has(assertion.matcher)) return true;
  if (!assertion.not && assertion.matcher === 'toBeHidden') return true;
  if (!assertion.not && assertion.matcher === 'toHaveCount' && assertion.matcherArgs[0] && literalNumber(assertion.matcherArgs[0], sf) === 0) return true;
  if (!assertion.not && assertion.matcher === 'toBeEmpty') return true;
  if (!assertion.not && (assertion.matcher === 'toHaveText' || assertion.matcher === 'toHaveValue') && literalString(assertion.matcherArgs[0], sf) === '') return true;
  if (!assertion.not && (assertion.matcher === 'toContainText' || assertion.matcher === 'toContain') && literalString(assertion.matcherArgs[0], sf) === '') return true;
  return false;
}

function literalString(node: ts.Expression | undefined, sf: ts.SourceFile): string | undefined {
  if (!node) return undefined;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return undefined;
}

function literalNumber(node: ts.Expression | undefined, sf: ts.SourceFile, env?: Map<string, ts.Expression>, seen = new Set<string>()): number | undefined {
  if (!node) return undefined;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand)) return -Number(node.operand.text);
  if (env && ts.isIdentifier(node) && env.has(node.text) && !seen.has(node.text)) {
    return literalNumber(env.get(node.text), sf, env, new Set([...seen, node.text]));
  }
  return undefined;
}

function isPositiveUi(assertion: AstAssertion, sf: ts.SourceFile): boolean {
  if (assertion.not) return false;
  if (assertion.matcher === 'toBeVisible') return true;
  if (assertion.matcher === 'toHaveURL') return true;
  if (assertion.matcher === 'toHaveText' || assertion.matcher === 'toContainText') {
    return (literalString(assertion.matcherArgs[0], sf) ?? '') !== '';
  }
  return false;
}

function testCallFor(node: ts.Node, roots: Set<string>): ts.CallExpression | null {
  for (const parent of ancestors(node)) {
    if (!ts.isCallExpression(parent) || !ts.isIdentifier(parent.expression) || !roots.has(parent.expression.text)) continue;
    const callback = parent.arguments.find((arg) => ts.isFunctionLike(arg));
    if (callback && callback.getStart() <= node.getStart() && callback.getEnd() >= node.getEnd()) return parent;
  }
  return null;
}

function containsPageLoad(root: ts.Node, info: SourceInfo, helperNames: Set<string>, before = Infinity): boolean {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found || n.getStart(info.sourceFile) >= before) return;
    if (ts.isCallExpression(n)) {
      if (ts.isPropertyAccessExpression(n.expression) && ['goto', 'setContent'].includes(n.expression.name.text) && isPageExpression(n.expression.expression, info.sourceFile)) found = true;
      if (ts.isIdentifier(n.expression) && helperNames.has(n.expression.text)) found = true;
    }
    ts.forEachChild(n, visit);
  };
  visit(root);
  return found;
}

// A `beforeEach` hook in the test's own scope or an enclosing one.
function hookLoadsPage(test: ts.CallExpression, info: SourceInfo, helperNames: Set<string>): boolean {
  const scopes = new Set<ts.Node>(ancestors(test));
  let found = false;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (ts.isCallExpression(node) && node.parent && ts.isExpressionStatement(node.parent) && scopes.has(node.parent.parent)) {
      const callee = node.expression;
      const isHook = ts.isIdentifier(callee)
        ? callee.text === 'beforeEach'
        : ts.isPropertyAccessExpression(callee) && callee.name.text === 'beforeEach' &&
          ts.isIdentifier(chainRoot(callee)) && info.testRoots.has((chainRoot(callee) as ts.Identifier).text);
      const callback = isHook ? node.arguments.find((arg) => ts.isFunctionLike(arg)) : undefined;
      if (callback && containsPageLoad(callback, info, helperNames)) found = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(info.sourceFile);
  return found;
}

function pageLoadedBefore(assertion: AstAssertion, info: SourceInfo, helperNames: Set<string>): boolean {
  const test = testCallFor(assertion.matcherCall, info.testRoots);
  if (!test) return false;
  const callback = test.arguments.find((arg) => ts.isFunctionLike(arg));
  if (!callback) return false;
  return containsPageLoad(callback, info, helperNames, assertion.expectCall.getStart(info.sourceFile)) ||
    hookLoadsPage(test, info, helperNames);
}

function emptyPageFinding(assertion: AstAssertion, info: SourceInfo, loadedHelpers: Set<string>): AstFinding | null {
  const test = testCallFor(assertion.matcherCall, info.testRoots);
  if (!test) return null;
  const fn = enclosingFunction(assertion.matcherCall);
  const bindings = variableBindings(info.sourceFile, assertion.expectCall.getStart(info.sourceFile), fn);
  if (!isPageExpression(assertion.expectCall.arguments[0], info.sourceFile, bindings)) return null;
  if (!isNegativeMatcher(assertion, info.sourceFile)) return null;
  const callback = test.arguments.find((arg) => ts.isFunctionLike(arg));
  if (!callback) return null;
  const prior = info.assertions.filter((candidate) =>
    candidate !== assertion &&
    candidate.expectCall.getStart(info.sourceFile) >= callback.getStart() &&
    candidate.expectCall.getStart(info.sourceFile) < assertion.expectCall.getStart(info.sourceFile) &&
    testCallFor(candidate.matcherCall, info.testRoots) === test,
  );
  if (pageLoadedBefore(assertion, info, loadedHelpers) || prior.some((candidate) => isPositiveUi(candidate, info.sourceFile))) return null;
  return {
    rule: 'empty-page-assertion',
    severity: 'error',
    file: info.relPath,
    line: assertion.line,
    message: 'negative or empty-state page assertion occurs before the page is loaded',
    code: assertion.code,
  };
}

// `await rows.all()` and `(await rows.allTextContents())` loop over `rows`.
function unwrapCollection(expr: ts.Expression): ts.Expression {
  let current = expr;
  for (;;) {
    if (ts.isParenthesizedExpression(current) || ts.isAwaitExpression(current) || ts.isNonNullExpression(current) || ts.isAsExpression(current)) {
      current = current.expression;
      continue;
    }
    if (
      ts.isCallExpression(current) && current.arguments.length === 0 &&
      ts.isPropertyAccessExpression(current.expression) && COLLECTION_READS.has(current.expression.name.text)
    ) {
      current = current.expression.expression;
      continue;
    }
    return current;
  }
}

function isWithin(node: ts.Node, container: ts.Node): boolean {
  return container.getStart() <= node.getStart() && node.getEnd() <= container.getEnd();
}

function loopCollection(node: ts.Node, info: SourceInfo): { node: ts.Node; key: string; expr?: ts.Expression } | null {
  for (const parent of ancestors(node)) {
    if ((ts.isForOfStatement(parent) || ts.isForInStatement(parent)) && isWithin(node, parent.statement)) {
      const expr = unwrapCollection(parent.expression);
      return { node: parent, key: expressionKey(expr, info.sourceFile), expr };
    }
    if (ts.isForStatement(parent) && isWithin(node, parent.statement)) {
      const condition = parent.condition;
      if (!condition) continue;
      const text = nodeText(condition, info.sourceFile);
      const match = /([A-Za-z_$][\w$]*)\.length/.exec(text);
      if (match) return { node: parent, key: match[1] };
      const count = /<=?\s*([A-Za-z_$][\w$]*)/.exec(text);
      if (count) return { node: parent, key: count[1] };
    }
    if (
      ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression) &&
      LOOP_METHODS.has(parent.expression.name.text) && parent.arguments.some((arg) => isWithin(node, arg))
    ) {
      const expr = unwrapCollection(parent.expression.expression);
      return { node: parent, key: expressionKey(expr, info.sourceFile), expr };
    }
  }
  return null;
}

// A loop over a literal with at least one element cannot run zero times.
function isNonEmptyLiteral(node: ts.Expression | undefined, env: Map<string, ts.Expression>, seen = new Set<string>()): boolean {
  if (!node) return false;
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return isNonEmptyLiteral(node.expression, env, seen);
  if (ts.isArrayLiteralExpression(node)) return node.elements.some((el) => !ts.isSpreadElement(el) && !ts.isOmittedExpression(el));
  if (ts.isObjectLiteralExpression(node)) return node.properties.some((p) => !ts.isSpreadAssignment(p));
  if (
    ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'Object' &&
    ['entries', 'keys', 'values'].includes(node.expression.name.text)
  ) {
    return isNonEmptyLiteral(node.arguments[0], env, seen);
  }
  if (ts.isIdentifier(node) && env.has(node.text) && !seen.has(node.text)) {
    return isNonEmptyLiteral(env.get(node.text), env, new Set([...seen, node.text]));
  }
  return false;
}

// `rows.length`, `await rows.count()` and `(await rows.all()).length` all
// read as `rows.length`.
function guardActualKey(actual: ts.Expression, sf: ts.SourceFile): string {
  let current = actual;
  while (ts.isParenthesizedExpression(current) || ts.isAwaitExpression(current)) current = current.expression;
  if (ts.isPropertyAccessExpression(current) && current.name.text === 'length') {
    return `${expressionKey(unwrapCollection(current.expression), sf)}.length`;
  }
  if (
    ts.isCallExpression(current) && current.arguments.length === 0 &&
    ts.isPropertyAccessExpression(current.expression) && current.expression.name.text === 'count'
  ) {
    return `${expressionKey(unwrapCollection(current.expression.expression), sf)}.length`;
  }
  return expressionKey(unwrapCollection(current), sf);
}

function guardMatches(assertion: AstAssertion, key: string, sf: ts.SourceFile, env: Map<string, ts.Expression>): boolean {
  const actual = assertion.expectCall.arguments[0];
  if (!actual) return false;
  const actualKey = guardActualKey(actual, sf);
  const matcherArg = assertion.matcherArgs[0];
  const n = literalNumber(matcherArg, sf, env);
  if (assertion.not) {
    if (['toHaveCount', 'toHaveLength'].includes(assertion.matcher)) return actualKey === key && n === 0;
    if (assertion.matcher === 'toBe') return (actualKey === key || actualKey === `${key}.length`) && n === 0;
    return false;
  }
  if (['toHaveCount', 'toHaveLength'].includes(assertion.matcher)) return actualKey === key && n !== undefined && n > 0;
  if (assertion.matcher === 'toBeVisible') return actualKey === `${key}.first()` || actualKey === `${key}.first`;
  if (assertion.matcher === 'toBeGreaterThan') {
    return n !== undefined && n >= 0 && (actualKey === key || actualKey === `${key}.length`);
  }
  if (assertion.matcher === 'toBeGreaterThanOrEqual') {
    return n !== undefined && n >= 1 && (actualKey === key || actualKey === `${key}.length`);
  }
  if (assertion.matcher === 'toBe') {
    if (n !== undefined && n > 0 && (actualKey === key || actualKey === `${key}.length`)) return true;
    if ((actualKey === `${key}.length>0` || actualKey === `${key}>0`) && literalBoolean(matcherArg) === true) return true;
  }
  return false;
}

function literalBoolean(node: ts.Expression | undefined): boolean | undefined {
  if (!node) return undefined;
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  return undefined;
}

function loopFinding(node: ts.Node, info: SourceInfo, line: number, code: string, label = 'assertion'): AstFinding | null {
  const loop = loopCollection(node, info);
  if (!loop) return null;
  const fn = enclosingFunction(loop.node);
  const constants = variableBindings(info.sourceFile, loop.node.getStart(info.sourceFile), fn, true);
  const loopExpr = loop.expr && ts.isIdentifier(loop.expr) ? constants.get(loop.expr.text) ?? loop.expr : loop.expr;
  if (isNonEmptyLiteral(loopExpr ?? constants.get(loop.key), constants)) return null;
  // `const list = await cards.all(); for (const card of list)` loops over
  // `cards`, so a count guard on `cards` (or on `list` itself) guards it.
  const keys = new Set([loop.key]);
  for (let alias = constants.get(loop.key), depth = 0; alias && depth < 5; depth += 1) {
    const aliasKey = expressionKey(unwrapCollection(alias), info.sourceFile);
    if (keys.has(aliasKey)) break;
    keys.add(aliasKey);
    alias = constants.get(aliasKey);
  }
  const guarded = info.assertions.some((candidate) =>
    candidate.matcherCall !== node &&
    candidate.expectCall.getStart(info.sourceFile) < loop.node.getStart(info.sourceFile) &&
    enclosingFunction(candidate.matcherCall) === fn &&
    [...keys].some((key) => guardMatches(candidate, key, info.sourceFile, constants)),
  );
  if (guarded) return null;
  return {
    rule: 'unguarded-collection-loop',
    severity: 'error',
    file: info.relPath,
    line,
    message: `${label} is inside a loop over "${loop.key}" without a non-empty guard`,
    code,
  };
}

function isConstDeclaration(node: ts.VariableDeclaration): boolean {
  return ts.isVariableDeclarationList(node.parent) && (node.parent.flags & ts.NodeFlags.Const) !== 0;
}

// Declarations visible before `before` from inside `fn`: its own and those of
// every enclosing function and the module. Inner declarations come later in
// source order and so win.
function variableBindings(sf: ts.SourceFile, before: number, fn: ts.Node | null, constOnly = false): Map<string, ts.Expression> {
  const scopes = new Set<ts.Node | null>([null]);
  for (let current = fn; current; current = enclosingFunction(current)) scopes.add(current);
  const out = new Map<string, ts.Expression>();
  const visit = (node: ts.Node) => {
    if (node.getStart(sf) >= before) return;
    if (
      ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
      scopes.has(enclosingFunction(node)) && (!constOnly || isConstDeclaration(node))
    ) {
      out.set(node.name.text, node.initializer);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function regexText(node: ts.Expression | undefined): string | undefined {
  if (!node || !ts.isRegularExpressionLiteral(node)) return undefined;
  const raw = node.getText();
  return raw.slice(1, raw.lastIndexOf('/')).replace(/\\([./$+\-?()[\]])/g, '$1');
}

function regexFlags(node: ts.Expression | undefined): string {
  if (!node || !ts.isRegularExpressionLiteral(node)) return '';
  const raw = node.getText();
  return raw.slice(raw.lastIndexOf('/') + 1);
}

// The literal compiled as JavaScript would compile it (escapes kept), so
// `/\$10\.00/` still means "$10.00". regexText() is for reading, not running.
function compiledRegex(node: ts.Expression | undefined): RegExp | undefined {
  if (!node || !ts.isRegularExpressionLiteral(node)) return undefined;
  const raw = node.getText();
  try {
    return new RegExp(raw.slice(1, raw.lastIndexOf('/')), regexFlags(node).replace(/[gy]/g, ''));
  } catch {
    return undefined;
  }
}

// Text a pattern must tell apart. A regex that matches all of it (`/.*/`,
// `/^/`, `/[\s\S]*/`, `/\d*/`) passes on any page and checks nothing.
const WILDCARD_PROBES = ['', 'x', 'Q', '7', '#', ' ', 'Some Text 123', 'é'];

function isWildcardRegex(node: ts.Expression | undefined): boolean {
  const re = compiledRegex(node);
  if (!re) return false;
  return WILDCARD_PROBES.every((probe) => re.test(probe)) || WILDCARD_PROBES.slice(1).every((probe) => re.test(probe));
}

// Every string, number and boolean literal an expression is built from,
// following identifiers through `env` (`toEqual({ total: TOTAL })`, a template
// literal, an array of expected texts).
function literalLeaves(node: ts.Node, env: Map<string, ts.Expression>, seen = new Set<string>()): Array<string | number | boolean> {
  const out: Array<string | number | boolean> = [];
  const visit = (n: ts.Node) => {
    if (ts.isFunctionLike(n)) return;
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) {
      out.push(n.text);
    } else if (ts.isNumericLiteral(n)) {
      out.push(n.parent && ts.isPrefixUnaryExpression(n.parent) && n.parent.operator === ts.SyntaxKind.MinusToken ? -Number(n.text) : Number(n.text));
    } else if (n.kind === ts.SyntaxKind.TrueKeyword || n.kind === ts.SyntaxKind.FalseKeyword) {
      out.push(n.kind === ts.SyntaxKind.TrueKeyword);
    } else if (ts.isRegularExpressionLiteral(n)) {
      out.push(regexText(n) ?? '');
    } else if (ts.isIdentifier(n) && env.has(n.text) && !seen.has(n.text)) {
      const isPropertyName = n.parent && (ts.isPropertyAccessExpression(n.parent) || ts.isPropertyAssignment(n.parent)) && n.parent.name === n;
      const bound = env.get(n.text)!;
      // Follow a name only to a fixed value: `const v = await api.get('/total')`
      // does not make '/total' an expected value.
      const conversion = ts.isCallExpression(bound) && ts.isIdentifier(bound.expression) &&
        ['String', 'Number'].includes(bound.expression.text) && bound.arguments.length === 1 && isStaticValue(bound.arguments[0], env);
      if (!isPropertyName && (conversion || isStaticValue(bound, env))) out.push(...literalLeaves(bound, env, new Set([...seen, n.text])));
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return out;
}

// `wanted` appears in `text` as a whole token: "10.83" in "Total USD 10.83",
// but not "10" in "10.83" or "100".
function containsToken(text: string, wanted: string): boolean {
  if (!wanted) return false;
  const word = /[\p{L}\p{N}]/u;
  for (let i = text.indexOf(wanted); i >= 0; i = text.indexOf(wanted, i + 1)) {
    const before = text[i - 1] ?? '';
    const after = text[i + wanted.length] ?? '';
    const startOk = !word.test(wanted[0]) || (!word.test(before) && !(/[.,]/.test(before) && /\d/.test(text[i - 2] ?? '')));
    const endOk = !word.test(wanted[wanted.length - 1]) || (!word.test(after) && !(/[.,]/.test(after) && /\d/.test(text[i + wanted.length + 1] ?? '')));
    if (startOk && endOk) return true;
  }
  return false;
}

function expectedMatches(assertion: AstAssertion, expected: string | number | boolean, env: Map<string, ts.Expression>): boolean {
  // `toPass({ timeout })` takes options, not an expected value; inner assertions
  // inside its callback are added as separate refs with their own scope.
  if (assertion.matcher === 'toPass') return false;
  if (typeof expected === 'boolean' && assertion.matcherArgs.length === 0) {
    // "sign-in succeeds" (true) is checked by a positive state matcher.
    if (TRUE_STATE_MATCHERS.has(assertion.matcher)) return expected === !assertion.not;
    if (FALSE_STATE_MATCHERS.has(assertion.matcher)) return expected === assertion.not;
  }
  if (
    expected === false &&
    !assertion.not &&
    assertion.matcher === 'toHaveCount' &&
    literalNumber(assertion.matcherArgs[0], assertion.expectCall.getSourceFile(), env) === 0
  ) return true;
  // `.not.toBe(expected)` checks that the value is something else.
  if (assertion.not) return false;
  const wanted = String(expected);
  const arg = assertion.matcherArgs[0];
  if (!arg) return false;
  if (ts.isRegularExpressionLiteral(arg) && typeof expected === 'string') {
    // A wildcard "matches" every expected value; the ambiguity rule reports it.
    if (isWildcardRegex(arg)) return false;
    const re = compiledRegex(arg);
    if (re?.test(expected)) return true;
    const pattern = regexText(arg) ?? '';
    if (regexFlags(arg).includes('i') && pattern.toLowerCase().includes(expected.toLowerCase())) return true;
  }
  for (const leaf of literalLeaves(arg, env)) {
    // A JSON "10" and an asserted 10 (or `String(10)`) are the same value.
    if (leaf === expected || String(leaf) === wanted) return true;
    if (typeof leaf === 'string' && containsToken(leaf, wanted)) return true;
  }
  return false;
}

function sameExpression(a: ts.Expression | undefined, b: ts.Expression | undefined, sf: ts.SourceFile): boolean {
  return Boolean(a && b && expressionKey(a, sf) === expressionKey(b, sf));
}

// A value fixed before the test runs: literals, and constants built only from them.
function isStaticValue(node: ts.Expression | undefined, constants: Map<string, ts.Expression>, seen = new Set<string>()): boolean {
  if (!node) return false;
  if (
    ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isNumericLiteral(node) ||
    ts.isBigIntLiteral(node) || ts.isRegularExpressionLiteral(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword || node.kind === ts.SyntaxKind.NullKeyword
  ) {
    return true;
  }
  if (ts.isIdentifier(node)) {
    if (node.text === 'undefined') return true;
    if (!constants.has(node.text) || seen.has(node.text)) return false;
    return isStaticValue(constants.get(node.text), constants, new Set([...seen, node.text]));
  }
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return isStaticValue(node.expression, constants, seen);
  if (ts.isPrefixUnaryExpression(node)) return isStaticValue(node.operand, constants, seen);
  if (ts.isBinaryExpression(node)) return isStaticValue(node.left, constants, seen) && isStaticValue(node.right, constants, seen);
  if (ts.isTemplateExpression(node)) return node.templateSpans.every((span) => isStaticValue(span.expression, constants, seen));
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.every((el) => isStaticValue(ts.isSpreadElement(el) ? el.expression : el, constants, seen));
  }
  if (ts.isObjectLiteralExpression(node)) {
    return node.properties.every((p) =>
      (ts.isPropertyAssignment(p) && isStaticValue(p.initializer, constants, seen)) ||
      (ts.isShorthandPropertyAssignment(p) && isStaticValue(p.name, constants, seen)));
  }
  return false;
}

// `key` occurs in `root` as an expression of its own (not as part of a longer
// name), e.g. `loc` in `await loc.textContent()` but not `t` in `computeTotal(prices)`.
function containsExpression(root: ts.Node, key: string, sf: ts.SourceFile, spreadOnly = false): boolean {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found) return;
    const isName = n.parent && (ts.isPropertyAccessExpression(n.parent) || ts.isPropertyAssignment(n.parent)) && n.parent.name === n;
    if (
      !isName && ts.isExpression(n) && expressionKey(n, sf) === key &&
      (!spreadOnly || (n.parent && (ts.isSpreadElement(n.parent) || ts.isSpreadAssignment(n.parent))))
    ) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(root);
  return found;
}

// An awaited action (a click, a reload, a helper) between reading a value and
// asserting it makes the assertion a before/after comparison, not a copy.
function actionBetween(fn: ts.Node | null, sf: ts.SourceFile, start: number, end: number): boolean {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found || n.getEnd() <= start || n.getStart(sf) >= end) return;
    if (ts.isAwaitExpression(n) && n.getStart(sf) >= start) {
      let operand: ts.Expression = n.expression;
      while (ts.isParenthesizedExpression(operand)) operand = operand.expression;
      if (!rootExpectFromExpression(operand)) {
        found = true;
        return;
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(fn ?? sf);
  return found;
}

function tautologyFinding(assertion: AstAssertion, info: SourceInfo): AstFinding | null {
  const sf = info.sourceFile;
  const actual = assertion.expectCall.arguments[0];
  const expected = assertion.matcherArgs[0];
  if (!actual) return null;
  const make = (message: string): AstFinding => ({
    rule: 'tautology-assertion',
    severity: 'error',
    file: info.relPath,
    line: assertion.line,
    message,
    code: assertion.code,
  });
  const fn = enclosingFunction(assertion.matcherCall);
  const before = assertion.expectCall.getStart(sf);
  const constants = variableBindings(sf, before, fn, true);
  if (!assertion.poll && !assertion.resolves && !assertion.rejects && isStaticValue(actual, constants)) {
    if (STATIC_OUTCOME_MATCHERS.has(assertion.matcher) && assertion.matcherArgs.length === 0) {
      return make('actual value is a constant, so the assertion cannot fail');
    }
    if (expected && isStaticValue(expected, constants)) return make('both sides are constants, so the outcome is fixed before the test runs');
  }
  if (!expected) return null;
  if (SELF_TAUTOLOGY_MATCHERS.has(assertion.matcher) && sameExpression(actual, expected, sf)) {
    return make('assertion compares an expression with itself');
  }
  const actualKey = expressionKey(actual, sf);
  const indexedFromActual = (key: string) => key.startsWith(`${actualKey}[`) || key.startsWith(`${actualKey}.at(`);
  if (assertion.matcher === 'toContain' && indexedFromActual(expressionKey(expected, sf))) {
    return make('expected value is indexed directly from the actual collection');
  }
  const bindings = variableBindings(sf, before, fn);
  const root = (node: ts.Expression): ts.Identifier | null => {
    if (ts.isIdentifier(node)) return node;
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) return root(node.expression);
    if (ts.isCallExpression(node)) return root(node.expression);
    return null;
  };
  const expectedRoot = root(expected);
  const binding = expectedRoot ? bindings.get(expectedRoot.text) : undefined;
  if (!binding) return null;
  const bindingKey = expressionKey(binding, sf);
  // A repeated awaited API read is commonly a snapshot comparison. It is
  // not the same tautology as copying a locator's value or rebuilding text
  // from the object being asserted.
  if (ts.isAwaitExpression(actual) && bindingKey === actualKey) return null;
  // `const body = res.body; expect(res.body.total).toBe(body.total)`: with the
  // alias spelled out the two sides are the same expression. Comparing two
  // different fields of one object (`body.subtotal`) is a real check.
  const expectedKey = expressionKey(expected, sf);
  const rootText = expectedRoot!.text;
  const expandedExpectedKey =
    expectedKey.startsWith(rootText) && /^[.[]/.test(expectedKey.slice(rootText.length))
      ? `${bindingKey}${expectedKey.slice(rootText.length)}`
      : expectedKey;
  const derived = bindingKey === actualKey ||
    expandedExpectedKey === actualKey ||
    (assertion.matcher === 'toContain' && indexedFromActual(bindingKey)) ||
    (TEXT_MATCHERS.has(assertion.matcher) && containsExpression(binding, actualKey, sf)) ||
    containsExpression(binding, actualKey, sf, true);
  if (!derived) return null;
  // `const before = await total.textContent(); await page.reload();
  // await expect(total).toHaveText(before)` checks that the value survives.
  if (containsInScope(binding, ts.isAwaitExpression) && actionBetween(fn, sf, binding.getEnd(), before)) return null;
  return make('expected value is derived from the actual value in the same scope');
}

// Calls that return an array: `toContain` on their result is exact
// membership (`['12'].includes('2')` is false), not a substring check.
const ARRAY_PRODUCERS = new Set([
  // Not `slice` or `concat`: on a string they return a string.
  'allTextContents', 'allInnerTexts', 'all', 'map', 'filter', 'flatMap',
  'keys', 'values', 'entries', 'split', 'from', 'of',
]);

function isArrayValued(node: ts.Expression | undefined, env: Map<string, ts.Expression>, seen = new Set<string>()): boolean {
  if (!node) return false;
  if (ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) {
    return isArrayValued(node.expression, env, seen);
  }
  if (ts.isArrayLiteralExpression(node)) return true;
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    if (ts.isPropertyAccessExpression(callee)) return ARRAY_PRODUCERS.has(callee.name.text);
    return false;
  }
  if (ts.isIdentifier(node) && env.has(node.text) && !seen.has(node.text)) {
    return isArrayValued(env.get(node.text), env, new Set([...seen, node.text]));
  }
  return false;
}

function ambiguousFinding(assertion: AstAssertion, info: SourceInfo): AstFinding | null {
  if (!['toContainText', 'toContain', 'toMatch', 'toHaveText', 'toHaveURL', 'toHaveTitle', 'toHaveValue'].includes(assertion.matcher)) return null;
  if (assertion.matcher === 'toContain') {
    const fn = enclosingFunction(assertion.matcherCall);
    const constants = variableBindings(info.sourceFile, assertion.expectCall.getStart(info.sourceFile), fn, true);
    if (isArrayValued(assertion.expectCall.arguments[0], constants)) return null;
  }
  const arg = assertion.matcherArgs[0];
  if (ts.isRegularExpressionLiteral(arg)) {
    const pattern = regexText(arg) ?? '';
    if (['.*', '.+', '^', '$', '.'].includes(pattern) || isWildcardRegex(arg)) {
      return {
        rule: 'ambiguous-substring',
        severity: 'error',
        file: info.relPath,
        line: assertion.line,
        message: 'wildcard regular expression is too broad to be a meaningful assertion',
        code: assertion.code,
      };
    }
    return null;
  }
  const value = literalString(arg, info.sourceFile);
  if ((assertion.matcher === 'toContainText' || assertion.matcher === 'toContain') &&
      value !== undefined && (value.length === 0 || value.length === 1 || /^\d{1,2}$/.test(value))) {
    return {
      rule: 'ambiguous-substring',
      severity: 'error',
      file: info.relPath,
      line: assertion.line,
      message: `substring "${value ?? ''}" is too broad to be a meaningful assertion`,
      code: assertion.code,
    };
  }
  return null;
}

function addFinding(out: AstFinding[], finding: AstFinding | null, itemIds: string[]): void {
  if (!finding) return;
  if (itemIds.length === 0) out.push(finding);
  else for (const itemId of itemIds) out.push({ ...finding, item_id: itemId });
}

function mappedAssertion(file: string, a: AstAssertion, helperAssertions?: string[]): MappedAssertion {
  return {
    file,
    line: a.line,
    code: a.code,
    context: a.context,
    ...(helperAssertions ? { helper_assertions: helperAssertions } : {}),
  };
}

function callItemIds(call: ts.CallExpression, sf: ts.SourceFile): string[] {
  return itemIdsInNode(call.arguments);
}

// Names an assertion inside a helper can see when called from `call`: the
// call site's variables, the helper's own, then its parameters bound to the
// call's arguments.
function helperEnv(assertion: AstAssertion, helper: HelperInfo, call: ts.CallExpression, callSource: SourceInfo): Map<string, ts.Expression> {
  const out = new Map([
    ...variableBindings(callSource.sourceFile, call.getStart(callSource.sourceFile), enclosingFunction(call)),
    ...variableBindings(assertion.sourceFile, assertion.expectCall.getStart(assertion.sourceFile), enclosingFunction(assertion.matcherCall)),
  ]);
  for (let i = 0; i < helper.params.length; i += 1) {
    const param = helper.params[i];
    if (ts.isIdentifier(param.name) && call.arguments[i]) out.set(param.name.text, call.arguments[i]);
  }
  return out;
}

function helperCallsInSpec(spec: SourceInfo, helpers: Map<string, HelperInfo>): Array<{ helper: HelperInfo; call: ts.CallExpression; ids: string[] }> {
  const out: Array<{ helper: HelperInfo; call: ts.CallExpression; ids: string[] }> = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const helper = helpers.get(node.expression.text);
      const isDeclaration = helper?.declaration.getSourceFile() === spec.sourceFile &&
        helper.declaration.getStart(spec.sourceFile) <= node.getStart(spec.sourceFile) &&
        helper.declaration.getEnd() >= node.getEnd();
      if (helper && helper.assertions.length > 0 && !isDeclaration) {
        const ids = callItemIds(node, spec.sourceFile);
        if (ids.length) out.push({ helper, call: node, ids });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(spec.sourceFile);
  return out;
}

function helperTransitiveLoads(sources: SourceInfo[]): Set<string> {
  const helpers = new Map<string, HelperInfo>();
  for (const source of sources) for (const [name, helper] of source.helpers) helpers.set(name, helper);
  const loaded = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, helper] of helpers) {
      if (helper.loadsPage || [...helper.calls].some((call) => loaded.has(call))) {
        if (!loaded.has(name)) {
          loaded.add(name);
          changed = true;
        }
      }
    }
  }
  return loaded;
}

function findingForAssertion(assertion: AstAssertion, info: SourceInfo, loadedHelpers: Set<string>): AstFinding[] {
  const out: AstFinding[] = [];
  const ids = assertion.itemIds;
  if (assertion.soft) {
    addFinding(out, {
      rule: 'soft-assertion',
      severity: 'flag',
      file: info.relPath,
      line: assertion.line,
      message: 'expect.soft allows the test to continue after a failed check',
      code: assertion.code,
    }, ids);
  }
  const dropped = droppedReason(assertion.matcherCall, isAsyncAssertion(assertion), info.testRoots);
  if (dropped) {
    addFinding(out, {
      rule: 'unawaited-async-matcher',
      severity: 'error',
      file: info.relPath,
      line: assertion.line,
      message: `${isAsyncAssertion(assertion) ? 'async matcher' : 'assertion'} ${assertion.matcher} ${dropped}`,
      code: assertion.code,
    }, ids);
  }
  const conditional = conditionalReason(assertion.matcherCall);
  if (conditional) {
    addFinding(out, {
      rule: 'conditional-or-unreachable-assertion',
      severity: 'error',
      file: info.relPath,
      line: assertion.line,
      message: `assertion ${conditional}`,
      code: assertion.code,
    }, ids);
  }
  addFinding(out, loopFinding(assertion.matcherCall, info, assertion.line, assertion.code), ids);
  addFinding(out, emptyPageFinding(assertion, info, loadedHelpers), ids);
  addFinding(out, ambiguousFinding(assertion, info), ids);
  addFinding(out, tautologyFinding(assertion, info), ids);
  return out;
}

export function extractCaseAssertionsAst(
  specAbsPath: string,
  workspaceDir: string,
  caseId: string,
): {
  byItemId: Map<string, MappedAssertion[]>;
  specAllItemIds: Set<string>;
  helperItemIds: Array<{ file: string; id: string }>;
  assertions: AstAssertion[];
} {
  const { spec, helpers } = collectSources(specAbsPath, workspaceDir);
  const allSources = [spec, ...helpers];
  const allHelpers = new Map<string, HelperInfo>();
  for (const source of allSources) for (const [name, helper] of source.helpers) allHelpers.set(name, helper);
  const byItemId = new Map<string, MappedAssertion[]>();
  const add = (id: string, value: MappedAssertion) => byItemId.set(id, [...(byItemId.get(id) ?? []), value]);
  for (const assertion of spec.assertions) {
    for (const id of assertion.itemIds) add(id, mappedAssertion(spec.relPath, assertion));
  }
  const helperItemIds: Array<{ file: string; id: string }> = [];
  for (const source of helpers) {
    for (const assertion of source.assertions) {
      for (const id of assertion.itemIds) {
        helperItemIds.push({ file: source.relPath, id });
        if (id.startsWith(`${caseId}.`)) add(id, mappedAssertion(source.relPath, assertion));
      }
    }
  }
  for (const { helper, call, ids } of helperCallsInSpec(spec, allHelpers)) {
    const helperAssertions = helper.assertions.map((a) => a.code);
    for (const id of ids) {
      add(id, {
        file: spec.relPath,
        line: lineAt(spec.sourceFile, call.getStart(spec.sourceFile)),
        code: oneLine(nodeText(call, spec.sourceFile)),
        context: contextAt(spec.lines, lineAt(spec.sourceFile, call.getStart(spec.sourceFile))),
        helper_assertions: helperAssertions,
      });
    }
  }
  return {
    byItemId,
    specAllItemIds: allItemIds(spec.sourceFile),
    helperItemIds,
    assertions: allSources.flatMap((source) => source.assertions),
  };
}

export function analyzeSpecFile(
  specAbsPath: string,
  workspaceDir: string,
  items: CaseCheckItem[] = [],
  caseId = '',
): AstAnalysis {
  const { spec, helpers } = collectSources(specAbsPath, workspaceDir);
  const allSources = [spec, ...helpers];
  const allHelpers = new Map<string, HelperInfo>();
  for (const source of allSources) for (const [name, helper] of source.helpers) allHelpers.set(name, helper);
  const loadedHelpers = helperTransitiveLoads(allSources);
  const findings: AstFinding[] = [];
  const byItemId = new Map<string, MappedAssertion[]>();
  const itemAssertionRefs = new Map<string, AssertionRef[]>();
  const addRef = (id: string, ref: AssertionRef) => itemAssertionRefs.set(id, [...(itemAssertionRefs.get(id) ?? []), ref]);
  const addMap = (id: string, value: MappedAssertion) => byItemId.set(id, [...(byItemId.get(id) ?? []), value]);

  for (const source of allSources) {
    findings.push(...modifierFindings(source));
    for (const assertion of source.assertions) {
      const sourceIds = assertion.itemIds.filter((id) => !caseId || id.startsWith(`${caseId}.`));
      const belongsToOtherCase =
        source !== spec && Boolean(caseId) && assertion.itemIds.length > 0 && sourceIds.length === 0;
      if (!belongsToOtherCase) {
        findings.push(...findingForAssertion(assertion, source, loadedHelpers));
      }
      for (const id of sourceIds) {
        addMap(id, mappedAssertion(source.relPath, assertion));
        addRef(id, { assertion });
        if (!assertion.not && assertion.matcher === 'toPass') {
          const callback = assertion.expectCall.arguments[0];
          if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) {
            const cbStart = callback.getStart(source.sourceFile);
            const cbEnd = callback.getEnd();
            for (const inner of source.assertions) {
              if (inner === assertion) continue;
              if (inner.expectCall.getStart(source.sourceFile) >= cbStart && inner.matcherCall.getEnd() <= cbEnd) {
                addRef(id, { assertion: inner });
              }
            }
          }
        }
      }
    }
  }

  for (const callInfo of helperCallsInSpec(spec, allHelpers)) {
    const callCode = oneLine(nodeText(callInfo.call, spec.sourceFile));
    const callLine = lineAt(spec.sourceFile, callInfo.call.getStart(spec.sourceFile));
    const helperCodes = callInfo.helper.assertions.map((a) => a.code);
    // The helper's assertions run where it is called: an unawaited async
    // helper, a guarded call, or a call in an unguarded loop is as weak as the
    // same assertion written inline.
    const dropped = droppedReason(callInfo.call, callInfo.helper.isAsync, spec.testRoots);
    const conditional = conditionalReason(callInfo.call);
    const loop = loopFinding(callInfo.call, spec, callLine, callCode, 'mapped helper call');
    for (const id of callInfo.ids) {
      if (caseId && !id.startsWith(`${caseId}.`)) continue;
      addMap(id, {
        file: spec.relPath,
        line: callLine,
        code: callCode,
        context: contextAt(spec.lines, callLine),
        helper_assertions: helperCodes,
      });
      for (const assertion of callInfo.helper.assertions) {
        addRef(id, { assertion, helper: callInfo.helper, call: callInfo.call, callSource: spec });
      }
      if (dropped) findings.push({
        rule: 'unawaited-async-matcher',
        severity: 'error',
        file: spec.relPath,
        line: callLine,
        message: `mapped helper ${callInfo.helper.name} ${dropped}`,
        item_id: id,
        code: callCode,
      });
      if (conditional) findings.push({
        rule: 'conditional-or-unreachable-assertion',
        severity: 'error',
        file: spec.relPath,
        line: callLine,
        message: `mapped helper call ${conditional}`,
        item_id: id,
        code: callCode,
      });
      if (loop) findings.push({ ...loop, item_id: id });
    }
  }

  const expectedValueFound = new Map<string, boolean | null>();
  for (const item of items) {
    if (item.expected_kind !== 'literal' || item.expected_value === undefined) {
      expectedValueFound.set(item.id, null);
      continue;
    }
    const refs = itemAssertionRefs.get(item.id) ?? [];
    const found = refs.some((ref) => {
      const env = ref.helper && ref.call && ref.callSource
        ? helperEnv(ref.assertion, ref.helper, ref.call, ref.callSource)
        : variableBindings(ref.assertion.sourceFile, ref.assertion.expectCall.getStart(ref.assertion.sourceFile), enclosingFunction(ref.assertion.matcherCall));
      return expectedMatches(ref.assertion, item.expected_value!, env);
    });
    expectedValueFound.set(item.id, found);
    if (!found) {
      const first = refs[0]?.assertion;
      const file = first?.file ?? spec.relPath;
      const line = first?.line ?? 1;
      const code = first?.code;
      findings.push({
        rule: 'missing-expected-value',
        severity: 'error',
        file,
        line,
        message: `mapped assertion does not use expected value ${JSON.stringify(item.expected_value)}`,
        item_id: item.id,
        ...(code ? { code } : {}),
      });
    }
  }

  // A soft assertion in an imported helper is associated with the item-bearing
  // call, not with the helper's parameter name.
  for (const callInfo of helperCallsInSpec(spec, allHelpers)) {
    for (const id of callInfo.ids) {
      for (const assertion of callInfo.helper.assertions) {
        if (assertion.soft) findings.push({
          rule: 'soft-assertion',
          severity: 'flag',
          file: spec.relPath,
          line: lineAt(spec.sourceFile, callInfo.call.getStart(spec.sourceFile)),
          message: 'mapped helper uses expect.soft',
          item_id: id,
          code: oneLine(nodeText(callInfo.call, spec.sourceFile)),
        });
      }
    }
  }

  return {
    findings,
    assertions: allSources.flatMap((source) => source.assertions),
    byItemId,
    itemAssertionRefs,
    specAllItemIds: allItemIds(spec.sourceFile),
    helperItemIds: helpers.flatMap((source) => source.assertions.flatMap((a) => a.itemIds.map((id) => ({ file: source.relPath, id })))),
    expectedValueFound,
    loadedHelpers,
  };
}

export function compareAstAndRegexScan(
  specAbsPath: string,
  workspaceDir: string,
  caseId: string,
): { agree: boolean; differences: string[] } {
  const ast = extractCaseAssertionsAst(specAbsPath, workspaceDir, caseId);
  const legacy = extractCaseAssertions(specAbsPath, workspaceDir, caseId);
  const ids = new Set([...ast.byItemId.keys(), ...legacy.byItemId.keys()]);
  const differences: string[] = [];
  for (const id of [...ids].sort()) {
    const astLines = (ast.byItemId.get(id) ?? []).map((a) => `${a.file}:${a.line}`).sort();
    const regexLines = (legacy.byItemId.get(id) ?? []).map((a) => `${a.file}:${a.line}`).sort();
    if (JSON.stringify(astLines) !== JSON.stringify(regexLines)) {
      differences.push(`${id}: AST [${astLines.join(', ')}] vs regex [${regexLines.join(', ')}]`);
    }
  }
  const astAll = [...ast.specAllItemIds].sort();
  const regexAll = [...legacy.specAllItemIds].sort();
  if (JSON.stringify(astAll) !== JSON.stringify(regexAll)) differences.push(`spec item IDs: AST [${astAll.join(', ')}] vs regex [${regexAll.join(', ')}]`);
  return { agree: differences.length === 0, differences };
}

export const scanAstSpec = analyzeSpecFile;
export const scanSpecAst = analyzeSpecFile;
