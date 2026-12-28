// The one draft error that code repairs without asking a model: the draft calls a
// helper of the support module and forgot to import it
// (docs/adr/stage5-packet-decomposition.md, step 5.4b).
//
// It changes the import and nothing else. The guard of the draft fix and a whole new
// check still judge the result like that of a model.
import ts from 'typescript';
import { parse, walk } from '../audit-rework.ts';
import { isReference, specFacts } from './spec-compare.ts';
import { scrubbed } from './shared.ts';

/** How a spec names the support module that lies next to it. */
const SUPPORT_RE = /^\.\/support(?:\.ts)?$/;
const SUPPORT_MODULE = './support.ts';

/** The values a module exports under a name that its text shows. What stands behind `export *` is not among them. */
export function exportedValues(source: string): Set<string> {
  const sf = parse(source);
  const names = new Set<string>();
  const bind = (name: ts.BindingName): void => {
    if (ts.isIdentifier(name)) names.add(name.text);
    else for (const element of name.elements) if (!ts.isOmittedExpression(element)) bind(element.name);
  };
  for (const statement of sf.statements) {
    if (ts.isExportDeclaration(statement)) {
      if (statement.isTypeOnly || !statement.exportClause || !ts.isNamedExports(statement.exportClause)) continue;
      for (const entry of statement.exportClause.elements) if (!entry.isTypeOnly) names.add(entry.name.text);
      continue;
    }
    const modifiers = ts.canHaveModifiers(statement) ? (ts.getModifiers(statement) ?? []).map((modifier) => modifier.kind) : [];
    if (!modifiers.includes(ts.SyntaxKind.ExportKeyword) || modifiers.includes(ts.SyntaxKind.DefaultKeyword) || modifiers.includes(ts.SyntaxKind.DeclareKeyword)) continue;
    if (ts.isVariableStatement(statement)) for (const { name } of statement.declarationList.declarations) bind(name);
    else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) && statement.name) names.add(statement.name.text);
  }
  names.delete('default');
  return names;
}

/** The names that Node says are not defined, from the first line of each error. */
const undefinedNames = (errors: readonly string[]): string[] =>
  errors.flatMap((error) => /^(?:Error: )?ReferenceError: ([A-Za-z_$][\w$]*) is not defined\s*$/.exec(scrubbed(error).trim().split('\n', 1)[0])?.[1] ?? []);

/**
 * The spec with the import it forgot, or null when that is not what is wrong: the name
 * is no value of the support module, or the spec has a meaning for it already.
 */
export function withSupportImport(source: string, errors: readonly string[], support: string | null): { name: string; source: string } | null {
  const [name] = undefinedNames(errors);
  if (name === undefined || support === null || !exportedValues(support).has(name)) return null;
  const sf = parse(source);
  if (specFacts(sf).feeds.has(name)) return null;
  let isUsed = false;
  let isImported = false;
  walk(sf, (node) => {
    if (!ts.isIdentifier(node) || node.text !== name) return;
    if (ts.isImportSpecifier(node.parent) || ts.isImportClause(node.parent) || ts.isNamespaceImport(node.parent)) isImported ||= node.parent.name === node;
    else isUsed ||= isReference(node);
  });
  if (!isUsed || isImported) return null;

  const imports = sf.statements.filter(ts.isImportDeclaration);
  for (const { importClause, moduleSpecifier } of imports) {
    const list = importClause?.namedBindings;
    if (!ts.isStringLiteral(moduleSpecifier) || !SUPPORT_RE.test(moduleSpecifier.text) || importClause!.isTypeOnly || !list || !ts.isNamedImports(list)) continue;
    const last = list.elements.at(-1);
    const at = last ? last.getEnd() : list.getStart(sf) + 1;
    return { name, source: `${source.slice(0, at)}${last ? `, ${name}` : ` ${name} `}${source.slice(at)}` };
  }
  const line = `import { ${name} } from '${SUPPORT_MODULE}';`;
  const after = imports.at(-1);
  // Without any import the line goes in front of the first statement, below the header of the spec.
  const at = after ? after.getEnd() : sf.statements[0]?.getStart(sf) ?? source.length;
  return { name, source: after ? `${source.slice(0, at)}\n${line}${source.slice(at)}` : `${source.slice(0, at)}${line}\n${source.slice(at)}` };
}
