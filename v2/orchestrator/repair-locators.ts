// How a repair changes the locators of a semantic-first spec (D3, real).
//
// Under a semantic-first profile the accessible role and name are the contract
// between the design and the app, so the repair checks must see every locator an
// edit removes or adds. This module reads them from the TypeScript syntax tree:
// a locator in a comment or a string is not one, and a call written over several
// lines or named through a constant still is. The `testid-only` checks in
// `repair.ts` keep their own text patterns unchanged.
import ts from 'typescript';
import type { RepairProposal } from '../schemas.ts';
import { policyAllowsTestId, repairLocatorRank, type LocatorMethod, type LocatorPolicy } from './locator-policy.ts';

/** A name, label, text or test id as the spec writes it. */
type SpecText =
  | { kind: 'text'; text: string }
  /** `literal` is the exact text the expression stands for; null when it can match anything else. */
  | { kind: 'pattern'; text: string; literal: string | null; ignoreCase: boolean }
  /** A value the checks cannot know, kept as source text. */
  | { kind: 'dynamic'; text: string };

type SpecLocator = {
  method: string;
  /** Role, label, text, test id or selector. */
  arg: SpecText | null;
  /** The `name` option of getByRole. */
  name?: SpecText;
  /** A CSS or XPath selector that only scopes a locator further along the same chain. */
  scope: boolean;
  /** First and last line of the call, 1-based. */
  lines: [number, number];
};

const GET_BY_METHODS = new Set(['getByTestId', 'getByRole', 'getByLabel', 'getByPlaceholder', 'getByText', 'getByAltText', 'getByTitle']);
/** Page actions that take a selector string instead of a locator. */
const PAGE_SELECTOR_ACTIONS = new Set([
  '$', '$$', '$eval', '$$eval', 'click', 'fill', 'check', 'uncheck', 'selectOption', 'hover', 'type', 'press', 'dblclick', 'tap', 'focus', 'waitForSelector',
]);
/** Locators whose argument is the visible text or name a user reads. */
const NAMED_BY_ARGUMENT = new Set(['getByLabel', 'getByPlaceholder', 'getByText', 'getByAltText', 'getByTitle']);
const MAX_RESOLVE_DEPTH = 8;

/**
 * The one text a regular expression stands for, or null when it can match any
 * other text: outer `^`/`$` and backslash-escaped punctuation are formatting;
 * alternation, wildcards, quantifiers, groups and classes are not.
 */
export function literalPatternText(source: string): string | null {
  let body = source.startsWith('^') ? source.slice(1) : source;
  if (/(?:^|[^\\])(?:\\\\)*\$$/.test(body)) body = body.slice(0, -1);
  let text = '';
  for (let i = 0; i < body.length; i++) {
    const char = body[i];
    if (char === '\\') {
      const next = body[++i];
      // A letter or digit after the backslash is a class, a back-reference or a code.
      if (next === undefined || /[\p{L}\p{N}]/u.test(next)) return null;
      text += next;
    } else if ('.*+?()[]{}|^$'.includes(char)) return null;
    else text += char;
  }
  return text;
}

function unwrap(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current) || ts.isTypeAssertionExpression(current)
  ) current = current.expression;
  return current;
}

/** Names declared exactly once in the file, as a `const` with a value. */
function singleConstants(sf: ts.SourceFile): Map<string, ts.Expression> {
  const seen = new Map<string, ts.Expression | null>();
  const visit = (node: ts.Node): void => {
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)) && ts.isIdentifier(node.name)) {
      const constant = ts.isVariableDeclaration(node) && node.initializer !== undefined && (ts.getCombinedNodeFlags(node) & ts.NodeFlags.Const) !== 0
        ? node.initializer
        : null;
      seen.set(node.name.text, seen.has(node.name.text) ? null : constant);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return new Map([...seen].filter((entry): entry is [string, ts.Expression] => entry[1] !== null));
}

function specLocators(source: string): SpecLocator[] {
  const sf = ts.createSourceFile('repair.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const constants = singleConstants(sf);

  const follow = (expr: ts.Expression, depth = 0): ts.Expression => {
    const value = unwrap(expr);
    const constant = ts.isIdentifier(value) && depth < MAX_RESOLVE_DEPTH ? constants.get(value.text) : undefined;
    return constant === undefined ? value : follow(constant, depth + 1);
  };
  const readString = (expr: ts.Expression, depth = 0): string | null => {
    const value = follow(expr);
    if (ts.isStringLiteralLike(value)) return value.text;
    if (depth < MAX_RESOLVE_DEPTH && ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const [left, right] = [readString(value.left, depth + 1), readString(value.right, depth + 1)];
      return left === null || right === null ? null : left + right;
    }
    return null;
  };
  const readText = (expr: ts.Expression): SpecText => {
    const text = readString(expr);
    if (text !== null) return { kind: 'text', text };
    const value = follow(expr);
    if (ts.isRegularExpressionLiteral(value)) {
      const end = value.text.lastIndexOf('/');
      return { kind: 'pattern', text: value.text, literal: literalPatternText(value.text.slice(1, end)), ignoreCase: value.text.slice(end + 1).includes('i') };
    }
    return { kind: 'dynamic', text: value.getText(sf).replace(/\s+/g, ' ') };
  };
  const readNameOption = (options: ts.Expression | undefined): SpecText | undefined => {
    if (options === undefined) return undefined;
    const value = follow(options);
    if (!ts.isObjectLiteralExpression(value)) return { kind: 'dynamic', text: value.getText(sf).replace(/\s+/g, ' ') };
    let name: SpecText | undefined;
    for (const property of value.properties) {
      if (ts.isSpreadAssignment(property)) name = { kind: 'dynamic', text: property.getText(sf) };
      else if (ts.isShorthandPropertyAssignment(property) && property.name.text === 'name') name = readText(property.name);
      else if (ts.isPropertyAssignment(property) && (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)) && property.name.text === 'name') name = readText(property.initializer);
    }
    return name;
  };
  /** The called method and the node that names it: `x.method(...)`, `x['method'](...)` or `method(...)`. */
  const callee = (call: ts.CallExpression): { method: string; at: ts.Node; receiver: ts.Expression | null } | null => {
    const target = unwrap(call.expression);
    if (ts.isPropertyAccessExpression(target)) return { method: target.name.text, at: target.name, receiver: target.expression };
    if (ts.isElementAccessExpression(target)) {
      const method = readString(target.argumentExpression);
      return method === null ? null : { method, at: target.argumentExpression, receiver: target.expression };
    }
    return ts.isIdentifier(target) ? { method: target.text, at: target, receiver: null } : null;
  };
  const isLocatorCall = (method: string, receiver: ts.Expression | null, args: ts.NodeArray<ts.Expression>): boolean => {
    if (GET_BY_METHODS.has(method)) return true;
    if (receiver === null) return method === 'frameLocator';
    if (method === 'locator' || method === 'frameLocator') return true;
    const owner = unwrap(receiver);
    return PAGE_SELECTOR_ACTIONS.has(method) && ts.isIdentifier(owner) && owner.text === 'page' && args.length > 0;
  };

  const found = new Map<ts.CallExpression, SpecLocator>();
  /** Calls another locator of the same chain is called on. */
  const chained = new Set<ts.Node>();
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const target = callee(node);
      if (target && isLocatorCall(target.method, target.receiver, node.arguments)) {
        const name = target.method === 'getByRole' ? readNameOption(node.arguments[1]) : undefined;
        found.set(node, {
          method: target.method,
          arg: node.arguments.length === 0 ? null : readText(node.arguments[0]),
          ...(name === undefined ? {} : { name }),
          scope: false,
          lines: [sf.getLineAndCharacterOfPosition(target.at.getStart(sf)).line + 1, sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1],
        });
        for (let owner = target.receiver; owner !== null;) {
          const inner = unwrap(owner);
          chained.add(inner);
          owner = ts.isCallExpression(inner) ? callee(inner)?.receiver ?? null : null;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  for (const [call, locator] of found) locator.scope = chained.has(call) && !GET_BY_METHODS.has(locator.method);
  return [...found.values()];
}

export type LocatorChange = {
  /** Where the change is, for a message. */
  where: string;
  removed: SpecLocator[];
  added: SpecLocator[];
};

/** Everything that decides which element a call finds; options such as `exact` only narrow the same one. */
const locatorKey = (locator: SpecLocator): string => JSON.stringify([locator.method, locator.arg, locator.name ?? null]);

/** The locators only one side has. A locator both sides have is unchanged, however often the edit repeats it. */
function difference(was: SpecLocator[], now: SpecLocator[], where: string): LocatorChange {
  const kept = [...now];
  const removed = was.filter((locator) => {
    const index = kept.findIndex((candidate) => locatorKey(candidate) === locatorKey(locator));
    if (index < 0) return true;
    kept.splice(index, 1);
    return false;
  });
  return { where, removed, added: kept };
}

/**
 * The locators each edit removes and adds, plus one entry for the lines no edit
 * touches: a changed constant or an opened comment also changes the locators
 * there. Edits with an invalid range are compared as fragments, because the
 * range check already refuses them.
 */
export function locatorChanges(before: string, after: string, edits: RepairProposal['edits']): LocatorChange[] {
  const textual = edits.filter((edit) => typeof edit.before === 'string' && typeof edit.after === 'string');
  const label = (edit: RepairProposal['edits'][number]): string => `lines ${edit.line_start}-${edit.line_end}`;
  const [beforeLines, afterLines] = [before.split('\n'), after.split('\n')];

  let delta = 0;
  let previousEnd = 0;
  const ranges = [...textual].sort((a, b) => a.line_start - b.line_start).map((edit) => {
    const added = edit.after.split('\n').length;
    const start = edit.line_start + delta;
    const valid = Number.isInteger(edit.line_start) && Number.isInteger(edit.line_end) && edit.line_start > previousEnd && edit.line_end >= edit.line_start
      && beforeLines.slice(edit.line_start - 1, edit.line_end).join('\n') === edit.before
      && afterLines.slice(start - 1, start - 1 + added).join('\n') === edit.after;
    previousEnd = edit.line_end;
    delta += added - (edit.line_end - edit.line_start + 1);
    return { edit, valid, was: [edit.line_start, edit.line_end] as const, now: [start, start + added - 1] as const };
  });
  if (ranges.some((range) => !range.valid)) {
    return textual.map((edit) => difference(specLocators(edit.before), specLocators(edit.after), label(edit)));
  }

  const split = (locators: SpecLocator[], side: 'was' | 'now'): { edited: SpecLocator[][]; outside: SpecLocator[] } => {
    const edited: SpecLocator[][] = ranges.map(() => []);
    const outside: SpecLocator[] = [];
    for (const locator of locators) {
      const index = ranges.findIndex((range) => locator.lines[0] <= range[side][1] && range[side][0] <= locator.lines[1]);
      (index < 0 ? outside : edited[index]).push(locator);
    }
    return { edited, outside };
  };
  const [was, now] = [split(specLocators(before), 'was'), split(specLocators(after), 'now')];
  return [
    ...ranges.map((range, i) => difference(was.edited[i], now.edited[i], label(range.edit))),
    difference(was.outside, now.outside, 'the lines outside the edits'),
  ];
}

// ---------------------------------------------------------------- names and roles

type AccessibleName = { role: string | null; name: SpecText };

const describeText = (text: SpecText): string => text.text;
const roleOf = (locator: SpecLocator): string | null => (locator.method === 'getByRole' ? describeText(locator.arg ?? { kind: 'dynamic', text: '(none)' }) : null);

/** The accessible name a locator targets: role name, label, placeholder, text, alt text or title. */
function accessibleNames(locators: SpecLocator[]): AccessibleName[] {
  return locators.flatMap((locator): AccessibleName[] => {
    if (locator.method === 'getByRole') return locator.name === undefined ? [] : [{ role: roleOf(locator), name: locator.name }];
    return NAMED_BY_ARGUMENT.has(locator.method) && locator.arg !== null ? [{ role: null, name: locator.arg }] : [];
  });
}

/** The one text a name stands for, or null when it is not a single text. */
const literalOf = (name: SpecText): string | null => (name.kind === 'text' ? name.text : name.kind === 'pattern' ? name.literal : null);

/** A role never becomes another role; a text, label or placeholder may gain one. */
const compatibleRole = (old: AccessibleName, now: AccessibleName): boolean => old.role === null || old.role === now.role;

/**
 * The same accessible name, even when one side spells it as a /regex/. The
 * pattern must stand for exactly that text: a shorter, wider or alternative
 * pattern is another name. Letter case counts unless a pattern ignores it.
 */
function sameName(a: SpecText, b: SpecText): boolean {
  if (a.kind === 'dynamic' || b.kind === 'dynamic') return a.kind === b.kind && a.text === b.text;
  if (a.kind === 'text' && b.kind === 'text') return a.text === b.text;
  const [x, y] = [literalOf(a), literalOf(b)];
  // Two identical patterns are the same name whatever they match.
  if (x === null || y === null) return a.kind === 'pattern' && b.kind === 'pattern' && a.text === b.text;
  const ignoreCase = (a.kind === 'pattern' && a.ignoreCase) || (b.kind === 'pattern' && b.ignoreCase);
  return ignoreCase ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/** True when `part` stands in `full` as whole words ("save" in "save supplier", never in "unsaved changes"). */
function containsWords(full: string, part: string): boolean {
  if ([...part].length < 2) return false;
  const escaped = part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_])${escaped}(?![\\p{L}\\p{M}\\p{N}_])`, 'u').test(full);
}

/**
 * True when the edit spells out a designed name the spec had only in part
 * ("Save" matched two buttons, the design says "Save supplier"): the script was
 * imprecise, the app did not change. A part that is itself a designed name or
 * check text (a whole line of the design text) is not a part of another one.
 */
function completesDesignedName(old: SpecText, now: SpecText, caseText: string): boolean {
  const literal = literalOf(old);
  if (literal === null || now.kind !== 'text') return false;
  const [part, full] = [literal.trim().toLowerCase(), now.text.trim().toLowerCase()];
  if (part === full || !containsWords(full, part)) return false;
  const lines = caseText.split('\n').map((line) => line.trim());
  return lines.includes(full) && !lines.includes(part);
}

/**
 * What the app must have changed for these edits to be right: a designed name
 * that is gone, or a role that became another one. Every removed name and role
 * is paired with its own added one, so one good locator cannot excuse two.
 */
function appChangesOf({ removed, added }: LocatorChange, caseText: string, weaker: boolean): string[] {
  const changes = new Set<string>();

  const free = accessibleNames(added);
  const take = (old: AccessibleName, matches: (now: SpecText) => boolean): boolean => {
    const index = free.findIndex((now) => compatibleRole(old, now) && matches(now.name));
    if (index >= 0) free.splice(index, 1);
    return index >= 0;
  };
  // Role names pair first: they accept fewer replacements than plain text does.
  const names = accessibleNames(removed).sort((a, b) => Number(a.role === null) - Number(b.role === null));
  const unmatched = names
    .filter((old) => !take(old, (now) => sameName(old.name, now)))
    .filter((old) => !take(old, (now) => completesDesignedName(old.name, now, caseText)));
  const freeNames = free.map((now) => describeText(now.name)).join('", "') || '(none)';
  for (const old of unmatched) {
    const moved = free.find((now) => sameName(old.name, now.name));
    if (moved) {
      // The same name without its role is a weaker locator, and that error is already there.
      if (moved.role !== null || !weaker) changes.add(`role "${old.role}" -> "${moved.role ?? '(none)'}"`);
      continue;
    }
    const literal = literalOf(old.name);
    // A name the checks cannot read may be a designed one, so it counts as one.
    if (literal === null || (literal !== '' && caseText.includes(literal.toLowerCase()))) {
      changes.add(`accessible name "${describeText(old.name)}" -> "${freeNames}"`);
    }
  }

  const roles = added.flatMap((locator) => roleOf(locator) ?? []);
  const lost = removed.flatMap((locator) => roleOf(locator) ?? []).filter((role) => {
    const index = roles.indexOf(role);
    if (index >= 0) roles.splice(index, 1);
    return index < 0;
  });
  // A role replaced by no role at all is a weaker or a missing locator, which has its own error.
  if (roles.length > 0) for (const role of lost) changes.add(`role "${role}" -> "${roles.join('", "')}"`);
  return [...changes];
}

// ---------------------------------------------------------------- the checks

function allowedByPolicy(locator: SpecLocator, policy: LocatorPolicy): boolean {
  if (!policy.repairLocators.includes(locator.method as LocatorMethod)) return false;
  if (locator.method !== 'getByTestId' || policy.testIds.mode === 'all') return true;
  return locator.arg?.kind === 'text' && policyAllowsTestId(policy, locator.arg.text);
}

/**
 * True when some locator got weaker. The ranks are compared position by
 * position, strongest first, so a strong locator on a neighbouring line cannot
 * hide a downgrade; a locator that disappears counts as weaker.
 */
function downgrades({ removed, added }: LocatorChange, policy: LocatorPolicy): boolean {
  const ranks = (locators: SpecLocator[]): number[] => locators.map((locator) => repairLocatorRank(policy, locator.method)).sort((a, b) => b - a);
  const after = ranks(added);
  return ranks(removed).some((rank, i) => (after[i] ?? 0) < rank);
}

/**
 * The semantic-first locator rules for one repair. `errors` stop it in any
 * case; `appChanges` stop it unless an announced product change explains them.
 * `caseText` is the lower-case design text of the case, `designIds` its test ids.
 */
export function semanticLocatorProblems(
  changes: LocatorChange[],
  policy: LocatorPolicy,
  caseText: string,
  designIds: ReadonlySet<string>,
): { errors: string[]; appChanges: string[] } {
  const errors: string[] = [];
  const appChanges: string[] = [];
  for (const change of changes) {
    const { where, removed, added } = change;
    const hierarchy = policy.repairLocators.join(' > ');
    const methods = (locators: SpecLocator[]): string => locators.map((locator) => locator.method).join('/');
    const weaker = downgrades(change, policy);
    if (weaker) {
      errors.push(`${where}: moves from ${methods(removed)} to ${methods(added) || 'no locator'}, a weaker locator (${hierarchy})`);
    }
    const owed = removed.filter((locator) => !locator.scope).length;
    const allowed = added.filter((locator) => allowedByPolicy(locator, policy)).length;
    if (allowed < owed) {
      errors.push(`${where}: removes ${owed} locator(s) (${methods(removed)}) but adds ${allowed} allowed one(s); every removed locator needs a replacement (${hierarchy})`);
    }
    const testIds = (locators: SpecLocator[]): string[] => locators.flatMap((locator) => (locator.method === 'getByTestId' ? [locator.arg?.text ?? ''] : []));
    for (const locator of added) {
      if (locator.method === 'getByTestId' && !allowedByPolicy(locator, policy)) {
        errors.push(`${where}: test id "${locator.arg?.text ?? ''}" is not allowed by the target profile; use a semantic locator`);
      } else if (locator.method === 'getByAltText' || locator.method === 'getByTitle') {
        errors.push(`${where}: ${locator.method} is not a locator a repair may write (${hierarchy})`);
      }
    }
    // Moving off a test id is what a semantic-first repair does; swapping a
    // designed one for another means the app renamed it.
    const newIds = testIds(added);
    if (newIds.length > 0) {
      for (const id of testIds(removed)) if (designIds.has(id)) appChanges.push(`test id "${id}" -> "${newIds.join('", "')}"`);
    }
    appChanges.push(...appChangesOf(change, caseText, weaker));
  }
  return { errors, appChanges };
}
