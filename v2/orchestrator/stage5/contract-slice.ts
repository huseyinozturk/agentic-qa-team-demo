// The part of the customer's own API documents that the cases of a packet need
// (docs/adr/stage5-packet-decomposition.md, amendment of 28 December 2026).
//
// An author that sees no document guesses the names of an answer. Here it gets
// the sections of the endpoints its cases name: headed sections of a Markdown or
// text file, or the operations of an OpenAPI 3 or Swagger 2 file. A case seldom
// names the calls that only set it up, so every other documented endpoint has one
// short line with the names of its fields. What a refused request answers stands in
// most documents once, far from the endpoints, so that part comes along, too. A
// workspace without such documents has
// no slice, and nobody asks the running application instead: an address that is
// tried out may change data.
//
// Pure apart from reading the workspace, and without a model. The same documents
// and cases give the same text. What the parsers do not understand gives no
// constraint; they never guess one, because a later check relies on them.
import YAML from 'yaml';
import { prototypeKeyPath } from '../../owner-answers.ts';
import type { TestCase } from '../../schemas.ts';
import { plainObjects, readJsonFile, readOptionalRegularFileBytes, walkRegularFiles } from '../safe-fs.ts';
import { byteLength, BYTES_PER_TOKEN, byText, estimateTokens, hashOf, isPlainObject, safeLine, scrubbed, sha256 } from './shared.ts';

/** The most a slice may take, however large the window of the model is. */
export const MAX_CONTRACT_SLICE_TOKENS = 3_000;
/** Less room than this shows no section that helps. */
export const MIN_CONTRACT_SLICE_TOKENS = 60;
/** The most that the one-line index of all endpoints takes of a slice, its heading included. */
export const MAX_ENDPOINT_INDEX_TOKENS = 600;
/** The part of a small slice that the index may take before the sections have their answers and rules. */
const ENDPOINT_INDEX_SHARE = 0.3;

const DOCS_DIR = 'inputs/docs';
const TEXT_FILE_RE = /\.(?:md|markdown|mdx|txt)$/i;
const SCHEMA_FILE_RE = /\.(?:json|ya?ml)$/i;
const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_SCHEMA_BYTES = 5 * 1024 * 1024;
const MAX_FILES = 200;
const MAX_ENDPOINTS = 5_000;
/** Longer lines are text or data, no heading, rule or label. It also bounds every pattern below. */
const MAX_LINE_CHARS = 1_000;
const MAX_SCHEMA_DEPTH = 6;
const MAX_SCHEMA_FIELDS = 200;
const MAX_SHAPES_PER_SECTION = 2;
/** Endpoints that a draft calls and that get a section of their own. */
const MAX_CALLED_ENDPOINTS = 8;
/** The most that the error answer all endpoints share takes of a slice, its title included. */
export const MAX_ERROR_ANSWER_TOKENS = 250;
/** The part of a small slice that it may take. */
const ERROR_ANSWER_SHARE = 0.25;

export type ConstraintKind =
  | 'required' | 'min-length' | 'max-length' | 'minimum' | 'maximum' | 'exclusive-minimum' | 'exclusive-maximum'
  | 'min-items' | 'max-items' | 'multiple-of' | 'enum' | 'pattern' | 'format' | 'status';

export type ContractConstraint = {
  method: string;
  path: string;
  /** Where the field stands. `body` is the request; `unknown` when the document does not say. */
  in: 'body' | 'query' | 'path' | 'header' | 'response' | 'unknown';
  /** Dot path of the field; null for a status code. */
  field: string | null;
  kind: ConstraintKind;
  value: string | number | boolean | Array<string | number | boolean>;
  /** `quote` stands word for word in the text of the slice. */
  source: { file: string; line: number | null; pointer: string | null; quote: string };
};

export type ContractSection = {
  method: string;
  path: string;
  file: string;
  line: number | null;
  format: 'markdown' | 'openapi';
  text: string;
  truncated: boolean;
  /** Dot paths of the 2xx JSON answer that `text` shows, `items[].id` for the elements of a list. */
  response_paths: string[];
  constraints: ContractConstraint[];
  /** The cases that name this endpoint. */
  case_ids: string[];
};

export type ContractSlice = {
  text: string;
  /** Covers the text and the whole files of its sections, so any edit of them asks for new work. Of the shared error answer and the index only the text counts. */
  sha256: string;
  tokens: number;
  truncated: boolean;
  sources: Array<{ file: string; sha256: string }>;
  sections: ContractSection[];
  /** Documented endpoints of the cases that had no room. */
  omitted_endpoints: string[];
  /** Everything the documents state. `text` is a part of it, and a check must not take "not shown" for "not stated". */
  documents: ContractDocuments;
};

// ---------------------------------------------------------------- addresses

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;
const METHOD = `(?:${METHODS.join('|')})`;
/** `POST /jobs`, `GET, HEAD /jobs/{id}`, `PUT: https://example.test/jobs/:id`. Markup is gone before. */
const ENDPOINT_RE = new RegExp(`(?<![\\p{L}\\p{N}_])(${METHOD}(?:\\s{0,3}[,/|]\\s{0,3}${METHOD}){0,6})(?:\\s{0,3}:)?\\s{1,4}((?:https?://[^\\s/"'<>]{1,200})?/(?!/)[^\\s"',;)\\]|]{0,300})`, 'gu');
const BARE_PATH_RE = /(?<![\p{L}\p{N}_/.:#<-])(\/(?!\/)[\p{L}\p{N}_{}<>$:.~%/-]{1,300})/gu;
/** The part of an address that names one record: `{id}`, `:id`, `<id>`, `[id]`, `${id}`, a number, a uuid. */
const PARAMETER_RE = /^(?:\$?\{.*\}|:.+|<.*>|\[.+\]|\*|\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
/** What stands before the resources in many APIs, and what documents often leave out. */
const COMMON_PREFIX_RE = /^(?:api|rest|v\d{1,3}(?:\.\d{1,3})?)$/i;

const withoutMarkup = (text: string): string => text.replace(/[`*]/g, '');

/** The path of an address without its host, query and punctuation of the sentence around it. */
function cleanPath(raw: string): string {
  const path = raw.replace(/^https?:\/\/[^/]*/i, '').replace(/[?#].*$/s, '').replace(/[.,:;!)\]]+$/, '').replace(/(?<=[^/])\/+$/, '');
  return path === '' ? '/' : path;
}
const segmentsOf = (path: string): string[] => path.split('/').filter((segment) => segment !== '');

/** One spelling of an address, for a key or a comparison: every parameter is `{}`. */
export const normalizedPath = (path: string): string => `/${segmentsOf(cleanPath(path)).map((segment) => (PARAMETER_RE.test(segment) ? '{}' : segment)).join('/')}`;

export type EndpointRef = { method: string; path: string };

/** Every `METHOD /address` that a text names. */
export function endpointsIn(text: string): EndpointRef[] {
  return [...withoutMarkup(text).matchAll(ENDPOINT_RE)].flatMap((match) => match[1].split(/[^A-Z]+/).filter(Boolean).map((method) => ({ method, path: cleanPath(match[2]) })));
}

/** How well a documented address fits one of a case: its literal segments, or -1 when it is another address. */
function pathFit(documented: string, wanted: string, prefixes: readonly string[]): number {
  const [doc, given] = [segmentsOf(documented), segmentsOf(wanted)];
  const compare = (a: readonly string[], b: readonly string[]): number => {
    if (a.length !== b.length) return -1;
    let literal = 0;
    for (const [i, segment] of a.entries()) {
      const partial = /^([^{}]*)\{[^{}]*\}([^{}]*)$/.exec(segment);
      if (PARAMETER_RE.test(segment) || (partial !== null && b[i].startsWith(partial[1]) && b[i].endsWith(partial[2]))) continue;
      if (segment !== b[i]) return -1;
      literal += 1;
    }
    return literal * 2;
  };
  const same = compare(doc, given);
  if (same >= 0 || doc.length === given.length) return same;
  // One of them carries a base path that the other leaves out. An unknown extra segment is another resource.
  const [longer, shorter] = doc.length > given.length ? [doc, given] : [given, doc];
  const extra = longer.slice(0, longer.length - shorter.length);
  if (!extra.every((segment) => COMMON_PREFIX_RE.test(segment)) && !prefixes.some((prefix) => prefix === `/${extra.join('/')}`)) return -1;
  const rest = longer.slice(extra.length);
  const fit = longer === doc ? compare(rest, given) : compare(doc, rest);
  return fit <= 0 ? -1 : fit - 1;
}

// ---------------------------------------------------------------- what the documents hold

/** A piece of a section that is shown whole or not at all. A lower priority number is shown first. */
type Block = {
  priority: number;
  text: string;
  line: number | null;
  responsePaths: string[];
  constraints: Array<Omit<ContractConstraint, 'method' | 'path'>>;
  /** The schema or example that a line names as the 2xx answer. */
  responseShape?: string;
  /** Dot paths of the request body that the block describes. */
  requestFields: string[];
  /** Names that may be fields of the body: nothing says whether they are of the request or the answer. */
  maybeRequestFields: string[];
};

type Endpoint = EndpointRef & { file: string; line: number | null; lastLine: number | null; format: 'markdown' | 'openapi'; prefixes: string[]; blocks: Block[] };
/** An object a document describes under its own heading. `json` is the block its paths come from. */
type Shape = { name: string; file: string; line: number; blocks: Block[]; paths: string[]; json: Block };

/** What the documents of a workspace describe, whatever a prompt has room for. */
export type ContractDocuments = { endpoints: readonly Endpoint[]; shapes: readonly Shape[] };

export type ContractIndex = ContractDocuments & {
  files: Array<{ file: string; sha256: string }>;
  /** Changes with every document, the statement inventory included. */
  sha256: string;
  statements: ReadonlyMap<string, { file: string; line: number }>;
  /** What a refused request answers, where a document says it once for all its endpoints. At most one per file. */
  errors: readonly ErrorAnswer[];
  /** Files that could not be used, in words for a warning. */
  problems: string[];
};

const PRIORITY = { heading: 0, answer: 1, rule: 2, detail: 3, prose: 4 } as const;

const block = (priority: number, text: string, line: number | null, more: Partial<Block> = {}): Block => ({ priority, text, line, responsePaths: [], constraints: [], requestFields: [], maybeRequestFields: [], ...more });

// ---------------------------------------------------------------- JSON as documents write it

type JsonShape = { kind: 'object'; fields: Map<string, JsonShape> } | { kind: 'array'; item: JsonShape | null } | { kind: 'value'; type: string };

const JSON_TOKEN_RE = /\s+|\/\/[^\n]*|\/\*(?:[^*]|\*(?!\/))*\*\/|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\.{3}|…|[{}[\]:,;|?]|[^\s{}[\]:,;|?"'…]+/y;

/**
 * The keys of a JSON example. Documents write comments, `...`, trailing commas
 * and names of types into them, so this reads more than JSON. Null for anything
 * that is no object or list.
 */
export function jsonExampleShape(text: string): JsonShape | null {
  const tokens: string[] = [];
  JSON_TOKEN_RE.lastIndex = 0;
  for (let at = 0; at < text.length; at = JSON_TOKEN_RE.lastIndex) {
    const match = JSON_TOKEN_RE.exec(text);
    if (match === null) return null;
    const [token] = match;
    if (!/^(?:\s|\/\/|\/\*|\.{3}$|…$)/.test(token)) tokens.push(token);
  }
  let at = 0;
  const isWord = (token: string | undefined): boolean => token !== undefined && !/^[{}[\]:,;|?]$/.test(token);
  const merged = (a: JsonShape, b: JsonShape): JsonShape => {
    if (a.kind === 'object' && b.kind === 'object') {
      const fields = new Map(a.fields);
      for (const [key, value] of b.fields) fields.set(key, fields.has(key) ? merged(fields.get(key)!, value) : value);
      return { kind: 'object', fields };
    }
    if (a.kind === 'array' && b.kind === 'array') return { kind: 'array', item: a.item && b.item ? merged(a.item, b.item) : a.item ?? b.item };
    return a.kind === 'value' ? b : a;
  };
  const value = (depth: number): JsonShape => {
    if (depth > 20) throw new RangeError('nested too deeply');
    const token = tokens[at];
    let shape: JsonShape;
    if (token === '{') {
      at += 1;
      const fields = new Map<string, JsonShape>();
      while (tokens[at] !== '}') {
        if (tokens[at] === ',' || tokens[at] === ';') {
          at += 1;
          continue;
        }
        if (!isWord(tokens[at])) throw new SyntaxError('a key is missing');
        const key = tokens[at].replace(/^(["'])(.*)\1$/s, '$2');
        at += tokens[at + 1] === '?' ? 2 : 1;
        if (tokens[at] !== ':') throw new SyntaxError('a colon is missing');
        at += 1;
        const field = value(depth + 1);
        // A key with a dot or a bracket would read as a path.
        if (key !== '' && !/[.[\]]/.test(key)) fields.set(key, field);
      }
      at += 1;
      shape = { kind: 'object', fields };
    } else if (token === '[') {
      at += 1;
      let item: JsonShape | null = null;
      while (tokens[at] !== ']') {
        if (tokens[at] === ',') {
          at += 1;
          continue;
        }
        const next = value(depth + 1);
        item = item === null ? next : merged(item, next);
      }
      at += 1;
      shape = { kind: 'array', item };
    } else if (isWord(token)) {
      while (isWord(tokens[at]) && tokens[at + 1] !== ':') at += 1;
      shape = { kind: 'value', type: /^["']/.test(token) ? 'string' : /^-?\d/.test(token) ? 'number' : token };
    } else {
      throw new SyntaxError('a value is missing');
    }
    if (tokens[at] !== '|') return shape;
    at += 1;
    return merged(shape, value(depth + 1));
  };
  try {
    const shape = value(0);
    return at === tokens.length && shape.kind !== 'value' ? shape : null;
  } catch {
    return null;
  }
}

function shapePaths(shape: JsonShape, prefix = ''): string[] {
  if (shape.kind === 'value') return [];
  if (shape.kind === 'array') return shape.item === null || shape.item.kind === 'value' ? (prefix === '' ? ['[]'] : []) : [...(prefix === '' ? ['[]'] : []), ...shapePaths(shape.item, `${prefix}[]`)];
  return [...shape.fields].flatMap(([key, value]) => {
    const path = prefix === '' ? key : `${prefix}.${key}`;
    return [path, ...shapePaths(value, path)];
  });
}

// ---------------------------------------------------------------- rules in words

const NUMBER = '(-?\\d{1,15}(?:,\\d{3})*(?:\\.\\d{1,10})?)';
const CURRENCY = '(?:[$€£¥₺₹]\\s?)?';
const LENGTH = '(?:characters?|chars?)\\b';
/** What may follow a bound of a value. Another word ("5 MB", "3 attachments") counts something else. */
const BOUND_END = '(?![\\d.,]*\\d)(?=\\s*(?:$|[,.;:)\\]|]|(?:and|or|to|inclusive|exclusive)\\b|\\(|[A-Z]{3}\\b))';
const TOKEN = '(?:`[^`]{1,60}`|"[^"]{1,60}"|\'[^\']{1,60}\')';
const TOKEN_LIST = `${TOKEN}(?:\\s{0,3}(?:,\\s{0,3}(?:or|and)\\b|,|\\\\?\\||/|\\bor\\b|\\band\\b)\\s{0,3}${TOKEN}){1,40}`;

const RULES = {
  lengthRange: new RegExp(`(?<![\\d.-])(\\d{1,7})\\s{0,2}(?:-|–|—|\\.\\.\\.?|to|and)\\s{0,2}(\\d{1,7})\\s{0,2}${LENGTH}`, 'i'),
  lengthMax: [new RegExp(`(?:max(?:imum)?(?: of)?|at most|up to|<=|≤)\\s{0,2}(\\d{1,7})\\s{0,2}${LENGTH}`, 'i'), new RegExp(`(?<![\\d.-])(\\d{1,7})\\s{0,2}${LENGTH}\\s{0,2}(?:max(?:imum)?|or (?:less|fewer))\\b`, 'i'), /\bmax(?:imum)?[ _-]?len(?:gth)?\s{0,2}(?:of|is|:|=)?\s{0,2}(\d{1,7})\b/i],
  lengthMin: [new RegExp(`(?:min(?:imum)?(?: of)?|at least|>=|≥)\\s{0,2}(\\d{1,7})\\s{0,2}${LENGTH}`, 'i'), new RegExp(`(?<![\\d.-])(\\d{1,7})\\s{0,2}${LENGTH}\\s{0,2}(?:min(?:imum)?|or more)\\b`, 'i'), /\bmin(?:imum)?[ _-]?len(?:gth)?\s{0,2}(?:of|is|:|=)?\s{0,2}(\d{1,7})\b/i],
  between: new RegExp(`\\bbetween\\s{1,2}${CURRENCY}${NUMBER}\\s{1,2}and\\s{1,2}${CURRENCY}${NUMBER}${BOUND_END}`, 'i'),
  range: new RegExp(`(?<![\\d.,/-])${CURRENCY}${NUMBER}\\s{0,2}(?:–|—|\\.\\.\\.?|to)\\s{0,2}${CURRENCY}${NUMBER}${BOUND_END}`, 'i'),
  minimum: new RegExp(`(?:>=|≥|\\bat least|\\bmin(?:imum)?(?: value)?(?: of| is)?:?)\\s{0,2}${CURRENCY}${NUMBER}${BOUND_END}`, 'i'),
  maximum: new RegExp(`(?:<=|≤|\\bat most|\\bup to|\\bmax(?:imum)?(?: value)?(?: of| is)?:?)\\s{0,2}${CURRENCY}${NUMBER}${BOUND_END}`, 'i'),
  above: new RegExp(`(?:(?<![-=>])>(?![=>])|\\b(?:greater|more|higher|larger) than)\\s{0,2}${CURRENCY}${NUMBER}${BOUND_END}`, 'i'),
  below: new RegExp(`(?:(?<![<])<(?![=<-])|\\b(?:less|lower|smaller) than)\\s{0,2}${CURRENCY}${NUMBER}${BOUND_END}`, 'i'),
  listAfterCue: new RegExp(`\\b(?:one of|allowed(?: values)?|enum|possible values)\\s{0,2}(?:are|is)?\\s{0,2}[:=(]?\\s{0,2}(${TOKEN_LIST})`, 'i'),
  listAlone: new RegExp(`^\\s{0,4}(?:(?:string|enum)\\b[\\s:(]{0,4})?(${TOKEN_LIST})[\\s).]{0,4}$`, 'i'),
} as const;

/** Phrases that turn a comparison around, as the plain bound they mean. */
const TURNED: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:must|may|can|should|shall) ?not exceed\b|\bcannot exceed\b|\bnot exceeding\b|\b(?:no|not|never) (?:be )?(?:more|greater|higher|larger|longer) than\b/gi, 'at most'],
  [/\b(?:no|not|never) (?:be )?(?:less|fewer|lower|smaller|shorter) than\b/gi, 'at least'],
];
/** Words after which a comparison describes the refused input, or only some requests. */
const EXCEPTION_RE = /\b(?:if|when|while|unless|except|without|only|not|never|cannot|reject\w*|refus\w*|invalid|fail\w*|errors?|returns?|results? in|defaults?|forbidden)\b|n't\b|[→⇒]|[-=]>|\b[45]\d\d\b/i;

const numberOf = (text: string): number => Number(text.replaceAll(',', ''));

type Rule = { kind: ConstraintKind; value: ContractConstraint['value'] };

/** The value of a quoted token. Documents also write a text with its own quotes into code: `"draft"`. */
const unquoted = (token: string): string => token.slice(1, -1).trim().replace(/^(["'])(.+)\1$/, '$2');

/** The bounds one clause states without a condition. Fewer than it means, never one it does not mean. */
function rulesOfClause(raw: string): Rule[] {
  let clause = raw.replace(/\b(?:otherwise|or else|else)\b.*$/is, '');
  for (const [pattern, meaning] of TURNED) clause = clause.replace(pattern, meaning);
  if (EXCEPTION_RE.test(clause)) return [];
  const rules: Rule[] = [];
  const list = RULES.listAfterCue.exec(clause) ?? RULES.listAlone.exec(clause);
  if (list !== null) rules.push({ kind: 'enum', value: [...list[1].matchAll(new RegExp(TOKEN, 'g'))].map(([token]) => unquoted(token)) });
  const text = clause.replace(/[`*]/g, '');
  if (/\brequired\b/i.test(text) && !/\b(?:optional|conditional\w*)\b/i.test(text)) rules.push({ kind: 'required', value: true });
  const format = /\bYYYY-MM-DD(?:THH:mm:ss\S{0,10})?\b/.exec(text)?.[0] ?? (/\bISO[ -]?8601\b/i.test(text) ? 'ISO 8601' : null);
  if (format !== null) rules.push({ kind: 'format', value: format });
  if (list !== null) return rules;

  const lengthRange = RULES.lengthRange.exec(text);
  const maxLength = lengthRange?.[2] ?? RULES.lengthMax.map((pattern) => pattern.exec(text)?.[1]).find(Boolean);
  const minLength = lengthRange?.[1] ?? RULES.lengthMin.map((pattern) => pattern.exec(text)?.[1]).find(Boolean);
  if (minLength !== undefined) rules.push({ kind: 'min-length', value: Number(minLength) });
  if (maxLength !== undefined) rules.push({ kind: 'max-length', value: Number(maxLength) });
  // A clause about characters has no bound of a value: "at least 3 and at most 80 characters".
  if (new RegExp(`\\d\\s{0,2}${LENGTH}`, 'i').test(text) || maxLength !== undefined || minLength !== undefined) {
    return rules;
  }
  const range = RULES.between.exec(text) ?? RULES.range.exec(text);
  if (range !== null) return numberOf(range[1]) <= numberOf(range[2]) ? [...rules, { kind: 'minimum', value: numberOf(range[1]) }, { kind: 'maximum', value: numberOf(range[2]) }] : rules;
  for (const [kind, pattern] of [['minimum', RULES.minimum], ['maximum', RULES.maximum], ['exclusive-minimum', RULES.above], ['exclusive-maximum', RULES.below]] as const) {
    const match = pattern.exec(text);
    if (match !== null) rules.push({ kind, value: numberOf(match[1]) });
  }
  return rules;
}

/** Clauses end at `;` or at the end of a sentence, but not inside code or a number. */
const clausesOf = (text: string): string[] => text.split(/;|(?<=[^\s.])\.(?=\s|$)/).map((clause) => clause.trim()).filter(Boolean);

function rulesOfText(text: string): Rule[] {
  const found = new Map<ConstraintKind, Rule>();
  const clashing = new Set<ConstraintKind>();
  for (const rule of clausesOf(text).flatMap(rulesOfClause)) {
    const earlier = found.get(rule.kind);
    if (earlier && JSON.stringify(earlier.value) !== JSON.stringify(rule.value)) clashing.add(rule.kind);
    found.set(rule.kind, rule);
  }
  // Two different values for one bound: the text means something this does not understand.
  return [...found.values()].filter(({ kind }) => !clashing.has(kind));
}

const CODE = '([2-5]\\d\\d)(?!\\d|[.,]\\d)';
/** `\x60` is the backtick. */
const STATUS_RES: readonly RegExp[] = [
  // `400 INVALID_AMOUNT`
  new RegExp(`[\\x60*]${CODE}\\s{1,2}[A-Za-z]`, 'g'),
  // HTTP 404, status code: 409, Response `201`, returns **422**
  new RegExp(`\\b(?:HTTP(?:/\\d(?:\\.\\d)?)?|status(?: codes?)?|responses?|returns?|errors?)[\\x60*]{0,3}\\s{0,2}:?[\\x60*]{0,3}\\s{0,2}[\\x60*]{0,3}${CODE}(?!\\s{0,2}(?:characters?|chars?|items?|ms)\\b)`, 'gi'),
  // | 404 | ... and - `404`: ...
  new RegExp(`^\\s{0,8}(?:[-*+]\\s{1,4}|\\|\\s{0,3})[\\x60*]{0,3}${CODE}[\\x60*]{0,3}\\s{0,3}(?:\\||:|[–—-])`, 'g'),
];

/** Status codes a line writes as such. A number alone in a sentence is a value, also when it looks like a code. */
function statusCodesOf(line: string): number[] {
  const codes = STATUS_RES.flatMap((pattern) => [...line.matchAll(pattern)].map((match) => Number(match[1])));
  // **Errors:** `400`, `401`, `409`
  if (/\b(?:errors?|status(?: codes?)?|responses?|returns?)\b[`*]{0,3}\s{0,2}:/i.test(line)) codes.push(...[...line.matchAll(/`([2-5]\d\d)`/g)].map((match) => Number(match[1])));
  return [...new Set(codes)];
}

// ---------------------------------------------------------------- Markdown and text

const FIELD_NAME_RE = /^[A-Za-z_$][\w$-]*(?:\[\])?(?:\.[A-Za-z_$][\w$-]*(?:\[\])?)*$/;
const fieldName = (raw: string): string | null => {
  const name = raw.replace(/[`*]/g, '').replace(/\s*(?:\((?:required|optional)\)|\*)\s*$/i, '').trim().replace(/\?$/, '');
  return FIELD_NAME_RE.test(name) && name.length <= 100 ? name : null;
};

const cellsOf = (row: string): string[] => row.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map((cell) => cell.trim());
const isTableRow = (line: string): boolean => line.length <= MAX_LINE_CHARS && /^\s{0,3}\|/.test(line);

type Line = { text: string; number: number };
type Location = ContractConstraint['in'];

function locationOf(text: string): Location | null {
  const plain = withoutMarkup(text);
  if (/\b(?:response|returns?|answer)\b/i.test(plain)) return 'response';
  if (/\bquery\b/i.test(plain)) return 'query';
  if (/\bpath param/i.test(plain) || /\burl param/i.test(plain)) return 'path';
  if (/\bheaders?\b/i.test(plain)) return 'header';
  if (/\b(?:body|payload|request|fields)\b/i.test(plain)) return 'body';
  return null;
}

const LIST_ITEM_RE = /^\s{0,12}(?:[-*+]|\d{1,3}[.)])\s/;
const wordsOf = (text: string): string[] => text.trim().split(/\s+/);

/**
 * Where the fields after a line stand, when the line is a label: `**Request body**`,
 * `Response 201:`, or the words right above a table, an example or a list. Null for a
 * list item and for a sentence, which can speak of a response among the fields of a
 * request: "- `callback_url`: gets the response later".
 */
function labelLocation(line: string, next: string | null): Location | null {
  if (LIST_ITEM_RE.test(line) || line.length > 300) return null;
  const plain = withoutMarkup(line).trim();
  if (next !== null && !LIST_ITEM_RE.test(next)) return locationOf(plain);
  const lead = /^\s*(?:\*\*|__)(.{1,80}?)(?:\*\*|__)/.exec(line)?.[1] ?? /^([^:]{1,80}):(?:\s|$)/.exec(plain)?.[1] ?? plain;
  if (wordsOf(lead).length <= 6 && !/[.!?]$/.test(lead)) return locationOf(lead);
  // A sentence introduces a list with its first words: "Returns the job with these fields."
  return next === null ? null : locationOf(wordsOf(plain).slice(0, 4).join(' '));
}

/** What a block under a heading or a label is: what the client sends, what comes back, or the answer to a refusal. */
type Side = 'request' | 'response' | 'error';

/** A label that starts with the name of the request: "Example request body, answers `201`:" is about what is sent. */
const REQUEST_LABEL_RE = /^(?:(?:example|sample|full|minimal|typical|json|the|a)\s+){0,3}(?:(?:request|input)(?:\s+(?:body|payload|example|sample|json|data|format|schema|fields?|parameters?))*|(?:body|payload)(?:\s+(?:example|sample|json|schema|fields?|parameters?))*)\s*(?=$|[,;:(–—-])/i;
const NO_BODY_RE = /\b(?:no|without(?: an?| any)?)\s+(?:(?:request|json)\s+){0,2}(?:body|payload)\b|\b(?:body|payload)\b\W{0,4}(?:is\s+)?(?:none|empty|not\s+(?:required|needed|used|expected))\b/i;

/**
 * The side that a heading or a label names: `**Request body** (all required)`,
 * `Response 201:`, `#### Errors`. Null for a list item and for a sentence, which
 * can speak of both sides. A bare "Body" is of the side it stands under.
 */
function sideOfLabel(line: string, under: Side | null): Side | null {
  if (LIST_ITEM_RE.test(line) || line.length > 300 || NO_BODY_RE.test(line)) return null;
  const plain = withoutMarkup(line).trim();
  const lead = /^\s*(?:\*\*|__)(.{1,80}?)(?:\*\*|__)/.exec(line)?.[1] ?? /^([^:]{1,80}):(?:\s|$)/.exec(plain)?.[1] ?? plain;
  const name = withoutMarkup(lead).trim().replace(/:$/, '');
  if (wordsOf(name).length > 8 || /[.!?]$/.test(name)) return null;
  if (REQUEST_LABEL_RE.test(name)) return under !== null && under !== 'request' && !/\b(?:request|input)\b/i.test(name) ? null : 'request';
  if (/\berrors?\b/i.test(name)) return 'error';
  if (/\b(?:responses?|returns?|answers?|result|output)\b/i.test(name)) return 'response';
  return wordsOf(name).length <= 6 && /\brequest\b/i.test(name) ? 'request' : null;
}

/** The names of a table or a list as fields of the request, as far as their place says so. A label that is missing leaves it to `isField`. */
const requestNames = (names: string[], where: Location, isField: boolean): Partial<Block> =>
  where === 'body' || (where === 'unknown' && isField) ? { requestFields: names } : where === 'unknown' ? { maybeRequestFields: names } : {};

function tableBlocks(rows: readonly Line[], file: string, location: Location): Block[] {
  const [head, rule] = rows;
  const separated = rule !== undefined && /^[\s|:-]+$/.test(rule.text) && rule.text.includes('-');
  if (!separated) return rows.map((row) => block(PRIORITY.rule, row.text, row.number));
  const headers = cellsOf(head.text).map((cell) => withoutMarkup(cell).toLowerCase());
  const body = rows.slice(2).map((row) => ({ row, cells: cellsOf(row.text) }));
  const named = headers.findIndex((header) => /^(?:field|name|param(?:eter)?|property|attribute|key|argument)s?\b/.test(header));
  const field = named >= 0 ? named : body.length > 0 && body.every(({ cells }) => /^`[^`]+`$/.test(cells[0] ?? '') && fieldName(cells[0]) !== null) ? 0 : -1;
  const required = headers.findIndex((header) => /^(?:required|mandatory|req\.?)\??$/.test(header));
  const place = headers.findIndex((header) => /^(?:in|location|where)$/.test(header));
  return [
    block(PRIORITY.rule, `${head.text}\n${rule.text}`, head.number),
    ...body.map(({ row, cells }) => {
      const source = { file, line: row.number, pointer: null, quote: row.text.trim() };
      const constraints: Block['constraints'] = statusCodesOf(row.text).map((value) => ({ in: 'response', field: null, kind: 'status', value, source }));
      const name = field < 0 ? null : fieldName(cells[field] ?? '');
      if (name !== null) {
        const where = (place >= 0 ? locationOf(cells[place]) : null) ?? location;
        const rules = cells.flatMap((cell, i) => (i === field || i === required || i === place || /^defaults?$/.test(headers[i] ?? '') ? [] : rulesOfText(cell)));
        if (required >= 0 && /^(?:yes|y|true|required|✓|✔|✅|x)$/i.test(withoutMarkup(cells[required] ?? '').trim())) rules.push({ kind: 'required', value: true });
        const seen = new Map<string, Rule>(rules.map((entry) => [`${entry.kind} ${JSON.stringify(entry.value)}`, entry]));
        for (const entry of seen.values()) constraints.push({ in: where, field: name, ...entry, source });
        // A column of code words under another heading can also be a list of error codes.
        return block(PRIORITY.rule, row.text, row.number, { constraints, ...requestNames([name], where, named >= 0) });
      }
      return block(PRIORITY.rule, row.text, row.number, { constraints });
    }),
  ];
}

/** A list line or a sentence: its field is the one it starts with, or the only known one it names. */
function lineBlock(line: Line, file: string, location: Location, knownFields: ReadonlySet<string>): Block {
  const { text } = line;
  if (text.length > MAX_LINE_CHARS) return block(PRIORITY.prose, text, line.number);
  const source = { file, line: line.number, pointer: null, quote: text.trim() };
  const constraints: Block['constraints'] = statusCodesOf(text).map((value) => ({ in: 'response', field: null, kind: 'status', value, source }));
  const add = (field: string, rules: Rule[]): void => {
    for (const rule of rules) constraints.push({ in: location, field, ...rule, source });
  };
  const item = /^\s{0,12}(?:[-*+]|\d{1,3}[.)])\s{1,4}(?:`([^`]{1,100})`|\*\*`?([^*`]{1,100})`?\*\*|([A-Za-z_$][\w$.[\]-]{0,99})(?=\s{0,2}(?:\(|:)))(.*)$/.exec(text);
  const listed = item === null ? null : fieldName(item[1] ?? item[2] ?? item[3]);
  let names: Partial<Block> = {};
  if (item !== null && listed !== null) {
    // `title` (string, required): 3-80 characters
    const rest = item[4].replace(/^\s*[:–—-]\s*/, '');
    const type = /^\s*\(([^()]{0,200})\)\s*[:–—-]?\s*(.*)$/.exec(rest);
    const parts = type === null ? [rest] : [...type[1].split(','), type[2]];
    const rules = [...new Map(parts.flatMap(rulesOfText).map((rule) => [`${rule.kind} ${JSON.stringify(rule.value)}`, rule])).values()];
    add(listed, rules);
    names = requestNames([listed], location, type !== null || rules.length > 0);
  } else {
    for (const clause of clausesOf(text)) {
      const names = [...clause.matchAll(/`([^`]{1,100})`/g)].map((match) => match[1]).filter((name) => knownFields.has(name));
      if (new Set(names).size === 1) add(names[0], rulesOfText(clause.replace(`\`${names[0]}\``, '')).filter(({ kind }) => kind !== 'enum'));
    }
  }
  return block(constraints.some(({ kind }) => kind !== 'status') ? PRIORITY.rule : /[`\d]/.test(text) ? PRIORITY.detail : PRIORITY.prose, text, line.number, { constraints, ...names });
}

/** Whether a line of a table or a list says something about a field. */
const speaksOfField = (entry: Block): boolean => entry.requestFields.length > 0 || entry.maybeRequestFields.length > 0 || entry.constraints.some(({ field }) => field !== null);

/** A line that begins with a status, such as `HTTP 201 Created`, `Status: 400` or `- 200`. */
const STATUS_LEAD_RE = /^(?:[-*+]\s+)?(?:HTTP(?:\/\d(?:\.\d)?)?|status|codes?|[\s:=-])*[1-5]\d\d\b/i;
/** A sentence that begins with what the call answers: "Returns the created order". One that only speaks of it, such as "What you write is returned", does not. */
const ANSWER_LEAD_RE = /^(?:[-*+]\s+)?(?:the\s+)?(?:returns?|responses?|answers?)\b/i;

type FenceMeaning = { answer: 'success' | 'error' | 'request' | 'none'; json: string | null };

/**
 * Whether a fence is a 2xx answer or a request: by its own first line, else by the line
 * above it, else by the heading or label it stands under. That one comes first while
 * its own block is still `awaited`: "**Request body**", a sentence about the fields, and
 * then the example. A line that begins with a status or with what the call returns names
 * the block below it all the same. A block nobody labels is an answer only of a GET.
 */
function fenceMeaning(content: string, info: string, label: string, method: string, under: Side | null = null, awaited = false): FenceMeaning {
  const first = content.trimStart().split('\n', 1)[0].slice(0, MAX_LINE_CHARS);
  const afterHead = (): string => /\n\s*\n([\s\S]*)$/.exec(content)?.[1] ?? '';
  const status = /^HTTP\/\d(?:\.\d)?\s+([1-5])\d\d\b/.exec(first);
  if (status !== null) return { answer: status[1] === '2' ? 'success' : 'error', json: afterHead() };
  if (new RegExp(`^${METHOD}\\s`).test(first)) return { answer: 'request', json: afterHead() };
  if (/^(?:json[5c]?|jsonc|javascript|js|typescript|ts|http)?$/i.test(info) === false) return { answer: 'none', json: null };
  const plain = withoutMarkup(label).trim();
  const bySide: FenceMeaning | null = under === null ? null : { answer: under === 'response' ? 'success' : under, json: content };
  if (REQUEST_LABEL_RE.test(plain) && (under === null || under === 'request' || /\b(?:request|input)\b/i.test(plain))) return { answer: 'request', json: content };
  const isStatusLead = STATUS_LEAD_RE.test(plain);
  if (bySide !== null && awaited && !plain.endsWith(':') && !isStatusLead && !(under === 'request' && ANSWER_LEAD_RE.test(plain))) return bySide;
  const codes = [...plain.matchAll(/(?<![\p{L}\p{N}.,-])([1-5])\d\d(?![\p{L}\p{N}]|[.,]\d)/gu)].map((match) => match[1]);
  const answer = /\b(?:responses?|returns?|returned|answers?|result|output)\b/i.test(plain);
  const request = /\b(?:request|payload|body|input|send|parameters?)\b/i.test(plain);
  if (codes.length > 0 && (answer || !request || isStatusLead)) return { answer: codes.every((code) => code === '2') ? 'success' : codes.every((code) => code !== '2') ? 'error' : 'none', json: content };
  if (/\berrors?\b/i.test(plain)) return { answer: 'error', json: content };
  if (answer) return { answer: 'success', json: content };
  if (request && (under === null || under === 'request')) return { answer: 'request', json: content };
  if (bySide !== null) return bySide;
  return { answer: method === 'GET' ? 'success' : 'none', json: content };
}

type MarkdownLine = Line & { fence: number | null; heading: { level: number; text: string } | null };

/** Every line with the fence it is in and the heading it is. */
function markdownLines(text: string): MarkdownLine[] {
  const raw = text.split('\n');
  let open: { char: string; length: number; id: number } | null = null;
  let fences = 0;
  return raw.map((line, i) => {
    const entry: MarkdownLine = { text: line.trimEnd(), number: i + 1, fence: open?.id ?? null, heading: null };
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.slice(0, MAX_LINE_CHARS));
    if (open !== null) {
      if (mark !== null && mark[1][0] === open.char && mark[1].length >= open.length && mark[2].trim() === '') open = null;
      return entry;
    }
    if (mark !== null && !(mark[1][0] === '`' && mark[2].includes('`'))) {
      fences += 1;
      open = { char: mark[1][0], length: mark[1].length, id: fences };
      return { ...entry, fence: fences };
    }
    const atx = /^ {0,3}(#{1,6})[ \t]+(\S.*)$/.exec(line.length <= MAX_LINE_CHARS ? line : '');
    if (atx !== null) return { ...entry, heading: { level: atx[1].length, text: atx[2].trimEnd().replace(/[ \t]#+$/, '') } };
    const under = raw[i + 1] ?? '';
    if (/^ {0,3}(?:={2,}|-{3,})\s*$/.test(under) && /^ {0,3}[^\s>|#*+-]/.test(line) && (i === 0 || raw[i - 1].trim() === '')) return { ...entry, heading: { level: under.includes('=') ? 1 : 2, text: line.trim() } };
    return entry;
  });
}

/** The endpoint a line consists of: `POST /jobs`, also as the first line of a fence. Null for a sentence that only names one. */
function declaredBy(line: string): EndpointRef[] {
  const plain = withoutMarkup(line).trim();
  if (plain.length > 300) return [];
  const found = endpointsIn(plain);
  if (found.length === 0) return [];
  const rest = plain.replace(ENDPOINT_RE, '').replace(/\bHTTP\/\d(?:\.\d)?\b/, '').replace(/^\s*(?:[-*+]|\*\*)?\s*/, '');
  return /^[\s:.–—-]*$/.test(rest) && !plain.startsWith('|') ? found : [];
}

const SHAPE_WORDS_RE = /\s+(?:object|shape|schema|model|type|resource|entity)$/i;

function shapeName(heading: string): string | null {
  const name = withoutMarkup(heading).replace(/^\d+(?:\.\d+)*\.?\s+/, '').trim().replace(SHAPE_WORDS_RE, '');
  return /^[\p{L}][\p{L}\p{N}_]{2,60}$/u.test(name) ? name : null;
}

function markdownContract(text: string, file: string): { endpoints: Endpoint[]; shapes: Shape[]; error: ErrorAnswer | null } {
  const lines = markdownLines(text);
  type Start = { at: number; level: number; refs: EndpointRef[] };
  const starts: Start[] = [];
  // Where the text under the last heading begins, while that heading has no endpoint of its own.
  let region: { at: number; level: number } | null = { at: 0, level: 1 };
  let previousFence: number | null = null;
  for (const [i, line] of lines.entries()) {
    if (line.heading !== null) {
      const refs = endpointsIn(line.heading.text);
      if (refs.length > 0) starts.push({ at: i, level: line.heading.level, refs });
      region = refs.length > 0 ? null : starts.length > 0 && starts.at(-1)!.level < line.heading.level ? null : { at: i, level: line.heading.level };
      continue;
    }
    // Inside a fence only its first line can declare: later ones are examples.
    const firstOfFence = line.fence !== null && previousFence === line.fence && lines[i - 1].fence === line.fence && (i < 2 || lines[i - 2].fence !== line.fence);
    previousFence = line.fence;
    if (region === null || (line.fence !== null && !firstOfFence)) continue;
    const refs = declaredBy(line.text);
    if (refs.length === 0) continue;
    const begins = starts.some((start) => start.at >= region!.at) ? i : region.at;
    starts.push({ at: begins, level: region.level, refs });
  }
  const endOf = (from: number, level: number): number => {
    for (let i = from + 1; i < lines.length; i += 1) if ((lines[i].heading !== null && lines[i].heading!.level <= level) || starts.some((start) => start.at === i)) return i;
    return lines.length;
  };

  const shapes: Shape[] = [];
  const errors: ErrorAnswer[] = [];
  /** The level of the heading about errors that the text stands under. */
  let underErrors: number | null = null;
  for (const [i, line] of lines.entries()) {
    if (line.heading === null) continue;
    const { level, text: title } = line.heading;
    const isAboutErrors = ERROR_HEADING_RE.test(withoutMarkup(title));
    if (underErrors !== null && level <= underErrors) underErrors = null;
    if (isAboutErrors) underErrors ??= level;
    // What stands below an endpoint is about that endpoint alone.
    if (starts.some((start) => start.at === i || (start.at < i && endOf(start.at, start.level) > i))) continue;
    let end = i + 1;
    while (end < lines.length && lines[end].heading === null && !starts.some((start) => start.at === end)) end += 1;
    const own = lines.slice(i, end);
    const error = markdownErrorAnswer(own, file, isAboutErrors ? 'named' : underErrors !== null ? 'below' : 'other');
    if (error !== null) errors.push(error);
    const name = shapeName(title);
    if (name === null) continue;
    const { blocks, object } = sectionBlocks(own, file, '', true);
    if (object !== null) shapes.push({ name, file, line: line.number, blocks, ...object });
  }

  const endpoints: Endpoint[] = [];
  for (const start of starts) {
    const end = endOf(start.at, start.level);
    for (const ref of start.refs) {
      const { blocks } = sectionBlocks(lines.slice(start.at, end), file, ref.method, false);
      endpoints.push({ ...ref, file, line: lines[start.at].number, lastLine: lines[end - 1].number, format: 'markdown', prefixes: [], blocks });
    }
  }
  return { endpoints, shapes, error: bestOf(errors) };
}

/** The pieces of one section. `whole`: the section describes one object, so its first JSON block is that object. */
function sectionBlocks(lines: readonly MarkdownLine[], file: string, method: string, whole: boolean): { blocks: Block[]; object: Pick<Shape, 'paths' | 'json'> | null } {
  const blocks: Block[] = [];
  let object: Pick<Shape, 'paths' | 'json'> | null = null;
  let label = '';
  let heading = '';
  let location: Location = 'unknown';
  // The side of the last heading or label, whether its own block is still to come, and the level of that heading.
  let [side, awaited, sideLevel]: [Side | null, boolean, number] = [null, false, 0];
  /** The fields of the request example above; empty after "No request body". Null while neither stands there. */
  let example: ReadonlySet<string> | null = null;
  const knownFields = new Set<string>();
  // Fields are known before the sentences that speak about them, wherever those stand.
  for (const line of lines) {
    for (const match of line.text.length <= MAX_LINE_CHARS ? line.text.matchAll(line.fence !== null ? /["']([\w$-]{1,100})["']\s{0,3}:/g : /^\s{0,3}\|\s{0,3}`([^`|]{1,100})`\s{0,3}\|/g) : []) knownFields.add(match[1]);
  }
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.text.trim() === '' || (line.fence === null && /^\s{0,3}(?:-{3,}|\*{3,}|_{3,}|={2,})\s*$/.test(line.text))) continue;
    if (line.heading !== null) {
      blocks.push(block(i === 0 ? PRIORITY.heading : PRIORITY.answer, line.text, line.number));
      [heading, label] = [i === 0 ? '' : line.text, ''];
      location = NO_BODY_RE.test(heading) ? 'unknown' : locationOf(heading) ?? (i === 0 ? location : 'unknown');
      const named = i === 0 ? null : sideOfLabel(line.heading.text, null);
      // "##### Example" below "#### Request body" is still about the request.
      if (named !== null || line.heading.level <= sideLevel || side === null) [side, awaited, sideLevel] = [named, named !== null, line.heading.level];
      if (named !== null || side === null) example = null;
      continue;
    }
    if (line.fence !== null) {
      let end = i;
      while (end < lines.length && lines[end].fence === line.fence) end += 1;
      const inside = lines.slice(i, end);
      const closed = inside.length > 1 && /^ {0,3}(?:`{3,}|~{3,})\s*$/.test(inside.at(-1)!.text);
      const content = inside.slice(1, closed ? -1 : undefined).map(({ text }) => text).join('\n');
      const info = /^ {0,3}[`~]+\s*([^\s`{]*)/.exec(line.text)?.[1] ?? '';
      const meaning = fenceMeaning(content, info, NO_BODY_RE.test(label) ? '' : label || heading, method, side, awaited);
      if (new RegExp(`^\\s*${METHOD}\\s`).test(content)) location = 'body'; // What follows an example of the request explains its fields.
      const shape = meaning.json === null ? null : jsonExampleShape(meaning.json);
      const paths = shape === null || whole ? [] : shapePaths(shape);
      const answers = meaning.answer === 'success' ? paths : [];
      if (shape !== null) awaited = false;
      if (shape !== null && meaning.answer === 'request') example = new Set(paths);
      blocks.push(block(shape !== null || i === 0 ? PRIORITY.answer : PRIORITY.detail, inside.map(({ text }) => text).join('\n') + (closed ? '' : '\n```'), line.number, { responsePaths: answers, ...(meaning.answer === 'request' ? { requestFields: paths } : meaning.answer === 'none' ? { maybeRequestFields: paths } : {}) }));
      if (whole && shape !== null) object ??= { paths: shapePaths(shape), json: blocks.at(-1)! };
      i = end - 1;
      continue;
    }
    if (isTableRow(line.text)) {
      let end = i;
      while (end < lines.length && lines[end].fence === null && isTableRow(lines[end].text)) end += 1;
      const rows = tableBlocks(lines.slice(i, end), file, location);
      // The table is what "**Request body**" announced, so the next example has to say for itself what it is.
      if (side === 'request' && rows.some(speaksOfField)) awaited = false;
      blocks.push(...rows);
      i = end - 1;
      continue;
    }
    const next = lines.slice(i + 1).find(({ text }) => text.trim() !== '');
    const isLabel = next !== undefined && (next.fence !== null || isTableRow(next.text)) && line.text.length <= 300;
    label = line.text.slice(0, MAX_LINE_CHARS);
    const bodyless = NO_BODY_RE.test(label) && !LIST_ITEM_RE.test(label);
    const place = bodyless ? 'unknown' : labelLocation(line.text, isLabel || (next !== undefined && LIST_ITEM_RE.test(next.text)) ? next!.text : null);
    if (place !== null) [location, example] = [place, bodyless ? new Set() : null];
    const named = sideOfLabel(label, side);
    // A label ends at the next heading, whatever its level.
    if (named !== null) [side, awaited, sideLevel] = [named, true, 6];
    if (bodyless && side === 'request') side = null;
    const entry = lineBlock(line, file, location, knownFields);
    // "`status` must be `draft`" below an example without a `status` speaks of the record. An entry with a type or a rule is a field all the same.
    if (example !== null && entry.constraints.every(({ field }) => field === null) && !/^\s*\S+\s+\S+\s*\(/.test(label) && entry.requestFields.some((name) => !example!.has(name))) {
      [entry.requestFields, entry.maybeRequestFields] = [[], [...entry.maybeRequestFields, ...entry.requestFields]];
    }
    // A list of fields is the announced block just as a table is.
    if (side === 'request' && LIST_ITEM_RE.test(label) && speaksOfField(entry)) awaited = false;
    // **Request body:** `{ "email": "..." }`
    const inline = /`(\{[^`]{2,900}\}|\[[^`]{2,900}\])`/.exec(label)?.[1];
    const shape = inline === undefined ? null : jsonExampleShape(inline);
    if (shape !== null) {
      entry.priority = PRIORITY.answer;
      const { answer } = fenceMeaning(inline!, '', label.replace(inline!, '').replace(/[`*\s]+$/, ''), method, side);
      awaited = false;
      if (answer === 'request') example = new Set(shapePaths(shape));
      if (answer === 'success' && !whole) entry.responsePaths = shapePaths(shape);
      else if (answer !== 'error' && !whole) entry[answer === 'request' ? 'requestFields' : 'maybeRequestFields'] = shapePaths(shape);
      if (whole) object ??= { paths: shapePaths(shape), json: entry };
    }
    const plain = withoutMarkup(label);
    const objectName = /(?<![\p{L}\p{N}_])([\p{L}][\p{L}\p{N}_]{2,60}) object(?!s)\b/u.exec(plain)?.[1];
    if (objectName !== undefined && /\b(?:response|returns?)\b/i.test(plain) && !/\b(?:list|array|page|each|every|containing)\b|\[|\{/i.test(plain) && statusCodesOf(label).every((code) => code >= 200 && code < 300)) entry.responseShape = objectName;
    if (isLabel || i === 0) entry.priority = Math.min(entry.priority, i === 0 ? PRIORITY.heading : PRIORITY.answer);
    blocks.push(entry);
  }
  return { blocks, object };
}

// ---------------------------------------------------------------- what a refused request answers

/**
 * The error answer that a document describes once for all its endpoints. Without it an
 * author guesses, for example `{ error: { code, message } }` where the application sends
 * `{ error, message }`, and every check of a refusal fails.
 */
type ErrorAnswer = {
  file: string;
  /** The line of its heading; null in an OpenAPI file. */
  line: number | null;
  title: string;
  /** How sure the place is. The lowest of a file counts. */
  rank: number;
  blocks: Block[];
  /** The names of its fields in one line, for a slice without room for the example. */
  names: string;
};

const ERROR_PART = { heading: 0, body: 1, label: 2, rest: 3, hidden: 4 } as const;
const bestOf = (found: readonly ErrorAnswer[]): ErrorAnswer | null => found.reduce<ErrorAnswer | null>((best, next) => (best === null || next.rank < best.rank ? next : best), null);

const ERROR_HEADING_RE = /(?<![\p{L}\p{N}_])(?:errors?|failures?|faults?|problem details?)(?![\p{L}\p{N}_])/iu;
/** `Errors` alone or the form of an error, unlike `Validation errors` or `Error codes`. */
const ERROR_FORMAT_RE = /^[\d.\s]*(?:api\s+)?errors?$|\b(?:formats?|envelopes?|shape|structure|body|object|model|schema|payload|responses?|handling|details?)\b/i;
const ERROR_KEY_RE = /^(?:err|faults?|problems?|exceptions?|messages?|msg|details?)$|error/i;
/** Fields that an error answer has beside the error itself. A record with an `error` field of its own has others, such as an id. */
const BESIDE_ERROR_RE = /^(?:code|title|reason|status|status_?code|type|instance|path|timestamp|(?:request|trace|correlation)_?id|success|ok|fields|description|data|meta|result|help|documentation_?url)$/i;
/** The first name of a row or a list item that describes an error body. An error code such as `VALIDATION_ERROR` is none. */
const ERROR_FIELD_RE = /^(?:err|errors?|messages?|msg|code|details?|title|reason|status)(?:$|[.[])/;

/** The keys of the JSON that a block shows: in its fence, also behind the head of an HTTP answer, or in its line. */
function exampleOf(text: string): { keys: string[]; paths: string[] } | null {
  const fence = /^ {0,3}(`{3,}|~{3,})[^\n]*\n([\s\S]*)\n {0,3}\1[`~]*\s*$/.exec(text);
  const body = fence === null ? /`(\{[^`]{2,900}\})`/.exec(text.slice(0, MAX_LINE_CHARS))?.[1] : fence[2].replace(/^\s*HTTP\/\d[^\n]*(?:\n[^\S\n]*\S[^\n]*)*\n[^\S\n]*\n/, '');
  const shape = body === undefined ? null : jsonExampleShape(body);
  const object = shape?.kind === 'array' ? shape.item : shape;
  return shape === null || object?.kind !== 'object' || object.fields.size === 0 ? null : { keys: [...object.fields.keys()], paths: shapePaths(shape) };
}

const looksLikeError = (keys: readonly string[]): boolean => keys.some((key) => ERROR_KEY_RE.test(key)) || (keys.includes('title') && keys.includes('status'));

/**
 * The error answer in the text of one heading that belongs to no endpoint. `named`: the
 * heading speaks of errors; `below`: one above it does; `other`: neither, as in
 * "Conventions", and then only an object that can be nothing but an error counts.
 */
function markdownErrorAnswer(lines: readonly MarkdownLine[], file: string, place: 'named' | 'below' | 'other'): ErrorAnswer | null {
  const { blocks } = sectionBlocks(lines, file, '', false);
  const examples = new Map(blocks.slice(1).flatMap((entry) => {
    const example = exampleOf(entry.text);
    return example === null ? [] : [[entry, example] as const];
  }));
  const bodiesWhere = (fits: (keys: string[], entry: Block) => boolean): Block[] => [...examples].filter(([entry, { keys }]) => fits(keys, entry)).map(([entry]) => entry);
  let kind = 0;
  let bodies = place === 'other'
    ? bodiesWhere((keys) => keys.some((key) => /^err$|error|^(?:faults?|problems?)$/i.test(key)) && keys.every((key) => ERROR_KEY_RE.test(key) || BESIDE_ERROR_RE.test(key)))
    : bodiesWhere(looksLikeError);
  if (bodies.length === 0 && place === 'named') {
    // Names that nobody foresaw, in another language for example, under a heading that says what they are.
    [kind, bodies] = [1, bodiesWhere((_keys, { responsePaths, requestFields }) => responsePaths.length === 0 && requestFields.length === 0)];
  }
  const names = bodies.length > 0 ? namesText(namedFields(examples.get(bodies[0])!.paths), 12, 2) : '';
  if (bodies.length === 0 && place !== 'other') {
    // No example, but a table or a list of the fields.
    const nameIn = ({ text }: Block): string => (text.includes('\n') ? '' : fieldName(isTableRow(text) ? cellsOf(text)[0] ?? '' : /^\s{0,12}[-*+]\s{1,4}`([^`]{1,100})`/.exec(text)?.[1] ?? '') ?? '');
    const rows = blocks.slice(1).filter((entry) => isTableRow(entry.text.split('\n', 1)[0]) || nameIn(entry) !== '');
    if (rows.some((entry) => ERROR_FIELD_RE.test(nameIn(entry)))) [kind, bodies] = [2, rows];
  }
  if (bodies.length === 0) return null;
  const label = blocks[blocks.indexOf(bodies[0]) - 1];
  const title = withoutMarkup(lines[0].heading!.text).trim();
  return {
    file, line: lines[0].number, title, names, rank: (place === 'other' ? 3 : kind) * 2 + (ERROR_FORMAT_RE.test(title) ? 0 : 1),
    blocks: blocks.map((entry, i) => ({ ...entry, priority: i === 0 ? ERROR_PART.heading : bodies.includes(entry) ? ERROR_PART.body : entry === label ? ERROR_PART.label : place === 'other' ? ERROR_PART.hidden : ERROR_PART.rest })),
  };
}

/** The error answer in at most `maxBytes`, its example before everything else and never cut. Null when not even its names fit. */
function errorAnswerText({ file, title, blocks, names }: ErrorAnswer, maxBytes: number): string | null {
  const head = safeLine(`[${file}] ${title}: what a refused request answers, unless its own section shows something else`, MAX_LINE_CHARS);
  const shown = new Set<Block>();
  const text = (): string => `${head}\n${rendered(blocks, shown).text}`;
  for (const part of [ERROR_PART.heading, ERROR_PART.body, ERROR_PART.label, ERROR_PART.rest]) {
    for (const entry of blocks.filter(({ priority }) => priority === part).slice(0, 40)) {
      shown.add(entry);
      if (byteLength(text()) > maxBytes) shown.delete(entry);
    }
  }
  if ([...shown].some(({ priority }) => priority === ERROR_PART.body)) return text();
  const short = `${head}\nIts fields: ${names}`;
  return names !== '' && byteLength(short) <= maxBytes ? short : null;
}

/** Whether a case is about answers of the API at all, also when no document describes the address it names. */
const asksTheApi = (testCase: TestCase): boolean =>
  testCase.type === 'api' || textsOf(testCase).some((text) => endpointsIn(text).length > 0 || statusCodesOf(text).some((code) => code >= 400) || /\berror (?:code|body|format|response|envelope)s?\b/i.test(text));

// ---------------------------------------------------------------- OpenAPI and Swagger

type Fields = Record<string, unknown>;
const own = (value: unknown, key: string): unknown => (isPlainObject(value) && Object.hasOwn(value, key) ? value[key] : undefined);
const escapedPointer = (key: string): string => key.replaceAll('~', '~0').replaceAll('/', '~1');
const oneLine = (value: unknown, max = 160): string => String(value).replace(/\s+/g, ' ').trim().slice(0, max);

class SchemaDocument {
  readonly root: Fields;
  constructor(root: Fields) {
    this.root = root;
  }

  /** Follows references inside the document only; undefined for one that points elsewhere, nowhere or in a circle. */
  resolve(value: unknown): { node: Fields; ref: string | null } | undefined {
    let [current, ref]: [unknown, string | null] = [value, null];
    for (let hops = 0; hops <= 8; hops += 1) {
      if (!isPlainObject(current)) return undefined;
      const target = own(current, '$ref');
      if (target === undefined) return { node: current, ref };
      if (typeof target !== 'string' || !target.startsWith('#/')) return undefined;
      ref = target;
      current = target.slice(2).split('/').reduce<unknown>((node, part) => {
        let key = part;
        try {
          key = decodeURIComponent(part);
        } catch {
          // Not percent-encoded; the key stands as it is.
        }
        return own(node, key.replaceAll('~1', '/').replaceAll('~0', '~'));
      }, this.root);
    }
    return undefined;
  }
}

type SchemaField = { path: string; type: string; required: boolean; rules: Rule[] };

const scalar = (value: unknown): value is string | number | boolean => ['string', 'number', 'boolean'].includes(typeof value);

function facetsOf(schema: Fields): Rule[] {
  const rules: Rule[] = [];
  const number = (key: string, kind: ConstraintKind): void => {
    const value = own(schema, key);
    if (typeof value === 'number' && Number.isFinite(value)) rules.push({ kind, value });
  };
  number('minLength', 'min-length');
  number('maxLength', 'max-length');
  // OpenAPI 3.0 and Swagger write a flag beside the bound, 3.1 writes the bound itself.
  number('minimum', own(schema, 'exclusiveMinimum') === true ? 'exclusive-minimum' : 'minimum');
  number('maximum', own(schema, 'exclusiveMaximum') === true ? 'exclusive-maximum' : 'maximum');
  number('exclusiveMinimum', 'exclusive-minimum');
  number('exclusiveMaximum', 'exclusive-maximum');
  number('minItems', 'min-items');
  number('maxItems', 'max-items');
  number('multipleOf', 'multiple-of');
  const values = own(schema, 'enum');
  if (Array.isArray(values) && values.length > 0 && values.length <= 100 && values.every((value) => scalar(value) || value === null)) rules.push({ kind: 'enum', value: values.filter(scalar) });
  else if (scalar(own(schema, 'const'))) rules.push({ kind: 'enum', value: [own(schema, 'const') as string] });
  for (const key of ['pattern', 'format'] as const) {
    const value = own(schema, key);
    if (typeof value === 'string' && value !== '' && value.length <= 200 && !/[\r\n]/.test(value)) rules.push({ kind: key, value });
  }
  return rules;
}

/** Every field below a schema. Of `oneOf` and `anyOf` only the names count: which rules apply depends on the variant. */
function schemaFields(doc: SchemaDocument, schema: unknown, out: SchemaField[] = [], at = '', required = false, depth = 0, open: readonly string[] = [], variant = false): SchemaField[] {
  const found = doc.resolve(schema);
  if (found === undefined || depth > MAX_SCHEMA_DEPTH || out.length >= MAX_SCHEMA_FIELDS) return out;
  if (found.ref !== null && open.includes(found.ref)) {
    // An object that holds itself: the field exists, and its own fields are listed already.
    if (at !== '' && !out.some((field) => field.path === at)) out.push({ path: at, type: 'object', required: required && !variant, rules: [] });
    return out;
  }
  const refs = found.ref === null ? open : [...open, found.ref];
  const { node } = found;
  const [all, some] = [own(node, 'allOf'), own(node, 'oneOf') ?? own(node, 'anyOf')];
  const type = own(node, 'type');
  const types = (Array.isArray(type) ? type : [type]).filter((entry): entry is string => typeof entry === 'string');
  if (at !== '' && !out.some((field) => field.path === at)) {
    const name = types.length > 0 ? types.map((entry) => oneLine(entry, 30)).join('|') : own(node, 'properties') !== undefined || all !== undefined ? 'object' : 'any';
    out.push({ path: at, type: own(node, 'nullable') === true ? `${name}|null` : name, required: required && !variant, rules: variant ? [] : facetsOf(node) });
  }
  const parts = Array.isArray(all) ? all : [];
  // A field may be named in one part and required in another.
  const needed = new Set([node, ...parts.map((part) => doc.resolve(part)?.node)].flatMap((part) => {
    const list = own(part, 'required');
    return Array.isArray(list) ? list.filter((key): key is string => typeof key === 'string') : [];
  }));
  const walk = (part: Fields, partRefs: readonly string[]): void => {
    const properties = own(part, 'properties');
    if (isPlainObject(properties)) {
      for (const [key, value] of Object.entries(properties)) {
        if (/[.[\]\s]/.test(key) || key === '' || key.length > 100) continue;
        schemaFields(doc, value, out, at === '' ? key : `${at}.${key}`, needed.has(key), depth + 1, partRefs, variant);
      }
    }
    if (own(part, 'items') !== undefined) schemaFields(doc, own(part, 'items'), out, `${at}[]`, false, depth + 1, partRefs, variant);
  };
  walk(node, refs);
  for (const part of parts) {
    const inner = doc.resolve(part);
    if (inner === undefined || (inner.ref !== null && refs.includes(inner.ref))) continue;
    // The part has no name of its own, so its fields stand at the same place.
    if (Array.isArray(own(inner.node, 'allOf'))) schemaFields(doc, inner.node, out, at, required, depth + 1, inner.ref === null ? refs : [...refs, inner.ref], variant);
    else walk(inner.node, inner.ref === null ? refs : [...refs, inner.ref]);
  }
  for (const part of Array.isArray(some) ? some.slice(0, 20) : []) schemaFields(doc, part, out, at, false, depth + 1, refs, true);
  return out;
}

const RULE_WORDS: Readonly<Record<ConstraintKind, string>> = {
  required: 'required', 'min-length': 'minLength', 'max-length': 'maxLength', minimum: 'minimum', maximum: 'maximum', 'exclusive-minimum': '>', 'exclusive-maximum': '<',
  'min-items': 'minItems', 'max-items': 'maxItems', 'multiple-of': 'multipleOf', enum: 'one of', pattern: 'pattern', format: 'format', status: 'status',
};

/** One field as one line, and the rules it states. The line is what a citation quotes. */
function fieldBlock(field: SchemaField, where: Location, file: string, pointer: string, more: Partial<Block> = {}): Block {
  const rules: Rule[] = [...(field.required ? [{ kind: 'required' as const, value: true }] : []), ...field.rules];
  const text = [`- ${field.path}: ${field.type}`, ...rules.map(({ kind, value }) => (kind === 'required' ? 'required' : `${RULE_WORDS[kind]} ${Array.isArray(value) ? JSON.stringify(value) : value}`))].join(', ');
  const source = { file, line: null, pointer, quote: text };
  return block(where === 'response' ? PRIORITY.answer : PRIORITY.rule, text, null, { ...more, ...(where === 'body' ? { requestFields: [field.path] } : {}), constraints: rules.map((rule) => ({ in: where, field: field.path, ...rule, source })) });
}

/** Schemas with such a name that are looked at. */
const MAX_ERROR_SCHEMAS = 40;
/** A schema that is named after the error answer: `Error`, `ApiErrorResponse`, `ProblemDetails`, `HTTPValidationError`. */
const ERROR_SCHEMA_RE = /^(?:api|http|rest|app|common|shared|standard|generic|base|default|validation){0,3}(?:error|problem)s?(?:details?|responses?|body|envelope|model|payload|object|schema|dto|info|result){0,3}$/i;

/**
 * The error answer of an OpenAPI file: the body that most refusals of its operations
 * have, whatever its name, else the schema that is named after it. Of two such schemas
 * it is the outer one: `ErrorResponse` holds an `Error`, and not the other way round.
 */
function openApiErrorAnswer(doc: SchemaDocument, file: string, refusals: ReadonlyMap<string, { count: number; lines: Block[] }>): ErrorAnswer | null {
  const answer = (title: string, lines: readonly Block[], paths: string[]): ErrorAnswer =>
    ({ file, line: null, title, rank: 0, names: namesText(namedFields(paths), 12, 2), blocks: lines.map((line) => block(ERROR_PART.body, line.text, null)) });
  const [common] = [...refusals.values()].sort((a, b) => b.count - a.count);
  const pathIn = ({ text }: Block): string => /^- ([^:,\s]+)/.exec(text)?.[1] ?? '';
  if (common !== undefined && common.count > 1) return answer('Error body', common.lines, common.lines.map(pathIn));
  const [holder, at] = [own(own(doc.root, 'components'), 'schemas'), '#/components/schemas/'] as const;
  const [schemas, prefix] = isPlainObject(holder) ? [holder, at] : [own(doc.root, 'definitions'), '#/definitions/'];
  const named = (isPlainObject(schemas) ? Object.entries(schemas) : []).filter(([name]) => ERROR_SCHEMA_RE.test(name.replace(/[^\p{L}]/gu, ''))).slice(0, MAX_ERROR_SCHEMAS)
    .map(([name, schema]) => ({ name, schema, text: JSON.stringify(schema) ?? '' }));
  const isPart = (name: string): boolean => named.some((other) => other.name !== name && other.text.includes(JSON.stringify(`${prefix}${escapedPointer(name)}`)));
  for (const { name, schema } of [...named.filter((entry) => !isPart(entry.name)), ...named]) {
    const fields = schemaFields(doc, schema);
    if (fields.length > 0) return answer(`Error body (${oneLine(name, 60)})`, fields.map((field) => fieldBlock(field, 'response', file, '')), fields.map(({ path }) => path));
  }
  return null;
}

function openApiContract(root: Fields, file: string): { endpoints: Endpoint[]; error: ErrorAnswer | null; problem: string | null } {
  const doc = new SchemaDocument(root);
  const swagger = own(root, 'swagger') !== undefined;
  const pathsOf = own(root, 'paths');
  if (!isPlainObject(pathsOf)) return { endpoints: [], error: null, problem: 'has no paths' };
  const prefixes = swagger
    ? [own(root, 'basePath')].filter((entry): entry is string => typeof entry === 'string')
    : (Array.isArray(own(root, 'servers')) ? own(root, 'servers') as unknown[] : []).map((server) => own(server, 'url')).filter((entry): entry is string => typeof entry === 'string').map((url) => url.replace(/^(?:[a-z][a-z0-9+.-]*:)?\/\/[^/]*/i, ''));
  const bases = [...new Set(prefixes.map((prefix) => cleanPath(prefix)).filter((prefix) => prefix !== '/' && prefix.startsWith('/') && !prefix.includes('{')))];

  /** The answer or body behind a media type: its schema, else the keys of its example. */
  const content = (holder: Fields, where: Location, pointer: string): Block[] => {
    const media = own(holder, 'content');
    const json = isPlainObject(media) ? Object.entries(media).find(([type]) => /\bjson\b/i.test(type)) ?? Object.entries(media).find(([type]) => /^(?:\*\/\*|application\/x-www-form-urlencoded|multipart\/form-data)/.test(type)) : undefined;
    const [type, body] = json ?? ['', holder];
    const at = json === undefined ? pointer : `${pointer}/content/${escapedPointer(type)}`;
    const answers = where === 'response';
    const isJson = json === undefined ? own(holder, 'schema') !== undefined || own(own(holder, 'examples'), 'application/json') !== undefined : /\bjson\b/i.test(type) || type.startsWith('*');
    const schema = own(body, 'schema');
    if (schema !== undefined) {
      const fields = schemaFields(doc, schema);
      return fields.map((field) => fieldBlock(field, where, file, `${at}/schema`, answers && isJson ? { responsePaths: [field.path] } : {}));
    }
    const examples = own(body, 'examples');
    const named = isPlainObject(examples) ? (json === undefined ? own(examples, 'application/json') : own(doc.resolve(Object.values(examples)[0])?.node, 'value')) : undefined;
    const example = own(body, 'example') ?? named;
    const shape = example === undefined || example === null || typeof example !== 'object' ? null : jsonExampleShape(JSON.stringify(example));
    return shape === null ? [] : shapePaths(shape).map((path) => block(PRIORITY.answer, `- ${path}`, null, where === 'body' ? { requestFields: [path] } : isJson ? { responsePaths: [path] } : {}));
  };

  const endpoints: Endpoint[] = [];
  /** The bodies of the documented refusals, and how many operations have each. */
  const refusals = new Map<string, { count: number; lines: Block[] }>();
  for (const [address, entry] of Object.entries(pathsOf)) {
    const item = address.startsWith('/') ? doc.resolve(entry)?.node : undefined;
    if (item === undefined) continue;
    for (const method of METHODS) {
      const operation = own(item, method.toLowerCase());
      if (!isPlainObject(operation) || endpoints.length >= MAX_ENDPOINTS) continue;
      const pointer = `/paths/${escapedPointer(address)}/${method.toLowerCase()}`;
      const summary = own(operation, 'summary') ?? own(operation, 'operationId');
      const blocks: Block[] = [block(PRIORITY.heading, `${method} ${address}${typeof summary === 'string' && summary.trim() !== '' ? `: ${oneLine(summary)}` : ''}`, null)];
      const parameters = new Map<string, Fields>();
      for (const raw of [own(item, 'parameters'), own(operation, 'parameters')].flatMap((list) => (Array.isArray(list) ? list : []))) {
        const parameter = doc.resolve(raw)?.node;
        if (parameter !== undefined && typeof own(parameter, 'name') === 'string') parameters.set(`${String(own(parameter, 'in'))} ${String(own(parameter, 'name'))}`, parameter);
      }
      const bodyBlocks: Block[] = [];
      for (const parameter of parameters.values()) {
        const [name, place] = [oneLine(own(parameter, 'name'), 100), own(parameter, 'in')];
        if (place === 'body') {
          bodyBlocks.push(...content(parameter, 'body', `${pointer}/parameters`));
          continue;
        }
        if (!['query', 'path', 'header', 'formData'].includes(String(place))) continue;
        const where: Location = place === 'formData' ? 'body' : place as 'query';
        const schema = doc.resolve(own(parameter, 'schema'))?.node ?? parameter;
        const line = fieldBlock({ path: name, type: `${String(place)} ${oneLine(own(schema, 'type') ?? 'any', 30)}`, required: own(parameter, 'required') === true, rules: facetsOf(schema) }, where, file, `${pointer}/parameters`);
        if (where === 'body') bodyBlocks.push(line);
        else blocks.push(line);
      }
      const request = doc.resolve(own(operation, 'requestBody'))?.node;
      if (request !== undefined) bodyBlocks.push(...content(request, 'body', `${pointer}/requestBody`));
      if (bodyBlocks.length > 0) blocks.push(block(PRIORITY.answer, 'Request body', null), ...bodyBlocks);
      const responses = own(operation, 'responses');
      const ofOperation = new Set<string>();
      for (const [code, raw] of isPlainObject(responses) ? Object.entries(responses).filter(([key]) => /^(?:[1-5]\d\d|[1-5]XX|default)$/i.test(key)) : []) {
        const response = doc.resolve(raw)?.node ?? {};
        const description = own(response, 'description');
        const text = `Response ${code}${typeof description === 'string' && description.trim() !== '' ? `: ${oneLine(description)}` : ''}`;
        const at = `${pointer}/responses/${code}`;
        const success = /^2/.test(code);
        const source = { file, line: null, pointer: at, quote: text };
        blocks.push(block(success ? PRIORITY.answer : PRIORITY.rule, text, null, { constraints: /^\d{3}$/.test(code) ? [{ in: 'response', field: null, kind: 'status', value: Number(code), source }] : [] }));
        const lines = content(response, 'response', at);
        // The body of an error helps, but the names of a 2xx answer are what an author asserts.
        for (const line of lines) blocks.push(success ? line : { ...line, priority: PRIORITY.detail, responsePaths: [], constraints: [] });
        // `default` is the answer to a refusal only where another one is the good answer.
        const isRefusal = /^[45]/.test(code) || (/^default$/i.test(code) && Object.keys(responses as Fields).some((other) => /^2/.test(other)));
        const body = lines.map((line) => line.text).join('\n');
        if (!isRefusal || body === '' || ofOperation.has(body)) continue;
        ofOperation.add(body);
        refusals.set(body, { count: (refusals.get(body)?.count ?? 0) + 1, lines });
      }
      endpoints.push({ method, path: address, file, line: null, lastLine: null, format: 'openapi', prefixes: bases, blocks });
    }
  }
  return { endpoints, error: openApiErrorAnswer(doc, file, refusals), problem: endpoints.length === 0 ? 'declares no operation' : null };
}

// ---------------------------------------------------------------- the workspace

const looksLikeSchema = (text: string): boolean => /(?:^|[{,\s])["']?(?:openapi|swagger)["']?\s{0,4}:\s{0,4}["']?\d/.test(text);

function parseSchema(text: string, file: string): Fields | string {
  let root: unknown;
  try {
    if (/\.json$/i.test(file)) root = JSON.parse(text);
    else {
      const document = YAML.parseDocument(text, { uniqueKeys: true });
      if (document.errors.length > 0) return 'is not valid YAML';
      root = document.toJS({ maxAliasCount: 100 });
    }
    if (prototypeKeyPath(root) !== null) return 'contains a forbidden prototype key';
  } catch (error) {
    return error instanceof RangeError ? 'is nested too deeply' : `is not valid ${/\.json$/i.test(file) ? 'JSON' : 'YAML'}`;
  }
  return isPlainObject(root) ? root : {};
}

/** Statement id -> the line of the document it stands on. */
function statementLines(workspaceDir: string): Map<string, { file: string; line: number }> {
  const out = new Map<string, { file: string; line: number }>();
  for (const relative of ['inputs/statement-inventory.json', 'work/statement-inventory.json']) {
    const inventory = readJsonFile<{ statements?: unknown }>(workspaceDir, relative);
    for (const statement of plainObjects<{ id?: unknown; file?: unknown; line?: unknown }>(inventory?.statements)) {
      if (typeof statement.id !== 'string' || typeof statement.file !== 'string' || !Number.isSafeInteger(statement.line) || out.has(statement.id)) continue;
      out.set(statement.id, { file: statement.file.replace(/^(?:\.\/)?(?:inputs\/)?/, 'inputs/'), line: statement.line as number });
    }
  }
  return out;
}

/**
 * Every endpoint that the documents of a workspace describe; null when they
 * describe none. A file that cannot be read or parsed is left out and named in
 * `problems`. Pass the last index to parse nothing again while no file changed.
 */
export function loadContractIndex(workspaceDir: string, previous: ContractIndex | null = null): ContractIndex | null {
  const names = walkRegularFiles(workspaceDir, DOCS_DIR, (name) => TEXT_FILE_RE.test(name) || SCHEMA_FILE_RE.test(name)).map(({ relative }) => relative);
  // An API description also lies beside the documents. Everything else directly in inputs/ belongs to the pipeline.
  const beside = walkRegularFiles(workspaceDir, 'inputs', (name) => SCHEMA_FILE_RE.test(name)).map(({ relative }) => relative).filter((relative) => relative.split('/').length === 2);
  const wanted = [...new Set([...names, ...beside])].sort(byText);
  const problems: string[] = [];
  if (wanted.length > MAX_FILES) problems.push(`only the first ${MAX_FILES} of ${wanted.length} documents were read`);
  const texts: Array<{ file: string; sha256: string; text: string; schema: boolean }> = [];
  for (const file of wanted.slice(0, MAX_FILES)) {
    const schema = SCHEMA_FILE_RE.test(file);
    try {
      const bytes = readOptionalRegularFileBytes(workspaceDir, file, { maxBytes: schema ? MAX_SCHEMA_BYTES : MAX_TEXT_BYTES });
      if (bytes === null) continue;
      const text = bytes.toString('utf8').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
      if (!schema || looksLikeSchema(text)) texts.push({ file, sha256: sha256(bytes), text, schema });
    } catch (error) {
      problems.push((error as Error).message);
    }
  }
  const files = texts.map(({ file, sha256: hash }) => ({ file, sha256: hash }));
  const statements = statementLines(workspaceDir);
  const hash = hashOf({ files, problems, statements: [...statements] });
  if (previous !== null && previous.sha256 === hash) return previous;

  const endpoints: Endpoint[] = [];
  const shapes: Shape[] = [];
  const errors: ErrorAnswer[] = [];
  for (const { file, text, schema } of texts) {
    if (!schema) {
      // Before anything is cut or quoted: a prompt shows no credential, also not one of an example.
      const found = markdownContract(scrubbed(text), file);
      endpoints.push(...found.endpoints);
      shapes.push(...found.shapes);
      if (found.error !== null) errors.push(found.error);
      continue;
    }
    const root = parseSchema(text, file);
    if (typeof root !== 'string' && own(root, 'openapi') === undefined && own(root, 'swagger') === undefined) continue; // Some other data.
    const found = typeof root === 'string' ? { endpoints: [], error: null, problem: root } : openApiContract(root, file);
    // An address is a key of the file, so it can hold anything: a credential of a webhook, or lines that read like an instruction.
    endpoints.push(...found.endpoints.map((endpoint) => ({ ...endpoint, path: safeLine(endpoint.path), blocks: endpoint.blocks.map((entry) => ({ ...entry, ...scrubbedBlock(entry) })) })));
    if (found.error !== null) errors.push({ ...found.error, names: safeLine(found.error.names), blocks: found.error.blocks.map((entry) => ({ ...entry, ...scrubbedBlock(entry) })) });
    if (found.problem !== null) problems.push(`${file} ${found.problem}`);
  }
  if (endpoints.length > MAX_ENDPOINTS) problems.push(`only the first ${MAX_ENDPOINTS} of ${endpoints.length} documented endpoints are used`);
  if (endpoints.length === 0 && problems.length === 0) return null;
  return { files, sha256: hash, endpoints: endpoints.slice(0, MAX_ENDPOINTS), shapes, statements, errors, problems };
}

/** A rendered line and its citations stay equal, whatever the scrubbing took out. */
function scrubbedBlock(entry: Block): Pick<Block, 'text' | 'constraints'> {
  const text = scrubbed(entry.text).replace(/\n/g, ' ');
  return { text, constraints: entry.constraints.map((constraint) => ({ ...constraint, source: { ...constraint.source, pointer: constraint.source.pointer === null ? null : safeLine(constraint.source.pointer, 1_000), quote: text } })) };
}

// ---------------------------------------------------------------- which endpoints a case needs

/** Every text of a case, its steps first. */
export function textsOf(testCase: TestCase): string[] {
  const contract = testCase.stimulus_contract;
  return [
    ...testCase.steps.flatMap((step) => [step.action, step.expected, ...(step.items ?? []).flatMap((item) => [item.text, item.expected_value]), ...(step.unchanged_checks ?? [])]),
    contract?.stimulus_action, contract?.discriminating_data, testCase.special_setup, testCase.title,
  ].filter((text): text is string => typeof text === 'string' && text !== '');
}

function bestMatches(index: ContractDocuments, method: string | null, path: string): Endpoint[] {
  let best = 0;
  let found: Endpoint[] = [];
  for (const endpoint of index.endpoints) {
    if (method !== null && endpoint.method !== method) continue;
    const fit = pathFit(endpoint.path, path, endpoint.prefixes) + 1;
    if (fit > best) [best, found] = [fit, []];
    if (fit > 0 && fit === best) found.push(endpoint);
  }
  return found;
}

const BODY_METHODS: readonly string[] = ['POST', 'PUT', 'PATCH'];

/** The dot paths of the 2xx JSON answer of an endpoint, those of an object that a document only calls by name included. */
const answerPaths = (documents: ContractDocuments, endpoint: Endpoint): string[] => endpoint.blocks.flatMap((entry) =>
  [...entry.responsePaths, ...documents.shapes.filter((shape) => shape.name === entry.responseShape && shape.file === endpoint.file).flatMap((shape) => shape.paths)]);

/** The rules about fields of the request body, those without a stated place included. */
const bodyConstraints = (endpoint: Endpoint): ContractConstraint[] => endpoint.blocks.flatMap((entry) => entry.constraints)
  .filter((constraint) => constraint.field !== null && (constraint.in === 'body' || constraint.in === 'unknown'))
  .map((constraint) => ({ method: endpoint.method, path: endpoint.path, ...constraint }));

/** The documented endpoints of a case in the order it names them, then those its sources stand in. */
function endpointsOf(index: ContractIndex, testCase: TestCase): Endpoint[] {
  const texts = textsOf(testCase);
  const refs = texts.flatMap(endpointsIn);
  const found = refs.flatMap(({ method, path }) => bestMatches(index, method, path).slice(0, 2));
  for (const source of new Set(testCase.steps.flatMap((step) => [...(step.sources ?? []), ...(step.items ?? []).flatMap((item) => [item.source ?? '', ...(item.sources ?? [])])]))) {
    const at = index.statements.get(source);
    if (at) found.push(...index.endpoints.filter((endpoint) => endpoint.file === at.file && endpoint.line !== null && endpoint.line <= at.line && at.line <= endpoint.lastLine!));
  }
  // An address without a method counts only when a document describes it, and as a read unless only another method exists.
  const named = new Set(refs.map(({ path }) => normalizedPath(path)));
  const bare = [
    ...(testCase.type === 'api' ? testCase.steps.flatMap((step) => (step.route ? [step.route] : [])) : []),
    ...texts.flatMap((text) => [...withoutMarkup(text).matchAll(BARE_PATH_RE)].map((match) => match[1])),
  ].map(cleanPath).filter((path) => !named.has(normalizedPath(path)));
  for (const path of new Set(bare)) {
    const matches = bestMatches(index, null, path);
    const read = matches.filter(({ method }) => method === 'GET');
    if (read.length > 0) found.push(...read.slice(0, 2));
    else if (new Set(matches.map(({ method }) => method)).size === 1) found.push(...matches.slice(0, 2));
  }
  return [...new Set(found)];
}

// ---------------------------------------------------------------- the pieces of a section

const GAP = '[...]';

/** The blocks in their order, with a mark where some are missing. */
function rendered(blocks: readonly Block[], shown: ReadonlySet<Block>): { text: string; truncated: boolean } {
  const out: string[] = [];
  let truncated = false;
  for (const entry of blocks) {
    if (shown.has(entry)) out.push(entry.text);
    else {
      truncated = true;
      if (out.at(-1) !== GAP) out.push(GAP);
    }
  }
  return { text: out.join('\n'), truncated };
}

// ---------------------------------------------------------------- one line per endpoint

type NamedField = { required: boolean; list: boolean; fields: Map<string, NamedField> };
/** One address with what all its documents together say about it. */
type IndexEntry = { ref: EndpointRef; endpoints: Endpoint[]; request: Map<string, NamedField>; answer: Map<string, NamedField>; /** By level. */ lines: string[] };

/** A name that can stand in a line without a word of prose beside it. */
const INDEX_NAME_RE = /^[\p{L}_$][\p{L}\p{N}_$-]{0,59}$/u;
const MAX_INDEX_LINE_CHARS = 400;
const INDEX_HEAD = 'Every documented endpoint in one line: req = fields of the request body (* required), 2xx = fields of the answer, {...} = inside of the field, [] = a list';
/**
 * From the poorest line to the richest: how many names, how deep, whether the answer
 * counts, and which fields of the request do. An example shows what is sent and states
 * nothing as required, so a request without a stated one gives all its names early.
 */
const INDEX_LEVELS = [
  { names: 8, request: 0, answer: -1, sent: 'required' },
  { names: 8, request: 0, answer: -1, sent: 'required or unstated' },
  { names: 8, request: 0, answer: 0, sent: 'required or unstated' },
  { names: 10, request: 0, answer: 1, sent: 'all' },
  { names: 20, request: 1, answer: 2, sent: 'all' },
] as const;

function namedFields(paths: Iterable<string>, required: ReadonlySet<string> = new Set()): Map<string, NamedField> {
  const root = new Map<string, NamedField>();
  for (const path of paths) {
    let fields = root;
    const parts = path.split('.');
    for (const [i, part] of parts.entries()) {
      const name = part.replace(/(?:\[\])+$/, '');
      // The answer itself is a list: its fields stand under a name that is empty.
      if (!INDEX_NAME_RE.test(name) && !(name === '' && i === 0)) break;
      const field = fields.get(name) ?? { required: false, list: false, fields: new Map() };
      field.list ||= part !== name;
      if (i === parts.length - 1) field.required ||= required.has(path);
      fields.set(name, field);
      fields = field.fields;
    }
  }
  return root;
}

function namesText(fields: ReadonlyMap<string, NamedField>, limit: number, depth: number): string {
  const names = [...fields].slice(0, limit).map(([name, field]) => `${name}${field.required ? '*' : ''}${field.list ? '[]' : ''}${depth > 0 && field.fields.size > 0 ? `{${namesText(field.fields, limit, depth - 1)}}` : ''}`);
  return [...names, ...(fields.size > limit ? ['...'] : [])].join(', ');
}

function indexLine({ ref, request, answer, lines }: IndexEntry, at: number): string {
  const level = INDEX_LEVELS[at];
  const required = new Map([...request].filter(([, field]) => field.required));
  const wanted = level.sent === 'all' || (level.sent !== 'required' && required.size === 0) ? request : required;
  const sent = namesText(wanted, level.names, level.request);
  const answered = level.answer < 0 ? '' : namesText(answer, level.names, level.answer);
  return lines[at] ??= safeLine(`${ref.method} ${safeLine(ref.path, 160)}${sent === '' ? '' : ` — req: ${sent}`}${answered === '' ? '' : ` — 2xx: ${answered}`}`, MAX_INDEX_LINE_CHARS);
}

/** `finish` and `invoices` of an address, in the form in which a sentence and an address meet. */
export const stemsOf = (text: string): string[] =>
  (text.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').toLowerCase().match(/\p{L}{3,40}/gu) ?? []).map((word) => word.replace(/ies$/, 'y').replace(/(?:(?<=ss|x|ch|sh)es|(?<!s)s)$/, ''));

/** A plan asks about the same documents for every case. */
const knownEntries = new WeakMap<ContractDocuments, IndexEntry[]>();

/** Every address of the documents once, also when several files describe it. */
function indexEntries(documents: ContractDocuments): IndexEntry[] {
  const known = knownEntries.get(documents);
  if (known !== undefined) return known;
  const groups = new Map<string, Endpoint[]>();
  for (const endpoint of documents.endpoints) {
    const segments = segmentsOf(normalizedPath(endpoint.path));
    const key = `${endpoint.method} ${segments.slice(Math.max(0, segments.findIndex((segment) => !COMMON_PREFIX_RE.test(segment)))).join('/')}`;
    groups.set(key, [...(groups.get(key) ?? []), endpoint]);
  }
  const entries = [...groups.values()].map((endpoints): IndexEntry => {
    const [{ method, path }] = endpoints;
    const hasBody = BODY_METHODS.includes(method);
    const sent = !hasBody ? [] : endpoints.flatMap((endpoint) => endpoint.blocks.flatMap((entry) => entry.requestFields));
    const rules = !hasBody ? [] : endpoints.flatMap(bodyConstraints);
    return {
      ref: { method, path }, endpoints,
      request: namedFields(sent, new Set(rules.filter(({ kind, value }) => kind === 'required' && value === true).map(({ field }) => field!))),
      answer: namedFields(endpoints.flatMap((endpoint) => answerPaths(documents, endpoint))),
      lines: [],
    };
  });
  knownEntries.set(documents, entries);
  return entries;
}

/**
 * The index in at most `maxBytes`. Every endpoint gets its poorest line before any
 * gets a richer one; `rankOf` says who comes first, and the lines stand in the order
 * of the documents. Null when there is no room for a single one.
 */
function endpointIndex(entries: readonly IndexEntry[], rankOf: (entry: IndexEntry) => number, maxBytes: number): string | null {
  const inTurn = entries.map((entry) => ({ entry, rank: rankOf(entry) * 2 + (entry.ref.method === 'POST' ? 0 : 1) })).sort((a, b) => a.rank - b.rank).map(({ entry }) => entry);
  const lines = new Map<IndexEntry, string>();
  const note = (count: number): string => `(${count} more documented endpoints have no room here)`;
  let used = byteLength(INDEX_HEAD);
  const place = (entry: IndexEntry, line: string, limit: number): boolean => {
    const before = lines.get(entry);
    const next = used - (before === undefined ? 0 : byteLength(before) + 1) + byteLength(line) + 1;
    if (next > limit) return false;
    lines.set(entry, line);
    used = next;
    return true;
  };
  const whole = used + inTurn.reduce((sum, entry) => sum + byteLength(indexLine(entry, 0)) + 1, 0) <= maxBytes;
  const limit = whole ? maxBytes : maxBytes - byteLength(note(entries.length)) - 1;
  for (const entry of inTurn) place(entry, indexLine(entry, 0), limit);
  if (lines.size === 0) return null;
  const listed = inTurn.filter((entry) => lines.has(entry));
  for (let level = 1; level < INDEX_LEVELS.length; level += 1) for (const entry of listed) place(entry, indexLine(entry, level), limit);
  const left = entries.length - lines.size;
  return [INDEX_HEAD, ...entries.flatMap((entry) => lines.get(entry) ?? []), ...(left > 0 ? [note(left)] : [])].join('\n');
}

// ---------------------------------------------------------------- the slice

export type ContractSliceOptions = {
  maxTokens?: number;
  /** Endpoints that a draft of these cases calls, the most important first. Their sections come before those the cases only name. */
  calls?: readonly EndpointRef[];
  /** Give the index of the endpoints also when no case names a documented one. */
  indexAlone?: boolean;
};

/**
 * The error answers that the documents of these files share, in at most `maxBytes`. A
 * customer may keep them in a file of their own, so without one there the surest of the
 * others counts.
 */
function sharedErrorAnswers(index: ContractIndex, files: ReadonlySet<string>, maxBytes: number): Array<{ of: ErrorAnswer; text: string }> {
  const near = index.errors.filter(({ file }) => files.has(file));
  const elsewhere = near.length > 0 ? null : bestOf(index.errors);
  let left = maxBytes;
  return (elsewhere === null ? near : [elsewhere]).flatMap((of) => {
    const text = errorAnswerText(of, left);
    if (text === null) return [];
    left -= byteLength(text) + 2;
    return [{ of, text }];
  });
}

/**
 * The documents of these cases in at most `maxTokens`; null when none of their
 * endpoints is documented or nothing useful fits. Every endpoint gets its answer
 * and rules before any gets its prose, and a block is never cut in half. What the
 * sections do not show whole stands in the index of all endpoints below them. For cases
 * that ask the API, the error answer that all endpoints share has its place before that.
 */
export function buildContractSlice(index: ContractIndex | null, cases: readonly TestCase[], opts: ContractSliceOptions = {}): ContractSlice | null {
  const maxTokens = Math.min(MAX_CONTRACT_SLICE_TOKENS, Math.floor(opts.maxTokens ?? MAX_CONTRACT_SLICE_TOKENS));
  if (index === null || maxTokens < MIN_CONTRACT_SLICE_TOKENS) return null;
  const users = new Map<Endpoint, string[]>();
  for (const { method, path } of opts.calls ?? []) for (const endpoint of bestMatches(index, method.toUpperCase(), cleanPath(path)).slice(0, 2)) if (users.size < MAX_CALLED_ENDPOINTS) users.set(endpoint, []);
  for (const testCase of cases) for (const endpoint of endpointsOf(index, testCase)) users.set(endpoint, [...(users.get(endpoint) ?? []), testCase.id]);
  if (users.size === 0 && opts.indexAlone !== true) return null;

  type Part = { title: string; blocks: Block[]; shown: Set<Block>; endpoint: Endpoint | null; shape: Shape | null };
  const titleOf = (file: string, line: number | null, name: string): string => safeLine(`[${line === null ? file : `${file}:${line}`}] ${name}`, MAX_LINE_CHARS);
  const parts: Part[] = [...users.keys()].map((endpoint) => ({ title: titleOf(endpoint.file, endpoint.line, `${endpoint.method} ${endpoint.path}`), blocks: endpoint.blocks, shown: new Set(), endpoint, shape: null }));
  // An answer that a document only calls by name: its object is worth a place right after the answers.
  const shapesOf = (endpoint: Endpoint): Shape[] => {
    const text = endpoint.blocks.map((entry) => entry.text).join('\n');
    const own = index.shapes.filter((shape) => shape.file === endpoint.file);
    return own.filter((shape) => new RegExp(`(?<![\\p{L}\\p{N}_])${shape.name}(?![\\p{L}\\p{N}_])`, 'u').test(text)).slice(0, MAX_SHAPES_PER_SECTION);
  };
  const maxBytes = maxTokens * BYTES_PER_TOKEN;
  const errorAnswers = users.size > 0 || cases.some(asksTheApi) ? sharedErrorAnswers(index, new Set([...users.keys()].map(({ file }) => file)), Math.min(MAX_ERROR_ANSWER_TOKENS * BYTES_PER_TOKEN, Math.floor(maxBytes * ERROR_ANSWER_SHARE))) : [];
  /** The room of the sections and the index. */
  const budget = maxBytes - errorAnswers.reduce((sum, { text }) => sum + byteLength(text) + 2, 0);
  /** An object of that heading would say the same again. */
  const isErrorAnswer = (shape: Shape): boolean => errorAnswers.some(({ of }) => of.file === shape.file && of.line === shape.line) && ![...users.keys()].some(({ file, blocks }) => file === shape.file && blocks.some((entry) => entry.responseShape === shape.name));
  for (const shape of new Set([...users.keys()].flatMap(shapesOf))) if (!isErrorAnswer(shape)) parts.push({ title: titleOf(shape.file, shape.line, shape.name), blocks: shape.blocks, shown: new Set(), endpoint: null, shape });

  const textOf = (part: Part): string => `${part.title}\n${rendered(part.blocks, part.shown).text}`;
  let used = 0;
  const costOf = (part: Part): number => byteLength(textOf(part)) + 2;
  const entries = indexEntries(index);
  /** The names of an endpoint stand in its section already. */
  const isWhole = (endpoint: Endpoint): boolean => parts.some((part) => part.endpoint === endpoint && part.shown.size > 0 && part.blocks.every((entry) => entry.priority > PRIORITY.rule || part.shown.has(entry)));
  const words = new Set(cases.flatMap(textsOf).flatMap(stemsOf));
  const rankOf = ({ ref, endpoints }: IndexEntry): number =>
    endpoints.some(isWhole) ? 3 : endpoints.some((endpoint) => users.has(endpoint)) ? 0 : segmentsOf(ref.path).filter((segment) => !PARAMETER_RE.test(segment) && !COMMON_PREFIX_RE.test(segment)).flatMap(stemsOf).some((stem) => words.has(stem)) ? 1 : 2;
  const indexLimit = MAX_ENDPOINT_INDEX_TOKENS * BYTES_PER_TOKEN;
  /** What the sections leave to the index: no more than it needs. */
  const reserve = users.size === 0 || entries.every(({ endpoints }) => endpoints.some((endpoint) => users.has(endpoint))) ? 0
    : Math.min(byteLength(endpointIndex(entries, rankOf, indexLimit) ?? '') + 2, Math.floor(budget * ENDPOINT_INDEX_SHARE));
  let lines: string | null = null;
  for (const priority of Object.values(PRIORITY)) {
    if (priority === PRIORITY.detail && entries.some(({ endpoints }) => !endpoints.some(isWhole))) {
      lines = endpointIndex(entries, rankOf, Math.min(indexLimit, budget - used - 2));
      if (lines !== null) used += byteLength(lines) + 2;
    }
    const room = priority < PRIORITY.detail ? budget - reserve : budget;
    // One block of every part in turn, so a long section does not take the room of the next one.
    const waiting = parts.map((part) => part.blocks.filter((entry) => entry.priority === priority));
    for (let round = 0; waiting.some((blocks) => round < blocks.length); round += 1) {
      for (const [i, part] of parts.entries()) {
        const entry = waiting[i][round];
        if (entry === undefined || (priority !== PRIORITY.heading && part.shown.size === 0)) continue;
        const before = part.shown.size === 0 ? 0 : costOf(part);
        part.shown.add(entry);
        const next = used - before + costOf(part);
        if (next > room) part.shown.delete(entry);
        else used = next;
      }
    }
  }
  // A heading alone documents nothing, unless the section has nothing else.
  for (const part of parts) if (part.shown.size > 0 && part.blocks.length > 1 && [...part.shown].every((entry) => entry.priority === PRIORITY.heading)) part.shown.clear();

  const sections = parts.flatMap((part): ContractSection[] => {
    const { endpoint } = part;
    if (endpoint === null || part.shown.size === 0) return [];
    const { text, truncated } = rendered(part.blocks, part.shown);
    const shown = part.blocks.filter((entry) => part.shown.has(entry));
    // "the Job object" counts only while the object itself is shown too.
    const named = shown.flatMap((entry) => parts.filter(({ shape, shown: visible }) => shape !== null && shape.name === entry.responseShape && shape.file === endpoint.file && visible.has(shape.json))).flatMap(({ shape }) => shape!.paths);
    return [{
      method: endpoint.method, path: endpoint.path, file: endpoint.file, line: endpoint.line, format: endpoint.format, text, truncated,
      response_paths: [...new Set([...shown.flatMap((entry) => entry.responsePaths), ...named])],
      constraints: [...new Map(shown.flatMap((entry) => entry.constraints).map((constraint) => [JSON.stringify([constraint.in, constraint.field, constraint.kind, constraint.value]), constraint])).values()]
        .map((constraint) => ({ method: endpoint.method, path: endpoint.path, ...constraint })),
      case_ids: users.get(endpoint)!,
    }];
  });
  if (sections.length === 0 && (opts.indexAlone !== true || lines === null)) return null;
  const text = [...parts.filter((part) => part.shown.size > 0).map(textOf), ...errorAnswers.map((entry) => entry.text), ...(lines === null ? [] : [lines])].join('\n\n');
  const names = new Set(parts.filter((part) => part.shown.size > 0).map((part) => (part.endpoint ?? part.shape)!.file));
  const sources = index.files.filter(({ file }) => names.has(file));
  return {
    text,
    sha256: hashOf({ version: 1, text, sources }),
    tokens: estimateTokens(text),
    truncated: parts.some((part) => part.shown.size < part.blocks.length),
    sources,
    sections,
    omitted_endpoints: parts.filter((part) => part.endpoint !== null && part.shown.size === 0).map((part) => safeLine(`${part.endpoint!.method} ${part.endpoint!.path}`)),
    documents: index,
  };
}

/**
 * What a check may ask about the documents of a case. A case that names no documented
 * endpoint has no slice, and its draft can still call one that a document describes.
 */
export const contractForChecks = (index: ContractIndex | null, slice: ContractSlice | null): ContractSlice | null =>
  slice ?? (index === null ? null : { text: '', sha256: index.sha256, tokens: 0, truncated: true, sources: [], sections: [], omitted_endpoints: [], documents: index });

/** The slice of these cases straight from a workspace. */
export const contractSliceForCases = (workspaceDir: string, cases: readonly TestCase[], opts: ContractSliceOptions = {}): ContractSlice | null =>
  buildContractSlice(loadContractIndex(workspaceDir), cases, opts);

// ---------------------------------------------------------------- questions to a slice

/** Whether the slice shows a document of an endpoint that this case names. */
export const contractCovers = (slice: ContractSlice | null, caseId: string): boolean => slice !== null && slice.sections.some((section) => section.case_ids.includes(caseId));

/**
 * Dot paths that the documents state for the 2xx JSON answer of an endpoint, also those
 * that a slice had no room for. Empty when no document states one.
 */
export function documentedResponsePaths(slice: Pick<ContractSlice, 'documents'> | null, method: string, path: string): string[] {
  if (slice === null) return [];
  const { documents } = slice;
  return [...new Set(bestMatches(documents, method.toUpperCase(), cleanPath(path)).flatMap((endpoint) => answerPaths(documents, endpoint)))].sort(byText);
}

/**
 * The rules that the documents state for the request body of one endpoint, also those
 * that a slice had no room for: a value has to keep every one of them.
 * Many documents list the fields of a request without saying that they stand in its
 * body. That counts for a method that has a body; a rule about an answer never does.
 */
export const documentedBodyRules = (slice: Pick<ContractSlice, 'documents'> | null, method: string, path: string): ContractConstraint[] =>
  slice === null || !BODY_METHODS.includes(method.toUpperCase()) ? [] : bestMatches(slice.documents, method.toUpperCase(), cleanPath(path)).flatMap(bodyConstraints);

/**
 * Every name that the documents may mean as a field of the request body of one
 * endpoint, also where they do not say on which side it stands. A name that is
 * missing here is one that no document knows.
 */
export const documentedBodyFields = (slice: Pick<ContractSlice, 'documents'> | null, method: string, path: string): Set<string> =>
  new Set(slice === null || !BODY_METHODS.includes(method.toUpperCase()) ? []
    : bestMatches(slice.documents, method.toUpperCase(), cleanPath(path))
      .flatMap((endpoint) => [...endpoint.blocks.flatMap((entry) => [...entry.requestFields, ...entry.maybeRequestFields]), ...bodyConstraints(endpoint).map(({ field }) => field!)]));

/** Every rule the shown documents state in a form this module understands, each with its citation. */
export const documentedConstraints = (slice: ContractSlice | null): ContractConstraint[] => (slice === null ? [] : slice.sections.flatMap((section) => section.constraints));
