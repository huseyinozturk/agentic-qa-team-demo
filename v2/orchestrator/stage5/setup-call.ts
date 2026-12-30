// Which requests of a spec only prepare the test, and what a value of the spec is
// made of (docs/adr/stage5-packet-decomposition.md, "Setup calls").
//
// A fix may repair the way to the event more freely than the event itself. So the
// guard has to know which is which, and a doubt always counts as "this is the event":
// a function that is handed on, a loop around both, an answer that a check of the
// outcome reads, or a spec that marks no event and has no check of its setup.
import ts from 'typescript';
import type { TestCase } from '../../schemas.ts';
import { rootName, walk } from '../audit-rework.ts';
import { ancestors, callbackCall, memberOf, rootExpectFromExpression, unwrapped } from '../mapping-ast.ts';
import { collectCaseItems, ITEM_ID_RE } from '../mapping.ts';
import { expectCallNodes } from '../repair.ts';
import { refusalsOf } from './doc-bound.ts';
import { constantOf, httpCallOf, type SpecHttpCall } from './spec-calls.ts';
import { isReference, valuesOf, type SpecFacts } from './spec-compare.ts';
import { callsOf, stimulusSteps, type SpecSide } from './spec-events.ts';

type Side = Pick<SpecSide, 'facts' | 'roots'>;

// ---------------------------------------------------------------- what a value is made of

/** Every value that a piece of code can reach, through names and functions of the file, however far that goes. */
export function reachableFrom(root: ts.Node, facts: SpecFacts): ReadonlySet<ts.Node> {
  const met = new Set<ts.Node>();
  const visit = (node: ts.Node): void => {
    if (met.has(node)) return;
    met.add(node);
    walk(node, (part) => {
      if (ts.isIdentifier(part) && isReference(part)) valuesOf(part, facts).forEach(visit);
    });
  };
  visit(root);
  return met;
}

export type ValueSource = {
  /** The requests whose answers it is made of. */
  calls: ReadonlySet<ts.CallExpression>;
  /** The values it is made of, those behind its names included. */
  values: ReadonlySet<ts.Node>;
  /** Only a run would tell the rest of it. */
  open: boolean;
};

/**
 * What a value is made of. The address or the callback that only looks something up,
 * such as `created.id` in `rows.find((row) => row.id === created.id)`, is no part of it.
 */
export function sourceOf(root: ts.Node, facts: SpecFacts): ValueSource {
  const calls = new Set<ts.CallExpression>();
  const values = new Set<ts.Node>();
  let open = false;
  /** The requests behind a function of the file. What it answers is an answer of its own, whatever it is given. */
  const sentBy = (fn: ts.Node, seen: ReadonlySet<ts.Node>): ts.CallExpression[] => {
    const out: ts.CallExpression[] = [];
    if (seen.has(fn)) return out;
    walk(fn, (node) => {
      if (!ts.isCallExpression(node)) return;
      if (httpCallOf(node, facts)) out.push(node);
      const callee = unwrapped(node.expression);
      if (ts.isIdentifier(callee)) for (const inner of valuesOf(callee, facts)) if (ts.isFunctionLike(inner)) out.push(...sentBy(inner, new Set([...seen, fn])));
    });
    return out;
  };
  const isRawResponse = (expr: ts.Node, seen = new Set<ts.Node>()): boolean => {
    let inner: ts.Node = ts.isExpression(expr) ? unwrapped(expr) : expr;
    while (ts.isAwaitExpression(inner)) inner = unwrapped(inner.expression);
    if (seen.has(inner)) return false;
    seen.add(inner);
    if (ts.isCallExpression(inner)) {
      if (httpCallOf(inner, facts)) return true;
      const member = memberOf(inner.expression);
      return member !== null && (member.key === 'json' || member.key === 'text' || member.key === 'body') && isRawResponse(member.object, seen);
    }
    if (ts.isIdentifier(inner) && isReference(inner)) return valuesOf(inner, facts).some((val) => isRawResponse(val, seen));
    if (ts.isObjectLiteralExpression(inner)) {
      return inner.properties.some((prop) =>
        ts.isPropertyAssignment(prop) ? isRawResponse(prop.initializer, seen)
        : ts.isShorthandPropertyAssignment(prop) ? isRawResponse(prop.name, seen)
        : ts.isSpreadAssignment(prop) ? isRawResponse(prop.expression, seen)
        : false);
    }
    if (ts.isArrayLiteralExpression(inner)) return inner.elements.some((el) => isRawResponse(el, seen));
    return false;
  };
  const visit = (node: ts.Node): void => {
    if (values.has(node) || ts.isFunctionLike(node)) return;
    values.add(node);
    if (ts.isIdentifier(node)) {
      if (isReference(node)) valuesOf(node, facts).forEach(visit);
    } else if (ts.isElementAccessExpression(node)) visit(node.expression);
    else if (ts.isBindingElement(node)) {
      if (node.initializer) visit(node.initializer);
      // A name of a parameter in brackets: its value comes from whoever calls the function.
      const owner = ts.findAncestor(node, (part) => ts.isParameter(part) || ts.isVariableDeclaration(part));
      if (owner && ts.isParameter(owner)) visit(owner);
    } else if (ts.isParameter(node)) {
      if (node.initializer) visit(node.initializer);
      const at = node.parent.parameters.indexOf(node);
      const call = callbackCall(node.parent);
      if (call) {
        // The `row` of `rows.map((row) => ...)` is a part of the rows. What the runner gives to a test holds no answer.
        const member = memberOf(call.expression);
        if (member && member.key !== 'step' && RUNS_AT_ONCE.has(member.key)) [member.object, ...call.arguments].forEach(visit);
        return;
      }
      const uses = callsOf(facts.sf, node.parent);
      if (uses === null || node.dotDotDotToken) open = true;
      else for (const use of uses) if (use.arguments[at]) visit(use.arguments[at]);
    } else if (ts.isCallExpression(node)) {
      if (httpCallOf(node, facts)) {
        calls.add(node);
        return;
      }
      const callee = unwrapped(node.expression);
      if (ts.isIdentifier(callee)) {
        const fns = valuesOf(callee, facts).filter(ts.isFunctionLike);
        const sent = fns.flatMap((fn) => sentBy(fn, new Set()));
        for (const call of sent) calls.add(call);
        // An awaited call of a function that sends its own request, or an imported helper,
        // returns an answer of its own — unless a raw response is handed in (e.g. `readJson(res)`).
        if (sent.length > 0 || (fns.length === 0 && ts.isAwaitExpression(node.parent))) {
          for (const arg of node.arguments) if (isRawResponse(arg)) visit(arg);
          return;
        }
      }
      ts.forEachChild(node, visit);
    } else ts.forEachChild(node, visit);
  };
  visit(root);
  return { calls, values, open };
}

/**
 * Every HTTP call directly reachable from `root` (including inside bracket indices,
 * callback bodies, and wrapper arguments), stopping at the boundary of `stopAt` calls
 * so their URL/body arguments are not traversed. Returns null when an open/rest
 * parameter makes direct reachability statically undecidable (fail-closed).
 */
export function directReachableCalls(root: ts.Node, stopAt: ReadonlySet<ts.CallExpression>, facts: SpecFacts): ReadonlySet<ts.CallExpression> | null {
  const seen = new Set<ts.Node>();
  const out = new Set<ts.CallExpression>();
  let open = false;
  const visit = (node: ts.Node): void => {
    if (open || seen.has(node)) return;
    seen.add(node);
    if (ts.isCallExpression(node)) {
      if (httpCallOf(node, facts)) out.add(node);
      if (stopAt.has(node)) return;
    }
    if (ts.isIdentifier(node) && isReference(node)) {
      valuesOf(node, facts).forEach(visit);
    } else if (ts.isBindingElement(node)) {
      const owner = ts.findAncestor(node, (part) => ts.isParameter(part) || ts.isVariableDeclaration(part));
      if (owner && ts.isParameter(owner)) visit(owner);
    } else if (ts.isParameter(node) && !callbackCall(node.parent)) {
      const uses = callsOf(facts.sf, node.parent);
      if (uses === null || node.dotDotDotToken) {
        open = true;
        return;
      }
      const at = node.parent.parameters.indexOf(node);
      for (const use of uses) if (use.arguments[at]) visit(use.arguments[at]);
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return open ? null : out;
}

/**
 * HTTP calls reached exclusively through the arguments of `directCalls` (never any
 * call in `directCalls` itself). Used with `directReachableCalls` so an assertion's
 * runtime baseline (`sent.body.count`) can stay aligned with an earlier setup call
 * (`created`) that only fed `sent`'s URL/body, without ever relaxing direct reads.
 */
export function transitiveCallsOf(directCalls: ReadonlySet<ts.CallExpression>, facts: SpecFacts): ReadonlySet<ts.CallExpression> {
  const seen = new Set<ts.Node>();
  const out = new Set<ts.CallExpression>();
  const visit = (node: ts.Node): void => {
    if (seen.has(node)) return;
    seen.add(node);
    if (ts.isCallExpression(node) && !directCalls.has(node) && httpCallOf(node, facts)) out.add(node);
    if (ts.isIdentifier(node) && isReference(node)) {
      valuesOf(node, facts).forEach(visit);
    } else if (ts.isBindingElement(node)) {
      const owner = ts.findAncestor(node, (part) => ts.isParameter(part) || ts.isVariableDeclaration(part));
      if (owner && ts.isParameter(owner)) visit(owner);
    } else if (ts.isParameter(node) && !callbackCall(node.parent)) {
      const uses = callsOf(facts.sf, node.parent);
      if (uses !== null && !node.dotDotDotToken) {
        const at = node.parent.parameters.indexOf(node);
        for (const use of uses) if (use.arguments[at]) visit(use.arguments[at]);
      }
    }
    ts.forEachChild(node, visit);
  };
  for (const call of directCalls) for (const arg of call.arguments) visit(arg);
  return out;
}

// ---------------------------------------------------------------- where something runs

/** Methods that run a callback at once, where they stand. */
const RUNS_AT_ONCE: ReadonlySet<string> = new Set(['flatMap', 'forEach', 'from', 'map', 'step']);

/** Where a node runs: at its own place, or where the function around it is called. Null when only a run would tell. */
function placesOf(node: ts.Node, { facts, roots }: Side, level = 0): ts.Node[] | null {
  for (const fn of ancestors(node)) {
    if (!ts.isFunctionLike(fn)) continue;
    const call = callbackCall(fn);
    if (call) {
      const key = memberOf(call.expression)?.key ?? '';
      const isOfTest = roots.has(rootName(call.expression) ?? '');
      if (isOfTest ? /^after/.test(key) : !RUNS_AT_ONCE.has(key)) return null;
      continue;
    }
    const uses = level > 4 ? null : callsOf(facts.sf, fn);
    const places = (uses ?? []).map((use) => placesOf(use, { facts, roots }, level + 1));
    return uses === null || places.includes(null) ? null : places.flatMap((place) => place!);
  }
  return [node];
}

const isLoop = (node: ts.Node): boolean => ts.isIterationStatement(node, false) || (ts.isCallExpression(node) && RUNS_AT_ONCE.has(memberOf(node.expression)?.key ?? '') && memberOf(node.expression)!.key !== 'step');

/** Whether one place is over before another one begins: they stand in one list of statements, and no loop comes back to the first. */
function isOverBefore(place: ts.Node, later: ts.Node): boolean {
  const around = [later, ...ancestors(later)];
  let at = place;
  while (at.parent && !around.includes(at.parent)) at = at.parent;
  const common = at.parent;
  if (!common || !(ts.isBlock(common) || ts.isSourceFile(common)) || [common, ...ancestors(common)].some(isLoop)) return false;
  return at.end <= around.find((node) => node.parent === common)!.getStart();
}

/** Whether a call is over before another one begins, wherever the two run. False for a call of a loop, and where only a run would tell. */
export function runsBefore(first: ts.CallExpression, later: ts.CallExpression, side: Side): boolean {
  const [places, ends] = [first, later].map((node) => placesOf(node, side));
  if (!places || !ends || places.length === 0 || ends.length === 0) return false;
  if ([...places, ...ends].some((place) => [place, ...ancestors(place)].some(isLoop))) return false;
  const [owner, other] = [first, later].map((node) => ancestors(node).find(ts.isFunctionLike));
  // Both stand in one function of the file, so its own order decides, whoever calls it.
  return owner === other ? isOverBefore(first, later) : places.every((place) => ends.every((end) => isOverBefore(place, end)));
}

const statementOf = (node: ts.Node): ts.Node | undefined => ancestors(node).find(ts.isStatement);

// ---------------------------------------------------------------- the calls of the setup

/** The places of a spec that name one of these check items. */
function itemNodes(sf: ts.SourceFile, ids: ReadonlySet<string>): ts.Node[] {
  const out: ts.Node[] = [];
  walk(sf, (node) => {
    if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) && [...node.text.matchAll(ITEM_ID_RE)].some(([, id]) => ids.has(id))) out.push(node);
  });
  return out;
}

/** What the call around the name of a check item looks at; null when the name stands in no call. What an `expect` compares with has a guard of its own. */
function lookedAt(node: ts.Node): readonly ts.Node[] | null {
  const call = ancestors(node).slice(0, ancestors(node).findIndex(ts.isStatement)).find(ts.isCallExpression);
  return call === undefined ? null : call.arguments.map((arg) => (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg) ? arg.body : arg));
}

/** Whether a check wants the opposite of a success: it names a 4xx or `false`, or says `not`. */
function wantsRefusal(assertion: ts.CallExpression, facts: SpecFacts): boolean {
  let isWanted = /\.\s*(?:not\s*\.|toBeFalsy\b)/.test(assertion.expression.getText(facts.sf));
  walk(assertion, (node) => {
    const value = ts.isExpression(node) ? constantOf(node, facts) : undefined;
    isWanted ||= value === false || (typeof value === 'number' && value >= 400 && value < 500);
  });
  return isWanted;
}

/**
 * Says of a request whether it only prepares the test: wherever it runs, it is over
 * before the event and before the first check of an outcome, no such check reads its
 * answer, and no check wants it to be refused. Without a marked event a check of the
 * setup has to come after it, or else it could be the event itself.
 */
export function setupCallsOf(side: Side, testCase: TestCase): (call: ts.CallExpression) => boolean {
  const { facts, facts: { sf } } = side;
  const idsOf = (kind: 'setup' | 'expectation'): Set<string> => new Set(collectCaseItems(testCase).filter((item) => item.kind === kind).map((item) => item.id));
  const known = new Map<ts.Node, boolean>();
  let limits: { events: ts.Node[]; outcomes: ts.Node[]; checks: ts.Node[]; sources: ValueSource[] } | null | undefined;
  const limitsOf = (): NonNullable<typeof limits> | null => {
    const steps = [...stimulusSteps(sf).values()];
    const outcomes = itemNodes(sf, idsOf('expectation'));
    const [events, ends] = [steps, outcomes].map((nodes) => nodes.map((node) => placesOf(node, side)));
    const looked = outcomes.map(lookedAt);
    if (outcomes.length === 0 || events.includes(null) || ends.includes(null) || looked.includes(null)) return null;
    // A case with an event that the spec does not mark, or about a refusal: nobody can tell the event from its setup.
    if (steps.length === 0 && (testCase.stimulus_contract || refusalsOf(testCase).is_about_one)) return null;
    return {
      events: events.flatMap((places) => places!), outcomes: ends.flatMap((places) => places!),
      checks: itemNodes(sf, idsOf('setup')).flatMap((node) => placesOf(node, side) ?? []),
      sources: looked.flatMap((nodes) => nodes!).map((node) => sourceOf(node, facts)),
    };
  };
  const judge = (call: ts.CallExpression): boolean => {
    limits = limits === undefined ? limitsOf() : limits;
    const places = placesOf(call, side);
    if (!limits || places === null || places.length === 0) return false;
    const { events, outcomes, checks, sources } = limits;
    if (!places.every((place) => [...events, ...outcomes].every((end) => isOverBefore(place, end)))) return false;
    if (events.length === 0) {
      // A check that reads the answer in its own statement comes after the call, too.
      const isChecked = (place: ts.Node): boolean => checks.some((check) => outcomes.every((end) => isOverBefore(check, end)) && (isOverBefore(place, check) || statementOf(place) === statementOf(check)));
      if (!places.every(isChecked)) return false;
    }
    if (sources.some((source) => source.open || source.calls.has(call))) return false;
    return !expectCallNodes(sf).some((assertion) => {
      const looked = [...(rootExpectFromExpression(assertion)?.expectCall.arguments ?? []), ...assertion.arguments];
      return wantsRefusal(assertion, facts) && looked.some((node) => sourceOf(node, facts).calls.has(call));
    });
  };
  return (call) => {
    const found = known.get(call) ?? judge(call);
    known.set(call, found);
    return found;
  };
}

/**
 * How many recorded answers to one endpoint may come from the AST setup calls alone,
 * so a later browser XHR or support-helper stimulus `400`/`422` is never attributed to
 * an earlier `2xx` setup call. Null only for an unbounded API-only setup loop.
 */
export function setupAnswerLimit(side: Side, sameEndpointCalls: readonly SpecHttpCall[], isSetup: (node: ts.CallExpression) => boolean): number | null {
  if (sameEndpointCalls.length === 0 || !sameEndpointCalls.every((other) => isSetup(other.node))) return 1;
  let total = 0;
  let inLoop = false;
  for (const other of sameEndpointCalls) {
    const places = placesOf(other.node, side);
    if (places === null || places.length === 0) return 1;
    if (places.some((place) => [place, ...ancestors(place)].some(isLoop))) inLoop = true;
    total += places.length;
  }
  if (!inLoop) return total;
  const { facts, facts: { sf } } = side;
  let hasUiOrOpaqueStimulus = false;
  walk(sf, (node) => {
    if (ts.isCallExpression(node) && rootName(node.expression) === 'page') hasUiOrOpaqueStimulus = true;
  });
  if (!hasUiOrOpaqueStimulus) {
    for (const step of stimulusSteps(sf).values()) {
      walk(step, (node) => {
        if (!ts.isCallExpression(node) || !ts.isAwaitExpression(node.parent)) return;
        if (httpCallOf(node, facts)) return;
        const member = memberOf(node.expression);
        if (member && (member.key === 'json' || member.key === 'text' || member.key === 'body' || member.key === 'step')) return;
        if (rootExpectFromExpression(node)) return;
        hasUiOrOpaqueStimulus = true;
      });
    }
  }
  return hasUiOrOpaqueStimulus ? 1 : null;
}
