// Picks by position in a Playwright spec, for a target profile that forbids
// `nth` (real).
//
// A locator that takes "the first" or "the third" match passes while the page
// still has that many matches in that order, whatever they are. Refusing only
// the word `.nth(` leaves the same pick open under other spellings, so this
// module traces which expressions are locators, or lists of them from `.all()`,
// and refuses every spelling it can see in one file:
//   - `.nth()` on anything; `.first()` and `.last()` on a locator, also through
//     an alias, a condition, a computed member name or destructuring;
//   - an index, `.at()`, `.shift()`, `.pop()`, a slice or array destructuring on
//     the list `.all()` returns;
//   - `nth=`, `:nth-*()`, `:first-*`/`:last-*` and an XPath position inside a
//     selector string, also in a template or a concatenation.
// `.first()`, `[0]` and `.at()` are ordinary code on other values, so an
// expression that cannot be traced to a locator is left alone. A locator that
// arrives without a type from another file is therefore not recognized: like the
// rest of the spec lint this is a policy check, not a sandbox.
import ts from 'typescript';

/** What a value can be, as bits; a function that returns a kind has that kind shifted by `RETURNS`. */
const LOCATOR = 1;
const LOCATOR_LIST = 2;
const VALUE_BITS = LOCATOR | LOCATOR_LIST;
const RETURNS = 2;

/** Playwright calls that always return a Locator or a FrameLocator. */
const LOCATOR_FACTORY_RE = /^(?:getBy(?:Role|Label|Text|Placeholder|AltText|Title|TestId)|locator|frameLocator|contentFrame)$/;
/** Methods that return a locator when called on one; arrays and other objects may have methods of the same name. */
const LOCATOR_CHAIN_METHODS = new Set(['filter', 'and', 'or', 'first', 'last', 'nth', 'describe']);
const LOCATOR_LIST_METHODS = new Set(['all', 'elementHandles']);
/** Array methods that return a list with the same elements, and those that return one element. */
const LIST_TO_LIST_METHODS = new Set(['slice', 'filter', 'reverse', 'concat', 'sort', 'splice', 'toReversed', 'toSorted', 'toSpliced', 'with']);
const LIST_TO_ELEMENT_METHODS = new Set(['at', 'shift', 'pop', 'find', 'findLast']);
const LIST_POSITION_METHODS = new Set(['at', 'shift', 'pop', 'slice', 'splice', 'toSpliced']);
/** Array methods that hand each element to their callback. */
const LIST_CALLBACK_METHODS = new Set(['forEach', 'map', 'flatMap', 'filter', 'find', 'findIndex', 'findLast', 'findLastIndex', 'some', 'every']);
const POSITION_MEMBERS = new Set(['nth', 'first', 'last']);
/** Page and frame methods that take a selector string first (`dragAndDrop` takes two). */
const PAGE_SELECTOR_METHODS = new Set([
  'click', 'dblclick', 'fill', 'type', 'press', 'check', 'uncheck', 'setChecked', 'hover', 'focus', 'tap', 'selectOption', 'setInputFiles',
  'textContent', 'innerText', 'innerHTML', 'getAttribute', 'inputValue', 'isVisible', 'isHidden', 'isEnabled', 'isDisabled', 'isChecked',
  'isEditable', 'waitForSelector', 'dispatchEvent', 'dragAndDrop', '$', '$$', '$eval', '$$eval',
]);

/** Stands for a part of a string the check cannot know. */
const UNKNOWN = '${...}';
const MAX_TEXTS = 32;
/** `.nth(0)` spelled as a selector engine: `nth=0` or `css=tr >> nth=0`; an unknown part may end with `>>`. */
const NTH_ENGINE_RE = /(?:^|>>|\$\{\.\.\.\})\s*\*?nth\s*=/i;
const POSITIONAL_CSS_RE = /:(?:nth-|(?:first|last)-(?:child|of-type)\b)/i;
const XPATH_RE = /^\s*(?:xpath=|\(*\s*\.?\/\/)|>>\s*(?:xpath=|\(*\s*\.?\/\/)|xpath=/i;
const POSITIONAL_XPATH_RE = /\[\s*(?:\d+\s*\]|last\s*\(|position\s*\(|\$\{\.\.\.\}\s*\])/i;

const POLICY_TAIL = 'which the target profile forbids together with .nth()';
const ADVICE = 'use an exact accessible name, .filter() or a parent region';

export type PositionalPick = { node: ts.Node; message: string };

type Declaration = ts.VariableDeclaration | ts.BindingElement | ts.ParameterDeclaration | ts.FunctionDeclaration | ts.FunctionExpression | ts.Node;
type Member = ts.PropertyAccessExpression | ts.ElementAccessExpression;
type FunctionWithBody = ts.SignatureDeclaration & { body?: ts.Node };

const isMember = (node: ts.Node): node is Member => ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);
const isFunctionValue = (node: ts.Node): node is ts.ArrowFunction | ts.FunctionExpression => ts.isArrowFunction(node) || ts.isFunctionExpression(node);

/** Drop wrappers that do not change the value: parentheses, `await`, `!`, `as`, `satisfies` and `<T>`. */
function unwrap(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) || ts.isAwaitExpression(current) || ts.isNonNullExpression(current) ||
    ts.isAsExpression(current) || ts.isSatisfiesExpression(current) || ts.isTypeAssertionExpression(current)
  ) current = current.expression;
  return current;
}

/** The nearest parent that is not a parenthesis or another value-preserving wrapper. */
function outerParent(node: ts.Node): { parent: ts.Node | undefined; child: ts.Node } {
  let child = node;
  while (child.parent && ts.isExpression(child.parent) && unwrap(child.parent) !== child.parent && unwrap(child.parent) === unwrap(child as ts.Expression)) child = child.parent;
  return { parent: child.parent, child };
}

const isAssignment = (node: ts.Node): node is ts.BinaryExpression => ts.isBinaryExpression(node) && [
  ts.SyntaxKind.EqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken,
].includes(node.operatorToken.kind);

/** Which declaration each name refers to, by scope, and what is assigned to it later. */
function bindings(sourceFile: ts.SourceFile): { declarationsOf: (ident: ts.Identifier) => readonly Declaration[]; assignedTo: (declaration: Declaration) => readonly ts.Expression[] } {
  const scopes = new Map<ts.Node, Map<string, Declaration[]>>();
  const isBlockScope = (node: ts.Node): boolean =>
    ts.isBlock(node) || ts.isSourceFile(node) || ts.isCaseBlock(node) || ts.isModuleBlock(node) || ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node);
  const nearest = (node: ts.Node, accept: (candidate: ts.Node) => boolean): ts.Node => {
    let current = node.parent;
    while (current.parent && !accept(current)) current = current.parent;
    return current;
  };
  const declare = (scope: ts.Node, name: string, declaration: Declaration): void => {
    const names = scopes.get(scope) ?? new Map<string, Declaration[]>();
    scopes.set(scope, names.set(name, [...(names.get(name) ?? []), declaration]));
  };
  const scopeOf = (node: ts.Node): ts.Node => {
    let owner = node;
    while (ts.isBindingElement(owner) || ts.isObjectBindingPattern(owner) || ts.isArrayBindingPattern(owner)) owner = owner.parent;
    if (ts.isParameter(owner)) return owner.parent;
    if (ts.isVariableDeclaration(owner)) {
      if (ts.isCatchClause(owner.parent)) return owner.parent;
      const isVar = (ts.getCombinedNodeFlags(owner) & ts.NodeFlags.BlockScoped) === 0;
      return nearest(owner, (candidate) => (isVar ? ts.isFunctionLike(candidate) || ts.isSourceFile(candidate) : isBlockScope(candidate)));
    }
    return nearest(owner, isBlockScope);
  };
  const collect = (node: ts.Node): void => {
    if ((ts.isVariableDeclaration(node) || ts.isBindingElement(node) || ts.isParameter(node)) && ts.isIdentifier(node.name)) declare(scopeOf(node), node.name.text, node);
    else if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name) declare(scopeOf(node), node.name.text, node);
    else if ((ts.isFunctionExpression(node) || ts.isClassExpression(node)) && node.name) declare(node, node.name.text, node);
    else if ((ts.isImportSpecifier(node) || ts.isImportClause(node) || ts.isNamespaceImport(node)) && node.name) declare(sourceFile, node.name.text, node);
    ts.forEachChild(node, collect);
  };
  collect(sourceFile);

  const declarationsOf = (ident: ts.Identifier): readonly Declaration[] => {
    for (let scope: ts.Node | undefined = ident.parent; scope; scope = scope.parent) {
      const found = scopes.get(scope)?.get(ident.text);
      if (found) return found;
    }
    return [];
  };
  const assigned = new Map<Declaration, ts.Expression[]>();
  const collectAssignments = (node: ts.Node): void => {
    if (isAssignment(node) && ts.isIdentifier(node.left)) {
      for (const declaration of declarationsOf(node.left)) assigned.set(declaration, [...(assigned.get(declaration) ?? []), node.right]);
    }
    ts.forEachChild(node, collectAssignments);
  };
  collectAssignments(sourceFile);
  return { declarationsOf, assignedTo: (declaration) => assigned.get(declaration) ?? [] };
}

/** Every pick by position in one spec or helper source. */
export function positionalPicks(sourceFile: ts.SourceFile): PositionalPick[] {
  const { declarationsOf, assignedTo } = bindings(sourceFile);

  // ---------------------------------------------------------------- strings

  /** The texts an expression can have; a part the check cannot know, or that depends on itself, is `UNKNOWN`. */
  const texts = new Map<ts.Node, string[]>();
  const textsOf = (expr: ts.Expression): string[] => {
    const node = unwrap(expr);
    const settled = texts.get(node);
    if (settled) return settled;
    texts.set(node, [UNKNOWN]);
    const value = valueTexts(node);
    texts.set(node, value);
    return value;
  };
  const valueTexts = (node: ts.Expression): string[] => {
    if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return [node.text];
    const cap = (values: string[]): string[] => {
      const unique = [...new Set(values)];
      return unique.length > MAX_TEXTS ? [...unique.slice(0, MAX_TEXTS), UNKNOWN] : unique;
    };
    const join = (left: string[], right: string[]): string[] => cap(left.flatMap((a) => right.map((b) => a + b)));
    if (ts.isTemplateExpression(node)) {
      return node.templateSpans.reduce((values, span) => join(join(values, textsOf(span.expression)), [span.literal.text]), [node.head.text]);
    }
    if (ts.isConditionalExpression(node)) return cap([...textsOf(node.whenTrue), ...textsOf(node.whenFalse)]);
    if (ts.isBinaryExpression(node)) {
      switch (node.operatorToken.kind) {
        case ts.SyntaxKind.PlusToken:
          return join(textsOf(node.left), textsOf(node.right));
        case ts.SyntaxKind.BarBarToken:
        case ts.SyntaxKind.QuestionQuestionToken:
          return cap([...textsOf(node.left), ...textsOf(node.right)]);
        case ts.SyntaxKind.AmpersandAmpersandToken:
        case ts.SyntaxKind.CommaToken:
          return textsOf(node.right);
        default:
          return [UNKNOWN];
      }
    }
    if (ts.isIdentifier(node)) {
      const declarations = declarationsOf(node);
      if (declarations.length === 0) return [UNKNOWN];
      return cap(declarations.flatMap((declaration) => {
        if (!ts.isVariableDeclaration(declaration)) return [UNKNOWN];
        const values = [...(declaration.initializer ? [declaration.initializer] : []), ...assignedTo(declaration)];
        return values.length === 0 ? [UNKNOWN] : values.flatMap(textsOf);
      }));
    }
    return [UNKNOWN];
  };

  /** The names `a.b` or `a[b]` can stand for. */
  const memberNames = (node: Member): string[] => (ts.isPropertyAccessExpression(node) ? [node.name.text] : textsOf(node.argumentExpression));
  const propertyName = (name: ts.Node | undefined): string | null => {
    if (!name) return null;
    if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) return name.text;
    if (!ts.isComputedPropertyName(name)) return null;
    const values = textsOf(name.expression);
    return values.length === 1 && !values[0].includes(UNKNOWN) ? values[0] : null;
  };

  // ---------------------------------------------------------------- kinds

  const typeKinds = (type: ts.TypeNode | undefined): number => {
    if (!type) return 0;
    if (ts.isParenthesizedTypeNode(type) || ts.isTypeOperatorNode(type)) return typeKinds(type.type);
    if (ts.isUnionTypeNode(type) || ts.isIntersectionTypeNode(type)) return type.types.reduce((kinds, part) => kinds | typeKinds(part), 0);
    if (ts.isArrayTypeNode(type)) return (typeKinds(type.elementType) & LOCATOR) !== 0 ? LOCATOR_LIST : 0;
    if (ts.isFunctionTypeNode(type)) return (typeKinds(type.type) & VALUE_BITS) << RETURNS;
    if (!ts.isTypeReferenceNode(type)) return 0;
    const name = ts.isIdentifier(type.typeName) ? type.typeName.text : type.typeName.right.text;
    if (name === 'Locator' || name === 'FrameLocator') return LOCATOR;
    if (name === 'Promise') return typeKinds(type.typeArguments?.[0]);
    if (name === 'Array' || name === 'ReadonlyArray') return (typeKinds(type.typeArguments?.[0]) & LOCATOR) !== 0 ? LOCATOR_LIST : 0;
    return 0;
  };

  // Kinds only grow, so repeated passes over the file end when nothing changes;
  // a name that depends on one declared later settles in the next pass.
  const known = new Map<ts.Node, number>();
  const properties = new Map<string, number>();
  let visited = new Set<ts.Node>();
  let changed = false;

  const learnProperty = (name: string | null, kinds: number): void => {
    if (name === null || kinds === 0) return;
    const before = properties.get(name) ?? 0;
    if ((before | kinds) === before) return;
    properties.set(name, before | kinds);
    changed = true;
  };

  const kindsOf = (expr: ts.Expression): number => {
    const node = unwrap(expr);
    const before = known.get(node) ?? 0;
    if (visited.has(node)) return before;
    visited.add(node);
    const kinds = before | valueKinds(node) | (known.get(node) ?? 0);
    if (kinds !== before) {
      known.set(node, kinds);
      changed = true;
    }
    return kinds;
  };

  const returnKinds = (fn: FunctionWithBody): number => {
    let kinds = typeKinds(fn.type);
    if (fn.body && !ts.isBlock(fn.body)) kinds |= kindsOf(fn.body as ts.Expression);
    else if (fn.body) {
      const visit = (node: ts.Node): void => {
        if (ts.isFunctionLike(node)) return; // a nested function returns for itself
        if (ts.isReturnStatement(node) && node.expression) kinds |= kindsOf(node.expression);
        ts.forEachChild(node, visit);
      };
      ts.forEachChild(fn.body, visit);
    }
    return kinds & VALUE_BITS;
  };

  /** What the member `name` of a value is. An object literal in reach answers for itself. */
  const memberKinds = (owner: ts.Expression | null, ownerKinds: number, name: string): number => {
    if (LOCATOR_FACTORY_RE.test(name)) return LOCATOR << RETURNS;
    if (name === '$$') return LOCATOR_LIST << RETURNS;
    let kinds = 0;
    if ((ownerKinds & LOCATOR) !== 0) {
      if (LOCATOR_CHAIN_METHODS.has(name)) kinds |= LOCATOR << RETURNS;
      if (LOCATOR_LIST_METHODS.has(name)) kinds |= LOCATOR_LIST << RETURNS;
    }
    if ((ownerKinds & LOCATOR_LIST) !== 0) {
      if (LIST_TO_LIST_METHODS.has(name)) kinds |= LOCATOR_LIST << RETURNS;
      if (LIST_TO_ELEMENT_METHODS.has(name)) kinds |= LOCATOR << RETURNS;
      if (/^\d+$/.test(name)) kinds |= LOCATOR;
    }
    if (ownerKinds !== 0) return kinds;
    if (owner && ts.isIdentifier(unwrap(owner))) {
      const [declaration, ...others] = declarationsOf(unwrap(owner) as ts.Identifier);
      if (declaration && others.length === 0 && ts.isVariableDeclaration(declaration) && declaration.initializer && assignedTo(declaration).length === 0) {
        const literal = unwrap(declaration.initializer);
        const property = ts.isObjectLiteralExpression(literal) ? literal.properties.find((entry) => propertyName(entry.name) === name) : undefined;
        if (property) return elementKinds(property);
      }
    }
    return properties.get(name) ?? 0;
  };

  /** What an object literal entry or a class member holds. */
  const elementKinds = (entry: ts.Node): number => {
    if (ts.isPropertyAssignment(entry)) return kindsOf(entry.initializer);
    if (ts.isShorthandPropertyAssignment(entry)) return kindsOf(entry.name);
    if (ts.isPropertyDeclaration(entry)) return typeKinds(entry.type) | (entry.initializer ? kindsOf(entry.initializer) : 0);
    if (ts.isPropertySignature(entry)) return typeKinds(entry.type);
    if (ts.isMethodDeclaration(entry)) return returnKinds(entry) << RETURNS;
    if (ts.isMethodSignature(entry)) return (typeKinds(entry.type) & VALUE_BITS) << RETURNS;
    return ts.isGetAccessorDeclaration(entry) ? returnKinds(entry) : 0;
  };

  /** The value a callback receives when it is passed to `.then()` or to an array method of a locator list. */
  const callbackParameterKinds = (param: ts.ParameterDeclaration): number => {
    const { parent: call, child } = outerParent(param.parent);
    if (!call || !ts.isCallExpression(call) || call.arguments[0] !== child || !isFunctionValue(param.parent)) return 0;
    const callee = unwrap(call.expression);
    if (!isMember(callee)) return 0;
    const receiver = kindsOf(callee.expression);
    const index = param.parent.parameters.indexOf(param);
    const list = (receiver & LOCATOR_LIST) !== 0;
    return memberNames(callee).reduce((kinds, name) => {
      if (name === 'then') return kinds | (index === 0 ? receiver & VALUE_BITS : 0);
      if (!list) return kinds;
      if (LIST_CALLBACK_METHODS.has(name)) return kinds | (index === 0 ? LOCATOR : index === 2 ? LOCATOR_LIST : 0);
      if (name === 'reduce' || name === 'reduceRight') return kinds | (index === 1 ? LOCATOR : index === 3 ? LOCATOR_LIST : 0);
      return name === 'sort' || name === 'toSorted' ? kinds | LOCATOR : kinds;
    }, 0);
  };

  /** The value a variable, a parameter or a destructuring pattern starts from. */
  const sourceKinds = (declaration: Declaration): number => {
    if (ts.isParameter(declaration)) {
      return typeKinds(declaration.type) | (declaration.initializer ? kindsOf(declaration.initializer) : 0) | callbackParameterKinds(declaration);
    }
    if (ts.isVariableDeclaration(declaration)) {
      const loop = declaration.parent.parent;
      if (loop && ts.isForOfStatement(loop) && loop.initializer === declaration.parent) return (kindsOf(loop.expression) & LOCATOR_LIST) !== 0 ? LOCATOR : 0;
      const initializer = declaration.initializer ? unwrap(declaration.initializer) : null;
      // A list written out element by element names each locator, whatever its type says.
      const type = initializer && ts.isArrayLiteralExpression(initializer) ? 0 : typeKinds(declaration.type);
      return type | (initializer ? kindsOf(initializer) : 0);
    }
    if (ts.isBindingElement(declaration)) {
      const pattern = declaration.parent;
      const kinds = declaration.initializer ? kindsOf(declaration.initializer) : 0;
      const from = sourceKinds(pattern.parent);
      if (ts.isArrayBindingPattern(pattern)) {
        return kinds | ((from & LOCATOR_LIST) === 0 ? 0 : declaration.dotDotDotToken ? LOCATOR_LIST : LOCATOR);
      }
      const name = propertyName(declaration.propertyName ?? declaration.name);
      const owner = ts.isVariableDeclaration(pattern.parent) ? pattern.parent.initializer ?? null : null;
      return kinds | (name === null || declaration.dotDotDotToken ? 0 : memberKinds(owner, from, name));
    }
    if (ts.isFunctionDeclaration(declaration) || ts.isFunctionExpression(declaration)) return returnKinds(declaration) << RETURNS;
    return 0;
  };

  const valueKinds = (node: ts.Expression): number => {
    if (ts.isIdentifier(node)) {
      return declarationsOf(node).reduce((kinds, declaration) => assignedTo(declaration).reduce((sum, value) => sum | kindsOf(value), kinds | sourceKinds(declaration)), 0);
    }
    if (isMember(node)) {
      const owner = kindsOf(node.expression);
      return memberNames(node).reduce((kinds, name) => {
        if (!name.includes(UNKNOWN)) return kinds | memberKinds(node.expression, owner, name);
        return (owner & LOCATOR_LIST) !== 0 ? kinds | LOCATOR : kinds;
      }, 0);
    }
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      if (isMember(callee)) {
        const [first] = node.arguments;
        const owner = unwrap(callee.expression);
        const names = memberNames(callee);
        const on = (name: string): boolean => names.length === 1 && names[0] === name;
        // `test.step('...', async () => value)` returns what its callback returns.
        if (on('then') || on('step')) return node.arguments.reduce((kinds, handler) => kinds | (kindsOf(handler) >> RETURNS), 0);
        if ((on('map') || on('flatMap')) && first && (kindsOf(callee.expression) & LOCATOR_LIST) !== 0) {
          return ((kindsOf(first) >> RETURNS) & VALUE_BITS) !== 0 ? LOCATOR_LIST : 0;
        }
        if (on('catch') || on('finally')) return kindsOf(callee.expression) | (first && on('catch') ? kindsOf(first) >> RETURNS : 0);
        if (on('bind')) return kindsOf(callee.expression) & ~VALUE_BITS;
        if (on('call') || on('apply')) return kindsOf(callee.expression) >> RETURNS;
        if (first && ts.isIdentifier(owner) && ((owner.text === 'Array' && on('from')) || (owner.text === 'Promise' && on('resolve')))) return kindsOf(first) & VALUE_BITS;
      }
      return kindsOf(callee) >> RETURNS;
    }
    if (ts.isConditionalExpression(node)) return kindsOf(node.whenTrue) | kindsOf(node.whenFalse);
    if (ts.isBinaryExpression(node)) {
      switch (node.operatorToken.kind) {
        case ts.SyntaxKind.BarBarToken:
        case ts.SyntaxKind.QuestionQuestionToken:
          return kindsOf(node.left) | kindsOf(node.right);
        case ts.SyntaxKind.AmpersandAmpersandToken:
        case ts.SyntaxKind.CommaToken:
          return kindsOf(node.right);
        default:
          return isAssignment(node) ? kindsOf(node.right) : 0;
      }
    }
    if (ts.isArrayLiteralExpression(node)) {
      return node.elements.some((element) => ts.isSpreadElement(element) && (kindsOf(element.expression) & LOCATOR_LIST) !== 0) ? LOCATOR_LIST : 0;
    }
    return isFunctionValue(node) ? returnKinds(node) << RETURNS : 0;
  };

  const settle = (node: ts.Node): void => {
    if (ts.isExpression(node)) kindsOf(node);
    if (ts.isObjectLiteralElementLike(node) || ts.isClassElement(node) || ts.isTypeElement(node)) learnProperty(propertyName(node.name), elementKinds(node));
    else if (ts.isParameter(node) && ts.isParameterPropertyDeclaration(node, node.parent)) learnProperty(propertyName(node.name), sourceKinds(node));
    else if (isAssignment(node) && isMember(node.left)) for (const name of memberNames(node.left)) learnProperty(name, kindsOf(node.right));
    ts.forEachChild(node, settle);
  };
  do {
    changed = false;
    visited = new Set();
    settle(sourceFile);
  } while (changed);

  const isLocator = (expr: ts.Expression): boolean => (kindsOf(expr) & LOCATOR) !== 0;
  const isList = (expr: ts.Expression): boolean => (kindsOf(expr) & LOCATOR_LIST) !== 0;

  // ---------------------------------------------------------------- findings

  const picks: PositionalPick[] = [];
  const add = (node: ts.Node, message: string): void => {
    picks.push({ node, message });
  };
  const pickMessage = (name: string): string =>
    name === 'nth' ? '.nth() is forbidden by the target profile' : `.${name}() picks an element by position, ${POLICY_TAIL}; ${ADVICE}`;
  const listMessage = (how: string): string => `${how} the list from .all() picks an element by position, ${POLICY_TAIL}; ${ADVICE}`;

  const checkMember = (node: Member): void => {
    const at = ts.isPropertyAccessExpression(node) ? node.name : node;
    const names = memberNames(node);
    const locator = isLocator(node.expression);
    const picked = names.find((name) => name === 'nth' || (locator && POSITION_MEMBERS.has(name)));
    if (picked !== undefined) add(at, pickMessage(picked));
    else if (locator && names.some((name) => name.includes(UNKNOWN))) {
      add(at, `a computed member of a locator can be .nth(), .first() or .last(), ${POLICY_TAIL}; call the method by its name`);
    }
    if (!isList(node.expression)) return;
    const { parent, child } = outerParent(node);
    const call = parent && ts.isCallExpression(parent) && parent.expression === child ? parent : null;
    if (names.some((name) => name.includes(UNKNOWN) || /^-?\d+$/.test(name))) add(at, listMessage('indexing'));
    else {
      const method = names.find((name) => LIST_POSITION_METHODS.has(name));
      // `.slice()` without arguments copies the whole list.
      if (method !== undefined && !(method === 'slice' && call?.arguments.length === 0)) add(at, listMessage(`.${method}() on`));
    }
  };

  /** `const { first } = locator` and `const [row] = await locator.all()`, also as an assignment or a parameter. */
  const checkPattern = (pattern: ts.Node, from: number): void => {
    if (ts.isArrayBindingPattern(pattern) || ts.isArrayLiteralExpression(pattern)) {
      if ((from & LOCATOR_LIST) === 0) return;
      const taken = [...pattern.elements].find((element) =>
        !ts.isOmittedExpression(element) && !ts.isSpreadElement(element) && !(ts.isBindingElement(element) && element.dotDotDotToken));
      // `[, ...rest]` drops an element by position as well.
      const skipped = [...pattern.elements].some((element) => ts.isOmittedExpression(element));
      if (taken || skipped) add(taken ?? pattern, listMessage('destructuring'));
      return;
    }
    const keys: Array<{ node: ts.Node; name: string | null }> = ts.isObjectBindingPattern(pattern)
      ? pattern.elements.filter((element) => !element.dotDotDotToken).map((element) => ({ node: element, name: propertyName(element.propertyName ?? element.name) }))
      : ts.isObjectLiteralExpression(pattern) ? pattern.properties.map((entry) => ({ node: entry, name: propertyName(entry.name) })) : [];
    for (const key of keys) {
      if (key.name === 'nth' || ((from & LOCATOR) !== 0 && (key.name === null || POSITION_MEMBERS.has(key.name)))) add(key.node, pickMessage(key.name ?? 'nth'));
    }
  };

  const checkSelector = (node: ts.Node, method: string, argument: ts.Expression | undefined): void => {
    if (!argument) return;
    const positional = textsOf(argument).find((text) =>
      NTH_ENGINE_RE.test(text) || POSITIONAL_CSS_RE.test(text) || (XPATH_RE.test(text) && POSITIONAL_XPATH_RE.test(text)));
    if (positional !== undefined) add(node, `${method}("${positional}") picks an element by position, ${POLICY_TAIL}`);
  };
  const checkCall = (node: ts.CallExpression): void => {
    const callee = unwrap(node.expression);
    const [first, second] = node.arguments;
    if (ts.isIdentifier(callee)) {
      // `const find = page.locator.bind(page); find('nth=0')`.
      if (((kindsOf(callee) >> RETURNS) & LOCATOR) !== 0) checkSelector(node, callee.text, first);
      return;
    }
    if (!isMember(callee)) return;
    const at = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
    const owner = unwrap(callee.expression);
    const ownerName = ts.isIdentifier(owner) ? owner.text : isMember(owner) ? memberNames(owner)[0] ?? '' : '';
    for (const name of memberNames(callee)) {
      if (name === 'locator' || name === 'frameLocator') checkSelector(at, name, first);
      else if (PAGE_SELECTOR_METHODS.has(name) && /(?:page|frame)$/i.test(ownerName)) {
        checkSelector(at, name, first);
        if (name === 'dragAndDrop') checkSelector(at, name, second);
      }
    }
  };

  const visit = (node: ts.Node): void => {
    if (isMember(node)) checkMember(node);
    else if (ts.isCallExpression(node)) checkCall(node);
    else if (ts.isObjectBindingPattern(node) || ts.isArrayBindingPattern(node)) checkPattern(node, sourceKinds(node.parent));
    else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) checkPattern(unwrap(node.left), kindsOf(node.right));
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return picks;
}
