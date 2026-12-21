// AST checks for project-mode (non-bench) Playwright specs and their helpers.
//
// Runner-only test-account credentials live in the runner jail's environment
// for the protected support module. An agent-written spec runs in the same
// Node process, so a spec that reads the environment could copy a credential
// into an assertion message that `spec_run` returns to the agent (scrubbing
// only catches literal values, not an encoded copy). These checks refuse
// every route to the environment that a lint can see: any `process` use other
// than `process.env.API_URL` / `process.env.WEB_URL`, the global object,
// `require`/`eval`/`Function`, constructor walks, and Node built-ins that
// expose the environment or spawn processes. They also close locator-policy
// bypasses that a plain regex misses (aliases, element access, page-level
// selector APIs, frameLocator and non-literal locator selectors).
//
// This is defense in depth, not a sandbox: deliberately obfuscated code can
// still evade a static check, so the runner jail, output scrubbing and the
// use of dedicated low-privilege test accounts remain the primary controls.
import ts from 'typescript';

export type SpecPolicyFinding = {
  line: number;
  rule: 'credential-env' | 'locator' | 'testid';
  message: string;
};

const ALLOWED_ENV_KEYS = new Set(['API_URL', 'WEB_URL']);
const FORBIDDEN_MODULES = new Set([
  'process',
  'child_process',
  'worker_threads',
  'fs',
  'fs/promises',
  'vm',
  'module',
  'inspector',
  'v8',
  'cluster',
]);
const FORBIDDEN_GLOBALS = new Set(['globalThis', 'global', 'require', 'eval', 'Function', 'process']);
const FORBIDDEN_PROPERTIES = new Set(['constructor', '__proto__', 'process', 'mainModule', 'require', 'getBuiltinModule']);
const PAGE_SELECTOR_METHODS = new Set([
  'click',
  'dblclick',
  'fill',
  'type',
  'press',
  'check',
  'uncheck',
  'setChecked',
  'hover',
  'focus',
  'tap',
  'selectOption',
  'setInputFiles',
  'textContent',
  'innerText',
  'innerHTML',
  'getAttribute',
  'inputValue',
  'isVisible',
  'isHidden',
  'isEnabled',
  'isDisabled',
  'isChecked',
  'isEditable',
  'waitForSelector',
  'dispatchEvent',
  'dragAndDrop',
]);
const HANDLE_SELECTOR_METHODS = new Set(['$', '$$', '$eval', '$$eval']);

function moduleName(spec: string): string {
  return spec.startsWith('node:') ? spec.slice('node:'.length) : spec;
}

function isInTypePosition(node: ts.Node): boolean {
  for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
    if (ts.isTypeNode(current)) return true;
    if (ts.isExpressionWithTypeArguments(current) && current.parent && ts.isHeritageClause(current.parent)) {
      return current.parent.token === ts.SyntaxKind.ImplementsKeyword;
    }
    if (ts.isStatement(current) || ts.isSourceFile(current)) return false;
  }
  return false;
}

/** True when the identifier names a declaration or a property, not a value reference. */
function isNonReferenceName(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true;
  if (ts.isQualifiedName(parent) && parent.right === node) return true;
  if (ts.isShorthandPropertyAssignment(parent)) return false;
  if (ts.isBindingElement(parent)) return parent.propertyName === node || parent.name === node;
  if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent)) {
    return true;
  }
  const named = parent as ts.Node & { name?: ts.Node };
  if (
    named.name === node &&
    (ts.isVariableDeclaration(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isFunctionExpression(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isClassExpression(parent) ||
      ts.isParameter(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent) ||
      ts.isEnumMember(parent) ||
      ts.isEnumDeclaration(parent) ||
      ts.isInterfaceDeclaration(parent) ||
      ts.isTypeAliasDeclaration(parent) ||
      ts.isLabeledStatement(parent))
  ) {
    return true;
  }
  if ((ts.isBreakStatement(parent) || ts.isContinueStatement(parent)) && parent.label === node) return true;
  return false;
}

/** `process.env.API_URL` or `process.env.WEB_URL`, reached from the `process` identifier. */
function isAllowedProcessRead(node: ts.Identifier): boolean {
  const envAccess = node.parent;
  if (!envAccess || !ts.isPropertyAccessExpression(envAccess) || envAccess.expression !== node) return false;
  if (envAccess.name.text !== 'env') return false;
  const keyAccess = envAccess.parent;
  if (!keyAccess || !ts.isPropertyAccessExpression(keyAccess) || keyAccess.expression !== envAccess) return false;
  return ALLOWED_ENV_KEYS.has(keyAccess.name.text);
}

function literalText(node: ts.Node | undefined): string | null {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

function isGetByCall(node: ts.Node): boolean {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    /^getBy[A-Z]/.test(node.expression.name.text)
  );
}

function isXpathSelector(selector: string): boolean {
  return /^\s*(?:xpath=|\/\/|\(\/\/|\.\/\/)/i.test(selector) || /xpath=/i.test(selector);
}

function parse(sourceText: string, fileName: string): ts.SourceFile {
  return ts.createSourceFile(fileName || 'spec.ts', sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function lineOf(sourceFile: ts.SourceFile, node: ts.Node): number {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

/**
 * Every route to the runner environment (or to code that can reach it) that a
 * static check can see in one spec or helper source.
 */
export function specCredentialAccessFindings(sourceText: string, fileName = 'spec.ts'): SpecPolicyFinding[] {
  const sourceFile = parse(sourceText, fileName);
  const findings: SpecPolicyFinding[] = [];
  const add = (node: ts.Node, message: string): void => {
    findings.push({ line: lineOf(sourceFile, node), rule: 'credential-env', message });
  };
  const checkModule = (node: ts.Node, specifier: ts.Node | undefined): void => {
    const text = literalText(specifier);
    if (text === null) {
      add(node, 'a module must be imported by a literal name');
      return;
    }
    if (FORBIDDEN_MODULES.has(moduleName(text))) {
      add(node, `spec code must not import the Node built-in "${text}" (it exposes the runner environment or processes)`);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier) checkModule(node, node.moduleSpecifier);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      checkModule(node, node.moduleReference.expression);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      checkModule(node, node.arguments[0]);
    } else if (ts.isIdentifier(node)) {
      const name = node.text;
      if (FORBIDDEN_GLOBALS.has(name) && !isNonReferenceName(node) && !isInTypePosition(node)) {
        if (name === 'process') {
          if (!isAllowedProcessRead(node)) {
            add(node, 'spec code may read only process.env.API_URL and process.env.WEB_URL; actor credentials come from the support module helpers');
          }
        } else {
          add(node, `spec code must not use ${name} (it can reach the runner environment)`);
        }
      }
    } else if (ts.isPropertyAccessExpression(node)) {
      if (FORBIDDEN_PROPERTIES.has(node.name.text)) {
        add(node.name, `spec code must not access .${node.name.text} (it can reach the runner environment)`);
      }
    } else if (ts.isElementAccessExpression(node)) {
      const key = literalText(node.argumentExpression);
      if (key !== null && (FORBIDDEN_PROPERTIES.has(key) || key === 'env')) {
        add(node, `spec code must not access ["${key}"] (it can reach the runner environment)`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return findings;
}

/**
 * Locator-policy bypasses that the line regexes cannot see: aliased or
 * element-accessed getByTestId/locator/nth, frameLocator selectors,
 * non-literal locator selectors and page-level selector APIs.
 */
export function specLocatorPolicyFindings(
  sourceText: string,
  opts: { forbid: ReadonlySet<string>; testidsRestricted: boolean },
  fileName = 'spec.ts',
): SpecPolicyFinding[] {
  const sourceFile = parse(sourceText, fileName);
  const findings: SpecPolicyFinding[] = [];
  const add = (node: ts.Node, rule: SpecPolicyFinding['rule'], message: string): void => {
    findings.push({ line: lineOf(sourceFile, node), rule, message });
  };
  const selectorPolicy = opts.forbid.has('css') || opts.forbid.has('xpath');
  const checkSelector = (node: ts.Node, method: string, selector: string): void => {
    const xpath = isXpathSelector(selector);
    if (xpath && opts.forbid.has('xpath')) add(node, 'locator', `XPath ${method}("${selector}") is forbidden by the target profile`);
    else if (!xpath && opts.forbid.has('css')) add(node, 'locator', `CSS ${method}("${selector}") is forbidden by the target profile`);
  };
  const isDirectCallee = (node: ts.Node): boolean =>
    Boolean(node.parent && ts.isCallExpression(node.parent) && node.parent.expression === node);
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const name = ts.isPropertyAccessExpression(node) ? node.name.text : literalText(node.argumentExpression);
      const elementAccess = ts.isElementAccessExpression(node);
      if (name !== null) {
        const direct = !elementAccess && isDirectCallee(node);
        if (name === 'getByTestId' && opts.testidsRestricted && !direct) {
          add(node, 'testid', 'getByTestId must be called directly with a literal id from the target profile allowlist');
        }
        if (name === 'nth' && opts.forbid.has('nth') && !direct) {
          add(node, 'locator', '.nth() is forbidden by the target profile');
        }
        if ((name === 'locator' || name === 'frameLocator') && selectorPolicy) {
          if (!direct) {
            add(node, 'locator', `${name}() must be called directly so the target profile selector policy can check it`);
          } else if (node.parent && ts.isCallExpression(node.parent)) {
            const arg = node.parent.arguments[0];
            const selector = literalText(arg);
            if (selector !== null) {
              // locator('literal') is already checked line by line; frameLocator is not.
              if (name === 'frameLocator') checkSelector(node.parent, name, selector);
            } else if (arg && !isGetByCall(arg)) {
              add(node.parent, 'locator', `${name}() needs a literal selector (or a getBy* locator) so the target profile policy can check it`);
            }
          }
        }
        if (selectorPolicy && HANDLE_SELECTOR_METHODS.has(name)) {
          add(node, 'locator', `${name}() is a raw selector API; use getByRole, getByLabel or getByText locators`);
        }
        if (
          selectorPolicy &&
          direct &&
          ts.isPropertyAccessExpression(node) &&
          PAGE_SELECTOR_METHODS.has(name) &&
          ts.isIdentifier(node.expression) &&
          /(?:page|frame)$/i.test(node.expression.text) &&
          node.parent &&
          ts.isCallExpression(node.parent) &&
          node.parent.arguments.length > 0 &&
          !ts.isObjectLiteralExpression(node.parent.arguments[0])
        ) {
          add(node.parent, 'locator', `${node.expression.text}.${name}(selector, ...) is a raw selector API; use getByRole, getByLabel or getByText locators`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return findings;
}
