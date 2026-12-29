// What an author may call: the exported names of the support module with their
// types, without a body (docs/adr/stage5-packet-decomposition.md, step 5.2).
//
// The author of a packet does not open the support module. It gets this list in
// its prompt, so the list is part of what decides the packet.
import ts from 'typescript';
import { byteLength, sha256 } from './shared.ts';

/** Longest list in a prompt, in UTF-8 bytes. A longer one loses its comments first, then its last names. */
export const MAX_HELPER_SIGNATURE_BYTES = 4_500;
const MAX_COMMENT_CHARS = 160;

export type HelperSignatures = { text: string; sha256: string; truncated: boolean };

/** The first sentence or line of the comment that stands right before a statement. */
function leadingComment(source: string, node: ts.Node): string {
  const range = ts.getLeadingCommentRanges(source, node.getFullStart())?.at(-1);
  if (!range || /\n\s*\n/.test(source.slice(range.end, node.getStart()))) return '';
  // A run of `//` lines is several comments; all that touch the statement belong to it.
  const ranges = ts.getLeadingCommentRanges(source, node.getFullStart())!;
  let first = ranges.length - 1;
  while (first > 0 && !/\n\s*\n/.test(source.slice(ranges[first - 1].end, ranges[first].pos))) first -= 1;
  const text = source.slice(ranges[first].pos, range.end)
    .replace(/^\s*(?:\/\/+|\/\*+|\*+\/?)|\*+\/\s*$/gm, ' ').replace(/\s+/g, ' ').trim();
  return text.length > MAX_COMMENT_CHARS ? `${text.slice(0, MAX_COMMENT_CHARS - 3).replace(/[\uD800-\uDBFF]$/, '')}...` : text;
}

const isExported = (node: ts.Node): boolean =>
  ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);

/** The functions a module exports by name, as declarations or as constants. A name with several signatures has several. */
export function exportedFunctions(sf: ts.SourceFile): Map<string, ts.SignatureDeclaration[]> {
  const out = new Map<string, ts.SignatureDeclaration[]>();
  const add = (name: string, node: ts.SignatureDeclaration): void => void out.set(name, [...(out.get(name) ?? []), node]);
  for (const statement of sf.statements) {
    if (!isExported(statement)) continue;
    if (ts.isFunctionDeclaration(statement) && statement.name) add(statement.name.text, statement);
    else if (ts.isVariableStatement(statement)) for (const { name, initializer } of statement.declarationList.declarations) {
      if (ts.isIdentifier(name) && initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))) add(name.text, initializer);
    }
  }
  return out;
}

/**
 * Whether a parameter takes the key of a declared actor: it is typed `ActorKey`, or as a
 * union of declared keys. One that takes a user name or an e-mail address as a text does
 * not, whatever it is called.
 */
export function takesActorKey({ type, dotDotDotToken: rest }: ts.ParameterDeclaration, actors: readonly string[]): boolean {
  if (type === undefined || rest !== undefined) return false;
  if (ts.isTypeReferenceNode(type)) return ts.isIdentifier(type.typeName) && type.typeName.text === 'ActorKey' && type.typeArguments === undefined;
  return ts.isUnionTypeNode(type) && type.types.every((part) => ts.isLiteralTypeNode(part) && ts.isStringLiteral(part.literal) && actors.includes(part.literal.text));
}

/** By exported function, the places of its parameters that take the key of an actor. */
export function actorParameters(source: string, actors: readonly string[]): Map<string, number[]> {
  const sf = ts.createSourceFile('support.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const placesOf = (fn: ts.SignatureDeclaration): number[] => fn.parameters.flatMap((parameter, i) => (takesActorKey(parameter, actors) ? [i] : []));
  return new Map([...exportedFunctions(sf)].map(([name, all]) => [name, all.map(placesOf).reduce((left, right) => left.filter((at) => right.includes(at)))]));
}

/**
 * Reads the exports of a support module. Functions, constants, types and
 * interfaces are listed as they are declared; a value is never shown, only that
 * the name exists and its type when the source states one.
 */
export function helperSignatures(source: string, maxBytes = MAX_HELPER_SIGNATURE_BYTES): HelperSignatures {
  const sf = ts.createSourceFile('support.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const flat = (text: string): string => text.replace(/\s+/g, ' ').trim();
  /** A parameter as a caller sees it: a default makes it optional, and what the default is stays out. */
  const parameter = (node: ts.ParameterDeclaration): string => {
    const names = (name: ts.BindingName): string => {
      if (ts.isIdentifier(name)) return name.text;
      const inner = name.elements.map((element) => (ts.isOmittedExpression(element) ? ''
        : `${element.dotDotDotToken ? '...' : ''}${element.propertyName ? flat(element.propertyName.getText(sf)) : names(element.name)}`)).join(', ');
      return ts.isObjectBindingPattern(name) ? `{ ${inner} }` : `[${inner}]`;
    };
    return `${node.dotDotDotToken ? '...' : ''}${names(node.name)}${node.questionToken || node.initializer ? '?' : ''}${node.type ? `: ${flat(node.type.getText(sf))}` : ''}`;
  };
  const signature = (name: string, node: ts.SignatureDeclaration): string => {
    const async = ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword);
    const generics = node.typeParameters?.length ? `<${node.typeParameters.map((p) => flat(p.getText(sf))).join(', ')}>` : '';
    return `${async ? 'async ' : ''}function ${name}${generics}(${node.parameters.map(parameter).join(', ')})${node.type ? `: ${flat(node.type.getText(sf))}` : ''}`;
  };
  const listed: Array<{ line: string; comment: string }> = [];
  for (const statement of sf.statements) {
    if (ts.isExportDeclaration(statement)) {
      listed.push({ line: flat(statement.getText(sf)), comment: '' });
      continue;
    }
    if (!isExported(statement)) continue;
    const comment = leadingComment(source, statement);
    if (ts.isFunctionDeclaration(statement)) listed.push({ line: signature(statement.name?.text ?? 'default', statement), comment });
    else if (ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement)) listed.push({ line: flat(statement.getText(sf)).replace(/^export /, ''), comment });
    else if (ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) listed.push({ line: `${ts.isEnumDeclaration(statement) ? 'enum' : 'class'} ${statement.name?.text ?? 'default'}`, comment });
    else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        const name = declaration.name.getText(sf);
        const value = declaration.initializer;
        listed.push({
          line: value && (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) ? signature(name, value) : `const ${name}${declaration.type ? `: ${flat(declaration.type.getText(sf))}` : ''}`,
          comment,
        });
      }
    }
  }
  const render = (entries: typeof listed, comments: boolean): string =>
    entries.map(({ line, comment }) => (comments && comment ? `// ${comment}\n${line}` : line)).join('\n');
  let text = render(listed, true);
  let truncated = false;
  if (byteLength(text) > maxBytes) text = render(listed, false);
  const kept = [...listed];
  while (byteLength(text) > maxBytes && kept.length > 0) {
    kept.pop();
    truncated = true;
    text = [render(kept, false), `// ${listed.length - kept.length} more export(s) are not listed`].filter(Boolean).join('\n');
  }
  return { text, sha256: sha256(text), truncated };
}
