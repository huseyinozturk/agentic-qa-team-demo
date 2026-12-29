// Who acts in a case and on which screens, read from fields and addresses only.
//
// Used by the plan (which cases belong together) and the atlas (which pages a
// packet needs). No word of any language is a hint here: a case that states
// neither an actor nor a route simply has none. One exception decides nothing but
// which pages stand in a prompt: `pageFocusOf` also reads the names of the actors.
import { signInActors, type TargetProfile } from '../../profile.ts';
import type { AtomicRule, TestCase } from '../../schemas.ts';
import type { RbacDesign } from '../../schemas-v3.ts';
import type { UiTarget } from '../../ui-targets.ts';
import { collectCaseItems } from '../mapping.ts';
import { textsOf } from './contract-slice.ts';
import { hashOf } from './shared.ts';

/** Whether a packet looks at pages without signing in: nobody can sign in, or its main actor cannot. */
export const seesAsVisitor = (packet: { primary_actor: string | null; actors: readonly string[] }): boolean =>
  packet.actors.length === 0 || (packet.primary_actor !== null && !packet.actors.includes(packet.primary_actor));

/** The surface of a case. Everything that is not `api` runs in a browser, as in every gate. */
export const caseKind = (testCase: TestCase): 'api' | 'web' => (testCase.type === 'api' ? 'api' : 'web');

/** The profile actor a rule means: by its name or its role, letter case aside. */
function profileActor(name: unknown, profile: TargetProfile): string | null {
  if (typeof name !== 'string') return null;
  const wanted = name.trim().toLowerCase();
  const actors = Object.entries(profile.actors ?? {});
  return (actors.find(([id]) => id.toLowerCase() === wanted) ?? actors.find(([, actor]) => actor.role?.toLowerCase() === wanted))?.[0] ?? null;
}

/** The actors of the permission rules of a case: those its design targets name, then those that a rule it covers allows. */
export function permittedActors(testCase: Pick<TestCase, 'covers_rules' | 'design_targets'>, rules: ReadonlyMap<string, AtomicRule>, profile: TargetProfile): { targeted: string[]; all: string[] } {
  const permission = (ruleId: string): RbacDesign | null => {
    const rule = rules.get(ruleId);
    return rule?.rule_kind === 'rbac' && rule.design ? rule.design as RbacDesign : null;
  };
  const targeted = (testCase.design_targets ?? []).filter((target) => permission(target.rule_id)).map((target) => profileActor(target.point, profile));
  const allowed = (testCase.covers_rules ?? []).flatMap((id) => permission(id)?.allowed_actors ?? []).map((name) => profileActor(name, profile));
  const known = (names: ReadonlyArray<string | null>): string[] => [...new Set(names)].filter((name): name is string => name !== null);
  return { targeted: known(targeted), all: known([...targeted, ...allowed]) };
}

/**
 * Who acts in a case, in this order: the actor its design targets name in a
 * permission rule, the actors that a permission rule it covers allows, the
 * default actor of the profile, the only actor that can sign in. A case has no
 * field for its actor, and nothing here guesses one from its text.
 */
export function actorsOf(testCase: TestCase, rules: ReadonlyMap<string, AtomicRule>, profile: TargetProfile): { primary: string | null; shown: string[] } {
  const evidence = permittedActors(testCase, rules, profile).all;
  const known = signInActors(profile);
  const fallback = profile.auth?.default_actor ?? (known.length === 1 ? known[0] : null);
  const primary = evidence[0] ?? fallback;
  // Without evidence any of them may be the one, so an author sees them all. An actor that cannot sign in is a visitor.
  const shown = [...new Set([...(primary === null ? [] : [primary]), ...(evidence.length > 0 ? evidence : known)])];
  return { primary, shown: shown.filter((name) => known.includes(name)) };
}

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The actors, of those that can sign in, whose name or role stands in a text as words: "a finance manager approves". The longest name takes its words. */
export function actorsNamedIn(text: string, profile: TargetProfile, among: readonly string[] = signInActors(profile)): string[] {
  const names = among.flatMap((actor) => [actor, profile.actors[actor].role ?? ''].map((name) => ({ actor, words: name.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').split(/[^\p{L}\p{N}]+/u).filter(Boolean) })))
    .filter(({ words }) => words.join('').length > 1).sort((a, b) => b.words.join('').length - a.words.join('').length);
  const found = new Map<string, number>();
  let rest = text;
  for (const { words } of names) {
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])${words.map(escaped).join('[\\s_-]*')}s?(?![\\p{L}\\p{N}_])`, 'giu');
    const at = rest.search(pattern);
    if (at < 0) continue;
    // One role can belong to several actors.
    for (const same of names) if (same.words.join(' ').toLowerCase() === words.join(' ').toLowerCase()) found.set(same.actor, Math.min(found.get(same.actor) ?? at, at));
    rest = rest.replace(pattern, (match) => ' '.repeat(match.length));
  }
  return [...found].sort((a, b) => a[1] - b[1]).map(([actor]) => actor);
}

/** Whose pages, and which, help to write one case. */
export type PageFocus = {
  /** Who acts in the case, as far as a rule, its text or the profile says; the most likely first. */
  actors: string[];
  /** Who else may act, because nothing in the case says who does. Empty when something does. */
  others: string[];
  routes: string[];
};

/**
 * The pages one case is about. Here the text of a case may name an actor, because
 * a wrong guess costs one page of a prompt. It decides neither which cases belong
 * together nor which pages are captured, compared or reported.
 */
export function pageFocusOf(testCase: TestCase, text: string, rules: ReadonlyMap<string, AtomicRule>, profile: TargetProfile): PageFocus {
  const { targeted, all } = permittedActors(testCase, rules, profile);
  const { primary, shown } = actorsOf(testCase, rules, profile);
  const known = signInActors(profile);
  const named = actorsNamedIn(text, profile);
  const permitted = all.filter((actor) => named.includes(actor));
  const lead = targeted.length > 0 ? targeted : permitted.length > 0 ? permitted : all.slice(0, 1);
  const actors = [...new Set([...lead, ...named])].filter((actor) => known.includes(actor));
  const routes = screensOf(testCase, profile).routes;
  if (actors.length > 0) return { actors, others: [], routes };
  const first = primary !== null && known.includes(primary) ? [primary] : shown;
  return { actors: first, others: shown.filter((actor) => !first.includes(actor)), routes };
}

const withoutQuery = (route: string): string => route.replace(/\?[^#]*/g, '').replace(/(?<=[^/#])\/+$/, '');

/** A route as the profile writes it, or cleaned up when the profile does not declare it; null for no route of the app. */
export function knownRoute(raw: string, declared: readonly string[]): string | null {
  const text = withoutQuery(raw.trim());
  if (!/^(?:\/(?!\/)|#\/)/.test(text)) return null;
  if (declared.includes(text)) return text;
  // `#/orders`, or `/orders` in an app whose routes stand behind a `#`.
  const hash = text.startsWith('#') ? text : `#${text}`;
  const same = declared.filter((route) => route.slice(route.indexOf('#')) === hash && route.includes('#'));
  if (same.length === 1) return same[0];
  return text.startsWith('#') ? `/${text}` : text;
}

/** The declared routes a text names, in the order it names them. `/` alone is too short to mean the start page. */
function routesInText(text: string, declared: readonly string[]): string[] {
  const found: Array<{ at: number; route: string }> = [];
  for (const route of declared) {
    if (route.length < 2) continue;
    // Documents write a hash route with and without what stands before the `#`.
    const hash = route.indexOf('#');
    const pattern = hash > 0 ? `(?:${escaped(route.slice(0, hash))})?${escaped(route.slice(hash))}` : escaped(route);
    const at = text.search(new RegExp(`(?<![\\p{L}\\p{N}/#_.-])${pattern}(?![\\p{L}\\p{N}/#_-])`, 'u'));
    if (at >= 0) found.push({ at, route });
  }
  return found.sort((a, b) => a.at - b.at || b.route.length - a.route.length).map(({ route }) => route);
}

/** Every route of a web case in the order of its steps. */
export function webScreens(testCase: TestCase, declared: readonly string[]): string[] {
  const known = (route: string | undefined): string[] => {
    const value = typeof route === 'string' ? knownRoute(route, declared) : null;
    return value === null ? [] : [value];
  };
  return [...new Set([
    ...testCase.steps.flatMap((step) => [...known(step.route), ...(step.ui_targets ?? []).flatMap((target) => known(target.route)), ...routesInText(step.action ?? '', declared)]),
    ...(testCase.ui_targets ?? []).flatMap((target) => known(target.route)),
  ])];
}

const HTTP_CALL_RE = /(?<![\p{L}\p{N}_])(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\/(?!\/)[^\s"'`,;)]*)/gu;
/** `{id}`, `:id`, `<id>`, a number or a uuid: the part of an address that names one record. */
const PARAMETER_RE = /^(?:\{.*\}?|:.+|<.*>?|\d+|[0-9a-f]{8}-[0-9a-f-]{27})$/i;

/** The resources an API case calls, each up to its first parameter. */
function apiScreens(testCase: TestCase): string[] {
  const texts = testCase.steps.flatMap((step) => [step.route ? `GET ${step.route}` : '', step.action ?? '']);
  return [...new Set(texts.flatMap((text) => [...text.matchAll(HTTP_CALL_RE)].map((match) => {
    const segments = withoutQuery(match[1].replace(/[.:!?]+$/, '')).split('/').slice(1);
    const parameter = segments.findIndex((segment) => PARAMETER_RE.test(segment));
    return `/${(parameter < 0 ? segments : segments.slice(0, parameter)).join('/')}`;
  })))];
}

/** The screen a case is about. The sign-in comes first in many cases and says nothing about them. */
export function screensOf(testCase: TestCase, profile: TargetProfile): { primary: string | null; routes: string[] } {
  const web = caseKind(testCase) === 'web';
  const routes = web ? webScreens(testCase, profile.target.routes ?? []) : apiScreens(testCase);
  const signIn = web ? profile.auth?.login_path : profile.auth?.request?.path;
  return { primary: routes.find((route) => route !== signIn) ?? routes[0] ?? null, routes };
}

/** A control a case designs, with the routes it can be on. */
export type DesignedControl = { role: string; name: string; routes: string[]; case_id: string };

/** The `ui_targets` of a case. One without a route belongs to the route of its step, or to every route of the case. */
export function designedControls(testCase: TestCase, declared: readonly string[]): DesignedControl[] {
  const all = webScreens(testCase, declared);
  const entry = (target: UiTarget, stepRoute?: string): DesignedControl[] => {
    const name = target.name ?? target.label;
    if (name === undefined) return [];
    const route = target.route ?? stepRoute;
    const known = route === undefined ? null : knownRoute(route, declared);
    return [{ role: target.role, name, routes: known === null ? all : [known], case_id: testCase.id }];
  };
  return [
    ...(testCase.ui_targets ?? []).flatMap((target) => entry(target)),
    ...testCase.steps.flatMap((step) => (step.ui_targets ?? []).flatMap((target) => entry(target, step.route))),
  ];
}

// ---------------------------------------------------------------- what a case says by name

const foldedText = (text: string): string => text.replace(/\s+/g, ' ').trim().toLowerCase();
/** Whether a text has a name in it as words of their own: "Save" in "Press Save", and not in "saved". */
const hasWords = (text: string, name: string): boolean => new RegExp(`(?<![\\p{L}\\p{N}_])${escaped(foldedText(name))}(?![\\p{L}\\p{N}_])`, 'u').test(foldedText(text));

/** The steps that a check is about. A check that names no item could belong to any of them. */
function stepsOfItems(testCase: TestCase, itemIds: ReadonlySet<string>): TestCase['steps'] {
  const own = testCase.steps.filter((step) => (step.items ?? []).some((item) => itemIds.has(item.id)));
  return own.length > 0 ? own : testCase.steps;
}
const targetNames = (targets: readonly UiTarget[] | undefined): string[] => (targets ?? []).flatMap(({ name, label }) => [name, label]).filter((name) => name !== undefined);

/**
 * Whether a case states the name of a control for a check: in the items the check names,
 * in the expected result of their step, or in the controls that the step or the case
 * designs. Such a name is a requirement, and another one on the page is a finding.
 */
export function statesControlName(testCase: TestCase, itemIds: readonly string[], name: string): boolean {
  const [ids, wanted] = [new Set(itemIds), foldedText(name)];
  const steps = stepsOfItems(testCase, ids);
  const ofItems = collectCaseItems(testCase).filter((item) => ids.has(item.id)).flatMap((item) => [item.text, ...(item.expected_value === undefined ? [] : [String(item.expected_value)])]);
  // A part of a word is enough in an item, which is one short sentence about this very check. A whole result names many things.
  return ofItems.some((text) => foldedText(text).includes(wanted))
    || steps.some((step) => typeof step.expected === 'string' && hasWords(step.expected, name))
    || [...targetNames(testCase.ui_targets), ...steps.flatMap((step) => targetNames(step.ui_targets))].some((target) => foldedText(target) === wanted || hasWords(target, name));
}

/** Whether the steps that a check is about, or the controls the case designs, have a name in their words. Without an item every step counts. */
export function statesName(testCase: TestCase, itemIds: readonly string[], name: string): boolean {
  if (foldedText(name) === '') return false;
  const steps = stepsOfItems(testCase, new Set(itemIds));
  return [
    ...steps.flatMap((step) => [step.action, step.expected, ...(step.items ?? []).map((item) => item.text), ...targetNames(step.ui_targets)]), ...targetNames(testCase.ui_targets),
  ].some((text) => typeof text === 'string' && hasWords(text, name));
}

const DIALOG_WORD_RE = /\b(?:dialog(?:ue)?|modal|drawer|pop-?up)s?\b/i;
/** Whether a case speaks of something that opens over the page. */
export const mentionsDialog = (testCase: TestCase): boolean => textsOf(testCase).some((text) => DIALOG_WORD_RE.test(text))
  || [...(testCase.ui_targets ?? []), ...testCase.steps.flatMap((step) => step.ui_targets ?? [])].some(({ role, name = '', label = '' }) => role === 'dialog' || role === 'alertdialog' || DIALOG_WORD_RE.test(`${name} ${label}`));

/** The case without what only earlier stages use. The hash of a packet still covers the whole case. */
export function compactCase(testCase: TestCase): Record<string, unknown> {
  const { status: _status, blocked_reason: _blocked, group: _group, design_targets: _targets, ...rest } = testCase;
  const empty = (value: unknown): boolean => value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);
  return Object.fromEntries(Object.entries({ ...rest, steps: rest.steps.map((step) => Object.fromEntries(Object.entries(step).filter(([, value]) => !empty(value)))) })
    .filter(([, value]) => !empty(value)));
}

/** One line of the prompt: the case and its file. */
export const caseLine = (testCase: TestCase, specPath: string): string => JSON.stringify({ spec_path: specPath, case: compactCase(testCase) });

/** The hash of a case with all its fields, as the ledger keeps it. */
export const caseSha256 = (testCase: TestCase): string => hashOf(testCase);
