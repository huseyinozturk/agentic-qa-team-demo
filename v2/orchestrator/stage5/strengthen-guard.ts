// The guard of the one round that makes a draft notice its event
// (docs/adr/stage5-95pct-visibility-and-stage7-sharding.md, EXP-P4-02).
//
// A draft that passes with its event and without it proves nothing. A model may then add
// checks of what the event brings about. It may add nothing else, and it may not say what
// to expect: every expected value stands in the case, in the very item that the check
// names. A value that somebody read from the application would turn whatever it does into
// the requirement.
//
// What a check may look at depends on the case. One for the web looks at an element of the
// page, `await expect(total, id).toHaveText('120.00')`. One for an API has no page: it looks
// at a field of an answer that the draft already holds, `expect(after.total, id).toBe('120.00')`.
//
// This guard and the one of the draft fix (draft-guard.ts) share no rule. That one keeps
// what a spec asserts as it is; this one lets it grow and keeps everything else.
import ts from 'typescript';
import type { CaseCheckItem, TestCase } from '../../schemas.ts';
import { parseSpecHeader } from '../../../runner/src/webflows.ts';
import { parse, shortCode } from '../audit-rework.ts';
import { callbackCall, memberOf, testRootsOf, unwrapped } from '../mapping-ast.ts';
import { collectCaseItems } from '../mapping.ts';
import { parseErrors, tokenText } from '../repair.ts';
import { STIMULUS_LABEL } from '../stimulus-gate.ts';
import { caseKind, statesControlName, statesName } from './case-facts.ts';
import { isStated } from './doc-bound.ts';
import { canonicalJson } from './shared.ts';
import { answerRead } from './spec-calls.ts';
import { folded, isFixture, locatorChain, optionsOf, specFacts, valuesOf, type Segment, type SpecFacts } from './spec-compare.ts';
import { stimulusSteps } from './spec-events.ts';

/** The most checks that one round may add. */
export const MAX_ADDED_CHECKS = 3;

export type StrengthenInput = { beforeSource: string; afterSource: string; testCase: TestCase };
/** `problems` is empty exactly when the additions may be tried. Passing the guard accepts nothing: the spec still has to notice its event. */
export type StrengthenVerdict = { ok: boolean; problems: string[] };

/** The items of a case that say what its event brings about. */
export const outcomeItems = (testCase: TestCase): CaseCheckItem[] => {
  const ids = new Set(testCase.stimulus_contract?.outcome_item_ids ?? []);
  return collectCaseItems(testCase).filter((item) => ids.has(item.id));
};

/** Whether an item says exactly what to expect. Only the check of such an item can show that a draft notices its event. */
export const statesExpectedValue = ({ expected_value: value }: Pick<CaseCheckItem, 'expected_value'>): boolean => value !== undefined && String(value).trim() !== '';

// ---------------------------------------------------------------- the two files

type TestBody = { statements: readonly ts.Statement[]; /** The place of the stimulus step among them. */ event: number };

/** The body of the test that holds the event as a statement of its own; null when the event stands anywhere else. */
function testBodyOf(sf: ts.SourceFile, marker: string): TestBody | null {
  const [step, ...others] = stimulusSteps(sf);
  if (step === undefined || others.length > 0 || step[0] !== `${STIMULUS_LABEL}${marker}`) return null;
  let statement: ts.Node = step[1];
  while (!ts.isBlock(statement.parent) && !ts.isSourceFile(statement.parent)) statement = statement.parent;
  const block = statement.parent;
  const call = callbackCall(block.parent);
  const callee = call && unwrapped(call.expression);
  // `test(...)` itself. A step, a hook or a loop around the event would run what is added in another way than the test.
  if (!ts.isBlock(block) || !callee || !ts.isIdentifier(callee) || !testRootsOf(sf).has(callee.text)) return null;
  return { statements: block.statements, event: block.statements.indexOf(statement as ts.Statement) };
}

/** Lines without the space at their end, without empty ones and without those that hold only a comment. */
const plainLines = (text: string): string => text.split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line !== '' && !/^\s*\/\//.test(line)).join('\n');

const without = (source: string, sf: ts.SourceFile, nodes: readonly ts.Node[]): string =>
  [...nodes].reverse().reduce((text, node) => text.slice(0, node.getStart(sf)) + text.slice(node.getEnd()), source);

// ---------------------------------------------------------------- one added check

/** Matchers that compare with a text or a number that the case states. */
const VALUE_MATCHERS: ReadonlySet<string> = new Set(['toContainText', 'toHaveCount', 'toHaveText', 'toHaveValue']);
const PAGE_MATCHERS: ReadonlySet<string> = new Set(['toHaveTitle', 'toHaveURL']);
const PRESENCE_MATCHERS: ReadonlySet<string> = new Set(['toBeHidden', 'toBeVisible']);
/** Matchers that compare a field of an answer with one value. */
const ANSWER_MATCHERS: ReadonlySet<string> = new Set(['toBe', 'toContain', 'toEqual']);
/** Ways to find an element by a text that a person reads or that the case can name. */
const NAMED_BY: ReadonlySet<string> = new Set(['getByAltText', 'getByLabel', 'getByPlaceholder', 'getByRole', 'getByTestId', 'getByText', 'getByTitle']);

/** A text that stands there as it is and says something; null for every other expression. */
const literalText = (node: ts.Expression | undefined): string | null => (node !== undefined && ts.isStringLiteralLike(node) && node.text.trim() !== '' ? node.text : null);

/** What a part of a locator looks for, as literals; null when anything else decides it. */
function partOf({ method, args }: Segment): { role: string | null; name: string | null } | null {
  const [first, second, ...rest] = args;
  const text = literalText(first && unwrapped(first));
  const options = optionsOf(second);
  if (!NAMED_BY.has(method) || text === null || options === null || rest.length > 0) return null;
  const isExact = [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(options.get('exact')?.kind ?? ts.SyntaxKind.TrueKeyword);
  if (!isExact || [...options.keys()].some((key) => key !== 'exact' && !(key === 'name' && method === 'getByRole'))) return null;
  if (method !== 'getByRole') return { role: null, name: text };
  const name = options.has('name') ? literalText(options.get('name')) : null;
  return options.has('name') && name === null ? null : { role: text, name };
}

/** A figure with everything that belongs to it: `120.00`, `-5`, `2026-12-29`, `14:30`. */
const FIGURE_RE = /(?<![\p{L}\p{N}])[-+\u2212]?\d+(?:[.,:/-]\d+)*/gu;

/**
 * Whether an item states a text. The item alone: another one may state the same words
 * about something else. And a figure as a whole: `120` is no statement of `120.00`,
 * because a check that looks for it accepts `120.50` as well.
 */
function isStatedBy({ id, kind, text, expected_value: value }: CaseCheckItem, expected: string): boolean {
  const whole = (said: string): string => said.replace(FIGURE_RE, (figure) => (expected.includes(figure) ? figure : '\u2026'));
  const own = { id, kind, text: whole(text), ...(value === undefined ? {} : { expected_value: whole(String(value)) }) };
  return isStated({ title: '', steps: [{ kind: 'check', action: '', sources: [], items: [own] }] } as unknown as TestCase, expected);
}

type Judge = { testCase: TestCase; items: ReadonlyMap<string, CaseCheckItem>; facts: SpecFacts; /** The draft without what was added. */ before: SpecFacts };

const isNameStated = ({ testCase }: Judge, itemId: string, name: string): boolean => statesName(testCase, [itemId], name) || statesControlName(testCase, [itemId], name) || isStated(testCase, name);
/** A role is stated by a control that the case designs, or as a word. */
const isRoleStated = ({ testCase }: Judge, role: string, name: string): boolean =>
  [...(testCase.ui_targets ?? []), ...testCase.steps.flatMap((step) => step.ui_targets ?? [])].some((target) => target.role === role && [target.name, target.label].some((text) => text !== undefined && folded(text) === folded(name)))
  || isStated(testCase, role);

/** Why a check may not look at this element; null when it is a locator of the draft, or one that the case names. */
function subjectProblem(subject: ts.Expression, matcher: string, expected: string | null, itemId: string, judge: Judge): string | null {
  const { facts } = judge;
  const said = shortCode(tokenText(subject, facts.sf));
  const isPage = (e: ts.Expression): boolean => ts.isIdentifier(e) && e.text === 'page' && valuesOf(e, facts).length > 0 && valuesOf(e, facts).every(isFixture);
  if (PAGE_MATCHERS.has(matcher)) return isPage(subject) ? null : `${matcher} needs the page of the test, not ${said}`;

  // What is written here has to be stated by the case. A locator that the draft declared was judged with the draft.
  const written: Segment[] = [];
  let base = subject;
  for (let member = ts.isCallExpression(base) ? memberOf(base.expression) : null; member !== null; member = ts.isCallExpression(base) ? memberOf(base.expression) : null) {
    written.unshift({ method: member.key, args: (base as ts.CallExpression).arguments });
    base = member.object;
  }
  const chain = locatorChain(subject, facts);
  const isDeclared = ts.isIdentifier(base) && !isPage(base) && locatorChain(base, facts).segments.length > 0;
  if (chain.segments.length === 0 || !(isDeclared || (isPage(base) && written.length > 0))) return `${said} is neither a locator that the draft declares nor one of the page that the case names`;
  for (const segment of written) {
    const part = partOf(segment);
    if (part === null) return `${said}: an added locator uses getByRole, getByLabel, getByText and their like, each with literal texts and nothing else`;
    if (part.name !== null && !isNameStated(judge, itemId, part.name)) return `${said}: the case does not state ${JSON.stringify(part.name)}`;
    if (part.role !== null && part.name === null && !isStated(judge.testCase, part.role)) return `${said}: the case names no ${part.role}`;
    if (part.role === null && expected !== null && folded(part.name!).includes(folded(expected))) return `${said} finds its element by the very text that it then expects`;
  }
  if (!PRESENCE_MATCHERS.has(matcher)) return null;
  const last = partOf(chain.segments.filter(({ method }) => NAMED_BY.has(method)).at(-1) ?? { method: '', args: [] });
  if (last === null || last.role === null || last.name === null) return `${matcher} needs an element with a role and a name, and ${said} has none`;
  return isNameStated(judge, itemId, last.name) && isRoleStated(judge, last.role, last.name) ? null : `${said}: the case does not state a ${last.role} ${JSON.stringify(last.name)}`;
}

type AddedCheck = { subject: ts.Expression; label: ts.Expression; matcher: string; values: readonly ts.Expression[] };

/** A check that is written out, so that nothing can hide in it: no .not, .soft, .poll or .resolves and no cast. Null for every other statement. */
function addedCheck(statement: ts.Statement, isAwaited: boolean, facts: SpecFacts): AddedCheck | null {
  const whole = ts.isExpressionStatement(statement) ? statement.expression : null;
  const call = whole !== null && isAwaited ? (ts.isAwaitExpression(whole) ? whole.expression : null) : whole;
  if (!call || !ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression) || call.questionDotToken || call.expression.questionDotToken) return null;
  const { expression: actual, name: { text: matcher } } = call.expression;
  if (!ts.isCallExpression(actual) || actual.questionDotToken || !ts.isIdentifier(actual.expression) || actual.expression.text !== 'expect' || valuesOf(actual.expression, facts).length > 0 || actual.arguments.length !== 2) return null;
  const [subject, label] = actual.arguments;
  return { subject, label, matcher, values: call.arguments };
}

/** Why a statement is no check that this round may add; null when it is one. */
function additionProblem(statement: ts.Statement, judge: Judge): string | null {
  const { testCase, items, facts } = judge;
  const isApi = caseKind(testCase) === 'api';
  const said = shortCode(tokenText(statement, facts.sf));
  const check = addedCheck(statement, !isApi, facts);
  if (check === null) return `${said} is not of the form ${isApi ? "expect(<answer>, '<item id>')" : "await expect(<locator>, '<item id>')"}.<matcher>(<literal>)`;
  const item = items.get(literalText(check.label) ?? '');
  if (item === undefined) return `${said} has to carry the id of one outcome item of the case: ${[...items.keys()].join(', ')}`;
  return isApi ? answerCheckProblem(check, item, said, judge) : elementCheckProblem(check, item, said, judge);
}

const NO_LITERAL = 'the expected value has to be one literal, and nothing that the test reads or calculates';

/** Why a check of an element may not be added. */
function elementCheckProblem({ subject, matcher, values: [value, ...options] }: AddedCheck, item: CaseCheckItem, said: string, judge: Judge): string | null {
  if (PRESENCE_MATCHERS.has(matcher)) return value === undefined ? subjectProblem(subject, matcher, null, item.id, judge) : `${said}: ${matcher} takes no option here`;
  if (!VALUE_MATCHERS.has(matcher) && !PAGE_MATCHERS.has(matcher)) return `${said}: a check that is added may use ${[...VALUE_MATCHERS, ...PRESENCE_MATCHERS, ...PAGE_MATCHERS].join(', ')}`;
  const expected = value !== undefined && matcher === 'toHaveCount' ? (ts.isNumericLiteral(value) ? value.text : null) : literalText(value);
  if (expected === null || options.length > 0) return `${said}: ${NO_LITERAL}`;
  if (!isStatedBy(item, expected)) return `${said}: item ${item.id} does not state ${JSON.stringify(expected)}`;
  return subjectProblem(subject, matcher, expected, item.id, judge);
}

/** How a text, a number or a boolean that stands there as it is can be stated; empty for every other expression. `120.00` is stated by "120.00" and by 120. */
function literalForms(node: ts.Expression | undefined, sf: ts.SourceFile): string[] {
  const text = literalText(node);
  if (node === undefined || text !== null) return text === null ? [] : [text];
  if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) return [String(node.kind === ts.SyntaxKind.TrueKeyword)];
  const isNegative = ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken;
  const figure = isNegative ? node.operand : node;
  return ts.isNumericLiteral(figure) ? [figure.getText(sf), figure.text].map((form) => `${isNegative ? '-' : ''}${form}`) : [];
}

/** The name at which a read of a field starts: `after` in `after.items[0].total`. Null when a call, a cast, `?.`, `??` or a key that only a run would tell stands in it. */
function rootOfRead(expr: ts.Expression): ts.Identifier | null {
  let e = expr;
  while (!ts.isIdentifier(e)) {
    const isField = ts.isPropertyAccessExpression(e) ? ts.isIdentifier(e.name) : ts.isElementAccessExpression(e) && (ts.isStringLiteral(e.argumentExpression) || ts.isNumericLiteral(e.argumentExpression));
    if (!isField || (e as ts.PropertyAccessExpression | ts.ElementAccessExpression).questionDotToken) return null;
    e = (e as ts.PropertyAccessExpression | ts.ElementAccessExpression).expression;
  }
  return e;
}

/** Why a check of an answer may not be added. The field it reads needs no proof: a check that does not notice the event is thrown away. */
function answerCheckProblem({ subject, matcher, values: [value, ...options] }: AddedCheck, item: CaseCheckItem, said: string, { facts, before }: Judge): string | null {
  if (!ANSWER_MATCHERS.has(matcher)) return `${said}: a check that is added may use ${[...ANSWER_MATCHERS].join(', ')}`;
  const forms = literalForms(value, facts.sf);
  if (forms.length === 0 || options.length > 0) return `${said}: ${NO_LITERAL}`;
  if (!forms.some((form) => isStatedBy(item, form))) return `${said}: item ${item.id} does not state ${JSON.stringify(forms[0])}`;
  const root = rootOfRead(subject);
  const isAnswer = root !== null && before.bindings.has(root.text) && answerRead(subject, facts) !== null;
  return isAnswer ? null : `${said}: ${shortCode(tokenText(subject, facts.sf))} is no field of an answer that the draft already holds under one name`;
}

// ---------------------------------------------------------------- the verdict

/** Whether a new text of a blind draft only adds checks that the case itself states, after the event. */
export function checkStrengthening({ beforeSource, afterSource, testCase }: StrengthenInput): StrengthenVerdict {
  const refuse = (...problems: string[]): StrengthenVerdict => ({ ok: false, problems });
  const broken = parseErrors(afterSource);
  if (broken.length > 0) return refuse(`the new text does not parse: ${broken[0]}`);
  const [before, after] = [parse(beforeSource), parse(afterSource)];
  const marker = testCase.stimulus_contract?.stimulus_marker ?? '';
  const [was, is] = [testBodyOf(before, marker), testBodyOf(after, marker)];
  if (was === null) return refuse('the event of the draft is no statement of the test itself, so nobody can tell what runs after it');
  if (is === null) return refuse('the event has to stay where it is');

  const added: ts.Statement[] = [];
  let next = 0;
  is.statements.forEach((statement) => {
    const original = was.statements[next];
    if (original !== undefined && tokenText(original, before) === tokenText(statement, after)) next += 1;
    else added.push(statement);
  });
  if (next < was.statements.length) return refuse(`a statement of the draft is missing or changed: ${shortCode(tokenText(was.statements[next], before))}`);
  if (added.length === 0 && beforeSource === afterSource) return refuse('the answer adds nothing');

  const rest = without(afterSource, after, added);
  const kept = parse(rest);
  const isSame = plainLines(rest) === plainLines(beforeSource) && tokenText(kept, kept) === tokenText(before, before)
    && canonicalJson(parseSpecHeader(afterSource)) === canonicalJson(parseSpecHeader(beforeSource));
  const problems = [
    ...(isSame ? [] : ['apart from the added checks the file has to stay as it is, word for word']),
    ...(added.length === 0 ? ['no check was added'] : added.length > MAX_ADDED_CHECKS ? [`${added.length} statements were added, and ${MAX_ADDED_CHECKS} is the limit`] : []),
    ...(added.some((statement) => is.statements.indexOf(statement) < is.event) ? ['a check that is added has to stand after the event'] : []),
  ];
  const judge: Judge = { testCase, items: new Map(outcomeItems(testCase).map((item) => [item.id, item])), facts: specFacts(after), before: specFacts(before) };
  problems.push(...added.map((statement) => additionProblem(statement, judge)).filter((problem) => problem !== null));
  return { ok: problems.length === 0, problems };
}
