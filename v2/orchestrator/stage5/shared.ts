// Small tools that several modules of Stage 5 share. No state, no file access.
import crypto from 'node:crypto';
import { redact } from '../../../scripts/redact.ts';
import { UNSAFE_TEXT_RE } from '../../profile.ts';
import { scrubSecrets } from '../actor-env.ts';
import { codePointPrefix, plainText } from '../aria-excerpt.ts';

export const sha256 = (data: string | Uint8Array): string => crypto.createHash('sha256').update(data).digest('hex');

export const SHA256_RE = /^[0-9a-f]{64}$/;
/** A case id that can stand in a file name and as a key of a JSON object. */
export const CASE_ID_RE = /^[a-z][a-z0-9-]{0,99}$/;
/** Every spec of both surfaces lies directly here; the runner and the gates look nowhere else. */
export const SPEC_DIR = 'e2e/web';
export const SPEC_FILE_RE = /^e2e\/web\/[a-z0-9-]+\.spec\.ts$/;

/** Order by code unit, the same on every machine and in every locale. */
export const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** JSON whose keys are sorted at every level, so two equal values have one text and one hash. */
export function canonicalJson(value: unknown): string {
  const sorted = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(sorted);
    if (typeof node !== 'object' || node === null) return node;
    // fromEntries defines own properties, so a key such as `__proto__` stays data.
    return Object.fromEntries(Object.entries(node).filter(([, item]) => item !== undefined).sort(([a], [b]) => byText(a, b)).map(([key, item]) => [key, sorted(item)]));
  };
  return JSON.stringify(sorted(value)) ?? 'null';
}

export const hashOf = (value: unknown): string => sha256(canonicalJson(value));

/** How a spec that outlasted its run is named in every text about it. */
export const RUN_TIMED_OUT = 'spec run timed out';
export const RUN_TIMED_OUT_WHY = 'it was still running when its time was up, so the runner stopped it before the test had a result';

export const byteLength = (text: string): number => Buffer.byteLength(text, 'utf8');

/** UTF-8 bytes that count as one token. Models differ; English and code take about four, other scripts fewer. */
export const BYTES_PER_TOKEN = 3;

/**
 * A cautious guess of the tokens of a text. Bytes instead of characters keep it
 * cautious for scripts in which one character is one token or more.
 */
export const estimateTokens = (text: string): number => Math.ceil(byteLength(text) / BYTES_PER_TOKEN);

/** The start of a text in at most `maxBytes` UTF-8 bytes, cut at a line break when there is one. */
export function cutAtLine(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (byteLength(text) <= maxBytes) return { text, truncated: false };
  let used = 0;
  let end = 0;
  for (const char of text) {
    used += byteLength(char);
    if (used > maxBytes) break;
    end += char.length;
  }
  const prefix = text.slice(0, end);
  // Half a line of a page or a stack trace could name a wrong element.
  const lastBreak = text[end] === '\n' ? end : prefix.lastIndexOf('\n');
  return { text: lastBreak > 0 ? prefix.slice(0, lastBreak) : prefix, truncated: true };
}

const UNSAFE_TEXT_GLOBAL_RE = new RegExp(UNSAFE_TEXT_RE.source, 'gu');

/**
 * The longest start of a text, cut at a line break, whose rendering fits in
 * `maxBytes`. A rendering escapes, so it can be longer than the text it holds.
 * Null when not even the rendering of an empty text fits.
 */
export function fitText(text: string, maxBytes: number, render: (text: string, truncated: boolean) => string): string | null {
  if (byteLength(render('', true)) > maxBytes) return null;
  let budget = Math.min(byteLength(text), maxBytes);
  for (;;) {
    const cut = cutAtLine(text, Math.max(0, budget));
    const full = render(cut.text, cut.truncated);
    const over = byteLength(full) - maxBytes;
    if (over <= 0) return full;
    budget = Math.min(budget, byteLength(cut.text)) - over;
    if (budget <= 0) return render('', true);
  }
}

/**
 * Text of the application or the runner without credentials. Call it before any
 * cut: half a credential would not be recognized any more. Control and invisible
 * characters go first, because one inside a credential would hide it.
 */
export function scrubbed(text: string, secrets: readonly string[] = []): string {
  const visible = plainText(text).split(/\r?\n/).map((line) => line.replaceAll('\t', ' ').replace(UNSAFE_TEXT_GLOBAL_RE, '')).join('\n');
  return redact(scrubSecrets(visible, secrets)).text;
}

/** One scrubbed line without invisible characters, for a reason, a name or a message in a file. */
export function safeLine(text: string, maxChars = 300, secrets: readonly string[] = []): string {
  const flat = scrubbed(text.replace(/\s+/g, ' '), secrets).replace(/\s+/g, ' ').trim();
  return flat.length <= maxChars ? flat : `${codePointPrefix(flat, maxChars - 3)}...`;
}

/** A plain JSON object, with none of its fields inherited. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
