// API descriptions as an inventory of what exists (real, Phase 3 of
// docs/adr/startup-onboarding-roadmap.md).
//
// Reads OpenAPI 3.x and Swagger 2.0 (.json, .yaml, .yml) and GraphQL SDL
// (.graphql, .gql). It takes operation addresses, operation ids and parameter
// names, and nothing else: examples, defaults, enums, response schemas and
// descriptions could pass for an expected value, so they are never read into
// the result.
//
// Fail closed: a symlink, a special file, more than 5 MiB, invalid UTF-8, a
// prototype key, a broken document and one without any operation are errors. An
// empty API would otherwise look like one whose operations all disappeared.
// References are followed inside the same document only; no file and no address
// is ever opened because a schema names it. An API description comes from the
// application's team, so a file in a folder that a role can write is refused.
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { prototypeKeyPath, safeLineProblem } from '../owner-answers.ts';
import { readExternalFileBytes } from '../requirements-intake.ts';
import { safePageText } from '../visual-page-text.ts';
import { DiscoveryError } from './ids.ts';
import { describedRoute } from './safe-route.ts';

export const MAX_SCHEMA_BYTES = 5 * 1024 * 1024;
export const MAX_SCHEMA_OPERATIONS = 5_000;
export const MAX_SCHEMA_FILES = 20;
const MAX_PARAMETERS = 100;
const MAX_NAME_CHARS = 200;
const MAX_REFERENCE_HOPS = 5;

const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;
const PROTOTYPE_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

export type SchemaOperation = {
  kind: 'api_operation' | 'graphql_operation';
  /** `GET`, or `query`, `mutation`, `subscription`. */
  method: string;
  /** The route with the API's base path, or the GraphQL field name. */
  name: string;
  /** The route without the base path; equal to `name` when there is none. */
  short_name: string;
  operation_id: string | null;
  parameters: Array<{ name: string; in: string }>;
  deprecated: boolean;
  observed_only: true;
};

export type SchemaInventory = {
  /** File name without its folder. */
  file: string;
  format: 'openapi' | 'swagger' | 'graphql';
  version: string | null;
  operations: SchemaOperation[];
  /** References that point outside the document, and names that could not be kept. */
  omitted: number;
  observed_only: true;
};

type Fields = Record<string, unknown>;

const isObject = (value: unknown): value is Fields => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value: unknown, key: string): unknown => (isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined);

/** A name from the schema as one safe line, or null when nothing of it can be shown. */
function safeName(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '' || value.length > MAX_NAME_CHARS) return null;
  const name = safePageText(value);
  return safeLineProblem(name, MAX_NAME_CHARS) === null ? name : null;
}

// ---------------------------------------------------------------- the file

/**
 * Whether a file is in one of these folders, by the identity of the folders
 * above it: a disk that ignores letter case knows one folder by many paths.
 */
export function isInsideFolder(file: string, folders: readonly string[]): boolean {
  const identity = (target: string): string | null => {
    const stat = fs.statSync(target, { bigint: true, throwIfNoEntry: false });
    return stat === undefined ? null : `${stat.dev}:${stat.ino}`;
  };
  const wanted = new Set(folders.map(identity).filter((entry) => entry !== null));
  let current = path.dirname(fs.realpathSync(file));
  while (!wanted.has(identity(current) ?? '')) {
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
  return true;
}

function readSchemaText(file: string, excluded: readonly string[]): { text: string; base: string; extension: string } {
  if (typeof file !== 'string' || file.trim() === '' || file.includes('\0')) throw new DiscoveryError('--schema must be a non-empty path');
  const abs = path.resolve(file);
  const base = path.basename(abs);
  const extension = path.extname(base).toLowerCase();
  const refuse = (reason: string): never => {
    throw new DiscoveryError(`--schema ${JSON.stringify(base)} ${reason}`);
  };
  if (safeLineProblem(base, MAX_NAME_CHARS) !== null) refuse('has an unsafe file name');
  if (!['.json', '.yaml', '.yml', '.graphql', '.gql'].includes(extension)) refuse('must end in .json, .yaml, .yml, .graphql or .gql');
  if (fs.lstatSync(abs, { throwIfNoEntry: false }) === undefined) refuse('does not exist');
  let bytes: Buffer | null = null;
  try {
    // The reader looks at the real path of the open file again, so a folder that is swapped meanwhile gains nothing.
    if (!isInsideFolder(abs, excluded)) bytes = readExternalFileBytes(abs, '--schema', excluded, MAX_SCHEMA_BYTES);
  } catch (error) {
    refuse(`is unreadable or unsafe (fail-closed): ${(error as Error).message.replaceAll(`--schema ${abs}`, 'it').replaceAll(abs, base)}`);
  }
  if (bytes === null) return refuse("is inside the workspace or its control folder; pass the file of the application's own repository");
  let text = '';
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    refuse('is not valid UTF-8 (fail-closed)');
  }
  if (text.includes('\0')) refuse('contains NUL bytes (fail-closed)');
  return { text, base, extension };
}

/**
 * Read one API description from outside the `excluded` folders. Every refusal
 * names the file and never quotes its content.
 */
export function readSchema(file: string, excluded: readonly string[] = []): SchemaInventory {
  const { text, base, extension } = readSchemaText(file, excluded);
  const refuse = (reason: string): never => {
    throw new DiscoveryError(`--schema ${JSON.stringify(base)} ${reason}`);
  };
  let inventory: Omit<SchemaInventory, 'file' | 'observed_only'>;
  try {
    inventory = extension === '.graphql' || extension === '.gql' ? graphqlInventory(text) : openApiInventory(parseDocument(text, extension));
  } catch (error) {
    if (error instanceof DiscoveryError) return refuse(error.message);
    if (error instanceof RangeError) return refuse('is nested too deeply (fail-closed)');
    throw error;
  }
  if (inventory.operations.length === 0) refuse('declares no operation; an empty description proves nothing about the API');
  if (inventory.operations.length > MAX_SCHEMA_OPERATIONS) refuse(`declares more than ${MAX_SCHEMA_OPERATIONS} operations`);
  return { file: base, ...inventory, observed_only: true };
}

export function readSchemas(files: readonly string[], excluded: readonly string[] = []): SchemaInventory[] {
  if (files.length > MAX_SCHEMA_FILES) throw new DiscoveryError(`--schema may be given at most ${MAX_SCHEMA_FILES} times`);
  const schemas = files.map((file) => readSchema(file, excluded));
  const names = schemas.map((schema) => schema.file.toLowerCase());
  const repeated = names.find((name, index) => names.indexOf(name) !== index);
  // The file name tells two descriptions apart in the ledger.
  if (repeated !== undefined) throw new DiscoveryError(`--schema: two files are called ${JSON.stringify(repeated)}; rename one`);
  return schemas;
}

// ---------------------------------------------------------------- OpenAPI and Swagger

function parseDocument(text: string, extension: string): Fields {
  let root: unknown;
  if (extension === '.json') {
    try {
      root = JSON.parse(text);
    } catch (error) {
      if (error instanceof RangeError) throw error;
      throw new DiscoveryError('is not valid JSON (fail-closed)');
    }
  } else {
    try {
      const document = YAML.parseDocument(text, { uniqueKeys: true });
      if (document.errors.length > 0) throw new Error('invalid');
      root = document.toJS({ maxAliasCount: 100 });
    } catch (error) {
      if (error instanceof RangeError) throw error;
      throw new DiscoveryError('is not valid YAML, or repeats aliases too often (fail-closed)');
    }
  }
  if (prototypeKeyPath(root)) throw new DiscoveryError('contains a forbidden prototype key (fail-closed)');
  if (!isObject(root)) throw new DiscoveryError('is no API description: its top level must be an object');
  return root;
}

/** Follow references inside the document; undefined when one points outside, nowhere, or in a circle. */
function resolved(root: Fields, value: unknown): Fields | undefined {
  let current = value;
  for (let hops = 0; hops <= MAX_REFERENCE_HOPS; hops += 1) {
    if (!isObject(current)) return undefined;
    const reference = own(current, '$ref');
    if (reference === undefined) return current;
    if (typeof reference !== 'string' || !reference.startsWith('#/')) return undefined;
    current = reference.slice(2).split('/').reduce<unknown>((node, part) => {
      let key = part;
      try {
        key = decodeURIComponent(part);
      } catch {
        // Not percent-encoded; the raw key still applies.
      }
      return own(node, key.replaceAll('~1', '/').replaceAll('~0', '~'));
    }, root);
  }
  return undefined;
}

/** Stands for the host of a server address, which is never opened. */
const SOME_HOST = 'http://api.example.test';

/** The path that every server address shares, or an empty string: a host says nothing about an operation. */
function basePath(root: Fields, swagger: boolean): string {
  const trimmed = (value: string): string => value.replace(/\/+$/, '');
  if (swagger) {
    const given = own(root, 'basePath');
    return typeof given === 'string' && given.startsWith('/') ? trimmed(given) : '';
  }
  const servers = own(root, 'servers');
  const paths = (Array.isArray(servers) ? servers : []).map((server) => {
    const address = own(server, 'url');
    if (typeof address !== 'string') return '';
    try {
      // Only the path counts, so a `{variable}` in the scheme, host or port does not matter.
      const { pathname } = new URL(address.replace(/^(?:[^/?#]*:)?\/\/[^/?#]*/, SOME_HOST), SOME_HOST);
      // One in the path may stand for anything (`{` is escaped by now), so such an address gives no path.
      return /%7B/i.test(pathname) ? '' : trimmed(pathname);
    } catch {
      return '';
    }
  });
  return paths.length > 0 && paths.every((entry) => entry === paths[0]) ? paths[0]! : '';
}

function openApiInventory(root: Fields): Omit<SchemaInventory, 'file' | 'observed_only'> {
  const [openapi, swagger] = [own(root, 'openapi'), own(root, 'swagger')];
  const isSwagger = swagger === '2.0' || swagger === 2;
  if (!isSwagger && !(typeof openapi === 'string' && /^3\.\d{1,3}(?:\.\d{1,3})?$/.test(openapi))) {
    throw new DiscoveryError('is neither OpenAPI 3.x (openapi: "3...") nor Swagger 2.0 (swagger: "2.0")');
  }
  const paths = own(root, 'paths');
  if (paths !== undefined && !isObject(paths)) throw new DiscoveryError('has a paths field that is no object');
  const base = basePath(root, isSwagger);
  const operations = new Map<string, SchemaOperation>();
  let omitted = 0;

  const parametersOf = (lists: unknown[]): SchemaOperation['parameters'] => {
    const byKey = new Map<string, { name: string; in: string }>();
    for (const entry of lists.flatMap((list) => (Array.isArray(list) ? list : []))) {
      const parameter = resolved(root, entry);
      const name = safeName(own(parameter, 'name'));
      const place = own(parameter, 'in');
      const known = typeof place === 'string' && ['query', 'path', 'header', 'cookie', 'body', 'formData', 'querystring'].includes(place);
      if (name === null || !known || byKey.size >= MAX_PARAMETERS) omitted += 1;
      else byKey.set(`${place} ${name}`, { name, in: place });
    }
    return [...byKey.values()].sort((a, b) => `${a.in} ${a.name}`.localeCompare(`${b.in} ${b.name}`, 'en'));
  };

  for (const [address, entry] of Object.entries(paths ?? {})) {
    if (address.startsWith('x-')) continue;
    const item = resolved(root, entry);
    if (!address.startsWith('/') || item === undefined) {
      omitted += 1;
      continue;
    }
    for (const method of HTTP_METHODS) {
      const operation = own(item, method);
      if (operation === undefined) continue;
      if (!isObject(operation)) throw new DiscoveryError('has an operation that is no object');
      const name = describedRoute(`${base}${address}`);
      const key = `${method} ${name}`;
      if (operations.has(key)) {
        omitted += 1; // Two addresses that differ only in what looks like a record.
        continue;
      }
      operations.set(key, {
        kind: 'api_operation',
        method: method.toUpperCase(),
        name,
        short_name: describedRoute(address),
        operation_id: safeName(own(operation, 'operationId')),
        parameters: parametersOf([own(item, 'parameters'), own(operation, 'parameters')]),
        deprecated: own(operation, 'deprecated') === true,
        observed_only: true,
      });
    }
  }
  return { format: isSwagger ? 'swagger' : 'openapi', version: isSwagger ? '2.0' : (openapi as string), operations: [...operations.values()], omitted };
}

// ---------------------------------------------------------------- GraphQL SDL

// In a block string every character has one reading, so an escaped `\"""` at the
// end of an open one can never be read again as its end.
const GRAPHQL_TOKEN_RE =
  /(?<skip>[\s,\u{FEFF}]+|#[^\n\r]*)|(?<text>"""(?:\\"""|\\(?!""")|[^"\\]|"(?!""))*"""|"(?!"")(?:\\.|[^"\\\n\r])*")|(?<name>[_A-Za-z][_0-9A-Za-z]*)|(?<other>\.\.\.|[!$&()|:=@[\]{}]|-?\d[0-9.eE+-]*)/uy;

/** The tokens without white space, comments and descriptions. A string that is a value stays as `""`. */
function graphqlTokens(text: string): string[] {
  const tokens: string[] = [];
  GRAPHQL_TOKEN_RE.lastIndex = 0;
  let at = 0;
  while (at < text.length) {
    GRAPHQL_TOKEN_RE.lastIndex = at;
    const match = GRAPHQL_TOKEN_RE.exec(text);
    if (match === null) throw new DiscoveryError('is not a valid GraphQL schema (fail-closed)');
    at = GRAPHQL_TOKEN_RE.lastIndex;
    const { name, other, text: quoted } = match.groups!;
    if (name !== undefined || other !== undefined) {
      if (name !== undefined && PROTOTYPE_NAMES.has(name)) throw new DiscoveryError('uses a forbidden prototype name (fail-closed)');
      tokens.push((name ?? other)!);
    } else if (quoted !== undefined && ['=', ':', '[', '""'].includes(tokens.at(-1) ?? '')) {
      tokens.push('""'); // A default value or a directive argument, whose content is never kept.
    }
  }
  return tokens;
}

const OPENING: Record<string, string> = { '{': '}', '(': ')', '[': ']' };
const NAME_RE = /^[_A-Za-z][_0-9A-Za-z]*$/;

class GraphqlReader {
  private readonly tokens: string[];
  private at = 0;
  /** Fields of every object type, with their arguments. */
  readonly types = new Map<string, Map<string, { parameters: string[]; deprecated: boolean }>>();
  readonly roots: Record<string, string> = {};

  constructor(text: string) {
    this.tokens = graphqlTokens(text);
  }

  private next(): string | undefined {
    return this.tokens[this.at];
  }

  private fail(): never {
    throw new DiscoveryError('is not a valid GraphQL schema (fail-closed)');
  }

  private take(expected?: string): string {
    const token = this.next();
    if (token === undefined || (expected !== undefined && token !== expected)) this.fail();
    this.at += 1;
    return token;
  }

  private name(): string {
    const token = this.take();
    return NAME_RE.test(token) ? token : this.fail();
  }

  /** Skip a balanced group; `each` sees every token directly inside it. */
  private group(each: (token: string) => void = () => {}): void {
    const closing: string[] = [];
    do {
      const token = this.take();
      if (closing.length === 1 && !Object.hasOwn(OPENING, token) && token !== closing[0]) each(token);
      if (Object.hasOwn(OPENING, token)) closing.push(OPENING[token]!);
      else if (['}', ')', ']'].includes(token) && closing.pop() !== token) this.fail();
    } while (closing.length > 0);
  }

  private directives(): string[] {
    const names: string[] = [];
    while (this.next() === '@') {
      this.take();
      names.push(this.name());
      if (this.next() === '(') this.group();
    }
    return names;
  }

  private typeReference(): void {
    if (this.next() === '[') this.group();
    else this.name();
    if (this.next() === '!') this.take();
  }

  private value(): void {
    if (Object.hasOwn(OPENING, this.next() ?? '')) this.group();
    else {
      if (this.next() === '$') this.take();
      this.take();
    }
  }

  private argumentNames(): string[] {
    const names: string[] = [];
    this.take('(');
    while (this.next() !== ')') {
      if (this.next() === '""') this.take(); // A description behind a default value that is a string.
      names.push(this.name());
      this.take(':');
      this.typeReference();
      if (this.next() === '=') {
        this.take();
        this.value();
      }
      this.directives();
    }
    this.take(')');
    return names;
  }

  private objectType(): void {
    const type = this.name();
    const fields = this.types.get(type) ?? new Map();
    this.types.set(type, fields);
    if (this.next() === 'implements') {
      this.take();
      if (this.next() === '&') this.take();
      this.name();
      while (this.next() === '&') {
        this.take();
        this.name();
      }
    }
    this.directives();
    if (this.next() !== '{') return;
    this.take();
    while (this.next() !== '}') {
      const field = this.name();
      const parameters = this.next() === '(' ? this.argumentNames() : [];
      this.take(':');
      this.typeReference();
      fields.set(field, { parameters, deprecated: this.directives().includes('deprecated') });
    }
    this.take('}');
  }

  private schemaDefinition(): void {
    const directives = this.directives();
    if (this.next() !== '{') return directives.length > 0 ? undefined : this.fail(); // `extend schema @link(...)`
    this.take();
    while (this.next() !== '}') {
      const operation = this.name();
      this.take(':');
      this.roots[operation] = this.name();
    }
    this.take('}');
  }

  read(): void {
    while (this.next() !== undefined) {
      if (this.next() === 'extend') this.take();
      const keyword = this.name();
      if (keyword === 'type') this.objectType();
      else if (keyword === 'schema') this.schemaDefinition();
      else if (['interface', 'union', 'enum', 'input', 'scalar', 'directive'].includes(keyword)) this.skipDefinition(keyword);
      else this.fail();
    }
  }

  /** Any other definition adds no operation. It has a name and ends where the next one starts. */
  private skipDefinition(keyword: string): void {
    const starts = ['extend', 'type', 'schema', 'interface', 'union', 'enum', 'input', 'scalar', 'directive'];
    if (keyword === 'directive') this.take('@');
    this.name();
    while (this.next() !== undefined && !(starts.includes(this.next()) && !['&', '|', '=', '@', 'on', 'implements'].includes(this.tokens[this.at - 1]!))) {
      if (Object.hasOwn(OPENING, this.next())) this.group();
      else if (['}', ')', ']'].includes(this.next())) this.fail();
      else this.take();
    }
  }
}

function graphqlInventory(text: string): Omit<SchemaInventory, 'file' | 'observed_only'> {
  const reader = new GraphqlReader(text);
  reader.read();
  const explicit = Object.keys(reader.roots).length > 0;
  const defaults: Record<string, string> = { query: 'Query', mutation: 'Mutation', subscription: 'Subscription' };
  let omitted = 0;
  const operations = Object.keys(defaults).flatMap((operation): SchemaOperation[] => {
    const type = explicit && Object.hasOwn(reader.roots, operation) ? reader.roots[operation]! : explicit ? undefined : defaults[operation]!;
    return [...(type === undefined ? [] : (reader.types.get(type) ?? []))].flatMap(([field, facts]): SchemaOperation[] => {
      const name = safeName(field);
      const parameters = facts.parameters.map(safeName).filter((entry): entry is string => entry !== null).slice(0, MAX_PARAMETERS);
      omitted += facts.parameters.length - parameters.length + (name === null ? 1 : 0);
      if (name === null) return [];
      return [{
        kind: 'graphql_operation', method: operation, name, short_name: name, operation_id: null,
        parameters: [...new Set(parameters)].sort().map((entry) => ({ name: entry, in: 'argument' })), deprecated: facts.deprecated, observed_only: true,
      }];
    });
  });
  return { format: 'graphql', version: null, operations, omitted };
}
