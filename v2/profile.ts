// Target profile contract (v1) for project-specific QA facts.
//
// Phase 0 of the v1 productization plan (owner decision 21 Dec 2026): target-app
// facts, source/ticket rules, routes, actors, locator policy, prompt facts,
// test-design policy and optional Phase 2 model overrides live in one strict
// YAML/JSON contract. Validation is fail-closed: unknown keys, prototype keys,
// unsafe paths, invalid URLs/credentials, non-canonical allowlist hosts,
// enabled surfaces outside the allowlist, control/bidi/zero-width characters
// in free text, invalid or unsafe regular expressions, and symlinked (in any
// path segment), non-regular, oversized, NUL-bearing or non-UTF-8 files are
// refused. The shared built-in TokenMart profile is deep-frozen, and a custom
// profile never inherits TokenMart's ticket-key or route patterns.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { redact } from '../scripts/redact.ts';
import { readOptionalRegularFileBytes } from './orchestrator/safe-fs.ts';
import { nonRoutableProviderHostReason } from './broker/egress-proxy.ts';
import { auditReworkLimitProblems } from './orchestrator/audit-rework-limits.ts';
import { parseAutomationSection, type TargetProfileAutomation } from './orchestrator/stage5/limits.ts';
import { isLanguagePackId, LANGUAGE_PACK_IDS, type LanguagePackId } from './orchestrator/cue-packs.ts';

export const MAX_TARGET_PROFILE_BYTES = 512 * 1024;

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_TOKENMART_PROFILE_PATH = path.join(HERE, 'profiles', 'tokenmart.yaml');

const PROJECT_RE = /^[a-z][a-z0-9-]{0,63}$/;
const PREFIX_RE = /^[A-Z][A-Z0-9_-]{0,31}$/;
const ACTOR_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const CRED_ENV_RE = /^QA_TEST_CRED_[A-Z0-9_]+$/;
const PROVIDER_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const ROLE_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
const STATE_SET_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const API_KEY_ENV_RE = /^QA_KEY_[A-Z0-9_]+$/;
const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
const SECRET_HEADER_VALUE_RE =
  /(?:sk-[A-Za-z0-9_-]{6,}|pk-[A-Za-z0-9_-]{6,}|ghp_|gho_|ghs_|github_pat_|xox[baprs]-|AKIA|AIza|\bBearer\s+\S+|\bBasic\s+\S+|secret|password|passwd|api[_-]?key|token)/i;
// Credential headers (keys come only from api_key_env) and the framing,
// routing and hop-by-hop headers the HTTP client owns: a profile copy of
// Host, Content-Length or Transfer-Encoding could retarget or smuggle a request.
const FORBIDDEN_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'x-goog-api-key',
  'api-key',
  'cookie',
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
  'expect',
  'keep-alive',
  'proxy-authenticate',
  'proxy-connection',
]);

/**
 * The nine pipeline roles from v2/roles.yaml. A profile may only override
 * models for these role ids.
 */
export const VALID_ROLE_IDS = [
  'watcher',
  'strategist',
  'analyst',
  'testability-judge',
  'automation-api',
  'automation-web',
  'triage-drafter',
  'repair-proposer',
  'auditor',
] as const;
const VALID_ROLE_ID_SET = new Set<string>(VALID_ROLE_IDS);

export type BillingMode = 'subscription' | 'api-capped' | 'self-hosted';
export type ProviderDriver = 'anthropic' | 'openai' | 'gemini' | 'openai-compatible' | 'opencode';

export type ModelPrice = {
  input_per_mtok: number;
  output_per_mtok: number;
  cache_read_per_mtok?: number;
  cache_write_per_mtok?: number;
};

export type TargetProfileProvider = {
  driver: ProviderDriver;
  base_url?: string;
  api_key_env?: string;
  billing?: BillingMode;
  headers?: Record<string, string>;
};

export type TargetProfileModelFallback = {
  provider: string;
  model: string;
  model_family?: string;
  options?: Record<string, unknown>;
};

export type TargetProfileRoleOverride = {
  provider?: string;
  model?: string;
  model_family?: string;
  billing?: BillingMode;
  usd_cap?: number;
  options?: Record<string, unknown>;
  fallback?: TargetProfileModelFallback;
  timeout_seconds?: number;
};

export type TargetProfilePolicy = {
  auditor_family?: 'different-from-producers' | 'waived';
  waiver_reason?: string;
};

export type TargetProfileModels = {
  providers?: Record<string, TargetProfileProvider>;
  roles?: Record<string, TargetProfileRoleOverride>;
  prices?: Record<string, ModelPrice>;
  policy?: TargetProfilePolicy;
};

const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const TOP_LEVEL_KEYS = new Set([
  'version',
  'project',
  'sources',
  'surfaces',
  'target',
  'actors',
  'auth',
  'domain',
  'locators',
  'harness',
  'test_design',
  'audit_rework',
  'automation',
  'models',
]);
const SOURCES_KEYS = new Set(['docs', 'tickets', 'intake_mode', 'hierarchy']);
const DOC_KEYS = new Set(['path', 'prefix', 'kind', 'status']);
const TICKET_KEYS = new Set(['path', 'key_pattern']);
const SURFACE_KEYS = new Set(['base_url', 'enabled', 'health_path']);
const TARGET_KEYS = new Set(['allow_hosts', 'environment', 'routes', 'route_pattern']);
const ACTOR_KEYS = new Set(['user_env', 'secret_env', 'role', 'attributes']);
const MAX_ACTOR_ATTRIBUTES = 8;
const ATTRIBUTE_KEY_RE = /^[a-z][a-z0-9_]{0,31}$/;
const ATTRIBUTE_VALUE_RE = /^[a-z][a-z0-9_-]{0,31}$/;
/** Values that say what an actor may do instead of where it belongs. */
const PERMISSION_VALUES = new Set(['true', 'false', 'yes', 'no', 'none', 'all']);
const AUTH_KEYS = new Set(['mode', 'login_path', 'signed_in_marker', 'default_actor', 'request', 'token', 'form']);
const AUTH_REQUEST_KEYS = new Set(['surface', 'path', 'user_field', 'secret_field']);
const AUTH_TOKEN_KEYS = new Set(['response_field', 'store', 'key']);
const AUTH_FORM_KEYS = new Set(['user', 'secret', 'submit']);
const DOMAIN_KEYS = new Set(['money_minor_units', 'timezone', 'state_sets']);
const LOCATORS_KEYS = new Set(['strategy', 'testids', 'forbid']);
const HARNESS_KEYS = new Set(['support_module', 'prompt_facts']);
const TEST_DESIGN_KEYS = new Set(['method', 'enforce', 'languages']);
const AUDIT_REWORK_KEYS = new Set(['enabled', 'max_rounds', 'clean_repeats']);
const MODELS_KEYS = new Set(['providers', 'roles', 'prices', 'policy']);
const PROVIDER_CONFIG_KEYS = new Set(['driver', 'base_url', 'api_key_env', 'billing', 'headers']);
const MODEL_FALLBACK_KEYS = new Set(['provider', 'model', 'model_family', 'family', 'options']);
const MODEL_PRICE_KEYS = new Set(['input_per_mtok', 'output_per_mtok', 'cache_read_per_mtok', 'cache_write_per_mtok']);
const MODEL_POLICY_KEYS = new Set(['auditor_family', 'waiver_reason']);
const PROVIDER_DRIVERS = new Set<string>(['anthropic', 'openai', 'gemini', 'openai-compatible', 'opencode']);
const PAID_NATIVE_DRIVERS = new Set<string>(['anthropic', 'openai', 'gemini']);
const BILLING_MODES = new Set<string>(['subscription', 'api-capped', 'self-hosted']);
const FORBIDDEN_ROLE_KEYS = new Set([
  'reads',
  'writes',
  'tools',
  'mcp_tools',
  'gate',
  'bash_allow',
  'output_schema',
  'sharded',
  'purpose',
  'conditional',
  'wake_when',
]);
const ALLOWED_ROLE_OVERRIDE_KEYS = new Set([
  'provider',
  'model',
  'model_family',
  'family',
  'options',
  'fallback',
  'billing',
  'timeout_seconds',
  'usd_cap',
]);

export const PROMPT_FACT_KEYS = [
  'tracker_statuses',
  'analyst_service_note',
  'api_helper_line',
  'web_locator_line',
  'spec_forbidden_line',
] as const;
export type PromptFactKey = (typeof PROMPT_FACT_KEYS)[number];

export type TargetProfileSourceKind = 'prd' | 'api' | 'design' | 'doc';

/**
 * How far a document may be trusted today. `stale`: it described the product
 * once and may no longer be the only source of an expectation. `unknown`:
 * nobody has confirmed it. A source without a status counts as `current`.
 */
export const SOURCE_FRESHNESS = ['current', 'stale', 'unknown'] as const;
export type SourceFreshness = (typeof SOURCE_FRESHNESS)[number];

export function isSourceFreshness(value: unknown): value is SourceFreshness {
  return typeof value === 'string' && (SOURCE_FRESHNESS as readonly string[]).includes(value);
}

/** Statement prefix of the owner's approved answers (v2/owner-answers.ts); no document may claim it. */
export const OWNER_ANSWER_PREFIX = 'OWNER-ANS';

export type TargetProfileSource = {
  path: string;
  prefix: string;
  kind: TargetProfileSourceKind;
  /** Present only when the profile declares it; absent means `current`. */
  status?: SourceFreshness;
};

export type TargetProfileTicketSource = {
  path: string;
  key_pattern?: string;
};

export type TargetProfileSources = {
  docs: TargetProfileSource[];
  tickets?: TargetProfileTicketSource;
  intake_mode: 'tagged-only' | 'auto' | 'free-text';
  hierarchy: string[];
};

export type TargetProfileSurface = {
  base_url: string;
  enabled: boolean;
  /** Path below `base_url` that answers 2xx when the service is up (pre-flight; default `/health`). */
  health_path?: string;
};

export type TargetProfileSurfaces = {
  api: TargetProfileSurface;
  web: TargetProfileSurface;
};

export type TargetProfileTarget = {
  allow_hosts: string[];
  environment: 'bench' | 'test' | 'staging';
  routes?: string[];
  route_pattern?: string;
};

export type TargetProfileActor = {
  user_env?: string;
  secret_env?: string;
  role?: string;
  /**
   * Where the actor belongs, in the customer's own words, such as a tenant or a
   * department. A tag never holds a limit, an amount or a permission: those are rules
   * of the application, and a test has to find them out.
   */
  attributes?: Record<string, string>;
};

/**
 * How a capture signs in (`auth.mode`). `api-cookie`: POST the credentials as
 * JSON and keep the session cookie of the answer. `api-json`: the same, but the
 * answer carries a token that the web app reads from browser storage or a
 * cookie. `form`: fill in and submit the sign-in screen.
 */
export const AUTH_MODES = ['api-cookie', 'api-json', 'form'] as const;
export type AuthMode = (typeof AUTH_MODES)[number];

export const AUTH_TOKEN_STORES = ['local-storage', 'session-storage', 'cookie'] as const;
export type AuthTokenStore = (typeof AUTH_TOKEN_STORES)[number];

/** One element of the app, named by exactly one of these; the text is compared exactly. */
export type TargetProfileAuthLocator =
  | { label: string }
  | { placeholder: string }
  | { role: string; name?: string }
  | { text: string }
  | { testid: string }
  /** The `name` attribute of an input. */
  | { field: string };

export type TargetProfileAuthRequest = {
  /** The surface whose `base_url` the path belongs to. */
  surface: 'api' | 'web';
  path: string;
  user_field: string;
  secret_field: string;
};

export type TargetProfileAuthToken = {
  /** Dot path of the token in the JSON answer, for example `data.token`. */
  response_field: string;
  store: AuthTokenStore;
  /** The storage key or cookie name the web app reads. */
  key: string;
};

export type TargetProfileAuthForm = {
  user: TargetProfileAuthLocator;
  secret: TargetProfileAuthLocator;
  submit: TargetProfileAuthLocator;
};

/**
 * How page snapshots and visual captures sign in as an actor. It never holds a
 * credential: user and secret come only from the actor's `user_env` and
 * `secret_env` (v2/orchestrator/capture-session.ts).
 */
export type TargetProfileAuth = {
  mode: AuthMode;
  /** The web route of the sign-in screen; a capture that ends there failed. */
  login_path: string;
  /** Visible on every signed-in screen and never on the sign-in screen. */
  signed_in_marker: TargetProfileAuthLocator;
  /** Signs in when a capture asks for a signed-in page without naming an actor. */
  default_actor?: string;
  /** Present for `api-cookie` and `api-json`. */
  request?: TargetProfileAuthRequest;
  /** Present for `api-json`. */
  token?: TargetProfileAuthToken;
  /** Present for `form`. */
  form?: TargetProfileAuthForm;
};

export type TargetProfileDomain = {
  money_minor_units?: number;
  timezone?: string;
  state_sets?: Record<string, string[]>;
};

export type TargetProfileLocators = {
  strategy: 'testid-only' | 'semantic-first';
  testids?: 'all' | 'none' | string[];
  forbid?: Array<'css' | 'xpath' | 'nth'>;
};

export type TargetProfilePromptFacts = {
  tracker_statuses: string;
  analyst_service_note: string;
  api_helper_line: string;
  web_locator_line: string;
  spec_forbidden_line: string;
};

export type TargetProfileHarness = {
  support_module?: string;
  prompt_facts: TargetProfilePromptFacts;
};

export type TargetProfileTestDesign = {
  method?: string;
  enforce: boolean;
  /**
   * Cue packs for the language of the source documents (`en`, `tr`). Left out,
   * the checks read English; the field then stays out of the pinned profile.
   */
  languages?: LanguagePackId[];
};

/**
 * The bounded audit rework before the final audit. Left out, rework follows
 * `test_design.enforce`, and the field stays out of the pinned profile.
 */
export type TargetProfileAuditRework = {
  enabled?: boolean;
  /** 0 to 2, default 1. */
  max_rounds?: number;
  /** Clean runs in a row a changed spec must pass, 1 to 10, default 3. */
  clean_repeats?: number;
};

export type TargetProfile = {
  version: 1;
  project: string;
  sources: TargetProfileSources;
  surfaces: TargetProfileSurfaces;
  target: TargetProfileTarget;
  actors: Record<string, TargetProfileActor>;
  auth?: TargetProfileAuth;
  domain?: TargetProfileDomain;
  locators: TargetProfileLocators;
  harness: TargetProfileHarness;
  test_design: TargetProfileTestDesign;
  audit_rework?: TargetProfileAuditRework;
  /** How Stage 5 works. Left out, it works per area and the field stays out of the pinned profile. */
  automation?: TargetProfileAutomation;
  models?: TargetProfileModels;
};

export type TargetProfileValidation =
  | { ok: true; profile: TargetProfile }
  | { ok: false; errors: string[] };

/** A pattern that never matches: a custom profile never inherits TokenMart's ticket keys or routes. */
const NEVER_MATCHES = '(?!)';

/** Longest accepted `harness.prompt_facts` value; the longest TokenMart fact is about 230 characters. */
export const MAX_PROMPT_FACT_CHARS = 1000;

/**
 * Characters that can hide or reorder text in a prompt or a log line: C0/C1
 * controls (tab and ANSI escapes included), soft hyphen, Arabic letter mark,
 * Mongolian vowel separator, zero-width and directional marks, line and
 * paragraph separators, bidi embeddings/overrides/isolates, invisible
 * operators, the byte-order mark, interlinear annotations and Unicode tag
 * characters (used to smuggle invisible ASCII).
 */
export const UNSAFE_TEXT_RE =
  /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB\u{E0000}-\u{E007F}]/u;

const ROUTE_RE = /^\/[A-Za-z0-9_./-]*$/;
/** A sign-in route: a path, or the hash route of a hash-routed app (`/#/login`). */
const LOGIN_PATH_RE = /^\/[A-Za-z0-9_./-]*(?:#\/[A-Za-z0-9_./-]*)?$/;
/** A route of the app: a path, or the hash route of a single-page app (`/#/orders`, `/app#/settings`; `/#` is its first screen). */
const TARGET_ROUTE_RE = /^\/[A-Za-z0-9_./-]*(?:#(?:\/[A-Za-z0-9_./-]*)?)?$/;
const MAX_AUTH_TEXT_CHARS = 200;
const ARIA_ROLE_RE = /^[a-z]{2,32}$/;
const JSON_FIELD_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
/** An input's `name` attribute, such as `email` or `user[email]`. */
const INPUT_FIELD_RE = /^[A-Za-z_][A-Za-z0-9_.:[\]-]{0,63}$/;
const STORAGE_KEY_RE = /^[A-Za-z0-9_@][A-Za-z0-9_.:@/-]{0,127}$/;
const COOKIE_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
/** A run of letters and digits this long is a key or a hash, not a label. */
const OPAQUE_LITERAL_RE = /(?=[A-Za-z0-9]*[A-Za-z])(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{24,}/;
const HOST_LABEL_RE = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonEmptySingleLine(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value && !UNSAFE_TEXT_RE.test(value);
}

function isSafeRelativePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value || UNSAFE_TEXT_RE.test(value)) return false;
  if (path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) return false;
  return !value.split(/[\\/]/).some((segment) => segment === '..');
}

/** Recursively freeze a validated profile so a shared instance cannot be mutated by a caller. */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

/** True for a name that may be a profile actor (it need not be declared). */
export function isActorName(value: unknown): value is string {
  return typeof value === 'string' && ACTOR_RE.test(value) && !PROTOTYPE_KEYS.has(value);
}

function hasSignInCredentials(actor: TargetProfileActor): boolean {
  return actor.user_env !== undefined && actor.secret_env !== undefined;
}

/** The actors a signed-in capture can use: none without an `auth` section. */
export function signInActors(profile: TargetProfile): string[] {
  if (!profile.auth) return [];
  return Object.keys(profile.actors).filter((name) => hasSignInCredentials(profile.actors[name]));
}

/** Whether a text that a person wrote into a file holds a credential or a token. */
export function looksLikeSecretLiteral(value: string): boolean {
  return Object.keys(redact(value).hits).length > 0 || /\b(?:Bearer|Basic)\s+\S/i.test(value) || OPAQUE_LITERAL_RE.test(value);
}

/**
 * What is wrong with the scope tags of an actor. A message names the key and never
 * repeats the value, because a value in the wrong place may be a credential.
 */
function actorAttributeProblems(value: unknown, where: string): Array<[where: string, message: string]> {
  if (!isPlainObject(value)) return [[where, 'must be an object of scope tags, such as tenant: north']];
  // An own `__proto__` key is an entry like every other one; the keys come from `ownKeys`, so none is passed over.
  const keys = Reflect.ownKeys(value);
  const out: Array<[string, string]> = [];
  if (keys.length > MAX_ACTOR_ATTRIBUTES) out.push([where, `at most ${MAX_ACTOR_ATTRIBUTES} scope tags are allowed`]);
  for (const key of keys) {
    if (typeof key !== 'string' || PROTOTYPE_KEYS.has(key) || !ATTRIBUTE_KEY_RE.test(key)) {
      out.push([where, `a tag name must match ${ATTRIBUTE_KEY_RE}`]);
      continue;
    }
    const tag = value[key];
    if (typeof tag !== 'string' || !ATTRIBUTE_VALUE_RE.test(tag)) out.push([`${where}.${key}`, `must be a lowercase word that matches ${ATTRIBUTE_VALUE_RE}, never a number, a limit or an amount`]);
    else if (PERMISSION_VALUES.has(tag)) out.push([`${where}.${key}`, 'must say where the actor belongs, not what it may do']);
    else if (looksLikeSecretLiteral(tag)) out.push([`${where}.${key}`, 'must not carry a literal secret or token']);
  }
  return out;
}

/** A path on the app itself: no scheme, host, query, backslash or parent segment. */
function appPathProblem(value: unknown, pattern: RegExp): string | null {
  if (typeof value !== 'string' || value.length > 200 || !pattern.test(value) || /\/\//.test(value)) {
    return 'must be a path on the app that starts with a single "/" (no scheme, host, query or other characters than A-Z a-z 0-9 _ . / -)';
  }
  if (value.split(/[/#]/).includes('..')) return 'must not contain a ".." segment';
  if (looksLikeSecretLiteral(value)) return 'must not carry a literal secret or token';
  return null;
}

/** What is wrong with an entry of `target.routes`; null when every reader of the list can open it as written. */
function targetRouteProblem(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 200 || !TARGET_ROUTE_RE.test(value) || value.includes('//')) {
    return 'must be a route string starting with a single "/" using only A-Z a-z 0-9 _ . / -, or a hash route such as "/#/orders" (one "#" that "/" or nothing follows)';
  }
  if (value.split(/[/#]/).some((segment) => segment === '.' || segment === '..')) return 'must not contain a "." or ".." segment';
  return null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findPrototypeKey(value: unknown, where: string, seen: WeakSet<object> = new WeakSet()): string | null {
  if (!value || typeof value !== 'object') return null;
  if (seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = findPrototypeKey(value[index], `${where}[${index}]`, seen);
      if (found) return found;
    }
    return null;
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (PROTOTYPE_KEYS.has(key)) return `${where}.${key}`;
    const found = findPrototypeKey((value as Record<string, unknown>)[key], `${where}.${key}`, seen);
    if (found) return found;
  }
  return null;
}

/**
 * Rejects nested quantifiers and quantified alternations that can backtrack
 * catastrophically. The scan is conservative about the classic unsafe shapes
 * (`(a+)+`, `(a*)*`, `(a|aa)+`, `(?:...+) {m,n}`) while accepting bounded
 * optional groups such as `(?:\?...)?` used by the TokenMart route pattern.
 */
export function nestedRegexProblem(pattern: string): string | null {
  type Frame = { hasQuantifier: boolean; hasAlternation: boolean };
  const stack: Frame[] = [{ hasQuantifier: false, hasAlternation: false }];
  let i = 0;
  const readQuantifier = (): { max: number } | null => {
    if (i >= pattern.length) return null;
    const ch = pattern[i];
    if (ch === '*' || ch === '+' || ch === '?') {
      i += 1;
      if (pattern[i] === '?') i += 1;
      return { max: ch === '?' ? 1 : Infinity };
    }
    if (ch === '{') {
      const match = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i));
      if (!match) return null;
      i += match[0].length;
      if (pattern[i] === '?') i += 1;
      const max = match[2] === undefined ? Number(match[1]) : match[2] === '' ? Infinity : Number(match[2]);
      return { max };
    }
    return null;
  };
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '\\') {
      // An escaped atom (`\d`, `\w`, `\s`, `\.`) is quantifiable like any other
      // atom, so `(\d+)+` must count as a nested quantifier.
      i += 2;
      if (readQuantifier()) stack[stack.length - 1].hasQuantifier = true;
      continue;
    }
    if (ch === '[') {
      i += 1;
      if (pattern[i] === '^') i += 1;
      if (pattern[i] === ']') i += 1;
      while (i < pattern.length && pattern[i] !== ']') {
        if (pattern[i] === '\\') i += 2;
        else i += 1;
      }
      if (i < pattern.length) i += 1;
      if (readQuantifier()) stack[stack.length - 1].hasQuantifier = true;
      continue;
    }
    if (ch === '(') {
      i += 1;
      if (pattern[i] === '?') {
        i += 1;
        const kind = pattern[i];
        if (kind === ':' || kind === '=' || kind === '!') i += 1;
        else if (kind === '<') {
          if (pattern[i + 1] === '=' || pattern[i + 1] === '!') i += 2;
          else {
            const end = pattern.indexOf('>', i + 1);
            if (end < 0) return 'contains an unterminated group name';
            i = end + 1;
          }
        }
      }
      stack.push({ hasQuantifier: false, hasAlternation: false });
      continue;
    }
    if (ch === ')') {
      i += 1;
      const frame = stack.pop();
      if (!frame) {
        stack.push({ hasQuantifier: false, hasAlternation: false });
        continue;
      }
      const quantifier = readQuantifier();
      const parent = stack[stack.length - 1];
      if (quantifier) {
        if (quantifier.max > 1 && (frame.hasQuantifier || frame.hasAlternation)) {
          return 'uses a nested quantifier or quantified alternation that can backtrack catastrophically';
        }
        parent.hasQuantifier = true;
        parent.hasAlternation = parent.hasAlternation || frame.hasAlternation;
      } else {
        parent.hasQuantifier = parent.hasQuantifier || frame.hasQuantifier;
        parent.hasAlternation = parent.hasAlternation || frame.hasAlternation;
      }
      continue;
    }
    if (ch === '|') {
      stack[stack.length - 1].hasAlternation = true;
      i += 1;
      continue;
    }
    i += 1;
    if (readQuantifier()) stack[stack.length - 1].hasQuantifier = true;
  }
  if (stack.length !== 1) return 'has unbalanced groups';
  return null;
}

function regexProblem(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return 'must be a string';
  if (value.length === 0) return 'must not be empty';
  if (value.length > maxLength) return `must be at most ${maxLength} characters`;
  if (UNSAFE_TEXT_RE.test(value)) return 'must be a single-line string without control, bidi or zero-width characters';
  try {
    new RegExp(value);
  } catch (error) {
    return `is not a valid regular expression (${(error as Error).message})`;
  }
  const nested = nestedRegexProblem(value);
  if (nested) return nested;
  return null;
}

function baseUrlProblem(value: unknown): string | null {
  if (!isNonEmptySingleLine(value)) return 'must be a non-empty single-line URL string';
  if (/\s/.test(value)) return 'must not contain whitespace';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'must be a valid URL';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'must use http or https';
  if (url.username !== '' || url.password !== '') return 'must not embed username or password';
  if (!url.hostname) return 'must include a hostname';
  if (url.hostname.endsWith('.') || url.hostname.includes('..')) return 'must not use a trailing dot or empty hostname label';
  if (url.search !== '' || url.hash !== '') return 'must not include a query or fragment';
  const hostProblem = allowHostProblem(url.host);
  if (hostProblem) return `host ${hostProblem}`;
  return null;
}

/**
 * One allowlisted host: a canonical (lowercase ASCII) hostname, IPv4 address
 * or bracketed IPv6 address with an optional :port (1-65535). Schemes, paths,
 * credentials, wildcards, percent-encoding and non-canonical spellings such as
 * shorthand IPv4 (`127.1`) are refused so the allowlist means exactly what it
 * says.
 */
function allowHostProblem(value: unknown): string | null {
  if (!isNonEmptySingleLine(value)) return 'must be a non-empty single-line hostname or host:port';
  if (/\s/.test(value)) return 'must not contain whitespace';
  if (value.includes('://') || /[/?#@\\%*]/.test(value)) {
    return 'must not include a scheme, path, query, fragment, credentials, wildcard or percent-encoding';
  }
  const match = /^(\[[0-9a-f:.]+\]|[^:[\]]+)(?::([0-9]{1,5}))?$/.exec(value);
  if (!match) return 'must be a hostname, IPv4 address or [IPv6] address with an optional :port';
  const [, host, port] = match;
  if (port !== undefined && (String(Number(port)) !== port || Number(port) < 1 || Number(port) > 65535)) {
    return 'port must be an integer from 1 to 65535 without leading zeros';
  }
  if (!host.startsWith('[')) {
    if (host.endsWith('.') || host.includes('..')) {
      return 'must not end with a trailing dot or contain empty labels';
    }
    if (host.length === 0 || host.length > 253 || !host.split('.').every((label) => HOST_LABEL_RE.test(label))) {
      return 'must be a lowercase ASCII hostname (punycode for IDN) with non-empty labels';
    }
  }
  let url: URL;
  try {
    url = new URL(`http${'://'}${value}`);
  } catch {
    return 'must be a valid hostname or host:port';
  }
  if (url.hostname !== host) return `must be written in canonical form ("${url.hostname}")`;
  return null;
}

/** True when an enabled surface's base_url host (and port, when the allowlist names one) is allowlisted. */
function surfaceHostAllowed(baseUrl: string, allowHosts: string[]): boolean {
  const url = new URL(baseUrl);
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  const strip = (host: string): string => (host.endsWith('.') ? host.slice(0, -1) : host);
  return allowHosts.some((entry) => {
    const match = /^(\[[0-9a-f:.]+\]|[^:[\]]+)(?::([0-9]{1,5}))?$/.exec(entry);
    if (!match) return false;
    return strip(match[1]) === strip(url.hostname) && (match[2] === undefined || match[2] === port);
  });
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

/** A provider base_url: https anywhere, http only for loopback; no credentials, query or fragment. */
function providerBaseUrlProblem(value: unknown): string | null {
  if (!isNonEmptySingleLine(value)) return 'must be a non-empty single-line URL string';
  if (/\s/.test(value)) return 'must not contain whitespace';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'must be a valid URL';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'must use https, or http only for loopback hosts';
  if (url.username !== '' || url.password !== '') return 'must not embed username or password';
  if (url.search !== '' || url.hash !== '') return 'must not include a query or fragment';
  if (!url.hostname) return 'must include a hostname';
  if (url.hostname.endsWith('.') || url.hostname.includes('..')) return 'must not use a trailing dot or empty hostname label';
  if (url.hostname.includes('*')) return 'must not include a wildcard hostname';
  const nonRoutable = nonRoutableProviderHostReason(url.hostname);
  if (nonRoutable) return `must not target ${url.hostname}: the host ${nonRoutable}`;
  if (url.protocol === 'http:' && !isLoopbackHostname(url.hostname)) {
    return 'must use https unless the host is loopback (127.0.0.1, localhost or ::1)';
  }
  return null;
}

function apiKeyEnvProblem(value: unknown): string | null {
  if (typeof value !== 'string' || !API_KEY_ENV_RE.test(value)) {
    return 'must match /^QA_KEY_[A-Z0-9_]+$/ (literal secrets and API_KEY, TOKEN, SECRET or PASSWORD names are refused)';
  }
  return null;
}

function headerValueProblem(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1024) {
    return 'must be a non-empty string of at most 1024 characters';
  }
  if (UNSAFE_TEXT_RE.test(value)) return 'must not contain control or bidi characters';
  if (SECRET_HEADER_VALUE_RE.test(value)) {
    return 'must not carry a literal secret, token, password or Authorization-style value';
  }
  return null;
}

/**
 * Validate a raw target profile object fail-closed. Unknown keys, prototype
 * keys and any malformed nested value are reported in `errors`; no exception
 * is thrown for invalid data.
 */
export function validateTargetProfile(raw: unknown): TargetProfileValidation {
  const errors: string[] = [];
  const add = (where: string, message: string): void => {
    errors.push(`${where}: ${message}`);
  };
  if (!isPlainObject(raw)) return { ok: false, errors: ['profile: root must be an object'] };
  const prototypeKey = findPrototypeKey(raw, 'profile');
  if (prototypeKey) return { ok: false, errors: [`profile contains forbidden prototype key at ${prototypeKey}`] };
  for (const key of Object.keys(raw)) {
    if (!TOP_LEVEL_KEYS.has(key)) add('profile', `unknown field "${key}"`);
  }

  if (raw.version !== 1) add('version', 'must be 1');
  let project = '';
  if (typeof raw.project !== 'string' || !PROJECT_RE.test(raw.project)) {
    add('project', 'must match /^[a-z][a-z0-9-]{0,63}$/');
  } else {
    project = raw.project;
  }

  // ---------------------------------------------------------------- sources
  let sources: TargetProfileSources = { docs: [], intake_mode: 'tagged-only', hierarchy: [] };
  if (!isPlainObject(raw.sources)) {
    add('sources', 'must be an object');
  } else {
    const rawSources = raw.sources;
    for (const key of Object.keys(rawSources)) {
      if (!SOURCES_KEYS.has(key)) add('sources', `unknown field "${key}"`);
    }
    const docs: TargetProfileSource[] = [];
    const seenPrefixes = new Set<string>();
    if (!Array.isArray(rawSources.docs) || rawSources.docs.length === 0) {
      add('sources.docs', 'must be a non-empty array');
    } else {
      rawSources.docs.forEach((entry, index) => {
        const where = `sources.docs[${index}]`;
        if (!isPlainObject(entry)) {
          add(where, 'must be an object');
          return;
        }
        for (const key of Object.keys(entry)) {
          if (!DOC_KEYS.has(key)) add(where, `unknown field "${key}"`);
        }
        let docPath: string | null = null;
        if (!isSafeRelativePath(entry.path)) {
          add(`${where}.path`, 'must be a safe relative path without ".." or absolute form');
        } else {
          docPath = entry.path;
        }
        let prefix: string | null = null;
        if (typeof entry.prefix !== 'string' || !PREFIX_RE.test(entry.prefix)) {
          add(`${where}.prefix`, 'must match /^[A-Z][A-Z0-9_-]{0,31}$/');
        } else if (entry.prefix === OWNER_ANSWER_PREFIX) {
          add(`${where}.prefix`, `"${OWNER_ANSWER_PREFIX}" is reserved for the owner's approved answers`);
        } else {
          prefix = entry.prefix;
          if (seenPrefixes.has(prefix)) add(`${where}.prefix`, `duplicate prefix "${prefix}"`);
          else seenPrefixes.add(prefix);
        }
        let kind: TargetProfileSourceKind | null = null;
        if (entry.kind !== 'prd' && entry.kind !== 'api' && entry.kind !== 'design' && entry.kind !== 'doc') {
          add(`${where}.kind`, 'must be one of prd, api, design, doc');
        } else {
          kind = entry.kind;
        }
        let status: SourceFreshness | undefined;
        if (Object.hasOwn(entry, 'status')) {
          if (!isSourceFreshness(entry.status)) add(`${where}.status`, `must be one of ${SOURCE_FRESHNESS.join(', ')}`);
          else status = entry.status;
        }
        if (docPath && prefix && kind) docs.push({ path: docPath, prefix, kind, ...(status === undefined ? {} : { status }) });
      });
    }

    let tickets: TargetProfileTicketSource | undefined;
    if (Object.prototype.hasOwnProperty.call(rawSources, 'tickets') && rawSources.tickets !== undefined) {
      const rawTickets = rawSources.tickets;
      if (!isPlainObject(rawTickets)) {
        add('sources.tickets', 'must be an object');
      } else {
        for (const key of Object.keys(rawTickets)) {
          if (!TICKET_KEYS.has(key)) add('sources.tickets', `unknown field "${key}"`);
        }
        let ticketPath: string | null = null;
        if (!isSafeRelativePath(rawTickets.path)) {
          add('sources.tickets.path', 'must be a safe relative path without ".." or absolute form');
        } else {
          ticketPath = rawTickets.path;
        }
        let keyPattern: string | undefined;
        if (rawTickets.key_pattern !== undefined) {
          const problem = regexProblem(rawTickets.key_pattern, 120);
          if (problem) add('sources.tickets.key_pattern', problem);
          else keyPattern = rawTickets.key_pattern as string;
        }
        if (ticketPath) {
          tickets = { path: ticketPath, ...(keyPattern === undefined ? {} : { key_pattern: keyPattern }) };
        }
      }
    }

    let intakeMode: TargetProfileSources['intake_mode'] = 'tagged-only';
    if (
      rawSources.intake_mode !== 'tagged-only' &&
      rawSources.intake_mode !== 'auto' &&
      rawSources.intake_mode !== 'free-text'
    ) {
      add('sources.intake_mode', 'must be one of tagged-only, auto, free-text');
    } else {
      intakeMode = rawSources.intake_mode;
    }

    const hierarchy: string[] = [];
    if (!Array.isArray(rawSources.hierarchy) || rawSources.hierarchy.length === 0) {
      add('sources.hierarchy', 'must be a non-empty array of strings');
    } else {
      rawSources.hierarchy.forEach((item, index) => {
        if (!isNonEmptySingleLine(item)) {
          add(`sources.hierarchy[${index}]`, 'must be a non-empty single-line string');
        } else {
          hierarchy.push(item);
        }
      });
    }

    sources = {
      docs,
      ...(tickets ? { tickets } : {}),
      intake_mode: intakeMode,
      hierarchy,
    };
  }

  // --------------------------------------------------------------- surfaces
  let surfaces: TargetProfileSurfaces = {
    api: { base_url: '', enabled: false },
    web: { base_url: '', enabled: false },
  };
  if (!isPlainObject(raw.surfaces)) {
    add('surfaces', 'must be an object');
  } else {
    const rawSurfaces = raw.surfaces;
    for (const key of Object.keys(rawSurfaces)) {
      if (key !== 'api' && key !== 'web') add('surfaces', `unknown field "${key}"`);
    }
    const parseSurface = (name: 'api' | 'web'): TargetProfileSurface => {
      const where = `surfaces.${name}`;
      const value = rawSurfaces[name];
      const out: TargetProfileSurface = { base_url: '', enabled: false };
      if (!isPlainObject(value)) {
        add(where, 'must be an object');
        return out;
      }
      for (const key of Object.keys(value)) {
        if (!SURFACE_KEYS.has(key)) add(where, `unknown field "${key}"`);
      }
      const urlProblem = baseUrlProblem(value.base_url);
      if (urlProblem) add(`${where}.base_url`, urlProblem);
      else out.base_url = value.base_url as string;
      if (typeof value.enabled !== 'boolean') add(`${where}.enabled`, 'must be a boolean');
      else out.enabled = value.enabled;
      if (value.health_path !== undefined) {
        const healthPath = value.health_path;
        if (!isNonEmptySingleLine(healthPath) || !healthPath.startsWith('/') || healthPath.startsWith('//') || /[\s\\#]/.test(healthPath)) {
          add(`${where}.health_path`, 'must be a path that starts with a single "/", without whitespace, "\\" or "#"');
        } else {
          out.health_path = healthPath;
        }
      }
      return out;
    };
    surfaces = { api: parseSurface('api'), web: parseSurface('web') };
    if (!isPlainObject(rawSurfaces.api) || !isPlainObject(rawSurfaces.web) || (!surfaces.api.enabled && !surfaces.web.enabled)) {
      add('surfaces', 'at least one surface (api or web) must be enabled');
    }
  }

  // ----------------------------------------------------------------- target
  let target: TargetProfileTarget = { allow_hosts: [], environment: 'bench' };
  if (!isPlainObject(raw.target)) {
    add('target', 'must be an object');
  } else {
    const rawTarget = raw.target;
    for (const key of Object.keys(rawTarget)) {
      if (!TARGET_KEYS.has(key)) add('target', `unknown field "${key}"`);
    }
    const allowHosts: string[] = [];
    if (!Array.isArray(rawTarget.allow_hosts)) {
      add('target.allow_hosts', 'must be an array of hostnames');
    } else {
      rawTarget.allow_hosts.forEach((host, index) => {
        const problem = allowHostProblem(host);
        if (problem) add(`target.allow_hosts[${index}]`, problem);
        else allowHosts.push(host as string);
      });
    }
    let environment: TargetProfileTarget['environment'] = 'bench';
    if (rawTarget.environment !== 'bench' && rawTarget.environment !== 'test' && rawTarget.environment !== 'staging') {
      add('target.environment', 'must be one of bench, test, staging');
    } else {
      environment = rawTarget.environment;
    }
    let routes: string[] | undefined;
    if (rawTarget.routes !== undefined) {
      if (!Array.isArray(rawTarget.routes)) {
        add('target.routes', 'must be an array of route strings');
      } else {
        const validatedRoutes: string[] = [];
        rawTarget.routes.forEach((route, index) => {
          const problem = targetRouteProblem(route);
          if (problem) add(`target.routes[${index}]`, problem);
          else validatedRoutes.push(route as string);
        });
        routes = validatedRoutes;
      }
    }
    let routePattern: string | undefined;
    if (rawTarget.route_pattern !== undefined) {
      const problem = regexProblem(rawTarget.route_pattern, 200);
      if (problem) add('target.route_pattern', problem);
      else routePattern = rawTarget.route_pattern as string;
    }
    target = {
      allow_hosts: allowHosts,
      environment,
      ...(routes === undefined ? {} : { routes }),
      ...(routePattern === undefined ? {} : { route_pattern: routePattern }),
    };
    // An enabled surface must point at an allowlisted host; a disabled one is never contacted.
    if (Array.isArray(rawTarget.allow_hosts)) {
      for (const name of ['api', 'web'] as const) {
        const surface = surfaces[name];
        if (surface.enabled && surface.base_url !== '' && !surfaceHostAllowed(surface.base_url, allowHosts)) {
          add(`surfaces.${name}.base_url`, `host "${new URL(surface.base_url).host}" is not listed in target.allow_hosts`);
        }
      }
    }
  }

  // ----------------------------------------------------------------- actors
  const actors: Record<string, TargetProfileActor> = {};
  if (!isPlainObject(raw.actors)) {
    add('actors', 'must be an object');
  } else {
    for (const [name, rawActor] of Object.entries(raw.actors)) {
      const where = `actors.${name}`;
      if (!ACTOR_RE.test(name)) {
        add(where, 'actor name must match /^[a-z][a-z0-9_-]{0,31}$/');
        continue;
      }
      if (!isPlainObject(rawActor)) {
        add(where, 'must be an object');
        continue;
      }
      for (const key of Object.keys(rawActor)) {
        if (!ACTOR_KEYS.has(key)) add(where, `unknown field "${key}"`);
      }
      const actor: TargetProfileActor = {};
      if (rawActor.user_env !== undefined) {
        if (typeof rawActor.user_env !== 'string' || !CRED_ENV_RE.test(rawActor.user_env)) {
          add(`${where}.user_env`, 'must match /^QA_TEST_CRED_[A-Z0-9_]+$/');
        } else {
          actor.user_env = rawActor.user_env;
        }
      }
      if (rawActor.secret_env !== undefined) {
        if (typeof rawActor.secret_env !== 'string' || !CRED_ENV_RE.test(rawActor.secret_env)) {
          add(`${where}.secret_env`, 'must match /^QA_TEST_CRED_[A-Z0-9_]+$/');
        } else {
          actor.secret_env = rawActor.secret_env;
        }
      }
      if (rawActor.role !== undefined) {
        if (!isNonEmptySingleLine(rawActor.role)) {
          add(`${where}.role`, 'must be a non-empty single-line string');
        } else {
          actor.role = rawActor.role;
        }
      }
      if (rawActor.attributes !== undefined) {
        const problems = actorAttributeProblems(rawActor.attributes, `${where}.attributes`);
        for (const [field, message] of problems) add(field, message);
        if (problems.length === 0) actor.attributes = { ...(rawActor.attributes as Record<string, string>) };
      }
      actors[name] = actor;
    }
  }

  // ------------------------------------------------------------------- auth
  // Error messages here name fields and never repeat a value: a value in the
  // wrong place may be a credential.
  const parseAuthLocator = (value: unknown, where: string, kinds: string[]): TargetProfileAuthLocator | null => {
    if (!isPlainObject(value)) {
      add(where, `must be an object that names one element by ${kinds.join(', ')}`);
      return null;
    }
    const named = kinds.filter((kind) => Object.hasOwn(value, kind));
    if (named.length !== 1) {
      add(where, `must name the element by exactly one of ${kinds.join(', ')}`);
      return null;
    }
    const [kind] = named;
    let ok = true;
    for (const key of Object.keys(value)) {
      if (key !== kind && !(kind === 'role' && key === 'name')) {
        add(where, `unknown field "${key}"`);
        ok = false;
      }
    }
    for (const key of kind === 'role' && Object.hasOwn(value, 'name') ? ['role', 'name'] : [kind]) {
      const text = value[key];
      let problem: string | null = null;
      if (!isNonEmptySingleLine(text) || text.length > MAX_AUTH_TEXT_CHARS) {
        problem = `must be a non-empty single-line string of at most ${MAX_AUTH_TEXT_CHARS} characters without control, bidi or zero-width characters`;
      } else if (looksLikeSecretLiteral(text)) {
        problem = 'must not carry a literal secret or token';
      } else if (key === 'role' && !ARIA_ROLE_RE.test(text)) {
        problem = 'must be an ARIA role in lowercase letters';
      } else if (key === 'field' && !INPUT_FIELD_RE.test(text)) {
        problem = `must match ${INPUT_FIELD_RE}`;
      }
      if (problem) {
        add(`${where}.${key}`, problem);
        ok = false;
      }
    }
    return ok ? (Object.fromEntries(Object.entries(value)) as TargetProfileAuthLocator) : null;
  };
  const parseAuthName = (value: unknown, where: string, pattern: RegExp): string => {
    if (typeof value !== 'string' || !pattern.test(value) || PROTOTYPE_KEYS.has(value)) {
      add(where, `must match ${pattern} and not be a prototype key`);
      return '';
    }
    if (looksLikeSecretLiteral(value)) {
      add(where, 'must not carry a literal secret or token');
      return '';
    }
    return value;
  };
  const parseAuth = (rawAuth: unknown): TargetProfileAuth | undefined => {
    if (!isPlainObject(rawAuth)) {
      add('auth', 'must be an object');
      return undefined;
    }
    for (const key of Object.keys(rawAuth)) {
      if (!AUTH_KEYS.has(key)) {
        add('auth', `unknown field "${key}" (credentials come only from the actors' user_env and secret_env)`);
      }
    }
    if (!surfaces.web.enabled) add('auth', 'needs the web surface: a capture signs in to a page');
    const canSignIn = (name: string): boolean => Object.hasOwn(actors, name) && hasSignInCredentials(actors[name]);
    if (!Object.keys(actors).some(canSignIn)) add('auth', 'needs at least one actor with user_env and secret_env');

    const elementKinds = ['label', 'placeholder', 'role', 'text', 'testid', 'field'];
    const inputKinds = ['label', 'placeholder', 'role', 'testid', 'field'];
    const loginProblem = appPathProblem(rawAuth.login_path, LOGIN_PATH_RE);
    if (loginProblem) add('auth.login_path', loginProblem);
    const marker = parseAuthLocator(rawAuth.signed_in_marker, 'auth.signed_in_marker', elementKinds);
    let defaultActor: string | undefined;
    if (rawAuth.default_actor !== undefined) {
      if (typeof rawAuth.default_actor !== 'string' || !canSignIn(rawAuth.default_actor)) {
        add('auth.default_actor', 'must name an actor of this profile that has user_env and secret_env');
      } else {
        defaultActor = rawAuth.default_actor;
      }
    }

    const mode = rawAuth.mode;
    if (mode !== 'api-cookie' && mode !== 'api-json' && mode !== 'form') {
      add('auth.mode', `must be one of ${AUTH_MODES.join(', ')}`);
      return undefined;
    }
    const wanted = mode === 'form' ? ['form'] : mode === 'api-json' ? ['request', 'token'] : ['request'];
    for (const section of ['request', 'token', 'form']) {
      const present = rawAuth[section] !== undefined;
      if (present && !wanted.includes(section)) add(`auth.${section}`, `is not used by mode ${mode}`);
      else if (!present && wanted.includes(section)) add(`auth.${section}`, `is required for mode ${mode}`);
    }
    const parseSection = (name: 'request' | 'token' | 'form', keys: Set<string>): Record<string, unknown> | null => {
      if (!wanted.includes(name) || rawAuth[name] === undefined) return null;
      const value = rawAuth[name];
      if (!isPlainObject(value)) {
        add(`auth.${name}`, 'must be an object');
        return null;
      }
      for (const key of Object.keys(value)) {
        if (!keys.has(key)) add(`auth.${name}`, `unknown field "${key}"`);
      }
      return value;
    };

    let request: TargetProfileAuthRequest | undefined;
    const rawRequest = parseSection('request', AUTH_REQUEST_KEYS);
    if (rawRequest) {
      const surface = rawRequest.surface;
      if (surface !== 'api' && surface !== 'web') add('auth.request.surface', 'must be one of api, web');
      else if (!surfaces[surface].enabled) add('auth.request.surface', `surface ${surface} is not enabled`);
      const pathProblem = appPathProblem(rawRequest.path, ROUTE_RE);
      if (pathProblem) add('auth.request.path', pathProblem);
      const userField = parseAuthName(rawRequest.user_field, 'auth.request.user_field', JSON_FIELD_RE);
      const secretField = parseAuthName(rawRequest.secret_field, 'auth.request.secret_field', JSON_FIELD_RE);
      if (userField !== '' && userField === secretField) add('auth.request.secret_field', 'must differ from user_field');
      request = { surface: surface as 'api' | 'web', path: rawRequest.path as string, user_field: userField, secret_field: secretField };
    }
    let token: TargetProfileAuthToken | undefined;
    const rawToken = parseSection('token', AUTH_TOKEN_KEYS);
    if (rawToken) {
      const store = rawToken.store as AuthTokenStore;
      if (!AUTH_TOKEN_STORES.includes(store)) add('auth.token.store', `must be one of ${AUTH_TOKEN_STORES.join(', ')}`);
      const segments = typeof rawToken.response_field === 'string' ? rawToken.response_field.split('.') : [];
      if (segments.length < 1 || segments.length > 5 || !segments.every((segment) => JSON_FIELD_RE.test(segment) && !PROTOTYPE_KEYS.has(segment))) {
        add('auth.token.response_field', 'must be a dot path of one to five JSON field names');
      } else if (looksLikeSecretLiteral(rawToken.response_field as string)) {
        add('auth.token.response_field', 'must not carry a literal secret or token');
      }
      const key = parseAuthName(rawToken.key, 'auth.token.key', store === 'cookie' ? COOKIE_NAME_RE : STORAGE_KEY_RE);
      token = { response_field: rawToken.response_field as string, store, key };
    }
    let form: TargetProfileAuthForm | undefined;
    const rawForm = parseSection('form', AUTH_FORM_KEYS);
    if (rawForm) {
      const user = parseAuthLocator(rawForm.user, 'auth.form.user', inputKinds);
      const secret = parseAuthLocator(rawForm.secret, 'auth.form.secret', inputKinds);
      const submit = parseAuthLocator(rawForm.submit, 'auth.form.submit', elementKinds);
      if (user && secret && JSON.stringify(user) === JSON.stringify(secret)) add('auth.form.secret', 'must name another element than user');
      if (user && secret && submit) form = { user, secret, submit };
    }
    if (!marker) return undefined;
    return {
      mode,
      login_path: rawAuth.login_path as string,
      signed_in_marker: marker,
      ...(defaultActor === undefined ? {} : { default_actor: defaultActor }),
      ...(request === undefined ? {} : { request }),
      ...(token === undefined ? {} : { token }),
      ...(form === undefined ? {} : { form }),
    };
  };
  const auth = raw.auth === undefined ? undefined : parseAuth(raw.auth);

  // ----------------------------------------------------------------- domain
  let domain: TargetProfileDomain | undefined;
  if (raw.domain !== undefined) {
    if (!isPlainObject(raw.domain)) {
      add('domain', 'must be an object');
    } else {
      const rawDomain = raw.domain;
      for (const key of Object.keys(rawDomain)) {
        if (!DOMAIN_KEYS.has(key)) add('domain', `unknown field "${key}"`);
      }
      const out: TargetProfileDomain = {};
      if (rawDomain.money_minor_units !== undefined) {
        if (
          typeof rawDomain.money_minor_units !== 'number' ||
          !Number.isInteger(rawDomain.money_minor_units) ||
          rawDomain.money_minor_units < 0
        ) {
          add('domain.money_minor_units', 'must be a non-negative integer');
        } else {
          out.money_minor_units = rawDomain.money_minor_units;
        }
      }
      if (rawDomain.timezone !== undefined) {
        if (!isNonEmptySingleLine(rawDomain.timezone)) {
          add('domain.timezone', 'must be a non-empty single-line timezone string');
        } else {
          try {
            new Intl.DateTimeFormat('en-US', { timeZone: rawDomain.timezone });
            out.timezone = rawDomain.timezone;
          } catch {
            add('domain.timezone', 'must be a valid IANA timezone');
          }
        }
      }
      if (rawDomain.state_sets !== undefined) {
        if (!isPlainObject(rawDomain.state_sets)) {
          add('domain.state_sets', 'must be an object mapping state set names to string arrays');
        } else {
          const stateSets: Record<string, string[]> = {};
          for (const [setName, rawSet] of Object.entries(rawDomain.state_sets)) {
            const where = `domain.state_sets.${setName}`;
            if (!STATE_SET_RE.test(setName)) {
              add(where, 'state set name must match /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/');
              continue;
            }
            if (!Array.isArray(rawSet)) {
              add(where, 'must be an array of strings');
              continue;
            }
            const values: string[] = [];
            rawSet.forEach((state, index) => {
              if (!isNonEmptySingleLine(state)) add(`${where}[${index}]`, 'must be a non-empty single-line string');
              else values.push(state);
            });
            stateSets[setName] = values;
          }
          out.state_sets = stateSets;
        }
      }
      domain = out;
    }
  }

  // --------------------------------------------------------------- locators
  let locators: TargetProfileLocators = { strategy: 'semantic-first' };
  if (!isPlainObject(raw.locators)) {
    add('locators', 'must be an object');
  } else {
    const rawLocators = raw.locators;
    for (const key of Object.keys(rawLocators)) {
      if (!LOCATORS_KEYS.has(key)) add('locators', `unknown field "${key}"`);
    }
    const out: TargetProfileLocators = { strategy: 'testid-only' };
    if (rawLocators.strategy !== 'testid-only' && rawLocators.strategy !== 'semantic-first') {
      add('locators.strategy', 'must be one of testid-only, semantic-first');
    } else {
      out.strategy = rawLocators.strategy;
    }
    if (rawLocators.testids !== undefined) {
      const testids = rawLocators.testids;
      if (testids === 'all' || testids === 'none') {
        out.testids = testids;
      } else if (Array.isArray(testids)) {
        const ids: string[] = [];
        testids.forEach((testid, index) => {
          if (!isNonEmptySingleLine(testid)) add(`locators.testids[${index}]`, 'must be a non-empty single-line string');
          else ids.push(testid);
        });
        out.testids = ids;
      } else {
        add('locators.testids', 'must be "all", "none" or an array of test id strings');
      }
    }
    if (rawLocators.forbid !== undefined) {
      if (!Array.isArray(rawLocators.forbid)) {
        add('locators.forbid', 'must be an array of css, xpath, nth');
      } else {
        const forbid: Array<'css' | 'xpath' | 'nth'> = [];
        rawLocators.forbid.forEach((entry, index) => {
          if (entry !== 'css' && entry !== 'xpath' && entry !== 'nth') {
            add(`locators.forbid[${index}]`, 'must be one of css, xpath, nth');
          } else {
            forbid.push(entry);
          }
        });
        out.forbid = forbid;
      }
    }
    locators = out;
  }

  // ---------------------------------------------------------------- harness
  let harness: TargetProfileHarness = {
    prompt_facts: {
      tracker_statuses: '',
      analyst_service_note: '',
      api_helper_line: '',
      web_locator_line: '',
      spec_forbidden_line: '',
    },
  };
  if (!isPlainObject(raw.harness)) {
    add('harness', 'must be an object');
  } else {
    const rawHarness = raw.harness;
    for (const key of Object.keys(rawHarness)) {
      if (!HARNESS_KEYS.has(key)) add('harness', `unknown field "${key}"`);
    }
    let supportModule: string | undefined;
    if (rawHarness.support_module !== undefined) {
      if (!isSafeRelativePath(rawHarness.support_module)) {
        add('harness.support_module', 'must be a safe relative path without ".." or absolute form');
      } else {
        supportModule = rawHarness.support_module;
      }
    }
    const facts: TargetProfilePromptFacts = {
      tracker_statuses: '',
      analyst_service_note: '',
      api_helper_line: '',
      web_locator_line: '',
      spec_forbidden_line: '',
    };
    if (!isPlainObject(rawHarness.prompt_facts)) {
      add('harness.prompt_facts', 'must be an object');
    } else {
      const rawFacts = rawHarness.prompt_facts;
      for (const key of Object.keys(rawFacts)) {
        if (!(PROMPT_FACT_KEYS as readonly string[]).includes(key)) add('harness.prompt_facts', `unknown field "${key}"`);
      }
      for (const key of PROMPT_FACT_KEYS) {
        const value = rawFacts[key];
        if (!isNonEmptySingleLine(value)) {
          add(
            `harness.prompt_facts.${key}`,
            'must be a non-empty single-line string without control, bidi or zero-width characters',
          );
        } else if (value.length > MAX_PROMPT_FACT_CHARS) {
          add(`harness.prompt_facts.${key}`, `must be at most ${MAX_PROMPT_FACT_CHARS} characters`);
        } else {
          facts[key] = value;
        }
      }
    }
    harness = {
      ...(supportModule === undefined ? {} : { support_module: supportModule }),
      prompt_facts: facts,
    };
  }

  // ------------------------------------------------------------ test_design
  let testDesign: TargetProfileTestDesign = { enforce: false };
  if (!isPlainObject(raw.test_design)) {
    add('test_design', 'must be an object');
  } else {
    const rawTestDesign = raw.test_design;
    for (const key of Object.keys(rawTestDesign)) {
      if (!TEST_DESIGN_KEYS.has(key)) add('test_design', `unknown field "${key}"`);
    }
    const out: TargetProfileTestDesign = { enforce: false };
    if (typeof rawTestDesign.enforce !== 'boolean') {
      add('test_design.enforce', 'must be a boolean');
    } else {
      out.enforce = rawTestDesign.enforce;
    }
    if (rawTestDesign.method !== undefined) {
      if (!isNonEmptySingleLine(rawTestDesign.method)) {
        add('test_design.method', 'must be a non-empty single-line string');
      } else {
        out.method = rawTestDesign.method;
      }
    }
    if (rawTestDesign.languages !== undefined) {
      const rawLanguages = rawTestDesign.languages;
      if (!Array.isArray(rawLanguages) || rawLanguages.length === 0) {
        add('test_design.languages', `must be a non-empty array of ${LANGUAGE_PACK_IDS.join(', ')}`);
      } else {
        const languages: LanguagePackId[] = [];
        for (const [index, language] of rawLanguages.entries()) {
          if (!isLanguagePackId(language)) {
            add(`test_design.languages[${index}]`, `must be one of ${LANGUAGE_PACK_IDS.join(', ')}`);
          } else if (languages.includes(language)) {
            add(`test_design.languages[${index}]`, `duplicate language "${language}"`);
          } else {
            languages.push(language);
          }
        }
        out.languages = languages;
      }
    }
    testDesign = out;
  }

  // ----------------------------------------------------------- audit_rework
  let auditRework: TargetProfileAuditRework | undefined;
  if (raw.audit_rework !== undefined) {
    if (!isPlainObject(raw.audit_rework)) {
      add('audit_rework', 'must be an object');
    } else {
      const { enabled, max_rounds: maxRounds, clean_repeats: cleanRepeats } = raw.audit_rework;
      for (const key of Object.keys(raw.audit_rework)) {
        if (!AUDIT_REWORK_KEYS.has(key)) add('audit_rework', `unknown field "${key}"`);
      }
      if (enabled !== undefined && typeof enabled !== 'boolean') add('audit_rework.enabled', 'must be a boolean');
      for (const problem of auditReworkLimitProblems(maxRounds, cleanRepeats)) {
        add(`audit_rework.${problem.field === 'maxRounds' ? 'max_rounds' : 'clean_repeats'}`, problem.message);
      }
      auditRework = {
        ...(enabled === undefined ? {} : { enabled: enabled as boolean }),
        ...(maxRounds === undefined ? {} : { max_rounds: maxRounds as number }),
        ...(cleanRepeats === undefined ? {} : { clean_repeats: cleanRepeats as number }),
      };
    }
  }

  // ------------------------------------------------------------- automation
  let automation: TargetProfileAutomation | undefined;
  if (raw.automation !== undefined) {
    const parsed = parseAutomationSection(raw.automation);
    for (const { field, message } of parsed.problems) add(field ? `automation.${field}` : 'automation', message);
    automation = parsed.section;
  }

  // ----------------------------------------------------------------- models
  const cloneSafeJson = (
    value: unknown,
    where: string,
    depth = 0,
    seen: WeakSet<object> = new WeakSet(),
  ): unknown => {
    if (depth > 8) {
      add(where, 'nested value exceeds maximum depth');
      return undefined;
    }
    if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) {
        add(where, 'must be a finite number');
        return undefined;
      }
      return value;
    }
    if (Array.isArray(value)) {
      if (seen.has(value)) {
        add(where, 'must not contain cycles');
        return undefined;
      }
      seen.add(value);
      const out: unknown[] = [];
      value.forEach((item, index) => {
        const cloned = cloneSafeJson(item, `${where}[${index}]`, depth + 1, seen);
        if (cloned !== undefined) out.push(cloned);
      });
      seen.delete(value);
      return out;
    }
    if (isPlainObject(value)) {
      if (seen.has(value)) {
        add(where, 'must not contain cycles');
        return undefined;
      }
      seen.add(value);
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) {
        if (PROTOTYPE_KEYS.has(key)) {
          add(where, `contains forbidden prototype key "${key}"`);
          continue;
        }
        if (key.length === 0 || key.includes('\0')) {
          add(where, 'contains an invalid empty or NUL key');
          continue;
        }
        const cloned = cloneSafeJson(item, `${where}.${key}`, depth + 1, seen);
        if (cloned !== undefined) out[key] = cloned;
      }
      seen.delete(value);
      return out;
    }
    add(where, 'must be JSON-like data');
    return undefined;
  };

  let models: TargetProfileModels | undefined;
  if (raw.models !== undefined) {
    if (!isPlainObject(raw.models)) {
      add('models', 'must be an object');
    } else {
      const rawModels = raw.models;
      for (const key of Object.keys(rawModels)) {
        if (!MODELS_KEYS.has(key)) add('models', `unknown field "${key}"`);
      }
      const out: TargetProfileModels = {};
      if (rawModels.providers !== undefined) {
        if (!isPlainObject(rawModels.providers)) {
          add('models.providers', 'must be an object');
        } else {
          const providers: Record<string, TargetProfileProvider> = {};
          for (const [id, rawConfig] of Object.entries(rawModels.providers)) {
            const where = `models.providers.${id}`;
            if (!PROVIDER_RE.test(id)) {
              add(where, 'provider id must match /^[a-z][a-z0-9_-]{0,31}$/');
              continue;
            }
            if (!isPlainObject(rawConfig)) {
              add(where, 'must be an object');
              continue;
            }
            for (const key of Object.keys(rawConfig)) {
              if (!PROVIDER_CONFIG_KEYS.has(key)) add(where, `unknown field "${key}"`);
            }
            const provider: TargetProfileProvider = { driver: 'openai-compatible' };
            let driver: ProviderDriver | null = null;
            if (typeof rawConfig.driver !== 'string' || !PROVIDER_DRIVERS.has(rawConfig.driver)) {
              add(`${where}.driver`, 'must be one of anthropic, openai, gemini, openai-compatible, opencode');
            } else {
              driver = rawConfig.driver as ProviderDriver;
              provider.driver = driver;
            }
            let baseUrl: string | undefined;
            if (rawConfig.base_url !== undefined) {
              const problem = providerBaseUrlProblem(rawConfig.base_url);
              if (problem) add(`${where}.base_url`, problem);
              else baseUrl = rawConfig.base_url as string;
            }
            if (driver === 'openai-compatible' && rawConfig.base_url === undefined) {
              add(`${where}.base_url`, 'base_url is required for driver openai-compatible');
            }
            let apiKeyEnv: string | undefined;
            if (rawConfig.api_key_env !== undefined) {
              const problem = apiKeyEnvProblem(rawConfig.api_key_env);
              if (problem) add(`${where}.api_key_env`, problem);
              else apiKeyEnv = rawConfig.api_key_env as string;
            } else if (driver !== null && PAID_NATIVE_DRIVERS.has(driver)) {
              add(`${where}.api_key_env`, `api_key_env is required for paid native driver ${driver} (must match /^QA_KEY_[A-Z0-9_]+$/)`);
            }
            let billing: BillingMode | undefined;
            if (rawConfig.billing !== undefined) {
              if (typeof rawConfig.billing !== 'string' || !BILLING_MODES.has(rawConfig.billing)) {
                add(`${where}.billing`, 'must be one of subscription, api-capped, self-hosted');
              } else {
                billing = rawConfig.billing as BillingMode;
              }
            }
            let headers: Record<string, string> | undefined;
            if (rawConfig.headers !== undefined) {
              if (!isPlainObject(rawConfig.headers)) {
                add(`${where}.headers`, 'must be an object of string header names to string values');
              } else {
                const outHeaders: Record<string, string> = {};
                for (const [name, value] of Object.entries(rawConfig.headers)) {
                  if (!HEADER_NAME_RE.test(name)) {
                    add(`${where}.headers`, `invalid header name "${name}"`);
                    continue;
                  }
                  if (FORBIDDEN_HEADER_NAMES.has(name.toLowerCase())) {
                    add(
                      `${where}.headers.${name}`,
                      'header is forbidden in a profile (credentials come only from api_key_env; framing and hop-by-hop headers are set by the client)',
                    );
                    continue;
                  }
                  const problem = headerValueProblem(value);
                  if (problem) add(`${where}.headers.${name}`, problem);
                  else outHeaders[name] = value as string;
                }
                headers = outHeaders;
              }
            }
            providers[id] = {
              driver: provider.driver,
              ...(baseUrl === undefined ? {} : { base_url: baseUrl }),
              ...(apiKeyEnv === undefined ? {} : { api_key_env: apiKeyEnv }),
              ...(billing === undefined ? {} : { billing }),
              ...(headers === undefined ? {} : { headers }),
            };
          }
          out.providers = providers;
        }
      }
      if (rawModels.roles !== undefined) {
        if (!isPlainObject(rawModels.roles)) {
          add('models.roles', 'must be an object');
        } else {
          const roles: Record<string, TargetProfileRoleOverride> = {};
          for (const [roleId, rawConfig] of Object.entries(rawModels.roles)) {
            const where = `models.roles.${roleId}`;
            if (!ROLE_ID_RE.test(roleId)) {
              add(where, 'role id must match /^[a-z][a-z0-9-]{0,31}$/');
              continue;
            }
            if (!VALID_ROLE_ID_SET.has(roleId)) {
              add(where, `unknown role "${roleId}" (allowed: ${VALID_ROLE_IDS.join(', ')})`);
              continue;
            }
            if (!isPlainObject(rawConfig)) {
              add(where, 'must be an object');
              continue;
            }
            const config: TargetProfileRoleOverride = {};
            for (const key of Object.keys(rawConfig)) {
              if (FORBIDDEN_ROLE_KEYS.has(key)) {
                add(where, `forbidden role override key "${key}" (capability, contract and gate fields are not profile-overridable)`);
                continue;
              }
              if (!ALLOWED_ROLE_OVERRIDE_KEYS.has(key)) {
                add(where, `unknown field "${key}"`);
                continue;
              }
              const value = rawConfig[key];
              if (key === 'provider') {
                if (typeof value !== 'string' || !PROVIDER_RE.test(value)) {
                  add(`${where}.provider`, 'must match /^[a-z][a-z0-9_-]{0,31}$/');
                } else {
                  config.provider = value;
                }
              } else if (key === 'model' || key === 'model_family' || key === 'family') {
                if (!isNonEmptySingleLine(value)) add(`${where}.${key}`, 'must be a non-empty single-line string');
                else if (key === 'family') {
                  if (config.model_family !== undefined) add(`${where}.family`, 'use either model_family or family, not both');
                  else config.model_family = value;
                } else if (key === 'model_family') {
                  if (rawConfig.family !== undefined) add(`${where}.model_family`, 'use either model_family or family, not both');
                  else config.model_family = value;
                } else {
                  config.model = value;
                }
              } else if (key === 'billing') {
                if (typeof value !== 'string' || !BILLING_MODES.has(value)) {
                  add(`${where}.billing`, 'must be one of subscription, api-capped, self-hosted');
                } else {
                  config.billing = value as BillingMode;
                }
              } else if (key === 'timeout_seconds') {
                if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
                  add(`${where}.timeout_seconds`, 'must be a positive integer');
                } else {
                  config.timeout_seconds = value;
                }
              } else if (key === 'usd_cap') {
                if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
                  add(`${where}.usd_cap`, 'must be a positive finite number');
                } else {
                  config.usd_cap = value;
                }
              } else if (key === 'options') {
                if (!isPlainObject(value)) {
                  add(`${where}.options`, 'must be an object');
                } else {
                  config.options = cloneSafeJson(value, `${where}.options`) as Record<string, unknown>;
                }
              } else if (key === 'fallback') {
                if (!isPlainObject(value)) {
                  add(`${where}.fallback`, 'must be an object');
                } else {
                  for (const fallbackKey of Object.keys(value)) {
                    if (!MODEL_FALLBACK_KEYS.has(fallbackKey)) add(`${where}.fallback`, `unknown field "${fallbackKey}"`);
                  }
                  const fallback: TargetProfileModelFallback = { provider: '', model: '' };
                  let fallbackOk = true;
                  if (typeof value.provider !== 'string' || !PROVIDER_RE.test(value.provider)) {
                    add(`${where}.fallback.provider`, 'must match /^[a-z][a-z0-9_-]{0,31}$/');
                    fallbackOk = false;
                  } else {
                    fallback.provider = value.provider;
                  }
                  if (!isNonEmptySingleLine(value.model)) {
                    add(`${where}.fallback.model`, 'must be a non-empty single-line string');
                    fallbackOk = false;
                  } else {
                    fallback.model = value.model;
                  }
                  const rawFallbackFamily = value.model_family ?? value.family;
                  if (value.model_family !== undefined && value.family !== undefined) {
                    add(`${where}.fallback.family`, 'use either model_family or family, not both');
                  } else if (rawFallbackFamily !== undefined) {
                    if (!isNonEmptySingleLine(rawFallbackFamily)) {
                      add(`${where}.fallback.model_family`, 'must be a non-empty single-line string');
                    } else {
                      fallback.model_family = rawFallbackFamily;
                    }
                  }
                  if (value.options !== undefined) {
                    if (!isPlainObject(value.options)) add(`${where}.fallback.options`, 'must be an object');
                    else fallback.options = cloneSafeJson(value.options, `${where}.fallback.options`) as Record<string, unknown>;
                  }
                  if (fallbackOk) config.fallback = fallback;
                }
              }
            }
            roles[roleId] = config;
          }
          out.roles = roles;
        }
      }
      if (rawModels.prices !== undefined) {
        if (!isPlainObject(rawModels.prices)) {
          add('models.prices', 'must be an object');
        } else {
          const prices: Record<string, ModelPrice> = {};
          for (const [key, value] of Object.entries(rawModels.prices)) {
            const where = `models.prices.${key}`;
            if (key.length === 0 || key.includes('\0') || key.length > 160) {
              add('models.prices', 'contains an invalid empty, NUL or oversized key');
              continue;
            }
            if (!isPlainObject(value)) {
              add(where, 'must be an object');
              continue;
            }
            for (const field of Object.keys(value)) {
              if (!MODEL_PRICE_KEYS.has(field)) add(where, `unknown field "${field}"`);
            }
            const numericField = (name: 'input_per_mtok' | 'output_per_mtok' | 'cache_read_per_mtok' | 'cache_write_per_mtok', required: boolean): number | undefined => {
              const fieldValue = value[name];
              if (fieldValue === undefined) {
                if (required) add(`${where}.${name}`, 'must be a non-negative finite number');
                return undefined;
              }
              if (typeof fieldValue !== 'number' || !Number.isFinite(fieldValue) || fieldValue < 0) {
                add(`${where}.${name}`, 'must be a non-negative finite number');
                return undefined;
              }
              return fieldValue;
            };
            const input = numericField('input_per_mtok', true);
            const output = numericField('output_per_mtok', true);
            const cacheRead = numericField('cache_read_per_mtok', false);
            const cacheWrite = numericField('cache_write_per_mtok', false);
            if (input !== undefined && output !== undefined) {
              prices[key] = {
                input_per_mtok: input,
                output_per_mtok: output,
                ...(cacheRead === undefined ? {} : { cache_read_per_mtok: cacheRead }),
                ...(cacheWrite === undefined ? {} : { cache_write_per_mtok: cacheWrite }),
              };
            }
          }
          out.prices = prices;
        }
      }
      if (rawModels.policy !== undefined) {
        if (!isPlainObject(rawModels.policy)) {
          add('models.policy', 'must be an object');
        } else {
          const rawPolicy = rawModels.policy;
          for (const key of Object.keys(rawPolicy)) {
            if (!MODEL_POLICY_KEYS.has(key)) add('models.policy', `unknown field "${key}"`);
          }
          const policy: TargetProfilePolicy = {};
          let auditorFamily: 'different-from-producers' | 'waived' | undefined;
          if (rawPolicy.auditor_family !== undefined) {
            if (rawPolicy.auditor_family !== 'different-from-producers' && rawPolicy.auditor_family !== 'waived') {
              add('models.policy.auditor_family', 'must be one of different-from-producers, waived');
            } else {
              auditorFamily = rawPolicy.auditor_family;
              policy.auditor_family = auditorFamily;
            }
          }
          let waiverReason: string | undefined;
          if (rawPolicy.waiver_reason !== undefined) {
            if (!isNonEmptySingleLine(rawPolicy.waiver_reason)) {
              add('models.policy.waiver_reason', 'must be a non-empty single-line string');
            } else {
              waiverReason = rawPolicy.waiver_reason;
            }
          }
          if (auditorFamily === 'waived') {
            if (waiverReason === undefined || waiverReason.trim().length < 10) {
              add('models.policy.waiver_reason', 'is required and must be at least 10 characters when auditor_family is waived');
            } else {
              policy.waiver_reason = waiverReason;
            }
          } else if (waiverReason !== undefined) {
            add('models.policy.waiver_reason', 'is only allowed when auditor_family is waived');
          }
          out.policy = policy;
        }
      }
      models = out;
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    profile: {
      version: 1,
      project,
      sources,
      surfaces,
      target,
      actors,
      ...(auth === undefined ? {} : { auth }),
      ...(domain === undefined ? {} : { domain }),
      locators,
      harness,
      test_design: testDesign,
      ...(auditRework === undefined ? {} : { audit_rework: auditRework }),
      ...(automation === undefined ? {} : { automation }),
      ...(models === undefined ? {} : { models }),
    },
  };
}

/**
 * Split an absolute path into a trusted anchor and the segments below it so
 * every segment below the anchor can be refused when it is a symlink. The
 * anchors are the current working directory and the OS temp directory, each
 * in lexical and canonical form (macOS reaches its temp directory through the
 * `/var` -> `/private/var` link). Any other path is walked from the
 * filesystem root, so a symlink in ANY of its segments is refused.
 */
function anchorFor(abs: string): { root: string; segments: string[] } {
  const anchors: string[] = [];
  for (const candidate of [process.cwd(), os.tmpdir()]) {
    const lexical = path.resolve(candidate);
    anchors.push(lexical);
    try {
      anchors.push(fs.realpathSync(lexical));
    } catch {
      // A missing anchor is only skipped; the filesystem-root walk still applies.
    }
  }
  for (const root of anchors) {
    // A working directory of `/` (common in containers) is no anchor: the
    // filesystem-root walk below already checks every segment.
    if (root === path.parse(root).root) continue;
    const relative = path.relative(root, abs);
    if (relative === '') return { root, segments: [] };
    const segments = relative.split(path.sep);
    if (!path.isAbsolute(relative) && segments[0] !== '..') return { root, segments };
  }
  // Walk from the filesystem root. The first top-level directory becomes the
  // anchor (checkAnchor refuses it when it is a symlink, such as macOS `/tmp`)
  // because safe-fs cannot use the bare filesystem root as its root.
  const fsRoot = path.parse(abs).root;
  const segments = path.relative(fsRoot, abs).split(path.sep).filter(Boolean);
  if (segments.length < 2) return { root: fsRoot, segments };
  return { root: path.join(fsRoot, segments[0]), segments: segments.slice(1) };
}

function decodeStrictUtf8(bytes: Buffer, label: string): string {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${label}: invalid UTF-8`);
  }
  if (text.includes('\0')) throw new Error(`${label}: contains a NUL byte`);
  return text;
}

function lstatOrNull(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw error;
  }
}

/** The anchor itself must be a real directory (never a symlink); null when it does not exist. */
function checkAnchor(root: string): boolean {
  const stat = lstatOrNull(root);
  if (!stat) return false;
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('the path anchor must be a real directory, not a symlink');
  return true;
}

function readAnchoredFileBytes(root: string, relative: string, display: string): Buffer {
  let bytes: Buffer | null;
  try {
    if (!checkAnchor(root)) throw new Error('parent directory does not exist');
    bytes = readOptionalRegularFileBytes(root, relative, { maxBytes: MAX_TARGET_PROFILE_BYTES });
  } catch (error) {
    throw new Error(`invalid target profile ${display}: ${(error as Error).message}`);
  }
  if (bytes === null) throw new Error(`target profile not found: ${display}`);
  return bytes;
}

function parseTargetProfileText(text: string, label: string): TargetProfile {
  let raw: unknown;
  try {
    const doc = YAML.parseDocument(text, { uniqueKeys: true });
    if (doc.errors.length > 0) throw new Error(doc.errors[0].message);
    raw = doc.toJS();
  } catch (error) {
    throw new Error(`${label}: invalid YAML (${(error as Error).message})`);
  }
  const result = validateTargetProfile(raw);
  if ('errors' in result) throw new Error(`${label}: ${result.errors.join('; ')}`);
  return result.profile;
}

/**
 * Load and validate one YAML target profile fail-closed. A symlink in any
 * path segment below the trusted anchor (or in any segment at all for a path
 * outside the working and temp directories), non-regular files, files over
 * 512 KiB, NUL bytes, invalid UTF-8, invalid YAML, unknown keys and prototype
 * keys all throw.
 */
export function loadTargetProfile(filePath: string): TargetProfile {
  if (typeof filePath !== 'string' || filePath.trim() === '' || filePath.includes('\0')) {
    throw new Error('target profile path must be a non-empty path string');
  }
  const abs = path.resolve(filePath);
  const { root, segments } = anchorFor(abs);
  if (segments.length === 0) throw new Error(`invalid target profile path: ${filePath}`);
  const label = `target profile ${filePath}`;
  return parseTargetProfileText(decodeStrictUtf8(readAnchoredFileBytes(root, segments.join('/'), filePath), label), label);
}

let builtinTokenMartProfile: TargetProfile | null = null;

/**
 * The built-in TokenMart profile, loaded once from v2/profiles/tokenmart.yaml
 * (anchored at the v2 code directory, independent of the working directory)
 * and deep-frozen: every default prompt and gate shares this instance, so no
 * caller may mutate it.
 */
export function loadBuiltinTokenMartProfile(): TargetProfile {
  if (builtinTokenMartProfile === null) {
    const relative = path.relative(HERE, DEFAULT_TOKENMART_PROFILE_PATH).split(path.sep).join('/');
    const label = `target profile ${DEFAULT_TOKENMART_PROFILE_PATH}`;
    const text = decodeStrictUtf8(readAnchoredFileBytes(HERE, relative, DEFAULT_TOKENMART_PROFILE_PATH), label);
    builtinTokenMartProfile = deepFreeze(parseTargetProfileText(text, label));
  }
  return builtinTokenMartProfile;
}

function validateControlDirArg(controlDir: unknown): string {
  if (typeof controlDir !== 'string' || controlDir.trim() === '' || controlDir.includes('\0')) {
    throw new Error('controlDir must be a non-empty path');
  }
  return path.resolve(controlDir);
}

/** Walk (and, for writes, create) every control-directory segment, refusing symlinks and non-directories. */
function walkControlDirectory(abs: string, create: boolean): string | null {
  const { root, segments } = anchorFor(abs);
  if (!checkAnchor(root)) {
    if (create) throw new Error('control directory anchor does not exist');
    return null;
  }
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat = lstatOrNull(current);
    if (stat === null) {
      if (!create) return null;
      fs.mkdirSync(current);
      stat = fs.lstatSync(current);
    }
    if (stat.isSymbolicLink()) throw new Error(`control directory path contains a symlink: ${segment}`);
    if (!stat.isDirectory()) throw new Error(`control directory path is not a directory: ${segment}`);
  }
  const canonicalRoot = fs.realpathSync(root);
  const canonicalDir = fs.realpathSync(current);
  if (canonicalDir !== canonicalRoot && !canonicalDir.startsWith(`${canonicalRoot}${path.sep}`)) {
    throw new Error('control directory escapes its anchor');
  }
  return current;
}

function assertReplaceableProfileTarget(target: string): void {
  const existing = lstatOrNull(target);
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error('unsafe effective profile target: profile.json is a symlink or not a regular file');
  }
}

/**
 * Atomically write `<controlDir>/profile.json` (exclusive temp file + rename).
 * The profile is validated before anything is written; symlinked or
 * non-directory control-directory segments (the control directory itself
 * included) and a symlinked or non-regular `profile.json` are refused. The
 * temp file is created with O_EXCL (never through an existing link) and only
 * a temp file this call created is removed on failure.
 */
export function writeEffectiveProfile(controlDir: string, profile: TargetProfile): string {
  const validation = validateTargetProfile(profile);
  if ('errors' in validation) throw new Error(`invalid target profile: ${validation.errors.join('; ')}`);
  const dir = validateControlDirArg(controlDir);
  let dirAbs: string;
  try {
    dirAbs = walkControlDirectory(dir, true) as string;
  } catch (error) {
    throw new Error(`unsafe control directory: ${(error as Error).message}`);
  }
  const target = path.join(dirAbs, 'profile.json');
  assertReplaceableProfileTarget(target);
  const temp = path.join(dirAbs, `.profile.json.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const content = `${JSON.stringify(validation.profile, null, 2)}\n`;
  let created = false;
  try {
    fs.writeFileSync(temp, content, { flag: 'wx', mode: 0o644 });
    created = true;
    assertReplaceableProfileTarget(target);
    fs.renameSync(temp, target);
  } catch (error) {
    if (created) fs.rmSync(temp, { force: true });
    throw new Error(`could not write effective profile: ${(error as Error).message}`);
  }
  return target;
}

/**
 * Load `<controlDir>/profile.json`: null when the control directory or file
 * is absent; throws when any control-directory segment (the control
 * directory itself included) or the profile file is a symlink, non-regular,
 * oversized, non-UTF-8, corrupt JSON or invalid against the profile schema.
 */
export function loadEffectiveProfile(controlDir: string): TargetProfile | null {
  const dir = validateControlDirArg(controlDir);
  let dirAbs: string | null;
  try {
    dirAbs = walkControlDirectory(dir, false);
  } catch (error) {
    throw new Error(`invalid effective profile: ${(error as Error).message}`);
  }
  if (dirAbs === null) return null;
  let bytes: Buffer | null;
  try {
    bytes = readOptionalRegularFileBytes(dirAbs, 'profile.json', { maxBytes: MAX_TARGET_PROFILE_BYTES });
  } catch (error) {
    throw new Error(`invalid effective profile: ${(error as Error).message}`);
  }
  if (bytes === null) return null;
  const label = `effective profile ${path.join(dirAbs, 'profile.json')}`;
  const text = decodeStrictUtf8(bytes, label);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${label}: not valid JSON (${(error as Error).message})`);
  }
  const result = validateTargetProfile(parsed);
  if ('errors' in result) throw new Error(`${label}: ${result.errors.join('; ')}`);
  return result.profile;
}

/**
 * Matches `<API_PREFIX> (§n.m|Pn)` for every docs entry with kind "api"; a
 * profile without an api doc never matches. For TokenMart this is exactly
 * /^API (?:§\d+\.\d+|P\d+)$/.
 */
export function profileApiStatementPattern(profile?: TargetProfile): RegExp {
  const active = profile ?? loadBuiltinTokenMartProfile();
  const prefixes = [...new Set(active.sources.docs.filter((doc) => doc.kind === 'api').map((doc) => doc.prefix))];
  if (prefixes.length === 0) return new RegExp(NEVER_MATCHES);
  const prefixPart = prefixes.length === 1 ? escapeRegExp(prefixes[0]) : `(?:${prefixes.map(escapeRegExp).join('|')})`;
  return new RegExp(`^${prefixPart} (?:§\\d+\\.\\d+|P\\d+)$`);
}

/**
 * Compiles `sources.tickets.key_pattern`. The built-in TokenMart profile
 * carries /^TM-\d+$/; a profile without a key pattern never matches, so ticket
 * keys are then recognized only from the tracker's own key list and a custom
 * project never inherits TokenMart's keys.
 */
export function profileTicketKeyPattern(profile?: TargetProfile): RegExp {
  const active = profile ?? loadBuiltinTokenMartProfile();
  return new RegExp(active.sources.tickets?.key_pattern ?? NEVER_MATCHES);
}

/**
 * Uses `target.route_pattern`, or builds one from a non-empty `target.routes`
 * (each route escaped, optional `?query` suffix). The built-in TokenMart
 * profile carries the exact former KNOWN_BARE_APP_ROUTE_RE; a profile with
 * neither field never matches a bare route (hash routes still apply), so a
 * custom project never inherits TokenMart's routes.
 */
export function profileKnownBareRoutePattern(profile?: TargetProfile): RegExp {
  const active = profile ?? loadBuiltinTokenMartProfile();
  if (active.target.route_pattern !== undefined) return new RegExp(active.target.route_pattern);
  const routes = active.target.routes ?? [];
  if (routes.length > 0) {
    const alternatives = routes.map(escapeRegExp).join('|');
    return new RegExp(`^(?:${alternatives})(?:\\?[A-Za-z0-9_=&.-]+)?$`);
  }
  return new RegExp(NEVER_MATCHES);
}

/** The target profile's harness prompt facts (built-in TokenMart when omitted). */
export function profilePromptFacts(profile?: TargetProfile): TargetProfilePromptFacts {
  return (profile ?? loadBuiltinTokenMartProfile()).harness.prompt_facts;
}
