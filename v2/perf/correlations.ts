// `perf-correlations.json`: where the values of a replayed journey come from
// (real, Phase 4b of docs/adr/startup-onboarding-roadmap.md).
//
// A trace holds no value: no query value, no header value, no body and no token.
// A person says in this file how a load script gets each of them:
//
//   {
//     "version": 1,
//     "kind": "perf-correlations",
//     "auth": "profile",
//     "extractions": [
//       { "var": "order_id", "from_seq": 3, "source": "json", "path": "items[0].id" }
//     ],
//     "bindings": [
//       { "to_seq": 4, "in": "path", "segment": 3, "var": "order_id" },
//       { "to_surface": "api", "in": "header", "name": "authorization", "template": "Bearer {{auth_token}}" },
//       { "method": "GET", "to_path_template": "/api/orders", "in": "query", "name": "page", "value": 1 },
//       { "to_seq": 5, "in": "body", "json": { "order": "{{order_id}}", "quantity": 1 } }
//     ]
//   }
//
// - An extraction reads a variable from the answer of an earlier call: `source`
//   is `json` (`path`), `header` (`name`, optional `pattern`), `cookie` (`name`)
//   or `regex` (`pattern` with one group). The call is named by `from_seq`, by
//   `from_path_template` with `method` if only one call that is sent fits, or, for
//   the sign-in, by `from_auth`.
// - A binding fills one place of a call: `path` (`segment`, from 1), `query`,
//   `header` (`name`) or `body` (`json`, `form` or `text`). The value is a `var`,
//   an `env`, a constant `value`, or a `template` that joins them. Only a body may
//   hold line breaks and tabs.
// - `auth` signs in before the first call: `"profile"`, or the request itself.
//
// The file holds rules, never a captured value. Everything in it that could be a
// secret is refused: a token, a cookie, a password, a credential of a test
// account, and any constant for a name that says it is one. Such a value comes
// from an earlier answer (`var`) or from the environment (`env`) at run time.
// Errors name the field and never repeat its value.
import fs from 'node:fs';
import path from 'node:path';
import { isInsideFolder } from '../discovery/schema-intake.ts';
import { foldedWords, looksLikeToken } from '../discovery/routes.ts';
import { safeRoute } from '../discovery/safe-route.ts';
import { scrubSecrets } from '../orchestrator/actor-env.ts';
import { readOptionalRegularFileBytes } from '../orchestrator/safe-fs.ts';
import { parseStrictJson, prototypeKeyPath } from '../owner-answers.ts';
import { looksLikeSecretLiteral, nestedRegexProblem, UNSAFE_TEXT_RE } from '../profile.ts';
import { readExternalFileBytes } from '../requirements-intake.ts';
import { cleanPageText, safePageText } from '../visual-page-text.ts';
import { safeName } from './redact-trace.ts';
import { PERF_DIR, sha256Hex } from './store.ts';
import { PerfSynthError } from './types.ts';

export const CORRELATIONS_FILE = `${PERF_DIR}/perf-correlations.json`;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_RULES = 1_000;
const MAX_TEXT = 4_000;
const MAX_PATTERN = 200;
const MAX_DEPTH = 20;
/** A shorter credential is compared whole only: as a part it would match ordinary words. */
const MIN_PART_OF_CREDENTIAL = 6;

export type Reference = { var: string } | { env: string };
/** A text made of constants and references. */
export type Template = ReadonlyArray<string | Reference>;
/** JSON whose texts may hold references. A text that is one reference and nothing else keeps the type of the value. */
export type JsonNode =
  | { kind: 'constant'; value: null | boolean | number }
  | { kind: 'text'; text: Template }
  | { kind: 'list'; items: JsonNode[] }
  | { kind: 'object'; fields: Array<[string, JsonNode]> };
export type BodyRule =
  | { kind: 'json'; value: JsonNode }
  | { kind: 'form'; fields: Array<[string, Template]> }
  | { kind: 'text'; text: Template };

export type CallName = { seq: number } | { method: string; path_template: string };
export type ExtractionSource =
  | { source: 'json'; path: Array<string | number> }
  | { source: 'header'; name: string; pattern: string | null }
  | { source: 'cookie'; name: string }
  | { source: 'regex'; pattern: string };
/** `where` names the rule in a message. */
export type Extraction = { where: string; var: string; from: CallName | 'auth' } & ExtractionSource;
export type Binding = { where: string; to: CallName | { surface: 'web' | 'api' } } & (
  | { in: 'path'; segment: number; value: Template }
  | { in: 'query' | 'header'; name: string; value: Template }
  | { in: 'body'; body: BodyRule }
);
/** The sign-in request: a `POST` with the credentials as JSON, as in `auth.request` of a target profile. */
export type AuthRequestRule = { surface: 'web' | 'api'; path: string; user_field: string; secret_field: string; token_field: Array<string | number> | null };
export type Correlations = { auth: 'profile' | AuthRequestRule | null; extractions: Extraction[]; bindings: Binding[] };

export const NO_CORRELATIONS: Correlations = { auth: null, extractions: [], bindings: [] };

/** What a rule may refer to, and what it must not hold. */
export type RuleContext = {
  journey: string;
  /** Environment names a rule may use, and the name the script reads instead. */
  envNames: ReadonlyMap<string, string>;
  /** Credentials of the test accounts as they are set right now. */
  credentials: readonly string[];
};

/** Variables for anything else a journey needs at run time. */
export const VALUE_ENV_RE = /^QA_PERF_VALUE_[A-Z0-9_]{1,80}$/;
/** The variable that holds the token of the sign-in, when the profile or `token_field` names one. */
export const AUTH_TOKEN_VAR = 'auth_token';
const VAR_RE = /^[a-z][a-z0-9_]{0,39}$/;
const HTTP_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/;
const JSON_FIELD_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const APP_PATH_RE = /^\/[A-Za-z0-9_./-]{0,199}$/;
const REFERENCE_RE = /\{\{\s*(?:env\.([A-Z][A-Z0-9_]{0,99})|([a-z][a-z0-9_]{0,39}))\s*\}\}/g;
/** A name that says its value is a secret. */
const SECRET_NAME_RE =
  /token|jwt|session|(?:^|[^a-z])sid(?![a-z])|(?:^|[^a-z])auth(?!or(?!i[sz]))|bearer|secret|credential|csrf|xsrf|(?:api|access|private)[_-]?key|passw|pwd|cookie|signature|(?:^|[^a-z])(?:otp|pin)(?![a-z])/i;
/** Short words that other words contain (`inside`, `shopping`). In camelCase (`deskSid`, `pinCode`) only the split into words finds them. */
const SECRET_WORDS = ['sid', 'otp', 'pin'];
/** Names that lead from any object to its prototype. */
const PROTOTYPE_NAMES = ['__proto__', 'constructor', 'prototype'];
/** What may stand beside the reference of such a name. */
const SCHEME_RE = /^\s*(?:Bearer|Basic|Token|JWT|ApiKey|Digest)?\s*$/i;
const COOKIE_TEXT_RE = /set-cookie|;\s*(?:path|expires|max-age|domain|samesite)\s*=|;\s*(?:secure|httponly)\b/i;
/** `$token: String!` and `token: $token` in a GraphQL document name a type and a variable, no value. */
const GRAPHQL_RE = /^\s*(?:query|mutation|subscription|fragment)\b/;
const GRAPHQL_NAMES_RE = /\$\w+\s*:\s*\[*\w+[\]!]*|\w+\s*:\s*\$\w+/g;

function fail(message: string): never {
  throw new PerfSynthError(`perf-correlations.json is refused: ${message}`);
}

type Fields = Record<string, unknown>;

function object(value: unknown, where: string): Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : fail(`${where} must be an object`);
}

/** Refuse a field nobody reads: it would look like a rule that works. The name itself is not repeated, because it could be a pasted value. */
function onlyFields(item: Fields, allowed: readonly string[], where: string): void {
  if (Object.keys(item).some((key) => !allowed.includes(key))) fail(`${where} has an unknown field (allowed: ${allowed.join(', ')})`);
}

function text(value: unknown, max: number, where: string): string {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : fail(`${where} must be a text of 1 to ${max} characters`);
}

function surface(value: unknown, where: string): 'web' | 'api' {
  return value === 'web' || value === 'api' ? value : fail(`${where} must be web or api`);
}

function wholeNumber(value: unknown, min: number, where: string): number {
  return Number.isInteger(value) && (value as number) >= min ? (value as number) : fail(`${where} must be a whole number from ${min}`);
}

// ---------------------------------------------------------------- no secret in a constant

const withoutGraphqlNames = (constant: string): string => (GRAPHQL_RE.test(constant) ? constant.replace(GRAPHQL_NAMES_RE, ' ') : constant);
const holdsToken = (constant: string): boolean =>
  looksLikeSecretLiteral(withoutGraphqlNames(constant)) || constant.split(/[^A-Za-z0-9_=~-]+/).some(looksLikeToken);

function holdsCredential(constant: string, { credentials }: RuleContext): boolean {
  const parts = credentials.filter((value) => value.length >= MIN_PART_OF_CREDENTIAL);
  return credentials.includes(constant) || scrubSecrets(constant, parts) !== constant;
}

/** Whether a name says that its value is a secret. */
const saysSecret = (name: string): boolean => SECRET_NAME_RE.test(name) || foldedWords(name).some((word) => SECRET_WORDS.includes(word.replace(/\d+$/, '')));

/** A body may have several lines. Anywhere else a line break could start a header of its own. */
type Lines = 'one line' | 'lines';

/** Refuse a constant that could be a secret. It says yes too often rather than too seldom: `env` is always possible. */
function assertNoSecret(constant: string, context: RuleContext, where: string, lines: Lines = 'one line'): void {
  const refuse = (what: string): never =>
    fail(`${where} holds ${what}; the file has rules only, so take the value from an earlier answer ("var") or from the environment ("env")`);
  if (UNSAFE_TEXT_RE.test(lines === 'lines' ? constant.replace(/[\n\t]/g, ' ') : constant) || /\p{Cs}/u.test(constant)) fail(`${where} holds a control or an invisible character`);
  if (COOKIE_TEXT_RE.test(constant)) refuse('what looks like a cookie');
  if (holdsToken(constant)) refuse('what looks like a token or a credential');
  // The rules for page text cut the query off an address. Here it stays, and each part of it is read alone.
  const line = withoutGraphqlNames(constant).replace(/[?#&\s]+/g, ' ').trim();
  if (cleanPageText(line) !== line) refuse('a name with a secret value');
  if (holdsCredential(constant, context)) refuse('a credential of a test account');
}

/** A name that goes into the script as it is. */
function assertPlainName(name: string, context: RuleContext, where: string): void {
  assertNoSecret(name, context, where);
  if (safePageText(name) !== name) fail(`${where} is no plain name`);
}

const constants = (template: Template): string[] => template.filter((part) => typeof part === 'string');

/** For a name that says "secret", nothing but a scheme such as `Bearer` may be a constant. */
function assertReferenced(name: string, value: Template, where: string): void {
  if (!saysSecret(name)) return;
  if (value.length === 0) return;
  if (constants(value).length === value.length || !constants(value).every((part) => SCHEME_RE.test(part))) {
    fail(`${where} is a constant for a name that says it is secret; use "var" or "env"`);
  }
}

// ---------------------------------------------------------------- values

function variable(value: unknown, where: string): string {
  return typeof value === 'string' && VAR_RE.test(value) && !PROTOTYPE_NAMES.includes(value) ? value : fail(`${where} must be a variable name such as order_id`);
}

function environment(value: unknown, context: RuleContext, where: string): string {
  if (typeof value === 'string' && VALUE_ENV_RE.test(value)) return value;
  // The name is the script's own (`QA_ACTOR_MEMBER_USER`), never one the rule made up.
  return (typeof value === 'string' ? context.envNames.get(value) : undefined)
    ?? fail(`${where} must name a credential variable of an actor of the target profile, or QA_PERF_VALUE_<NAME>`);
}

function template(raw: string, context: RuleContext, where: string, lines?: Lines): Template {
  const parts: Array<string | Reference> = [];
  let rest = 0;
  for (const match of raw.matchAll(REFERENCE_RE)) {
    if (match.index > rest) parts.push(raw.slice(rest, match.index));
    parts.push(match[1] === undefined ? { var: variable(match[2], `a {{name}} in ${where}`) } : { env: environment(match[1], context, where) });
    rest = match.index + match[0].length;
  }
  if (rest < raw.length) parts.push(raw.slice(rest));
  if (constants(parts).some((part) => part.includes('{{'))) fail(`${where} holds "{{" without a name of a variable: write {{name}} or {{env.NAME}}`);
  for (const part of constants(parts)) assertNoSecret(part, context, where, lines);
  // Joined too, because a reference could split a name from its value.
  assertNoSecret(constants(parts).join(''), context, where, lines);
  return parts;
}

/** The value of a binding for one text: exactly one of `var`, `env`, `value` and `template`. */
function value(item: Fields, context: RuleContext, where: string): Template {
  const given = ['var', 'env', 'value', 'template'].filter((key) => Object.hasOwn(item, key));
  if (given.length !== 1) fail(`${where} needs exactly one of var, env, value and template`);
  switch (given[0]) {
    case 'var': return [{ var: variable(item.var, `${where}.var`) }];
    case 'env': return [{ env: environment(item.env, context, `${where}.env`) }];
    case 'value': {
      if (!['string', 'boolean', 'number'].includes(typeof item.value)) fail(`${where}.value must be a text, a number, true or false`);
      const constant = String(item.value);
      if (constant.length > MAX_TEXT || constant.includes('{{')) fail(`${where}.value must be a constant of at most ${MAX_TEXT} characters; use "template" for {{name}}`);
      assertNoSecret(constant, context, `${where}.value`);
      return constant === '' ? [] : [constant];
    }
    default: {
      const parts = template(text(item.template, MAX_TEXT, `${where}.template`), context, `${where}.template`);
      return constants(parts).length < parts.length ? parts : fail(`${where}.template holds no {{name}}; use "value" for a constant`);
    }
  }
}

function json(raw: unknown, name: string, context: RuleContext, where: string, depth = 0): JsonNode {
  if (depth > MAX_DEPTH) fail(`${where} is nested too deeply`);
  if (raw === null) return { kind: 'constant', value: null };
  if (typeof raw === 'boolean') return { kind: 'constant', value: raw };
  if (typeof raw === 'number') {
    if (saysSecret(name)) fail(`${where} is a constant for a name that says it is secret; use "{{variable}}"`);
    return { kind: 'constant', value: raw };
  }
  if (typeof raw === 'string') {
    if (raw.length > MAX_TEXT) fail(`${where} is longer than ${MAX_TEXT} characters`);
    const parts = template(raw, context, where, 'lines');
    assertReferenced(name, parts, where);
    return { kind: 'text', text: parts };
  }
  if (Array.isArray(raw)) return { kind: 'list', items: raw.map((item, index) => json(item, name, context, `${where}[${index}]`, depth + 1)) };
  return {
    kind: 'object',
    fields: Object.entries(object(raw, where)).map(([key, item], index): [string, JsonNode] => {
      assertPlainName(key, context, `the name of field ${index + 1} in ${where}`);
      // `{"token": {"value": 12345}}` is a constant for the outer name too.
      return [key, json(item, saysSecret(name) ? name : key, context, `${where}.${key}`, depth + 1)];
    }),
  };
}

function body(item: Fields, context: RuleContext, where: string): BodyRule {
  const given = ['json', 'form', 'text'].filter((key) => Object.hasOwn(item, key));
  if (given.length !== 1) fail(`${where} needs exactly one of json, form and text`);
  if (given[0] === 'json') return { kind: 'json', value: json(item.json, '', context, `${where}.json`) };
  if (given[0] === 'text') return { kind: 'text', text: template(text(item.text, MAX_TEXT, `${where}.text`), context, `${where}.text`, 'lines') };
  return {
    kind: 'form',
    fields: Object.entries(object(item.form, `${where}.form`)).map(([key, raw], index): [string, Template] => {
      assertPlainName(key, context, `the name of field ${index + 1} in ${where}.form`);
      const field = `${where}.form.${key}`;
      if (!['string', 'number', 'boolean'].includes(typeof raw) || String(raw).length > MAX_TEXT) fail(`${field} must be a text of at most ${MAX_TEXT} characters`);
      const parts = template(String(raw), context, field, 'lines');
      assertReferenced(key, parts, field);
      return [key, parts];
    }),
  };
}

// ---------------------------------------------------------------- calls and rules

const CALL_FIELDS = ['method'];

/** The call a rule is about: `<prefix>_seq`, or `<prefix>_path_template` with `method`. */
function call(item: Fields, prefix: 'from' | 'to', other: string, where: string): CallName | null {
  const given = [`${prefix}_seq`, `${prefix}_path_template`, other].filter((key) => Object.hasOwn(item, key));
  if (given.length !== 1) fail(`${where} needs exactly one of ${prefix}_seq, ${prefix}_path_template and ${other}`);
  if (Object.hasOwn(item, 'method') !== (given[0] === `${prefix}_path_template`)) fail(`${where} needs method with ${prefix}_path_template, and only there`);
  if (given[0] === other) return null;
  if (given[0] === `${prefix}_seq`) return { seq: wholeNumber(item[given[0]], 1, `${where}.${given[0]}`) };
  const pathTemplate = text(item[given[0]!], MAX_TEXT, `${where}.${given[0]}`);
  // In the spelling of the trace, so that nothing else can be in it either.
  if (!pathTemplate.startsWith('/') || safeRoute(pathTemplate) !== pathTemplate) fail(`${where}.${given[0]} must be a path_template of the trace`);
  if (typeof item.method !== 'string' || !/^[A-Z]{1,20}$/.test(item.method)) fail(`${where}.method must be a method such as GET`);
  return { method: item.method, path_template: pathTemplate };
}

/** `data.items[0].id` as the steps to it. */
function jsonPath(raw: unknown, context: RuleContext, where: string): Array<string | number> {
  const given = text(raw, MAX_PATTERN, where);
  if (!/^(?:[A-Za-z_$][\w$-]*|\[\d{1,6}\])(?:\.[A-Za-z_$][\w$-]*|\[\d{1,6}\])*$/.test(given)) fail(`${where} must be a path such as items[0].id`);
  assertNoSecret(given, context, where);
  const steps = [...given.matchAll(/([A-Za-z_$][\w$-]*)|\[(\d+)\]/g)].map((step) => step[1] ?? Number(step[2]));
  return steps.some((step) => PROTOTYPE_NAMES.includes(String(step))) ? fail(`${where} must not go through a prototype`) : steps;
}

// ---------------------------------------------------------------- the fixed text of a pattern

const ESCAPE = String.raw`\\(?:x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|[0-3][0-7]{1,2}|[4-7][0-7]|[^])`;
const QUANTIFIER = String.raw`(?:[*+?]|\{\d+(?:,\d*)?\})\??`;
/** One step of a pattern: an escape, a class, the start of a group, a quantifier (with the "." before it), or one character. */
const PATTERN_STEP_RE = new RegExp(String.raw`${ESCAPE}|\[(?:\\[^]|[^\]\\])*\]|\((?:\?(?:<\w+>|<?[=!]|[a-z-]*:))?|\.?${QUANTIFIER}|[^]`, 'g');
const CLASS_MEMBER_RE = new RegExp(`${ESCAPE}|[^]`, 'g');
/** What a pattern leaves open: `\d`, `.*`, a class. No text in a rule can hold this character. */
const OPEN = '\0';
/** An open part as a value: with the quotes and the scheme that belong to it. The group is a letter or digit that goes on with the value. */
const OPEN_VALUE_RE = /(?:\\*["'`])?\s*(?:\b(?:Bearer|Basic)\s+)?\0+(?:\\*["'`]|(?=([A-Za-z0-9]))|)/gi;
/** A marker of the cleaning rules, which they leave as it is where they expect a secret. */
const VALUE = '[REDACTED:key-value]';

/** The character an escape stands for. */
function unescaped(step: string): string {
  if (/^\\(?:x..|u....)$/.test(step)) return String.fromCharCode(parseInt(step.slice(2), 16));
  if (/^\\[0-7]{2,3}$/.test(step)) return String.fromCharCode(parseInt(step.slice(1), 8));
  if (/^\\[snrtvf]$/.test(step)) return ' ';
  return /^\\[dDwWSbBc0-7]$/.test(step) ? OPEN : step.slice(1);
}

type FixedText = {
  /** Every step that is no plain character stands for a gap. */
  apart: string;
  /** Without the steps that match nothing by themselves, so `a(?:)b`, `a{1}b` and `[a]b` are "ab". Only an open part is a gap. */
  joined: string;
  /** `joined`, outside the capture group and inside it. */
  outside: string;
  inside: string;
};

/** The characters a person wrote into a pattern, without its syntax. */
function fixedText(steps: readonly string[]): FixedText {
  const read: FixedText = { apart: '', joined: '', outside: '', inside: '' };
  /** For each open group whether it is the one that captures. */
  const groups: boolean[] = [];
  const add = (apart: string, joined: string): void => {
    read.apart += apart;
    read.joined += joined;
    read[groups.includes(true) ? 'inside' : 'outside'] += joined;
  };
  for (const step of steps) {
    if (step.startsWith('(')) {
      const name = /^\(\?<(\w+)>$/.exec(step)?.[1];
      const captures = step === '(' || name !== undefined;
      add(`${OPEN}${name ?? ''}${OPEN}`, '');
      if (captures) read.outside += OPEN;
      groups.push(captures);
    } else if (step === ')') {
      groups.pop();
      add(OPEN, '');
    } else if (step.startsWith('[') && step.length > 1) {
      const excludes = step[1] === '^';
      const members = (step.slice(excludes ? 2 : 1, -1).match(CLASS_MEMBER_RE) ?? []).map((member) => (member.length > 1 ? unescaped(member) : member)).join('').replace(/([^])-\1/g, '$1');
      add(`${OPEN}${members.replace(/[^]-[^]/g, OPEN)}${OPEN}`, !excludes && new Set(members).size === 1 ? members[0]! : OPEN);
    } else if (step === '|' || (step.length > 1 && step.startsWith('.'))) add(OPEN, OPEN);
    else if (/^(?:\\[bB]|[\^$*+?]|[*+?{].+)$/.test(step)) add(OPEN, '');
    else {
      const character = step.length > 1 ? unescaped(step) : step;
      add(character, character);
    }
  }
  return read;
}

/** Whether a text holds a name together with its secret value. A value that the pattern leaves open is none. */
function namesSecretValue(fixed: string): boolean {
  const line = fixed.replace(OPEN_VALUE_RE, (_, goesOn?: string) => (goesOn === undefined ? `${VALUE} ` : VALUE)).replace(/[?#&\s]+/g, ' ').trim();
  return cleanPageText(line).replace(/\[REDACTED:[a-z-]+\]/g, VALUE) !== line;
}

/** A pattern with one group, whose fixed text holds no secret: the text around a value, never the value. */
function pattern(raw: unknown, context: RuleContext, where: string): string {
  const given = text(raw, MAX_PATTERN, where);
  if (UNSAFE_TEXT_RE.test(given) || /\p{Cs}/u.test(given)) fail(`${where} holds a control or an invisible character`);
  let groups: number;
  try {
    // Alone first: a backslash at its end would take the "|" of the next line.
    new RegExp(given);
    groups = new RegExp(`${given}|`).exec('')!.length - 1;
  } catch {
    fail(`${where} is no regular expression`);
  }
  if (groups !== 1) fail(`${where} must have exactly one capture group, around the value`);
  const steps = given.match(PATTERN_STEP_RE)!;
  // The next check reads them as other languages do, where the class goes on, and would not see what follows.
  if (steps.some((step) => step === '[]' || step === '[^]')) fail(`${where} holds an empty class; write [\\s\\S] for any character`);
  const slow = nestedRegexProblem(given);
  if (slow) fail(`${where} ${slow}`);

  const refuse = (what: string): never => fail(`${where} holds ${what}; describe the text around the value instead, as briefly as possible`);
  const { apart, joined, outside, inside } = fixedText(steps);
  const texts = [given, ...[apart, joined].map((fixed) => fixed.replaceAll(OPEN, ' '))];
  if (texts.some((fixed) => holdsCredential(fixed.trim(), context))) refuse('a credential of a test account');
  if (texts.some((fixed) => COOKIE_TEXT_RE.test(fixed))) refuse('what looks like a cookie; use source "cookie"');
  // A comma ends a value, so `token=(\w+)&page` has none.
  if ([apart, joined].some((fixed) => holdsToken(fixed.replace(/\b(?:Bearer|Basic)\s+(?=\0)/gi, '').replaceAll(OPEN, ',')))) refuse('what looks like a token');
  if ([outside, inside].some(namesSecretValue)) refuse('a name with a secret value');
  return given;
}

function httpName(raw: unknown, context: RuleContext, where: string): string {
  if (typeof raw !== 'string' || !HTTP_NAME_RE.test(raw)) fail(`${where} must be a name`);
  assertPlainName(raw, context, where);
  return raw;
}

function extraction(raw: unknown, index: number, context: RuleContext): Extraction {
  const where = `extractions[${index}]`;
  const item = object(raw, where);
  const from = call(item, 'from', 'from_auth', where);
  if (from === null && item.from_auth !== true) fail(`${where}.from_auth must be true`);
  const fields = { json: ['path'], header: ['name', 'pattern'], cookie: ['name'], regex: ['pattern'] }[item.source as string];
  if (fields === undefined || !Object.hasOwn(item, 'source')) fail(`${where}.source must be json, header, cookie or regex`);
  onlyFields(item, ['var', 'from_seq', 'from_path_template', 'from_auth', ...CALL_FIELDS, 'source', ...fields], where);
  const common = { where, var: variable(item.var, `${where}.var`), from: from ?? ('auth' as const) };
  switch (item.source) {
    case 'json': return { ...common, source: 'json', path: jsonPath(item.path, context, `${where}.path`) };
    case 'regex': return { ...common, source: 'regex', pattern: pattern(item.pattern, context, `${where}.pattern`) };
    case 'cookie': return { ...common, source: 'cookie', name: httpName(item.name, context, `${where}.name`) };
    default: {
      if (/^set-cookie2?$/i.test(String(item.name))) fail(`${where} reads a cookie; use source "cookie" with its name`);
      return { ...common, source: 'header', name: httpName(item.name, context, `${where}.name`), pattern: item.pattern === undefined ? null : pattern(item.pattern, context, `${where}.pattern`) };
    }
  }
}

function binding(raw: unknown, index: number, context: RuleContext): Binding {
  const where = `bindings[${index}]`;
  const item = object(raw, where);
  const named = call(item, 'to', 'to_surface', where);
  const to = named ?? { surface: surface(item.to_surface, `${where}.to_surface`) };
  const target = ['to_seq', 'to_path_template', 'to_surface', ...CALL_FIELDS, 'in'];
  const values = ['var', 'env', 'value', 'template'];
  switch (item.in) {
    case 'path':
      onlyFields(item, [...target, 'segment', ...values], where);
      if (named === null) fail(`${where} fills a path, which needs to_seq or to_path_template`);
      // The script checks a value of the run in the same way. This one is known already.
      if (Object.hasOwn(item, 'value') && ['', '.', '..'].includes(String(item.value))) fail(`${where}.value is an empty or a dot segment, which leads to another path`);
      return { where, to, in: 'path', segment: wholeNumber(item.segment, 1, `${where}.segment`), value: value(item, context, where) };
    case 'query':
    case 'header': {
      onlyFields(item, [...target, 'name', ...values], where);
      const given = text(item.name, 100, `${where}.name`);
      assertPlainName(given, context, `${where}.name`);
      if (safeName(given, 'name') !== given || (item.in === 'header' && !HTTP_NAME_RE.test(given))) fail(`${where}.name must be a name of the trace`);
      const parts = value(item, context, where);
      assertReferenced(given, parts, where);
      return { where, to, in: item.in, name: item.in === 'header' ? given.toLowerCase() : given, value: parts };
    }
    case 'body':
      onlyFields(item, [...target, 'json', 'form', 'text'], where);
      if (named === null) fail(`${where} fills a body, which needs to_seq or to_path_template`);
      return { where, to, in: 'body', body: body(item, context, where) };
    default:
      return fail(`${where}.in must be path, query, header or body`);
  }
}

function auth(raw: unknown, context: RuleContext): Correlations['auth'] {
  if (raw === undefined) return null;
  if (raw === 'profile') return 'profile';
  if (typeof raw === 'string') fail('auth must be "profile" or an object');
  const item = object(raw, 'auth');
  onlyFields(item, ['surface', 'path', 'user_field', 'secret_field', 'token_field'], 'auth');
  const field = (name: 'user_field' | 'secret_field'): string => {
    const given = item[name];
    if (typeof given !== 'string' || !JSON_FIELD_RE.test(given) || PROTOTYPE_NAMES.includes(given) || holdsToken(given)) fail(`auth.${name} must be the name of a JSON field; the credentials come from the actor's environment variables`);
    return given;
  };
  if (typeof item.path !== 'string' || !APP_PATH_RE.test(item.path) || item.path.includes('//') || item.path.split('/').some((segment) => /^\.{1,2}$/.test(segment)) || holdsToken(item.path)) {
    fail('auth.path must be a path below the base path of the surface');
  }
  const [userField, secretField] = [field('user_field'), field('secret_field')];
  if (userField === secretField) fail('auth.secret_field must differ from user_field');
  return {
    surface: surface(item.surface, 'auth.surface'),
    path: item.path,
    user_field: userField,
    secret_field: secretField,
    token_field: item.token_field === undefined ? null : jsonPath(item.token_field, context, 'auth.token_field'),
  };
}

/** Check the content of the file. The first problem ends it: a file with one bad rule supplies no rule at all. */
export function readCorrelations(raw: unknown, context: RuleContext): Correlations {
  if (prototypeKeyPath(raw)) fail('it contains a prototype key');
  const file = object(raw, 'the file');
  onlyFields(file, ['version', 'kind', 'journey', 'auth', 'extractions', 'bindings'], 'the file');
  if (file.version !== 1 || file.kind !== 'perf-correlations') fail('version must be 1 and kind must be "perf-correlations"');
  if (file.journey !== undefined && file.journey !== context.journey) fail('it was written for another journey');
  const rules = (name: 'extractions' | 'bindings'): unknown[] => {
    const given = file[name] ?? [];
    return Array.isArray(given) && given.length <= MAX_RULES ? given : fail(`${name} must be a list of at most ${MAX_RULES} rules`);
  };
  const extractions = rules('extractions').map((item, index) => extraction(item, index, context));
  const twice = extractions.find((item, index) => extractions.findIndex((other) => other.var === item.var) !== index);
  if (twice) fail(`${twice.where}.var is set by an earlier extraction already`);
  return { auth: auth(file.auth, context), extractions, bindings: rules('bindings').map((item, index) => binding(item, index, context)) };
}

// ---------------------------------------------------------------- the file

/** Read the rules of a journey: the named file, else the one in the control folder, else none. */
export function loadCorrelations(given: string | undefined, folders: { workspaceDir: string; controlDir: string }, context: RuleContext): { rules: Correlations; sha256: string | null } {
  let bytes: Buffer | null;
  try {
    if (given === undefined) bytes = readOptionalRegularFileBytes(folders.controlDir, CORRELATIONS_FILE, { maxBytes: MAX_FILE_BYTES });
    else {
      const file = path.resolve(given);
      if (fs.lstatSync(file, { throwIfNoEntry: false }) === undefined) fail('the file does not exist');
      // An agent can write in the workspace, and these rules decide what is sent.
      if (isInsideFolder(file, [folders.workspaceDir])) fail('the file is inside the workspace, where an agent could have written it');
      bytes = readExternalFileBytes(file, '--correlations', [folders.workspaceDir, fs.realpathSync(folders.workspaceDir)], MAX_FILE_BYTES);
    }
  } catch (error) {
    if (error instanceof PerfSynthError) throw error;
    fail(`it is unreadable or unsafe (fail-closed): ${(error as Error).message}`);
  }
  if (bytes === null) return { rules: NO_CORRELATIONS, sha256: null };
  let raw: unknown;
  try {
    raw = parseStrictJson(bytes, 'the file');
  } catch (error) {
    fail((error as Error).message);
  }
  return { rules: readCorrelations(raw, context), sha256: sha256Hex(bytes) };
}
