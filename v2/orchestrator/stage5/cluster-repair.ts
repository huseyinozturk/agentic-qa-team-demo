// Carries the repair of one draft over to other drafts that failed at the same
// element (docs/adr/stage5-packet-decomposition.md, "Cluster, guard and shared state").
//
// A model repairs one draft of the cluster. Once that one has passed its whole check,
// code reads which locators changed and what had to be opened before them, and does the
// same to the others. It proves nothing: every other draft goes through the guard and
// through a whole check of its own, and one that fails goes back to its own text.
import ts from 'typescript';
import { assertingNames, parse, walk } from '../audit-rework.ts';
import { memberOf, rootExpectFromExpression, unwrapped } from '../mapping-ast.ts';
import { ITEM_ID_RE } from '../mapping.ts';
import { tokenText } from '../repair.ts';
import { fixedEvents, type DraftFixInput } from './draft-guard.ts';
import { byText } from './shared.ts';
import { isReference, locatorChain, valuesOf, type SpecFacts } from './spec-compare.ts';
import { sideOf, type SpecEvent } from './spec-events.ts';

export type LocatorRewrite = {
  type: 'action' | 'assertion';
  /** The tokens of the locator that did not work. */
  from: string;
  /** The code of the one that does. */
  to: string;
  /** Statements that the repair put in front of it, such as the click that opens a menu. */
  opened: string[];
  /** Names of the spec that this code uses. A draft without one of them cannot take it over. */
  needs: string[];
};

/** The expression that builds the locator of an action or an assertion, also behind a constant. */
function locatorOf(event: SpecEvent, facts: SpecFacts): ts.Expression | null {
  const found = event.type === 'action' ? memberOf(event.node.expression)?.object : event.type === 'assertion' ? rootExpectFromExpression(event.node)?.expectCall.arguments[0] : undefined;
  if (!found || locatorChain(found, facts).segments.length === 0) return null;
  let at = unwrapped(found);
  for (let level = 0; ts.isIdentifier(at) && level < 8; level += 1) at = unwrapped(valuesOf(at, facts)[0] as ts.Expression);
  return at;
}

const isListed = (parent: ts.Node | undefined): parent is ts.Block | ts.SourceFile => parent !== undefined && (ts.isBlock(parent) || ts.isSourceFile(parent));

/** The statement around a node, with the list it stands in. */
function placeOf(node: ts.Node): { statement: ts.Statement; list: readonly ts.Statement[] } | null {
  let at = node;
  while (at.parent && !isListed(at.parent)) at = at.parent;
  return isListed(at.parent) ? { statement: at as ts.Statement, list: at.parent.statements } : null;
}

const namesIn = (nodes: readonly ts.Node[]): string[] => {
  const names = new Set<string>();
  for (const root of nodes) walk(root, (node) => {
    if (ts.isIdentifier(node) && isReference(node)) names.add(node.text);
  });
  return [...names].sort(byText);
};

/**
 * What an accepted fix did to the locators of its draft. Null when it cannot be told as
 * a rule for other drafts: one locator became two, or the new code names a check item.
 */
export function locatorRewrites(input: DraftFixInput): LocatorRewrite[] | null {
  const fixed = fixedEvents(input);
  if (fixed === null) return null;
  const { old, now, pairs } = fixed;
  const known = new Set<string>();
  walk(old.facts.sf, (node) => {
    if (ts.isStatement(node)) known.add(tokenText(node, old.facts.sf));
  });
  const kept = new Set(pairs.flatMap(([, { node }]) => placeOf(node)?.statement ?? []));
  const rewrites = new Map<string, LocatorRewrite & { tokens: string }>();
  for (const [before, after] of pairs) {
    const [from, to] = [locatorOf(before, old.facts), locatorOf(after, now.facts)];
    const place = placeOf(after.node);
    if (from === null || to === null || place === null) continue;
    const opened: ts.Statement[] = [];
    for (let i = place.list.indexOf(place.statement) - 1; i >= 0 && !kept.has(place.list[i]) && !known.has(tokenText(place.list[i], now.facts.sf)); i -= 1) opened.unshift(place.list[i]);
    const type = before.type as LocatorRewrite['type'];
    const key = `${type}\0${tokenText(from, old.facts.sf)}`;
    const tokens = tokenText(to, now.facts.sf);
    const earlier = rewrites.get(key);
    if (earlier) {
      if (earlier.tokens !== tokens) return null;
      continue;
    }
    const code = [to, ...opened];
    if (code.some((node) => [...node.getText(now.facts.sf).matchAll(ITEM_ID_RE)].length > 0)) return null;
    // What the statements declare themselves is no name that another draft has to have.
    const own = new Set(opened.flatMap((statement) => (ts.isVariableStatement(statement) ? statement.declarationList.declarations.map(({ name }) => name.getText(now.facts.sf)) : [])));
    rewrites.set(key, {
      type, from: tokenText(from, old.facts.sf), to: to.getText(now.facts.sf), tokens, opened: opened.map((statement) => statement.getText(now.facts.sf)),
      needs: namesIn(code).filter((name) => !own.has(name) && (now.facts.feeds.has(name) || now.imported.has(name))),
    });
  }
  return [...rewrites.values()].filter((entry) => entry.tokens !== entry.from || entry.opened.length > 0).map(({ tokens: _, ...rewrite }) => rewrite);
}

/** The same change in another draft, or null when nothing in it fits. */
export function applyRewrites(source: string, rewrites: readonly LocatorRewrite[]): string | null {
  const sf = parse(source);
  const { facts, imported, events } = sideOf(sf, assertingNames(sf));
  const edits = new Map<number, { end: number; text: string }>();
  const opened = new Map<number, string[]>();
  for (const { type, from, to, opened: statements, needs } of rewrites) {
    const found = events.flatMap((event) => {
      const locator = event.type === type ? locatorOf(event, facts) : null;
      return locator !== null && tokenText(locator, sf) === from ? [{ event, locator }] : [];
    });
    if (found.length === 0) continue;
    if (!needs.every((name) => facts.feeds.has(name) || imported.has(name))) return null;
    for (const { locator } of found) {
      const at = locator.getStart(sf);
      const edit = { end: locator.getEnd(), text: to };
      const other = edits.get(at);
      // A check and an action share this locator, and the repair gave each its own.
      if (other && (other.end !== edit.end || other.text !== edit.text)) return null;
      edits.set(at, edit);
    }
    const place = placeOf(found[0].event.node);
    if (statements.length === 0) continue;
    if (place === null) return null;
    const at = place.statement.getStart(sf);
    const there = opened.get(at) ?? [];
    opened.set(at, [...there, ...statements.filter((statement) => !there.includes(statement))]);
  }
  if (edits.size === 0) return null;
  const all = [...[...edits].map(([at, edit]) => ({ at, ...edit })), ...[...opened].map(([at, statements]) => {
    const indent = /[ \t]*$/.exec(source.slice(0, at))![0];
    return { at, end: at, text: statements.map((statement) => `${statement}\n${indent}`).join('') };
  })];
  let out = source;
  // From the end, so no edit moves the place of another. At one place the statements come first in the text.
  for (const { at, end, text } of all.sort((a, b) => b.at - a.at || b.end - a.end)) out = out.slice(0, at) + text + out.slice(end);
  return out === source ? null : out;
}
