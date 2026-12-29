import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import type { MappedAssertion } from './mapping.ts';
import { extractCaseAssertions } from './mapping.ts';
import type { CaseCheckItem } from '../schemas.ts';

const ITEM_ID_RE = /\b([a-z][a-z0-9-]*-\d{3}\.\d+\.[a-z]+)\b/g;
export const ASYNC_MATCHERS = new Set([
  'toBeVisible', 'toBeHidden', 'toBeEnabled', 'toBeDisabled', 'toBeEditable',
  'toBeEmpty', 'toBeFocused', 'toBeChecked', 'toBeAttached', 'toBeInViewport',
  'toContainText', 'toHaveText', 'toHaveValue', 'toHaveValues', 'toHaveAttribute',
  'toHaveClass', 'toHaveCount', 'toHaveCSS', 'toHaveId', 'toHaveJSProperty',
  'toHaveRole', 'toHaveAccessibleName', 'toHaveAccessibleDescription', 'toHaveTitle',
  'toHaveURL', 'toHaveScreenshot', 'toMatchAriaSnapshot', 'toBeOK', 'toPass',
]);
/**
 * Every matcher of the pinned Playwright 1.65.1: generic, locator, page and API response
 * matchers. The lint, the classifier and the guard of a draft fix share this one list. A
 * test compares it with what the installed version has.
 */
export const PLAYWRIGHT_MATCHERS: ReadonlySet<string> = new Set([
  'toBe', 'toBeAttached', 'toBeChecked', 'toBeCloseTo', 'toBeDefined', 'toBeDisabled', 'toBeEditable', 'toBeEmpty', 'toBeEnabled', 'toBeFalsy',
  'toBeFocused', 'toBeGreaterThan', 'toBeGreaterThanOrEqual', 'toBeHidden', 'toBeInstanceOf', 'toBeInViewport', 'toBeLessThan', 'toBeLessThanOrEqual',
  'toBeNaN', 'toBeNull', 'toBeOK', 'toBeTruthy', 'toBeUndefined', 'toBeVisible', 'toContain', 'toContainClass', 'toContainEqual', 'toContainText',
  'toEqual', 'toHaveAccessibleDescription', 'toHaveAccessibleErrorMessage', 'toHaveAccessibleName', 'toHaveAttribute', 'toHaveClass', 'toHaveCount',
  'toHaveCSS', 'toHaveId', 'toHaveJSProperty', 'toHaveLength', 'toHaveProperty', 'toHaveRole', 'toHaveScreenshot', 'toHaveText', 'toHaveTitle',
  'toHaveURL', 'toHaveValue', 'toHaveValues', 'toMatch', 'toMatchAriaSnapshot', 'toMatchObject', 'toMatchSnapshot', 'toPass', 'toStrictEqual',
  'toThrow', 'toThrowError',
]);
/** Every method of a locator in the same version. */
export const PLAYWRIGHT_LOCATOR_METHODS: ReadonlySet<string> = new Set([
  'all', 'allInnerTexts', 'allTextContents', 'and', 'ariaSnapshot', 'ariaSnapshotJSON', 'blur', 'boundingBox', 'check', 'clear', 'click', 'contentFrame',
  'count', 'dblclick', 'describe', 'description', 'dispatchEvent', 'dragTo', 'drop', 'elementHandle', 'elementHandles', 'evaluate', 'evaluateAll',
  'evaluateHandle', 'fill', 'filter', 'first', 'focus', 'frameLocator', 'getAttribute', 'getByAltText', 'getByLabel', 'getByPlaceholder', 'getByRole',
  'getByTestId', 'getByText', 'getByTitle', 'hideHighlight', 'highlight', 'hover', 'innerHTML', 'innerText', 'inputValue', 'isChecked', 'isDisabled',
  'isEditable', 'isEnabled', 'isHidden', 'isVisible', 'last', 'locator', 'normalize', 'nth', 'or', 'page', 'press', 'pressSequentially', 'screenshot',
  'scrollIntoViewIfNeeded', 'selectOption', 'selectText', 'setChecked', 'setInputFiles', 'tap', 'textContent', 'toString', 'type', 'uncheck', 'visible',
  'waitFor', 'waitForFunction', 'within',
]);
const TEXT_MATCHERS = new Set(['toHaveText', 'toContainText', 'toHaveValue', 'toContain']);
// Negated, these pass on a page that has not loaded (about:blank).
const EMPTY_MATCHERS = new Set(['toBeVisible', 'toBeAttached', 'toHaveCount', 'toHaveText', 'toContainText', 'toHaveValue', 'toHaveURL', 'toHaveTitle']);
const LOOP_METHODS = new Set(['forEach', 'map', 'every']);
const CHAIN_MODIFIERS = new Set(['not', 'resolves', 'rejects']);
// These ignore the promise a callback returns, so an assertion inside an
// async callback never reaches the test.
export const DROPPING_METHODS = new Set(['forEach', 'every', 'some', 'filter', 'find', 'findIndex']);
const COLLECTION_READS = new Set(['all', 'allTextContents', 'allInnerTexts']);
export const HOOK_NAMES = new Set(['beforeEach', 'afterEach', 'beforeAll', 'afterAll']);
const FORBIDDEN_MODIFIERS = new Set(['skip', 'fixme', 'only']);
export const STATIC_OUTCOME_MATCHERS = new Set(['toBeTruthy', 'toBeFalsy', 'toBeDefined', 'toBeUndefined', 'toBeNull', 'toBeNaN']);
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
  | 'soft-assertion'
  | 'app-network-rewrite'
  | 'unstimulated-reread'
  | 'unknown-matcher'
  | 'unknown-locator-method';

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

export type SourceInfo = {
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

export type HelperInfo = {
  name: string;
  declaration: ts.Node;
  body: ts.Block | ts.Expression;
  params: ts.NodeArray<ts.ParameterDeclaration>;
  assertions: AstAssertion[];
  calls: Set<string>;
  loadsPage: boolean;
  isAsync: boolean;
};

export type AssertionRef = {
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
  /** The parsed spec, the files it imports, and every helper they declare, for checks that build on this analysis. */
  spec: SourceInfo;
  sources: SourceInfo[];
  helpers: Map<string, HelperInfo>;
};

export function lineAt(sf: ts.SourceFile, pos: number): number {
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

export function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function nodeText(node: ts.Node, sf: ts.SourceFile): string {
  return sf.text.slice(node.getStart(sf), node.getEnd());
}

export function expressionKey(node: ts.Node, sf: ts.SourceFile): string {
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
export function rootExpectFromExpression(node: ts.Expression): {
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

// ---------------------------------------------------------------- matchers that Playwright does not have

/** What has to stand behind `expect(L)` instead of a matcher that does not exist. */
export type MatcherReplacement = { modifiers: readonly string[]; matcher: string; args: readonly string[] };

const ARIA_STATE_MATCHERS: Readonly<Record<string, { attribute: string; isNegated: boolean }>> = {
  toBeInvalid: { attribute: 'aria-invalid', isNegated: false },
  toBeValid: { attribute: 'aria-invalid', isNegated: true },
  toBeSelected: { attribute: 'aria-selected', isNegated: false },
};
/** Reads that Playwright does not have either, with the attribute that answers them. */
const ARIA_STATE_READS: Readonly<Record<string, MatcherReplacement>> = {
  isInvalid: { modifiers: [], matcher: 'toHaveAttribute', args: ['aria-invalid', 'true'] },
  isSelected: { modifiers: [], matcher: 'toHaveAttribute', args: ['aria-selected', 'true'] },
  isValid: { modifiers: ['not'], matcher: 'toHaveAttribute', args: ['aria-invalid', 'true'] },
};

/** `backgroundColor` as CSS writes it. */
const cssName = (key: string): string => (key.startsWith('--') || key.includes('-') ? key : key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`));

/** A value as the browser computes it: `#ff0000` is `rgb(255, 0, 0)` there. Null for a hex colour with transparency, which has no `rgb(...)` form. */
function computedCssValue(value: string): string | null {
  const hex = /^#([0-9a-f]+)$/i.exec(value.trim())?.[1];
  if (hex === undefined) return value;
  if (hex.length !== 3 && hex.length !== 6) return null;
  const parts = hex.length === 3 ? [...hex].map((digit) => digit + digit) : [hex.slice(0, 2), hex.slice(2, 4), hex.slice(4)];
  return `rgb(${parts.map((part) => Number.parseInt(part, 16)).join(', ')})`;
}

/** The names between `expect(...)` and the matcher, in order. */
function modifiersBefore(matcherCall: ts.CallExpression): string[] {
  const out: string[] = [];
  for (let node: ts.Expression = (matcherCall.expression as ts.PropertyAccessExpression).expression; ts.isPropertyAccessExpression(node); node = node.expression) out.unshift(node.name.text);
  return out;
}

/**
 * The one form in which a matcher that does not exist may be written instead. The table
 * is closed: the replacement follows from the call alone and asks the same of the same
 * element, so nothing about it is a decision. Null for every other call.
 */
export function matcherReplacement(matcherCall: ts.CallExpression): MatcherReplacement | null {
  const root = rootExpectFromExpression(matcherCall);
  if (root === null || PLAYWRIGHT_MATCHERS.has(root.matcher)) return null;
  const modifiers = modifiersBefore(matcherCall);
  const isPlain = modifiers.length === 0;
  if (!isPlain && modifiers.join() !== 'not') return null;
  const [first, ...more] = matcherCall.arguments;
  if (Object.hasOwn(ARIA_STATE_MATCHERS, root.matcher)) {
    const { attribute, isNegated } = ARIA_STATE_MATCHERS[root.matcher];
    // `not.toBeValid()` stands in no row: it would be a double negation that somebody has to interpret.
    if (first !== undefined || (isNegated && !isPlain)) return null;
    return { modifiers: isNegated ? ['not'] : modifiers, matcher: 'toHaveAttribute', args: [attribute, 'true'] };
  }
  if (root.matcher !== 'toHaveStyle' || first === undefined || more.length > 0) return null;
  const style = unwrapped(first);
  // Two declarations are two checks, and a fix may not decide how many there are.
  if (!ts.isObjectLiteralExpression(style) || style.properties.length !== 1) return null;
  const [property] = style.properties;
  if (!ts.isPropertyAssignment(property)) return null;
  const key = propertyKey(property.name);
  const value = unwrapped(property.initializer);
  const computed = ts.isStringLiteralLike(value) ? computedCssValue(value.text) : null;
  return key === undefined || key === '' || computed === null ? null : { modifiers, matcher: 'toHaveCSS', args: [cssName(key), computed] };
}

/** `not.toHaveAttribute('aria-invalid', 'true')`. */
export const replacementText = ({ modifiers, matcher, args }: MatcherReplacement): string =>
  [...modifiers, `${matcher}(${args.map((arg) => `'${arg.replace(/[\\']/g, '\\$&')}'`).join(', ')})`].join('.');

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
export function testRootsOf(sf: ts.SourceFile): Set<string> {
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

export function chainRoot(expr: ts.Expression): ts.Expression {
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

export function ancestors(node: ts.Node): ts.Node[] {
  const out: ts.Node[] = [];
  for (let current: ts.Node | undefined = node.parent; current; current = current.parent) out.push(current);
  return out;
}

export function enclosingFunction(node: ts.Node): ts.Node | null {
  return ancestors(node).find((parent) => ts.isFunctionLike(parent)) ?? null;
}

export function outerExpression(expr: ts.Node): ts.Node {
  let current: ts.Node = expr;
  while (current.parent && ts.isParenthesizedExpression(current.parent)) current = current.parent;
  return current;
}

export function isPromiseCombinator(node: ts.Node): node is ts.CallExpression {
  return ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === 'Promise' &&
    ['all', 'allSettled', 'race', 'any'].includes(node.expression.name.text);
}

export function isExpressionAwaitedOrReturned(expr: ts.Node): boolean {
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
export function callbackCall(fn: ts.Node): ts.CallExpression | null {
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
export function droppedReason(start: ts.Node, mustConsume: boolean, roots: Set<string>): string | null {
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

/** A `break` or `continue` in `root` that jumps out of it. One that ends a loop or a labeled block inside `root` does not. */
function jumpsOutOf(root: ts.Node): boolean {
  return containsInScope(root, (node) => {
    if (!ts.isBreakOrContinueStatement(node)) return false;
    for (let target: ts.Node = node; target !== root.parent; target = target.parent) {
      if (node.label ? ts.isLabeledStatement(target) && target.label.text === node.label.text
        : ts.isIterationStatement(target, false) || (ts.isBreakStatement(node) && ts.isSwitchStatement(target))) return false;
    }
    return true;
  });
}

/** A `throw` that is a statement of the block itself, with nothing before it that may leave the block. */
function alwaysThrows(block: ts.Block): boolean {
  const at = block.statements.findIndex((statement) => ts.isThrowStatement(statement));
  return at >= 0 && !block.statements.slice(0, at).some((prior) => containsInScope(prior, ts.isReturnStatement) || jumpsOutOf(prior));
}

/**
 * Whether the body of a counting loop surely runs. `for (let i = 0; i < rows.length; i++)`
 * is left to `loopFinding`, which asks for a guard that `rows` is not empty.
 */
function countingLoopRuns(loop: ts.ForStatement): boolean {
  if (!loop.condition) return true;
  const condition = unwrapped(loop.condition);
  if (!ts.isBinaryExpression(condition) || !ts.isIdentifier(condition.left) || !loop.initializer || !ts.isVariableDeclarationList(loop.initializer)) return false;
  const counter = condition.left.text;
  const sf = loop.getSourceFile();
  const constants = variableBindings(sf, loop.getStart(sf), enclosingFunction(loop), true);
  const start = literalNumber(loop.initializer.declarations.find((d) => ts.isIdentifier(d.name) && d.name.text === counter)?.initializer, sf, constants);
  if (start === undefined) return false;
  const right = unwrapped(condition.right);
  const limit = literalNumber(right, sf, constants);
  const operator = condition.operatorToken.kind;
  if (limit === undefined) {
    const counted = ts.isIdentifier(right) || (ts.isPropertyAccessExpression(right) && right.name.text === 'length');
    return counted && ((operator === ts.SyntaxKind.LessThanToken && start <= 0) || (operator === ts.SyntaxKind.LessThanEqualsToken && start <= 1));
  }
  switch (operator) {
    case ts.SyntaxKind.LessThanToken: return start < limit;
    case ts.SyntaxKind.LessThanEqualsToken: return start <= limit;
    case ts.SyntaxKind.GreaterThanToken: return start > limit;
    case ts.SyntaxKind.GreaterThanEqualsToken: return start >= limit;
    case ts.SyntaxKind.ExclamationEqualsToken:
    case ts.SyntaxKind.ExclamationEqualsEqualsToken: return start !== limit;
    default: return false;
  }
}

export function conditionalReason(node: ts.Node): string | null {
  let child: ts.Node = node;
  for (let parent = node.parent; parent; child = parent, parent = parent.parent) {
    if (ts.isIfStatement(parent) || ts.isConditionalExpression(parent) || ts.isCatchClause(parent) || ts.isSwitchStatement(parent)) {
      return 'runs only on one branch (if, ?:, switch or catch)';
    }
    if (ts.isBinaryExpression(parent) && SHORT_CIRCUIT_OPERATORS.has(parent.operatorToken.kind) && parent.right === child) {
      return `runs only when the left side of ${parent.operatorToken.getText()} allows it`;
    }
    if ((ts.isWhileStatement(parent) || ts.isDoStatement(parent)) && parent.statement === child) {
      return 'runs in a while or do loop, which does not show that it runs';
    }
    if (ts.isForStatement(parent) && (parent.statement === child || parent.incrementor === child) && !countingLoopRuns(parent)) {
      return 'runs in a for loop that is not shown to run at least once';
    }
    if (ts.isTryStatement(parent) && parent.tryBlock === child) {
      if (parent.catchClause && !alwaysThrows(parent.catchClause.block)) {
        return 'is inside a try whose catch does not always rethrow, so its failure is swallowed';
      }
      const last = parent.finallyBlock;
      if (last && (containsInScope(last, (n) => ts.isReturnStatement(n) || ts.isThrowStatement(n)) || jumpsOutOf(last))) {
        return 'is inside a try whose finally leaves on its own, so its failure is swallowed';
      }
    }
    if (ts.isBlock(parent)) {
      for (const prior of parent.statements) {
        if (prior === child) break;
        if (ts.isReturnStatement(prior) || ts.isThrowStatement(prior)) return 'is unreachable after return or throw';
        if (ts.isBreakOrContinueStatement(prior)) return 'is unreachable after break or continue';
        // `if (!ready) return;` skips everything after it. A guard that
        // throws instead fails the test, so only return counts here.
        if (containsInScope(prior, ts.isReturnStatement)) return 'is skipped when an earlier return runs';
        if (jumpsOutOf(prior)) return 'is skipped when an earlier break or continue runs';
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

/** Modules whose `expect` has the matchers of Playwright and no others. */
const PLAYWRIGHT_MODULES: ReadonlySet<string> = new Set(['@playwright/test', 'playwright/test']);

/** Whether the `expect` of a file is the one of Playwright. One that a project extended comes from a file of that project. */
function usesPlaywrightExpect(sf: ts.SourceFile): boolean {
  const from = sf.statements.filter(ts.isImportDeclaration).find(({ importClause }) => {
    const bindings = importClause?.namedBindings;
    return bindings !== undefined && ts.isNamedImports(bindings) && bindings.elements.some((element) => element.name.text === 'expect');
  });
  if (from !== undefined) return ts.isStringLiteral(from.moduleSpecifier) && PLAYWRIGHT_MODULES.has(from.moduleSpecifier.text);
  // `const expect = base.extend(...)` or a function of that name.
  return !containsNode(sf, (node) => (ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node))
    && node.name !== undefined && ts.isIdentifier(node.name) && node.name.text === 'expect');
}

/** The matchers that `expect.extend({ ... })` adds in any of these files; null when only a run would tell their names. */
function addedMatchers(sources: readonly ts.SourceFile[]): ReadonlySet<string> | null {
  const names = new Set<string>();
  let isKnown = true;
  for (const source of sources) containsNode(source, (node) => {
    const member = ts.isCallExpression(node) ? memberOf(node.expression) : null;
    if (member?.key !== 'extend' || !ts.isIdentifier(member.object) || member.object.text !== 'expect') return false;
    const [matchers] = (node as ts.CallExpression).arguments;
    const literal = matchers && unwrapped(matchers);
    if (!literal || !ts.isObjectLiteralExpression(literal)) isKnown = false;
    else for (const property of literal.properties) {
      const key = property.name && propertyKey(property.name);
      if (key === undefined) isKnown = false;
      else names.add(key);
    }
    return false;
  });
  return isKnown ? names : null;
}

/** Whether a spec calls a matcher that nobody gives it: neither Playwright nor one of the project files it is run with. */
export function lacksMatcher(matcher: string, spec: ts.SourceFile, others: readonly ts.SourceFile[] = []): boolean {
  return !PLAYWRIGHT_MATCHERS.has(matcher) && usesPlaywrightExpect(spec) && addedMatchers([spec, ...others])?.has(matcher) === false;
}

/** A matcher that the installed Playwright does not have. The run would end in a TypeError before anything is checked. */
function unknownMatcherFinding(assertion: AstAssertion, info: SourceInfo, added: ReadonlySet<string> | null): AstFinding | null {
  const { matcher } = assertion;
  if (PLAYWRIGHT_MATCHERS.has(matcher) || added === null || added.has(matcher) || !usesPlaywrightExpect(info.sourceFile)) return null;
  const replacement = matcherReplacement(assertion.matcherCall);
  return {
    rule: 'unknown-matcher',
    severity: 'error',
    file: info.relPath,
    line: assertion.line,
    message: `Playwright has no matcher ${matcher}${replacement ? `; write expect(...).${replacementText(replacement)} instead` : ''}`,
    code: assertion.code,
  };
}

/** Calls that give a locator back, so what is called on them is a method of a locator. */
const LOCATOR_SOURCES: ReadonlySet<string> = new Set(['getByAltText', 'getByLabel', 'getByPlaceholder', 'getByRole', 'getByTestId', 'getByText', 'getByTitle', 'locator']);
const LOCATOR_PICKS: ReadonlySet<string> = new Set(['and', 'describe', 'filter', 'first', 'last', 'normalize', 'nth', 'or', 'visible', 'within']);

/** Whether an expression is a locator for certain: a chain that begins at the page, or a constant for one. */
function isLocatorExpression(expr: ts.Expression, level = 0): boolean {
  const node = unwrapped(expr);
  if (ts.isIdentifier(node) && level < 4) {
    const bound = boundValue(node, node);
    return bound !== undefined && isLocatorExpression(bound, level + 1);
  }
  const member = ts.isCallExpression(node) ? memberOf(node.expression) : null;
  if (member === null) return false;
  if (LOCATOR_SOURCES.has(member.key)) return chainRootName(member.object) === 'page' || isLocatorExpression(member.object, level);
  return LOCATOR_PICKS.has(member.key) && isLocatorExpression(member.object, level);
}

/** The name at the start of `page.getByRole('row').first()`, or undefined. */
function chainRootName(expr: ts.Expression): string | undefined {
  let node = unwrapped(expr);
  while (ts.isCallExpression(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) node = unwrapped(node.expression);
  return ts.isIdentifier(node) ? node.text : undefined;
}

/** Methods that no locator of the installed Playwright has. */
function unknownLocatorMethodFindings(info: SourceInfo): AstFinding[] {
  const out: AstFinding[] = [];
  const visit = (node: ts.Node): void => {
    const member = ts.isCallExpression(node) ? memberOf(node.expression) : null;
    if (member !== null && !PLAYWRIGHT_LOCATOR_METHODS.has(member.key) && isLocatorExpression(member.object)) {
      const replacement = Object.hasOwn(ARIA_STATE_READS, member.key) ? ARIA_STATE_READS[member.key] : null;
      out.push({
        rule: 'unknown-locator-method',
        severity: 'error',
        file: info.relPath,
        line: lineAt(info.sourceFile, node.getStart(info.sourceFile)),
        message: `a locator of Playwright has no method ${member.key}${replacement ? `; write expect(...).${replacementText(replacement)} instead` : ''}`,
        code: oneLine(nodeText(node, info.sourceFile)),
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(info.sourceFile);
  return out;
}

export type AppNetworkRewrite = {
  kind: 'route-url' | 'route-proxy' | 'fetch-patch';
  /** The forwarding call, the request of its own, or the patching statement or script. */
  node: ts.Node;
};

const ROUTE_FORWARDERS = new Set(['continue', 'fallback', 'fetch']);
const HTTP_CLIENT_METHODS = new Set(['fetch', 'get', 'post', 'put', 'patch', 'delete', 'head']);
const GLOBAL_OBJECTS = new Set(['window', 'globalThis', 'self']);
const PAGE_FUNCTION_METHODS = new Set(['addInitScript', 'evaluate', 'evaluateHandle']);
const NETWORK_PATCH_TEXT = /\b(?:window|globalThis|self)\s*(?:\.\s*fetch|\[\s*['"]fetch['"]\s*\])\s*=(?!=)|\bXMLHttpRequest\s*\.\s*prototype\s*\.\s*open\s*=(?!=)/;

/** The expression without its parentheses, type assertions and `!`. */
export function unwrapped(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current) || ts.isTypeAssertionExpression(current)
  ) current = current.expression;
  return current;
}

export function containsNode(root: ts.Node, predicate: (node: ts.Node) => boolean): boolean {
  let found = false;
  const visit = (node: ts.Node) => {
    found ||= predicate(node);
    if (!found) ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

/** The object and the key of `a.b` and `a['b']`. */
export function memberOf(expr: ts.Expression): { object: ts.Expression; key: string } | null {
  const node = unwrapped(expr);
  if (ts.isPropertyAccessExpression(node)) return { object: unwrapped(node.expression), key: node.name.text };
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    return { object: unwrapped(node.expression), key: node.argumentExpression.text };
  }
  return null;
}

export function propertyKey(name: ts.PropertyName): string | undefined {
  if (!ts.isComputedPropertyName(name)) return name.text;
  return ts.isStringLiteralLike(name.expression) ? name.expression.text : undefined;
}

/** What a local name was last given before `at`, or undefined. */
export function boundValue(name: ts.Identifier, at: ts.Node): ts.Expression | undefined {
  const sf = name.getSourceFile();
  return variableBindings(sf, at.getStart(sf), enclosingFunction(at)).get(name.text);
}

/** Whether an object expression sets a key: directly, through a local name, a spread or one side of a condition. */
function objectSets(expr: ts.Expression, at: ts.Node, wanted: (key: string) => boolean, seen = new Set<ts.Node>()): boolean {
  const node = unwrapped(expr);
  if (seen.has(node)) return false;
  seen.add(node);
  if (ts.isIdentifier(node)) {
    const bound = boundValue(node, at);
    return bound !== undefined && objectSets(bound, bound, wanted, seen);
  }
  if (ts.isConditionalExpression(node)) return objectSets(node.whenTrue, at, wanted, seen) || objectSets(node.whenFalse, at, wanted, seen);
  if (ts.isBinaryExpression(node)) return objectSets(node.left, at, wanted, seen) || objectSets(node.right, at, wanted, seen); // `on && { url }`
  return ts.isObjectLiteralExpression(node) && node.properties.some((p) => {
    if (ts.isSpreadAssignment(p)) return objectSets(p.expression, at, wanted, seen);
    const key = propertyKey(p.name);
    return key !== undefined && wanted(key);
  });
}

/** The functions an argument stands for: an inline one, or those of this file that its name can mean there. */
function functionsBehind(expr: ts.Expression): ts.SignatureDeclaration[] {
  const node = unwrapped(expr);
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return [node];
  if (!ts.isIdentifier(node)) return [];
  const scopes = new Set<ts.Node | null>([null, ...ancestors(node).filter((parent) => ts.isFunctionLike(parent))]);
  const out: ts.SignatureDeclaration[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isFunctionDeclaration(n) && n.name?.text === node.text && scopes.has(enclosingFunction(n))) out.push(n);
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === node.text && n.initializer && scopes.has(enclosingFunction(n))) {
      const value = unwrapped(n.initializer);
      if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) out.push(value);
    }
    ts.forEachChild(n, visit);
  };
  visit(node.getSourceFile());
  return out;
}

type NetworkScope = {
  /** Functions that `*.route(pattern, handler)` calls with a Route, inline or by name. */
  handlers: Set<ts.Node>;
  /** Functions that run in the page. */
  pageFunctions: Set<ts.Node>;
  /** What this file calls Playwright's `Route` type. */
  routeTypes: Set<string>;
};

function networkScope(sf: ts.SourceFile): NetworkScope {
  const scope: NetworkScope = { handlers: new Set(), pageFunctions: new Set(), routeTypes: new Set(['Route']) };
  const visit = (node: ts.Node) => {
    if (ts.isImportSpecifier(node) && node.propertyName?.text === 'Route') scope.routeTypes.add(node.name.text);
    if (ts.isTypeAliasDeclaration(node) && ts.isTypeReferenceNode(node.type) && namesRoute(node.type, scope)) scope.routeTypes.add(node.name.text);
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      if (method === 'route') for (const fn of node.arguments.slice(1).flatMap(functionsBehind)) scope.handlers.add(fn);
      if (PAGE_FUNCTION_METHODS.has(method) && node.arguments[0]) for (const fn of functionsBehind(node.arguments[0])) scope.pageFunctions.add(fn);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return scope;
}

const namesRoute = (type: ts.TypeNode, scope: NetworkScope): boolean =>
  containsNode(type, (n) => ts.isIdentifier(n) && scope.routeTypes.has(n.text));

const saysNothing = (type: ts.TypeNode): boolean => type.kind === ts.SyntaxKind.AnyKeyword || type.kind === ts.SyntaxKind.UnknownKeyword;

// `route` in `page.route(url, async (route) => ...)`, the first parameter of a
// function that is passed there by name, one typed `Route`, a local name for
// one of these, or an untyped parameter simply named like one.
function isRouteObject(expr: ts.Expression, scope: NetworkScope): boolean {
  const node = unwrapped(expr);
  if (!ts.isIdentifier(node)) return false;
  const sf = node.getSourceFile();
  for (const fn of ancestors(node)) {
    if (!ts.isFunctionLike(fn)) continue;
    let local: ts.VariableDeclaration | undefined;
    containsNode(fn, (n) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === node.text && n.getEnd() <= node.getStart(sf) && enclosingFunction(n) === fn) local = n;
      return false;
    });
    const declared: ts.VariableDeclaration | ts.ParameterDeclaration | undefined =
      local ?? fn.parameters.find((p) => ts.isIdentifier(p.name) && p.name.text === node.text);
    if (!declared) continue;
    // A declared type is an answer of its own, whatever the name suggests.
    if (declared.type && !saysNothing(declared.type)) return namesRoute(declared.type, scope);
    if (ts.isVariableDeclaration(declared)) return declared.initializer !== undefined && isRouteObject(declared.initializer, scope);
    return (scope.handlers.has(fn) && fn.parameters[0] === declared) || /route/i.test(node.text);
  }
  return false;
}

/** Playwright's own HTTP client: `request`, `page.request`, `context.request`, a new context, or a local name for one. */
export function isHttpClient(expr: ts.Expression, at: ts.Node, seen = new Set<ts.Node>()): boolean {
  let node = unwrapped(expr);
  if (ts.isAwaitExpression(node)) node = unwrapped(node.expression);
  if (seen.has(node)) return false;
  seen.add(node);
  if (ts.isCallExpression(node)) {
    const callee = memberOf(node.expression);
    return callee?.key === 'newContext' && isHttpClient(callee.object, at, seen);
  }
  if (!ts.isIdentifier(node)) return memberOf(node)?.key === 'request';
  if (node.text === 'request') return true;
  const bound = boundValue(node, at);
  return bound !== undefined && isHttpClient(bound, bound, seen);
}

/** `fetch(...)`, `window.fetch(...)`, `request.post(...)`, `page.request.get(...)`; never `route.fetch()`. */
function sendsOwnRequest(call: ts.CallExpression): boolean {
  if (ts.isIdentifier(call.expression)) return call.expression.text === 'fetch';
  const callee = memberOf(call.expression);
  if (!callee) return false;
  return (callee.key === 'fetch' && isNetworkMember(callee.object, 'fetch')) ||
    (HTTP_CLIENT_METHODS.has(callee.key) && isHttpClient(callee.object, call));
}

/** The page's own `fetch`, or `open` of every XMLHttpRequest. */
function isNetworkMember(object: ts.Expression, key: string): boolean {
  if (key === 'fetch') return ts.isIdentifier(object) && GLOBAL_OBJECTS.has(object.text);
  return key === 'open' && /(?:^|\.)XMLHttpRequest\.prototype$/.test(object.getText().replace(/\s+/g, ''));
}

/** A statement that replaces `fetch` or `XMLHttpRequest.prototype.open`. A bare `fetch = ...` counts only in the page. */
function isNetworkPatch(node: ts.Node, inPage: () => boolean): boolean {
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    const left = unwrapped(node.left);
    if (ts.isIdentifier(left)) return left.text === 'fetch' && inPage();
    const target = memberOf(left);
    return target !== null && isNetworkMember(target.object, target.key);
  }
  if (!ts.isCallExpression(node)) return false;
  const callee = memberOf(node.expression);
  const [target, ...rest] = node.arguments;
  if (!callee || !ts.isIdentifier(callee.object) || !target || rest.length === 0) return false;
  const object = unwrapped(target);
  switch (`${callee.object.text}.${callee.key}`) {
    case 'Object.defineProperty':
    case 'Reflect.defineProperty':
    case 'Reflect.set':
      return ts.isStringLiteralLike(rest[0]) && isNetworkMember(object, rest[0].text);
    case 'Object.assign':
    case 'Object.defineProperties':
      return rest.some((source) => objectSets(source, node, (key) => isNetworkMember(object, key)));
    default:
      return false;
  }
}

/** The texts a script argument is built from, followed through local names: `PATCH`, `{ content: PATCH }`, `A + B`. */
function scriptTexts(script: ts.Expression): string[] {
  const out: string[] = [];
  const seen = new Set<ts.Node>();
  const visit = (node: ts.Node, at: ts.Node): void => {
    if (seen.has(node) || ts.isFunctionLike(node)) return;
    seen.add(node);
    if (ts.isIdentifier(node)) {
      const bound = boundValue(node, at);
      if (bound) visit(bound, bound);
    } else if (ts.isStringLiteralLike(node)) {
      out.push(node.text);
    } else if (ts.isTemplateExpression(node)) {
      out.push(node.head.text + node.templateSpans.map((span) => `0${span.literal.text}`).join(''));
      for (const span of node.templateSpans) visit(span.expression, at);
    } else if (ts.isPropertyAssignment(node)) {
      visit(node.initializer, at);
    } else if (ts.isPropertyAccessExpression(node)) {
      visit(node.expression, at);
    } else {
      ts.forEachChild(node, (child) => visit(child, at));
    }
  };
  visit(script, script);
  return out;
}

function scriptPatchesNetwork(script: ts.Expression): boolean {
  // A string inside a function is data unless it is a plain patch that something evaluates.
  if (literalParts(script).some((part) => NETWORK_PATCH_TEXT.test(part))) return true;
  return scriptTexts(script).some((text) => NETWORK_PATCH_TEXT.test(text) || (
    /\b(?:fetch|open)\b/.test(text) &&
    containsNode(ts.createSourceFile('page-script.js', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS), (n) => isNetworkPatch(n, () => true))
  ));
}

/**
 * Places where a spec sends the application's own requests to another address:
 * a Playwright route forwarded with a new `url`, a route handler that asks a
 * server itself, or a replaced `fetch` or `XMLHttpRequest.open`. Delaying,
 * aborting and fulfilling a request, and forwarding it with other headers or
 * data, are not rewrites.
 */
export function appNetworkRewrites(sf: ts.SourceFile): AppNetworkRewrite[] {
  const out: AppNetworkRewrite[] = [];
  const scope = networkScope(sf);
  const within = (node: ts.Node, functions: Set<ts.Node>): boolean => ancestors(node).some((parent) => functions.has(parent));
  const inRouteHandler = (node: ts.Node): boolean => within(node, scope.handlers) || ancestors(node).some((parent) =>
    ts.isFunctionLike(parent) && parent.parameters.some((p) => p.type !== undefined && namesRoute(p.type, scope)));
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const callee = memberOf(node.expression);
      const [first] = node.arguments;
      if (callee && first && ROUTE_FORWARDERS.has(callee.key) && isRouteObject(callee.object, scope) && objectSets(first, node, (key) => key === 'url')) {
        out.push({ kind: 'route-url', node });
      }
      // A script passed as text: its statements are not nodes of this file.
      if (callee && first && (PAGE_FUNCTION_METHODS.has(callee.key) || callee.key === 'addScriptTag') && scriptPatchesNetwork(first)) {
        out.push({ kind: 'fetch-patch', node });
      }
      // A handler that asks a server itself and fulfills with the answer is a proxy.
      if (sendsOwnRequest(node) && inRouteHandler(node)) out.push({ kind: 'route-proxy', node });
    }
    if (isNetworkPatch(node, () => within(node, scope.pageFunctions))) out.push({ kind: 'fetch-patch', node });
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

const REWRITE_MESSAGES: Record<AppNetworkRewrite['kind'], string> = {
  'route-url': 'the spec forwards the application\'s request to another address; test the application as it is served, and report a wrong backend address as an environment problem (delaying, aborting or fulfilling a request is allowed)',
  'route-proxy': 'the route handler sends a request of its own, so the application may get an answer it did not ask for; use route.fetch() or route.continue() without a url, make other calls outside the handler, and report a wrong backend address as an environment problem',
  'fetch-patch': 'the spec replaces the page\'s fetch or XMLHttpRequest; test the application as it is served, and use page.route or page.on(\'request\') to delay, stub or observe requests',
};

// A spec that repairs the application's wiring hides an environment fault: the
// page under test is no longer the page that was deployed, and any request the
// repair forgets fails without a word.
function networkRewriteFindings(info: SourceInfo): AstFinding[] {
  return appNetworkRewrites(info.sourceFile).map(({ kind, node }) => ({
    rule: 'app-network-rewrite',
    severity: 'error',
    file: info.relPath,
    line: lineAt(info.sourceFile, node.getStart(info.sourceFile)),
    message: REWRITE_MESSAGES[kind],
    code: oneLine(nodeText(node, info.sourceFile)).slice(0, 200),
  }));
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

export function isNegativeMatcher(assertion: AstAssertion, sf: ts.SourceFile): boolean {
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

export function literalNumber(node: ts.Expression | undefined, sf: ts.SourceFile, env?: Map<string, ts.Expression>, seen = new Set<string>()): number | undefined {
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

export function testCallFor(node: ts.Node, roots: Set<string>): ts.CallExpression | null {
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
export function variableBindings(sf: ts.SourceFile, before: number, fn: ts.Node | null, constOnly = false): Map<string, ts.Expression> {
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

// `await apiCall('GET', path)` or `await request.get(path)`: a call that only
// reads. Two identical POSTs in a row are an action, not a repeated read.
function awaitedHttpRead(node: ts.Node): ts.CallExpression | null {
  if (!ts.isAwaitExpression(node)) return null;
  let call: ts.Expression = node.expression;
  while (ts.isParenthesizedExpression(call)) call = call.expression;
  if (!ts.isCallExpression(call)) return null;
  const verb = call.arguments[0];
  if (verb && ts.isStringLiteralLike(verb) && verb.text.toUpperCase() === 'GET') return call;
  return ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === 'get' && verb ? call : null;
}

type ReadValue = { read: ts.AwaitExpression; path: string };

// The HTTP read a value comes from, followed through local names, and the
// property path from the response to the value.
function readBehind(node: ts.Expression, sf: ts.SourceFile, env: Map<string, ts.Expression>, depth = 0): ReadValue | null {
  if (depth > 6) return null;
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) return readBehind(node.expression, sf, env, depth);
  if (ts.isPropertyAccessExpression(node)) {
    const inner = readBehind(node.expression, sf, env, depth);
    return inner && { ...inner, path: `${inner.path}.${node.name.text}` };
  }
  if (ts.isElementAccessExpression(node)) {
    const inner = readBehind(node.expression, sf, env, depth);
    return inner && { ...inner, path: `${inner.path}[${expressionKey(node.argumentExpression, sf)}]` };
  }
  if (ts.isAwaitExpression(node)) return awaitedHttpRead(node) ? { read: node, path: '' } : null;
  if (ts.isIdentifier(node)) {
    const bound = env.get(node.text);
    return bound && bound !== node ? readBehind(bound, sf, env, depth + 1) : null;
  }
  return null;
}

// `const before = await get(x); const after = await get(x);
// expect(after.status).toBe(before.status)`: with nothing but other reads
// between the two, "it did not change" holds whatever the application does, so the check
// proves nothing the first read did not. A flag and not an error: a case may
// rightly ask that reading twice gives the same answer.
function unstimulatedRereadFinding(assertion: AstAssertion, info: SourceInfo): AstFinding | null {
  if (assertion.poll || assertion.resolves || assertion.rejects) return null;
  const sf = info.sourceFile;
  const actual = assertion.expectCall.arguments[0];
  const expected = assertion.matcherArgs[0];
  if (!actual) return null;
  const fn = enclosingFunction(assertion.matcherCall);
  const env = variableBindings(sf, assertion.expectCall.getStart(sf), fn);
  const repeats = (first: ReadValue | null, second: ReadValue | null): boolean =>
    first !== null && second !== null && first.read !== second.read && first.path === second.path &&
    // The HTTP status of the second response is a guard, not a claim about data.
    second.path !== '.status' && second.path !== '.ok' &&
    first.read.getEnd() <= second.read.getStart(sf) &&
    enclosingFunction(first.read) === fn && enclosingFunction(second.read) === fn &&
    expressionKey(first.read, sf) === expressionKey(second.read, sf) &&
    !stimulusBetween(fn, sf, first.read.getEnd(), second.read.getStart(sf)) &&
    !readTargetChanges(second.read, fn, sf, first.read.getEnd());
  const actualRead = readBehind(actual, sf, env);
  const expectedRead = expected ? readBehind(expected, sf, env) : null;
  // Either side of the comparison may hold the later read.
  let vacuous = repeats(expectedRead, actualRead) || repeats(actualRead, expectedRead);
  if (!vacuous && actualRead) {
    // The same value checked against the same expectation on the first read.
    const checkKey = (a: AstAssertion) => `${a.not}:${a.matcher}(${a.matcherArgs.map((arg) => expressionKey(arg, sf)).join(',')})`;
    vacuous = info.assertions.some((earlier) => {
      if (earlier === assertion || earlier.poll || checkKey(earlier) !== checkKey(assertion)) return false;
      const start = earlier.expectCall.getStart(sf);
      if (start >= actualRead.read.getStart(sf) || enclosingFunction(earlier.matcherCall) !== fn || !earlier.expectCall.arguments[0]) return false;
      return repeats(readBehind(earlier.expectCall.arguments[0], sf, variableBindings(sf, start, fn)), actualRead);
    });
  }
  if (!vacuous) return null;
  return {
    rule: 'unstimulated-reread',
    severity: 'flag',
    file: info.relPath,
    line: assertion.line,
    message: 'the value was already checked by an identical read and nothing but reading happens between the two, so this check cannot see a change; perform the step\'s action between them',
    code: assertion.code,
  };
}

// Anything awaited between two reads that can change the application or let
// time pass: every call but a plain assertion, another read and the body of an
// answer that is already there. `expect.poll` and `toPass` wait.
function stimulusBetween(fn: ts.Node | null, sf: ts.SourceFile, start: number, end: number): boolean {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found || n.getEnd() <= start || n.getStart(sf) >= end) return;
    if (n.getStart(sf) >= start) {
      if (ts.isAwaitExpression(n)) {
        const operand = unwrapped(n.expression);
        found = !rootExpectFromExpression(operand) && !awaitedHttpRead(n) && !isBodyRead(operand);
      } else if (ts.isCallExpression(n)) {
        const check = rootExpectFromExpression(n);
        found = check !== null && (check.poll || check.matcher === 'toPass');
      }
      if (found) return;
    }
    ts.forEachChild(n, visit);
  };
  visit(fn ?? sf);
  return found;
}

/** `response.json()`, `response.text()` or `response.body()`. */
function isBodyRead(node: ts.Expression): boolean {
  return ts.isCallExpression(node) && node.arguments.length === 0 && ['json', 'text', 'body'].includes(memberOf(node.expression)?.key ?? '');
}

// Two reads with the same text ask for different things when a name in them got
// another value after the first: `id = 'ord-2'`, `page++`, or a new `const id`
// in another block.
function readTargetChanges(read: ts.Node, fn: ts.Node | null, sf: ts.SourceFile, start: number): boolean {
  const names = new Set<string>();
  containsNode(read, (n) => {
    if (ts.isIdentifier(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) names.add(n.text);
    return false;
  });
  const holdsName = (node: ts.Node): boolean => containsNode(node, (n) => ts.isIdentifier(n) && names.has(n.text));
  const changes = (target: ts.Expression): boolean => {
    const node = unwrapped(target);
    // `seen[id] = ...` changes `seen`, not `id`; `[id, other] = ...` changes both.
    return holdsName(ts.isArrayLiteralExpression(node) || ts.isObjectLiteralExpression(node) ? node : chainRoot(node));
  };
  return containsNode(fn ?? sf, (n) => {
    if (n.getStart(sf) < start || n.getEnd() > read.getEnd()) return false;
    if (ts.isBinaryExpression(n)) {
      const operator = n.operatorToken.kind;
      return operator >= ts.SyntaxKind.FirstAssignment && operator <= ts.SyntaxKind.LastAssignment && changes(n.left);
    }
    if (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) {
      return (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken) && changes(n.operand);
    }
    return ts.isVariableDeclaration(n) && holdsName(n.name);
  });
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

function findingForAssertion(assertion: AstAssertion, info: SourceInfo, loadedHelpers: Set<string>, added: ReadonlySet<string> | null): AstFinding[] {
  const out: AstFinding[] = [];
  const ids = assertion.itemIds;
  addFinding(out, unknownMatcherFinding(assertion, info, added), ids);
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
  addFinding(out, unstimulatedRereadFinding(assertion, info), ids);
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
  const added = addedMatchers(allSources.map(({ sourceFile }) => sourceFile));
  const findings: AstFinding[] = [];
  const byItemId = new Map<string, MappedAssertion[]>();
  const itemAssertionRefs = new Map<string, AssertionRef[]>();
  const addRef = (id: string, ref: AssertionRef) => itemAssertionRefs.set(id, [...(itemAssertionRefs.get(id) ?? []), ref]);
  const addMap = (id: string, value: MappedAssertion) => byItemId.set(id, [...(byItemId.get(id) ?? []), value]);

  for (const source of allSources) {
    findings.push(...modifierFindings(source), ...networkRewriteFindings(source), ...unknownLocatorMethodFindings(source));
    for (const assertion of source.assertions) {
      const sourceIds = assertion.itemIds.filter((id) => !caseId || id.startsWith(`${caseId}.`));
      const belongsToOtherCase =
        source !== spec && Boolean(caseId) && assertion.itemIds.length > 0 && sourceIds.length === 0;
      if (!belongsToOtherCase) {
        findings.push(...findingForAssertion(assertion, source, loadedHelpers, added));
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
    spec,
    sources: allSources,
    helpers: allHelpers,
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
