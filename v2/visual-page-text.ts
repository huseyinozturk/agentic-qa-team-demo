// Text that an application under test wrote, made safe for a report (real,
// Phase 2 of docs/adr/startup-onboarding-roadmap.md).
//
// The visual check quotes console errors, uncaught exceptions and the paths of
// failed requests. The page chooses all of it, so it can hold a token the page
// threw, an address with a signed query, or characters that hide something.
// The capture worker has already replaced every credential and session value it
// knows (v2/visual-capture-worker.ts). This module removes what only looks like
// a secret, and prefers to remove too much: an error loses a word, a report
// never gains a token.
//
// Named values go first. `redact` and the URL rules read no quotes, so each of
// them could take the start of a quoted value and leave the rest of it behind.
//
// Pure. Text is cut last: half a token would no longer be recognized.
import { redact } from '../scripts/redact.ts';
import { fullyDecoded, looksLikeToken } from './discovery/routes.ts';

export const MAX_PAGE_TEXT_LENGTH = 300;

const INVISIBLE_RE = /[\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/gu;
const BREAKS_RE = /[\p{Cc}\p{Zl}\p{Zp}\s]+/gu;

/**
 * What stands before a secret: a name that says so (`name: value`, `name=value`,
 * `"name":"value"`, also in escaped JSON), or the word `Bearer`.
 */
const SECRET_PREFIX_RE =
  /\bBearer(?:\s?[:=]\s?|\s)|(?:token|jwt|session|secret|passw|pwd|credential|csrf|xsrf|api[_-]?key|authorization|cookie|(?<![a-z])sid(?![a-z]))[\w-]{0,40}[\\"'`\]]{0,20}\s?[:=]{1,3}>?\s?/gi;
const OPENING_QUOTE_RE = /\\*["'`]/y;
const BACKSLASHES_RE = /\\+/y;
/** A marker from an earlier cleaning, and what is glued to it. */
const MARKED_VALUE_RE = /\[REDACTED:[a-z-]{1,40}\][^\s,;)}\]"'`]*/y;
/** A URL or path is one value, whatever its query holds. */
const PLAIN_VALUE_RE = /(?:https?:)?\\*\/[^\s"]*|(?:\[REDACTED:[a-z-]{1,40}\]|[^\s,;)}\]])*/iy;
const BEARER_VALUE_RE = /[^\s,;"']*/y;
const COOKIE_LIST_RE = /[^\s=;]{1,500}[=;]/y;
const CREDENTIAL_WORD_RE = /[^\s,;="]*/y;
/** What joins the parts of an `Authorization` value: a comma (not the one before the next JSON key), "=", or a space before the next `name=`. */
const CREDENTIAL_JOINT_RE = /\s?[,;]\s?(?!\s?\\*["'`])|\s?=+\s?(?=\\*["'`])|\s=+\s|=+|\s(?=[\w-]{1,60}\s?=)/y;

/** `user:password` in token68 form; "Basic authentication" is left alone. */
const BASIC_RE = /\b((?:[Bb]asic|BASIC)\s)(?=[\w+/-]{0,2000}[\d+/=]|[\w-]{1,2000}[A-Z])[\w+/=-]{4,}/g;
/** An e-mail address can be the user name, so the last "@" ends it. JSON may escape the slashes. */
const URL_USERINFO_RE = /(\/\\*\/)[^\s/"<>]*@/g;
/**
 * The query or fragment of a URL or path, and a query without one. Both end at
 * white space or a double quote: the other quotes and brackets are valid in a
 * query. The ones at its very end belong to the text around it and stay.
 */
const URL_QUERY_RE = /(\/[^\s"?#/]*)[?#][^\s"]*[^\s"'`()[\]{}<>.,;:!\\]/g;
const BARE_QUERY_RE = /[?#&][^\s"=]{0,2000}=(?:[^\s"]*[^\s"'`()[\]{}<>.,;:!\\])?/g;
const BASE64_RE = /(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{20,}={1,2}/g;
/** A long run of letters and digits, as in a session id, a hash or a UUID. "/" ends it, so the rest of a path stays readable. */
const OPAQUE_RE = /[A-Za-z0-9_+=~.%-]{20,}/g;
const OPAQUE = '[REDACTED:opaque-value]';

/** The end of the match of a sticky pattern at `at`; `at` itself when there is none. */
function after(pattern: RegExp, text: string, at: number): number {
  pattern.lastIndex = at;
  return pattern.test(text) ? pattern.lastIndex : at;
}

/**
 * The end of the quoted value at `at`. JSON inside JSON escapes its quotes, so
 * only a quote with no more backslashes than the first one ends the value, and
 * a quote inside a word (`it's`) does not. A value that never ends takes the rest.
 */
function quotedEnd(text: string, at: number): number {
  const opened = after(OPENING_QUOTE_RE, text, at);
  const quote = text[opened - 1];
  let backslashes = 0;
  for (let index = opened; index < text.length; index += 1) {
    if (text[index] === '\\') {
      backslashes += 1;
      continue;
    }
    if (text[index] === quote && backslashes <= opened - at - 1 && !/^[\p{L}\p{N}]/u.test(text.slice(index + 1, index + 3))) return index + 1;
    backslashes = 0;
  }
  return text.length;
}

/** The end of the list or object at `at`, as in `"set-cookie":["a=1","b=2"]`. */
function groupEnd(text: string, at: number): number {
  let depth = 0;
  for (let index = at; index < text.length; ) {
    if (after(OPENING_QUOTE_RE, text, index) > index) {
      index = quotedEnd(text, index);
      continue;
    }
    if ('[{'.includes(text[index]!)) depth += 1;
    else if (']}'.includes(text[index]!)) depth -= 1;
    index = Math.max(index + 1, after(BACKSLASHES_RE, text, index));
    if (depth === 0) return index;
  }
  return text.length;
}

/** The end of `<scheme> <credential>` or `<scheme> name="value", name=value`; the text after it stays. */
function credentialsEnd(text: string, at: number): number {
  const part = (from: number): number => (after(OPENING_QUOTE_RE, text, from) > from ? quotedEnd(text, from) : after(CREDENTIAL_WORD_RE, text, from));
  let end = part(at);
  if (text[end] === ' ') end = part(end + 1);
  for (;;) {
    const joint = after(CREDENTIAL_JOINT_RE, text, end);
    if (joint === end) return end;
    end = part(joint);
  }
}

function secretEnd(text: string, at: number, prefix: string): number {
  const cookies = /cookie/i.test(prefix);
  const marked = after(MARKED_VALUE_RE, text, at);
  if (marked > at) return cookies && text[marked] === ';' ? text.length : marked;
  if (after(OPENING_QUOTE_RE, text, at) > at) return quotedEnd(text, at);
  if (text[at] === '[' || text[at] === '{') return groupEnd(text, at);
  // Nothing in one line tells where a cookie header ends, so the list takes the rest.
  if (cookies && after(COOKIE_LIST_RE, text, at) > at) return text.length;
  if (/authorization/i.test(prefix)) return credentialsEnd(text, at);
  return after(/^bearer/i.test(prefix) ? BEARER_VALUE_RE : PLAIN_VALUE_RE, text, at);
}

function nextName(text: string, from: number): { prefix: string; index: number; start: number } | null {
  SECRET_PREFIX_RE.lastIndex = from;
  const match = SECRET_PREFIX_RE.exec(text);
  return match && { prefix: match[0], index: match.index, start: match.index + match[0].length };
}

function withoutNamedSecrets(text: string): string {
  let out = '';
  let kept = 0;
  for (let name = nextName(text, 0); name; name = nextName(text, Math.max(kept, name.start))) {
    const { prefix, start } = name;
    let end = secretEnd(text, start, prefix);
    // The value can be a name itself (`session: Set-Cookie: a=b; c=d`). Then the value of that name goes too.
    const enclosed = /["'`[{\\]/.test(text[start] ?? '');
    for (let inner = nextName(text, start); inner && inner.index < end; inner = nextName(text, inner.start)) {
      if (!enclosed || inner.start > end) end = Math.max(end, secretEnd(text, inner.start, inner.prefix));
    }
    if (end === start) continue;
    out += `${text.slice(kept, start)}[REDACTED:${/^bearer|authorization/i.test(prefix) ? 'auth-header' : 'key-value'}]`;
    kept = end;
  }
  return out + text.slice(kept);
}

function withoutSecrets(text: string): string {
  const named = withoutNamedSecrets(text)
    .replace(BASIC_RE, '$1[REDACTED:auth-header]')
    .replace(URL_USERINFO_RE, '$1')
    .replace(URL_QUERY_RE, '$1')
    .replace(BARE_QUERY_RE, '');
  return redact(named)
    .text.replace(BASE64_RE, OPAQUE)
    .replace(OPAQUE_RE, (run) => (/[A-Za-z]/.test(run) && /\d/.test(run) ? OPAQUE : run));
}

function cut(text: string): string {
  if (text.length <= MAX_PAGE_TEXT_LENGTH) return text;
  return `${text.slice(0, MAX_PAGE_TEXT_LENGTH - 3).replace(/\p{Cs}$/u, '')}...`;
}

const MAX_CLEANINGS = 6;

/**
 * Clean until nothing changes, so that cleaning a report again changes nothing
 * either: what one rule removes, or the cut itself, can bring two parts of the
 * text together that another rule then reads as one.
 */
function clean(raw: string, bound: (text: string) => string): string {
  let before = raw;
  for (let round = 0; round < MAX_CLEANINGS; round += 1) {
    const line = before.replace(INVISIBLE_RE, '').replace(BREAKS_RE, ' ').trim();
    const now = bound(withoutSecrets(line));
    if (now === before) return now;
    before = now;
  }
  return OPAQUE;
}

/** One visible line without anything that looks like a secret, not cut: for output of which only the end is shown. */
export function cleanPageText(raw: string): string {
  return clean(raw, (text) => text);
}

/** A console message or exception text: one visible, bounded line without anything that looks like a secret. */
export function safePageText(raw: string): string {
  return clean(raw, cut) || '(no message)';
}

const DOT_SEGMENT_RE = /(?<=^|[/\\])\.{1,2}(?=[/\\]|$)/g;

/**
 * The path of a request: no query, no fragment, and no segment that looks like a
 * token. An escape hides nothing (`token%3Dabc` is `token=abc`): the rules read
 * the decoded path. Without a secret in it the path keeps its own spelling, and
 * a segment that cannot be decoded is withheld.
 */
export function safePagePath(raw: string): string {
  const segments = raw.split(/[?#]/)[0]!.split('/').map((given) => {
    const decoded = fullyDecoded(given)?.replace(INVISIBLE_RE, '');
    return decoded === undefined || looksLikeToken(decoded) ? { given: OPAQUE, decoded: OPAQUE } : { given, decoded };
  });
  const decoded = segments.map((segment) => segment.decoded).join('/').replace(BREAKS_RE, ' ').trim();
  const hidesNothing = cleanPageText(decoded) === decoded;
  // A `..` that was escaped must not become one that leads somewhere.
  const shown = hidesNothing ? segments.map((segment) => segment.given).join('/') : decoded.replace(DOT_SEGMENT_RE, OPAQUE);
  return clean(shown, cut) || '/';
}
