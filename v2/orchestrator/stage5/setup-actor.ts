// When the setup of a test may sign in another actor
// (docs/adr/stage5-95pct-visibility-and-stage7-sharding.md, EXP-P4-01).
//
// A draft can prepare its test as somebody who may not do that. The application then
// answers 401 or 403, and the test never reaches what it is about. Another actor repairs
// that, and the same change could also hide a defect: a session with more rights that
// reaches the event makes every check of a permission pass. Nothing in a profile ranks
// the actors, so nobody can prove that a swap gives no more rights. What keeps it away
// from the oracle is that the session stands alone: neither the event nor a check of an
// outcome can reach it, on any way that the text of the spec shows. Any doubt refuses.
import ts from 'typescript';
import type { TargetProfile } from '../../profile.ts';
import { getItemSources, type AtomicRule, type CaseCheckItem, type TestCase } from '../../schemas.ts';
import { parse, rootName, shortCode, walk } from '../audit-rework.ts';
import { ancestors, callbackCall, containsNode, memberOf, unwrapped } from '../mapping-ast.ts';
import { collectCaseItems, ITEM_ID_RE } from '../mapping.ts';
import { tokenText } from '../repair.ts';
import { actorsNamedIn, permittedActors } from './case-facts.ts';
import { endpointsIn, normalizedPath, textsOf } from './contract-slice.ts';
import type { DiagnosticCall } from './diagnostic-recorder.ts';
import { refusalsOf } from './doc-bound.ts';
import { actorParameters, exportedFunctions, takesActorKey } from './helper-signatures.ts';
import { forbiddenCalls } from './reach.ts';
import { reachableFrom, setupCallsOf } from './setup-call.ts';
import { constantOf, httpCallOf, httpCallsIn, isMadeUp, recordedCallsOf } from './spec-calls.ts';
import { isFixture, isReference, specFacts, valuesOf, type SpecFacts } from './spec-compare.ts';
import { importOrigins, PURE_METHODS, stimulusSteps, type SpecCall, type SpecSide } from './spec-events.ts';

/** The permission rules of the area by id. Without them nobody can say who may prepare a test. */
export type AreaRules = ReadonlyMap<string, AtomicRule>;

export type SetupActorInput = {
  testCase: TestCase;
  profile: TargetProfile;
  rules: AreaRules;
  /** What the application answered to the draft that failed. */
  calls: readonly DiagnosticCall[];
  /** The text of a file that the spec imports; null when there is none or nobody can look. */
  importedText: (specifier: string) => string | null;
};

/** A call of an imported helper that is given a declared actor by its key. */
export type SignIn = { node: ts.CallExpression; at: number; actor: string };

// ---------------------------------------------------------------- the helper

/** The sign-in a call is, by the signature of its helper; null for every other call. */
export function signInOf(node: ts.Node, { facts }: SpecSide, { profile, importedText }: Pick<SetupActorInput, 'profile' | 'importedText'>): SignIn | null {
  const callee = ts.isCallExpression(node) ? unwrapped(node.expression) : null;
  // A name of the file itself hides an import, and a member of a namespace has no signature here.
  if (!callee || !ts.isIdentifier(callee) || valuesOf(callee, facts).length > 0) return null;
  const actors = Object.keys(profile.actors);
  if (!(node as ts.CallExpression).arguments.some((arg) => actors.includes(String(constantOf(arg, facts))))) return null;
  const origin = importOrigins(facts.sf).get(callee.text);
  const source = origin && importedText(origin.specifier);
  if (typeof source !== 'string') return null;
  const places = actorParameters(source, actors).get(origin!.imported) ?? [];
  // With two of them nobody could tell which one signs in.
  if (places.length !== 1) return null;
  const [at] = places;
  const actor = constantOf((node as ts.CallExpression).arguments[at], facts);
  return typeof actor === 'string' && actors.includes(actor) ? { node: node as ts.CallExpression, at, actor } : null;
}

/** Writes to a list, a map or a file. */
const WRITES_RE = /^(?:add|append\w*|assign|copyWithin|defineProperty|fill|push|set|splice|unshift|write\w*)$/;

/**
 * Whether a helper keeps something after it returned: in a name of its module, in the
 * environment or in a file. A session could wait there for a call that never names it.
 * A store by actor is none, because its entry is found only by who asks for that actor.
 * True as well for a function that nobody can read to its end.
 */
function keepsState(source: string, name: string, actors: readonly string[]): boolean {
  const sf = parse(source);
  const facts = specFacts(sf);
  const all = exportedFunctions(sf).get(name) ?? [];
  if (all.length !== 1) return true;
  const isKey = (expr: ts.Expression | undefined): boolean => {
    const feeds = expr && ts.isIdentifier(unwrapped(expr)) ? valuesOf(unwrapped(expr) as ts.Identifier, facts) : [];
    return feeds.length === 1 && ts.isParameter(feeds[0]) && takesActorKey(feeds[0], actors);
  };
  /** Whether a name means something outside of every function: of the module, of another one or of the runtime. */
  const isOuter = (root: ts.Expression): boolean => {
    let e = unwrapped(root);
    while (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e) || ts.isCallExpression(e) || ts.isAwaitExpression(e)) e = unwrapped(e.expression);
    if (!ts.isIdentifier(e)) return e.kind === ts.SyntaxKind.ThisKeyword;
    const { text } = e;
    return !(facts.bindings.get(text) ?? []).some(({ scope }) => !ts.isSourceFile(scope) && containsNode(scope, (part) => part === e));
  };
  const elsewhere = new Set([...importOrigins(sf)].filter(([, { specifier }]) => specifier.startsWith('.')).map(([imported]) => imported));
  const isWrite = (node: ts.Node): boolean => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      const target = unwrapped(node.left);
      return isOuter(target) && !(ts.isElementAccessExpression(target) && ts.isIdentifier(unwrapped(target.expression)) && isKey(target.argumentExpression));
    }
    if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) return (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) && isOuter(node.operand);
    if (!ts.isCallExpression(node)) return false;
    // A function of another module may keep whatever it is given.
    if (elsewhere.has(rootName(node.expression) ?? '')) return true;
    const member = memberOf(node.expression);
    if (member === null) return ts.isIdentifier(unwrapped(node.expression)) && WRITES_RE.test((unwrapped(node.expression) as ts.Identifier).text) && isOuter(node.expression);
    if (!WRITES_RE.test(member.key)) return false;
    const target = member.key === 'assign' && rootName(member.object) === 'Object' ? node.arguments[0] : member.object;
    return target !== undefined && isOuter(target) && !(member.key === 'set' && isKey(node.arguments[0]));
  };
  return [...reachableFrom(all[0], facts)].some((value) => containsNode(value, isWrite));
}

// ---------------------------------------------------------------- where a session goes

const idsIn = (node: ts.Node): string[] => [...node.getText().matchAll(ITEM_ID_RE)].map(([, id]) => id);

/** What decides whether a piece runs: the conditions and the lists around it. */
const decidersOf = (node: ts.Node): ts.Node[] => ancestors(node).flatMap((around): ts.Node[] => {
  if (ts.isIfStatement(around) || ts.isWhileStatement(around) || ts.isDoStatement(around) || ts.isSwitchStatement(around) || ts.isForOfStatement(around) || ts.isForInStatement(around)) return [around.expression];
  if (ts.isForStatement(around)) return [around.initializer, around.condition].filter((part) => part !== undefined);
  if (ts.isConditionalExpression(around)) return [around.condition];
  return ts.isBinaryExpression(around) ? [around.left] : [];
});

/**
 * Everything that a session may not reach: the event, whatever runs in it or after it,
 * every check that is not one of the setup, and what decides whether these run. Null
 * for a spec that marks no event, where nobody can tell one from its setup.
 */
function oraclePieces({ facts: { sf }, events, roots }: SpecSide, testCase: TestCase): ts.Node[] | null {
  const steps: ts.Node[] = [...stimulusSteps(sf).values()];
  if (steps.length === 0) return null;
  const setups = new Set(collectCaseItems(testCase).filter((item) => item.kind === 'setup').map((item) => item.id));
  const isOfSetup = (node: ts.Node): boolean => idsIn(node).length > 0 && idsIn(node).every((id) => setups.has(id));
  const pieces = [...steps, ...events.filter(({ type, node, phases }) => phases.some((phase) => phase !== 'before') || ((type === 'assertion' || type === 'helper') && !isOfSetup(node))).map(({ node }) => node)];
  walk(sf, (node) => {
    // A `return` that ends the test decides about everything after it.
    const fn = ts.isReturnStatement(node) ? ancestors(node).find(ts.isFunctionLike) : undefined;
    const call = fn ? callbackCall(fn) : null;
    if (call && roots.has(rootName(call.expression) ?? '')) pieces.push(...decidersOf(node));
  });
  return [...pieces, ...pieces.flatMap(decidersOf)];
}

/** Everything a piece reaches through names. A browser that only opens a context of its own gives nothing of itself to it. */
function reachOf(root: ts.Node, facts: SpecFacts): ReadonlySet<ts.Node> {
  const isOnlyOpener = (name: ts.Identifier): boolean => {
    const member = ts.isPropertyAccessExpression(name.parent) && name.parent.expression === name && ts.isCallExpression(name.parent.parent) && name.parent.parent.expression === name.parent ? name.parent.name.text : null;
    return member === 'newContext' || (member === 'newPage' && name.text === 'browser' && valuesOf(name, facts).every(isFixture));
  };
  const met = new Set<ts.Node>();
  const visit = (node: ts.Node): void => {
    if (met.has(node)) return;
    met.add(node);
    walk(node, (part) => {
      if (ts.isIdentifier(part) && isReference(part) && !isOnlyOpener(part)) valuesOf(part, facts).forEach(visit);
    });
  };
  visit(root);
  return met;
}

/** What reads an answer of the application, and what only makes a value from others. */
const READS: ReadonlySet<string> = new Set([...PURE_METHODS, 'body', 'headers', 'json', 'ok', 'status', 'text']);

/**
 * Whether a value can hold a session that somebody puts into it: a fixture, or what a
 * call made, such as a page or a client. A text, a number, a function and an answer of
 * the application cannot. A list or an object can where a function may write into it.
 */
function canHold(value: ts.Node, facts: SpecFacts, isWritable: boolean): boolean {
  if (isFixture(value)) return true;
  if (!ts.isExpression(value) || ts.isFunctionLike(value) || isMadeUp(value, facts)) return false;
  const makes = (node: ts.Node): boolean => (ts.isCallExpression(node) || ts.isNewExpression(node)) && httpCallOf(node, facts) === null && !isMadeUp(node, facts) && !READS.has(memberOf(node.expression)?.key ?? '');
  return containsNode(value, makes) || (isWritable && containsNode(value, (node) => ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node) || ts.isBinaryExpression(node)));
}

/** Whether something in the spec keeps the answer of a call. */
function isKept(call: ts.CallExpression): boolean {
  let node: ts.Node = call;
  while (ts.isAwaitExpression(node.parent) || (ts.isExpression(node.parent) && unwrapped(node.parent) === unwrapped(node as ts.Expression))) node = node.parent;
  return !ts.isExpressionStatement(node.parent) && !ts.isVoidExpression(node.parent);
}

type Session = {
  /** Why the session may reach the event or a check of an outcome; null when it stands alone. */
  leak: string | null;
  /** Whether a piece of the spec uses the session. */
  uses: (node: ts.Node) => boolean;
};

/** Follows the session of a sign-in through the spec: by the names that hold it, and into everything that meets it in a call. */
function sessionOf(signIn: SignIn, side: SpecSide, { testCase, profile, importedText }: SetupActorInput): Session {
  const { facts, imported, roots } = side;
  const { node: call, at } = signIn;
  const known = new Map<ts.Node, ReadonlySet<ts.Node>>();
  const reach = (node: ts.Node): ReadonlySet<ts.Node> => {
    const met = known.get(node) ?? reachOf(node, facts);
    known.set(node, met);
    return met;
  };
  /** What holds the session besides the answer of the call: a page or a client that it was given, and what met one of them. */
  const holders = new Set<ts.Node>();
  const uses = (node: ts.Node): boolean => [...reach(node)].some((value) => holders.has(value) || containsNode(value, (part) => part === call));
  const said = shortCode(tokenText(call, facts.sf));
  const leaks = (why: string): Session => ({ leak: `${said}: ${why}`, uses });

  const others = call.arguments.filter((_, i) => i !== at);
  for (const value of others.flatMap((arg) => [...reach(arg)])) {
    if (isFixture(value)) return leaks('it signs in on what the runner gives to the whole test, so the event could run in that session');
    if (canHold(value, facts, true)) holders.add(value);
  }
  if (holders.size === 0 && !isKept(call)) return leaks('nothing in the spec holds its session, so nobody can tell which calls use it');

  const calls: SpecCall[] = [];
  walk(facts.sf, (node) => {
    // The runner starts a test and its steps; what stands in them is looked at on its own.
    if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && node !== call && !roots.has(rootName(node.expression) ?? '') && rootName(node.expression) !== 'expect') calls.push(node);
  });
  for (let size = -1; size !== holders.size;) {
    size = holders.size;
    for (const other of calls) {
      const parts = [other.expression, ...(other.arguments ?? [])];
      if (!parts.some(uses)) continue;
      const callee = unwrapped(other.expression);
      const isImported = ts.isIdentifier(callee) && imported.has(callee.text);
      for (const value of parts.flatMap((part) => [...reach(part)])) if (canHold(value, facts, !isImported && httpCallOf(other, facts) === null)) holders.add(value);
    }
  }

  const origins = importOrigins(facts.sf);
  const met = calls.filter((other) => [other.expression, ...(other.arguments ?? [])].some(uses)).map((other) => rootName(other.expression));
  for (const name of new Set([rootName(call.expression), ...met])) {
    if (name === null || !imported.has(name)) continue;
    const origin = origins.get(name);
    const source = origin && importedText(origin.specifier);
    if (typeof source !== 'string' || keepsState(source, origin!.imported, Object.keys(profile.actors))) return leaks(`${name} may keep the session outside of the spec`);
  }
  const isGlobal = (node: ts.Node): boolean => ts.isBinaryExpression(node) && ['process', 'global', 'globalThis', 'window'].includes(rootName(node.left) ?? '') && uses(node.right);
  if (containsNode(facts.sf, isGlobal)) return leaks('the spec puts its session where every helper finds it');

  const pieces = oraclePieces(side, testCase);
  if (pieces === null) return leaks('the spec marks no event, so nobody can tell it from the setup');
  const reached = pieces.find(uses);
  return reached === undefined ? { leak: null, uses } : leaks(`its session reaches the event or a check of an outcome: ${shortCode(tokenText(reached, facts.sf))}`);
}

// ---------------------------------------------------------------- the refusal, the case and the documents

/** Why the trace does not say that the application refused this session in the setup; null when it does. */
function refusalProblem(side: SpecSide, signIn: SignIn, session: Session, { testCase, calls }: SetupActorInput): string | null {
  const { facts, events } = side;
  const isSetup = setupCallsOf(side, testCase);
  if (!isSetup(signIn.node)) return 'the sign-in is no call that only prepares the test';
  const refused = forbiddenCalls(calls, facts.sf);
  if (refused.length === 0) return 'the application answered no setup call with 401 or 403';
  const sent = httpCallsIn(facts.sf, facts);
  const event = endpointsIn(testCase.stimulus_contract?.stimulus_action ?? '').map(({ method, path }) => ({ method, path: normalizedPath(path) }));
  /** A page or a helper that sends its requests out of sight in the event or after it could be the one that was refused. */
  const isHiddenLate = events.some(({ acts, node, phases }) => acts && phases.some((phase) => phase !== 'before') && httpCallOf(node, facts) === null);
  for (const call of refused) {
    const named = sent.filter((entry) => recordedCallsOf([call], entry).length > 0);
    const isOwn = named.length > 0 ? named.every(({ node }) => isSetup(node) && session.uses(node)) : !isHiddenLate && !event.some((entry) => recordedCallsOf([call], entry).length > 0);
    if (!isOwn) return `${call.method} ${call.path} was refused with ${call.status}, and that is no setup call of this session`;
  }
  return null;
}

/**
 * Every text of a case, with where its items come from: a setup may cite an actor of the
 * profile there. A control that the case designs can name one as well (`Approve as manager`).
 */
const allTextsOf = (testCase: TestCase): string => [
  ...textsOf(testCase), testCase.can_fail_rationale, ...testCase.steps.flatMap((step) => [...(step.sources ?? []), ...(step.items ?? []).flatMap(getItemSources)]),
  ...[...(testCase.ui_targets ?? []), ...testCase.steps.flatMap((step) => step.ui_targets ?? [])].flatMap(({ name, label }) => [name, label]),
].filter((text): text is string => typeof text === 'string').join('\n');

/** Why no setup of this case may change its actor, whoever that is; null when it may. */
function caseProblem({ testCase, rules }: SetupActorInput): string | null {
  const covered = [...(testCase.covers_rules ?? []), ...(testCase.design_targets ?? []).map((target) => target.rule_id)].map((id) => rules.get(id));
  if (covered.some((rule) => rule === undefined)) return 'nobody knows every rule that the case is about';
  if (covered.some((rule) => rule!.rule_kind === 'rbac')) return 'the case is about a permission';
  return refusalsOf(testCase).is_about_one ? 'the case is about a refusal' : null;
}

/** The actors that the documents let do what the setup does: by the permission rules that stand where its check items come from. */
function permittedInSetup(side: SpecSide, session: Session, { testCase, profile, rules }: SetupActorInput): string[][] {
  const setups = collectCaseItems(testCase).filter((item) => item.kind === 'setup');
  const checked = new Set(side.events.filter(({ type, node }) => type === 'assertion' && session.uses(node)).flatMap(({ node }) => idsIn(node)));
  const own = setups.filter((item) => checked.has(item.id));
  const ruleIds = (item: CaseCheckItem): string[] => [...rules.values()].filter((rule) => rule.rule_kind === 'rbac' && getItemSources(item).includes(rule.source)).map((rule) => rule.rule_id);
  return (own.length > 0 ? own : setups).flatMap((item) => ruleIds(item).map((id) => permittedActors({ covers_rules: [id], design_targets: [] }, rules, profile).all));
}

/** Why one actor may not stand in for another one, by what the customer says about the two; null when it may. */
function actorProblem(from: string, to: string, permitted: readonly string[][], { testCase, profile }: SetupActorInput): string | null {
  const named = actorsNamedIn(allTextsOf(testCase), profile, Object.keys(profile.actors)).find((actor) => actor === from || actor === to);
  if (named !== undefined) return `the case names ${JSON.stringify(named)}, so who acts is its own matter`;
  if (permitted.length === 0) return 'no permission rule of the documents says who may prepare this test';
  // The application refused somebody whom the documents let through. That is a finding, and another actor would hide it.
  if (permitted.some((actors) => actors.includes(from))) return `the documents let ${JSON.stringify(from)} do this, so the refusal is a finding`;
  if (!permitted.every((actors) => actors.includes(to))) return `the documents do not let ${JSON.stringify(to)} do this`;
  const [was, is] = [from, to].map((actor) => profile.actors[actor]?.attributes ?? {});
  const other = [...new Set([...Object.keys(was), ...Object.keys(is)])].sort().find((key) => was[key] !== is[key]);
  return other === undefined ? null : `the two actors belong to another ${other}`;
}

// ---------------------------------------------------------------- the two questions

/**
 * Why a fix may not sign in another actor in the setup of a test; null when every
 * condition holds. After a fix that was allowed the application refuses nothing any
 * more, so `isKnown` says that an earlier one made this very change.
 */
export function actorSwapProblem(before: { side: SpecSide; signIn: SignIn }, after: { side: SpecSide; signIn: SignIn }, input: SetupActorInput, isKnown = false): string | null {
  const reason = caseProblem(input);
  if (reason !== null) return reason;
  const [was, is] = [before, after].map(({ side, signIn }) => sessionOf(signIn, side, input));
  return was.leak ?? is.leak ?? (isKnown ? null : refusalProblem(before.side, before.signIn, was, input))
    ?? actorProblem(before.signIn.actor, after.signIn.actor, permittedInSetup(before.side, was, input), input);
}

export type SetupActorRepair = { actor: string; /** Who may stand in, by the documents and the profile. */ others: string[] };

/** The sign-in of a setup that was refused and that another actor may do; null when there is none, or more than one. */
export function repairableSetupActor(side: SpecSide, input: SetupActorInput): SetupActorRepair | null {
  if (caseProblem(input) !== null) return null;
  const found = side.events.flatMap(({ node }) => {
    const signIn = signInOf(node, side, input);
    if (signIn === null) return [];
    const session = sessionOf(signIn, side, input);
    if (session.leak !== null || refusalProblem(side, signIn, session, input) !== null) return [];
    const permitted = permittedInSetup(side, session, input);
    const others = Object.keys(input.profile.actors).sort().filter((actor) => actor !== signIn.actor && actorProblem(signIn.actor, actor, permitted, input) === null);
    return others.length > 0 ? [{ actor: signIn.actor, others }] : [];
  });
  return found.length === 1 ? found[0] : null;
}
