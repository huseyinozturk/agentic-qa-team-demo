// Specs that try several places of one answer and take what they find (real).
//
// `body.data ?? body.items ?? body.results` passes whatever envelope the
// application sends, so it never finds a wrong one. An author writes it when
// nothing says where the list stands. In Stage 5 packets the author of a case with
// a documented endpoint was shown that document (stage5/contract-slice.ts), so
// there a guess is refused. Without a document nothing names the right place, and
// nobody asks this check. `area` mode never does.
//
// It reads the syntax tree only. A form it does not know passes: this is a lint
// against a habit, and the runs still decide whether the spec works.
import ts from 'typescript';
import { bareExpression, findInnermostBinding, isLabel, lineOf, literalText, parse } from './spec-policy.ts';

export const ENVELOPE_RULE = 'envelope-guess';

export type EnvelopeFinding = { line: number; rule: typeof ENVELOPE_RULE; message: string };

/** So many places of one answer are a guess. Two can be a documented choice, such as a page or its only element. */
const MIN_GUESSED_PLACES = 3;
const MAX_ALIAS_STEPS = 8;
/** What picks the first element that fits. */
const SEARCH_METHODS: ReadonlySet<string> = new Set(['find', 'findLast', 'filter', 'reduce']);

/** One place of an answer: `body.data.items` has the root `body` and the path `data.items`. `spoken` is how the spec itself calls its start, `text` how it writes all of it. */
type Place = { root: string; path: string; spoken: string; text: string };

const isOperator = (node: ts.Node, ...kinds: ts.SyntaxKind[]): node is ts.BinaryExpression => ts.isBinaryExpression(node) && kinds.includes(node.operatorToken.kind);
const isFallback = (node: ts.Node): node is ts.BinaryExpression => isOperator(node, ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken);
const isFallbackAssignment = (node: ts.Node): node is ts.BinaryExpression => isOperator(node, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken);
const isConst = (declaration: ts.VariableDeclaration): boolean => ts.isVariableDeclarationList(declaration.parent) && (declaration.parent.flags & ts.NodeFlags.Const) !== 0;

/** The property a destructuring takes a name from, and the expression it takes apart: `const { items } = body`. */
function destructuredFrom(ident: ts.Identifier): { from: ts.Expression; key: string } | null {
  for (let scope: ts.Node | undefined = ident.parent; scope; scope = scope.parent) {
    if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;
    for (const statement of scope.statements) {
      if (!ts.isVariableStatement(statement) || statement.pos > ident.pos) continue;
      for (const { name, initializer } of statement.declarationList.declarations) {
        if (!ts.isObjectBindingPattern(name) || !initializer) continue;
        const element = name.elements.find((entry) => ts.isIdentifier(entry.name) && entry.name.text === ident.text && !entry.dotDotDotToken);
        if (element) return { from: initializer, key: element.propertyName && ts.isIdentifier(element.propertyName) ? element.propertyName.text : ident.text };
      }
    }
  }
  return null;
}

/** The place an expression reads, through constants and destructuring; null for a call, a literal, or data the spec made itself. */
function placeOf(expr: ts.Expression, steps = 0): Place | null {
  let node = bareExpression(expr);
  const path: string[] = [];
  for (;;) {
    if (ts.isPropertyAccessExpression(node)) path.unshift(node.name.text);
    else if (ts.isElementAccessExpression(node) && literalText(bareExpression(node.argumentExpression)) !== null) path.unshift(literalText(bareExpression(node.argumentExpression))!);
    else break;
    node = bareExpression(node.expression);
  }
  const text = expr.getText().replace(/\s+/g, ' ').slice(0, 60);
  const at = (root: string, ...keys: string[]): Place => ({ root, path: [...keys, ...path].filter(Boolean).join('.'), spoken: ts.isIdentifier(node) ? node.text : root, text });
  if (path.length > 0 && (ts.isAwaitExpression(node) || ts.isCallExpression(node))) return at(node.getText());
  if (!ts.isIdentifier(node) || node.text === 'undefined' || node.text === 'process') return null;
  if (steps >= MAX_ALIAS_STEPS) return at(node.text);
  const taken = destructuredFrom(node);
  const binding = taken === null ? findInnermostBinding(node) : null;
  const source = taken?.from ?? (binding?.initializer && isConst(binding) ? binding.initializer : null);
  if (source === null) return at(node.text);
  const from = bareExpression(source);
  // Data the spec wrote down itself holds no guess about the application.
  if (ts.isObjectLiteralExpression(from) || ts.isArrayLiteralExpression(from) || ts.isLiteralExpression(from) || ts.isNewExpression(from)) return null;
  const inner = ts.isPropertyAccessExpression(from) || ts.isElementAccessExpression(from) || ts.isIdentifier(from) ? placeOf(from, steps + 1) : null;
  if (inner !== null) return at(inner.root, inner.path, taken?.key ?? '');
  return taken === null ? at(node.text) : at(from.getText(), taken.key);
}

const mentions = (node: ts.Node, name: string): boolean => (ts.isIdentifier(node) && node.text === name) || (ts.forEachChild(node, (child) => mentions(child, name) || undefined) ?? false);
/** Whether a condition looks at the answer a place belongs to. */
const asksAbout = (condition: ts.Node, { root, spoken }: Place): boolean => mentions(condition, spoken) || (/^[\w$]+$/.test(root) ? mentions(condition, root) : condition.getText().includes(root));

/** The places an expression chooses from: `a.x ?? a.y`, `Array.isArray(a) ? a : a.items`. */
function choicesOf(expr: ts.Expression): Place[] {
  const node = bareExpression(expr);
  if (isFallback(node)) return [...choicesOf(node.left), ...choicesOf(node.right)];
  if (isOperator(node, ts.SyntaxKind.AmpersandAmpersandToken)) return choicesOf(node.right);
  // A choice by something else, such as the kind of a case, is no guess about the answer.
  if (ts.isConditionalExpression(node)) return [...choicesOf(node.whenTrue), ...choicesOf(node.whenFalse)].filter((place) => asksAbout(node.condition, place));
  const place = placeOf(node);
  return place === null ? [] : [place];
}

/** The places of one answer, in the words of the spec, when there are too many of them. */
function tooMany(places: readonly Place[]): string[] | null {
  const byRoot = new Map<string, Map<string, string>>();
  for (const { root, path, text } of places) {
    const paths = byRoot.get(root) ?? new Map<string, string>();
    byRoot.set(root, paths);
    if (!paths.has(path)) paths.set(path, text);
  }
  for (const paths of byRoot.values()) if (paths.size >= MIN_GUESSED_PLACES) return [...paths.values()];
  return null;
}

/** Text for a reader. Nothing there decides which place the spec reads. */
function isReported(node: ts.Node): boolean {
  for (let current: ts.Node | undefined = node; current && !ts.isFunctionLike(current); current = current.parent) if (ts.isThrowStatement(current) || isLabel(current)) return true;
  return false;
}

function isInExpect(node: ts.Node): boolean {
  for (let call: ts.Node | undefined = node.parent; call; call = call.parent) if (ts.isCallExpression(call) && ts.isIdentifier(call.expression) && call.expression.text === 'expect') return true;
  return false;
}

/** Whether a node inside a body, and not inside a function of its own there, fits. */
function holds(body: ts.Node, fits: (node: ts.Node) => boolean): boolean {
  const visit = (node: ts.Node): boolean => fits(node) || (!(ts.isFunctionLike(node) && node !== body) && (ts.forEachChild(node, (child) => visit(child) || undefined) ?? false));
  return visit(body);
}

/** Whether a loop or callback stops at the first element that fits, or keeps the best one so far. */
const picksOne = (body: ts.Node): boolean => holds(body, (node) => ts.isReturnStatement(node) || ts.isBreakStatement(node) || isFallback(node) || isFallbackAssignment(node));

/** Whether `name` asks an answer for a property, and not only in a check: `answer[key]`, `key in answer`. */
const probesWith = (body: ts.Node, name: string): boolean => holds(body, (node) => {
  const isName = (expr: ts.Expression): boolean => {
    const bare = bareExpression(expr);
    return ts.isIdentifier(bare) && bare.text === name;
  };
  const probe = (ts.isElementAccessExpression(node) && isName(node.argumentExpression))
    || (isOperator(node, ts.SyntaxKind.InKeyword) && isName(node.left))
    || (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ['hasOwn', 'hasOwnProperty'].includes(node.expression.name.text) && node.arguments.some(isName));
  return probe && !isInExpect(node);
});

/** An expression with the parentheses and type assertions around it. */
function withWrappers(expr: ts.Expression): ts.Expression {
  let outer = expr;
  while (outer.parent && ts.isExpression(outer.parent) && bareExpression(outer.parent) === bareExpression(expr)) outer = outer.parent;
  return outer;
}

/** The method called on an expression: `list.find(...)`. */
function calledOn(expr: ts.Expression): { method: string; call: ts.CallExpression } | null {
  const { parent } = withWrappers(expr);
  return ts.isPropertyAccessExpression(parent) && ts.isCallExpression(parent.parent) && parent.parent.expression === parent ? { method: parent.name.text, call: parent.parent } : null;
}

/**
 * Whether a list is gone through to pick one of its elements: a `for...of` that
 * stops, or `.find(...)`. Of a list of names each one has to ask an answer for a
 * property; a list of roles or addresses does not.
 */
function isSearched(list: ts.Expression, sourceFile: ts.SourceFile, names: boolean): boolean {
  const fits = (body: ts.Node, name: ts.BindingName | undefined): boolean => !names || (name !== undefined && ts.isIdentifier(name) && probesWith(body, name.text));
  const isUsed = (expr: ts.Expression): boolean => {
    const outer = withWrappers(expr);
    const loop = outer.parent;
    if (ts.isForOfStatement(loop) && loop.expression === outer) {
      return picksOne(loop.statement) && fits(loop.statement, ts.isVariableDeclarationList(loop.initializer) ? loop.initializer.declarations[0]?.name : undefined);
    }
    const used = calledOn(expr);
    if (used === null) return false;
    const [first] = used.call.arguments;
    const callback = first && (ts.isArrowFunction(first) || ts.isFunctionExpression(first)) ? first : null;
    // It goes through all of them, unless it falls back, and gets the element second.
    if (used.method === 'reduce') return callback !== null && picksOne(callback.body) && fits(callback.body, callback.parameters[1]?.name);
    // `names.map((name) => answer[name]).find(Array.isArray)`
    if (used.method === 'map') return callback !== null && fits(callback.body, callback.parameters[0]?.name) && SEARCH_METHODS.has(calledOn(used.call)?.method ?? '');
    return SEARCH_METHODS.has(used.method) && (!names || (callback !== null && fits(callback.body, callback.parameters[0]?.name)));
  };
  if (isUsed(list)) return true;
  const holder = withWrappers(list).parent;
  if (!ts.isVariableDeclaration(holder) || !ts.isIdentifier(holder.name)) return false;
  const { text } = holder.name;
  const visit = (node: ts.Node): boolean =>
    (ts.isIdentifier(node) && node.text === text && node !== holder.name && findInnermostBinding(node) === holder && isUsed(node)) || (ts.forEachChild(node, (child) => visit(child) || undefined) ?? false);
  return visit(sourceFile);
}

/**
 * Where a spec tries three or more places of one answer: a chain of `??` or `||`,
 * the same with `if` or `? :`, or a loop over names the answer might use. Ask this
 * only about a spec whose author was shown the document of the answer.
 */
export function specEnvelopeGuessFindings(sourceText: string, fileName = 'spec.ts'): EnvelopeFinding[] {
  const sourceFile = parse(sourceText, fileName);
  const findings = new Map<number, EnvelopeFinding>();
  const report = (node: ts.Node, places: readonly string[] | null): void => {
    const line = lineOf(sourceFile, node);
    if (places === null || findings.has(line)) return;
    findings.set(line, {
      line,
      rule: ENVELOPE_RULE,
      message: `tries ${places.length} places of one answer (${places.slice(0, 6).join(', ').slice(0, 110)}). The API contract in your prompt documents this answer: read its one documented place, so that a wrong answer fails the test`,
    });
  };
  const functionAround = (node: ts.Node): ts.Node => {
    let current = node.parent;
    while (!ts.isFunctionLike(current) && !ts.isSourceFile(current)) current = current.parent;
    return current;
  };
  const conditionAbove = (node: ts.Node): ts.Expression | null => {
    for (let current = node.parent; current && !ts.isFunctionLike(current); current = current.parent) if (ts.isIfStatement(current)) return current.expression;
    return null;
  };
  /** Variables that get one place after another: `let list = a.x; if (!list) list = a.y;` */
  const given = new Map<ts.Node, Map<string, Place[]>>();
  const give = (node: ts.Node, name: string, value: ts.Expression): void => {
    const scope = functionAround(node);
    const names = given.get(scope) ?? new Map<string, Place[]>();
    given.set(scope, names);
    names.set(name, [...(names.get(name) ?? []), ...choicesOf(value)]);
    report(value, tooMany(names.get(name)!));
  };

  const visit = (node: ts.Node): void => {
    if ((isFallback(node) || ts.isConditionalExpression(node)) && !isReported(node)) {
      const outer = withWrappers(node);
      // Only the outermost choice counts, because it holds the others.
      const isPart = isFallback(outer.parent) || (ts.isConditionalExpression(outer.parent) && outer.parent.condition !== outer);
      if (!isPart) report(node, tooMany(choicesOf(node)));
    }
    if (ts.isArrayLiteralExpression(node) && node.elements.length >= MIN_GUESSED_PLACES && !isInExpect(node)) {
      const names = node.elements.map((element) => literalText(element));
      if (names.every((name): name is string => name !== null && /^[\w$.-]+$/.test(name))) {
        if (new Set(names).size >= MIN_GUESSED_PLACES && isSearched(node, sourceFile, true)) report(node, names);
      } else {
        const places = tooMany(node.elements.flatMap((element) => (ts.isSpreadElement(element) || ts.isOmittedExpression(element) ? [] : placeOf(element) ?? [])));
        if (places !== null && isSearched(node, sourceFile, false)) report(node, places);
      }
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && !isConst(node)) give(node, node.name.text, node.initializer);
    if (ts.isBinaryExpression(node) && ts.isIdentifier(node.left)) {
      const { left: { text }, right } = node;
      const condition = isOperator(node, ts.SyntaxKind.EqualsToken) ? conditionAbove(node) : null;
      if (isFallbackAssignment(node) || (condition !== null && (mentions(condition, text) || choicesOf(right).some((place) => asksAbout(condition, place))))) give(node, text, right);
    }
    if (ts.isFunctionLike(node) && 'body' in node && node.body && ts.isBlock(node.body)) {
      // `if (Array.isArray(a)) return a; if (a.items) return a.items; return a.data;`
      const places: Place[] = [];
      holds(node.body, (inner) => {
        if (ts.isReturnStatement(inner) && inner.expression) {
          const condition = conditionAbove(inner);
          places.push(...choicesOf(inner.expression).filter((place) => condition === null || asksAbout(condition, place)));
        }
        return false;
      });
      report(node, tooMany(places));
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return [...findings.values()].sort((a, b) => a.line - b.line);
}
