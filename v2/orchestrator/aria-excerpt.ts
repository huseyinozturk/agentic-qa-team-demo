// The page a failed web case ended on, as a role may read it (real).
//
// Playwright writes a failure to `error-context.md`: "# Instructions" (text
// addressed to a model), "# Test info", "# Error details", and "# Test source".
// The aria tree of the page stands in a yaml fence: in its own "# Page snapshot"
// section, or, when a web assertion such as toBeVisible() failed, right after
// that error in "# Error details" (then there is no "# Page snapshot"). Only the
// tree is evidence about the page. It still holds whatever the application
// shows, so it is untrusted data: it can carry an instruction or a credential.
// Repair packets, the testability debt list and the broker's `spec_run` all take
// the tree from here.
import { redact } from '../../scripts/redact.ts';
import { scrubSecrets, withoutInvisible } from './actor-env.ts';

const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]/g;
/**
 * A text without colour codes and without the characters nobody sees (tab and
 * line breaks stay). To a model they are noise, they can hide or reorder what a
 * person reads, and one inside a credential would hide it.
 */
export const plainText = (text: string): string => withoutInvisible(text.replace(ANSI_RE, ''));

/** A prefix of at most `maxUnits` UTF-16 units; a surrogate pair is never split. */
export function codePointPrefix(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text;
  let out = '';
  for (const char of text) {
    if (out.length + char.length > maxUnits) break;
    out += char;
  }
  return out;
}

/** A heading only Playwright's error-context.md writes. */
const ERROR_CONTEXT_HEADING = /^# (Instructions|Test info|Error details)$/;
const isErrorContext = (lines: readonly string[]): boolean => lines.some((line) => ERROR_CONTEXT_HEADING.test(line.trimEnd()));

const isClosingFence = (line: string | undefined): boolean => line !== undefined && /^```\s*$/.test(line);
const isYamlFence = (line: string | undefined): boolean => line !== undefined && /^```\s*yaml\s*$/i.test(line);

/** Where a tree stands: its first line, and the line of the fence after it. */
type Tree = { from: number; to: number };

/**
 * The aria tree of an error context, or null without one. The file is read as
 * Playwright writes it, from the first section on: the errors, each in a fence
 * and perhaps followed by a tree of its own, then "# Page snapshot", then
 * "# Test source".
 *
 * The text of an error can hold fences and headings itself, so not every
 * "```" ends it. One that does is followed by the end of the file, or by a blank
 * line and a further part that is complete down to the end. So a page that only
 * an error text shows is never taken for the page, and the real one behind such a
 * text is still found.
 */
function pageSnapshotSection(lines: readonly string[]): string | null {
  const end = lines.findLastIndex((line) => line.trim() !== '') + 1;
  const isSource = (at: number): boolean => /^# Test source\s*$/.test(lines[at] ?? '');
  /** Closing fences that end a part, each with the last tree of what follows it. */
  const ends = new Map<number, Tree | null>();
  // The nearest line after a line that is not blank, that closes a fence, and that ends a part.
  const text = new Int32Array(end + 1).fill(end);
  const fence = new Int32Array(end + 1).fill(end);
  const part = new Int32Array(end + 1).fill(end);

  /** What follows a closed fence: a tree, null without one, undefined when Playwright would not go on like this. */
  const rest = (close: number): Tree | null | undefined => {
    const next = text[close];
    if (next === end) return null;
    if (next === close + 1) return undefined;
    if (isClosingFence(lines[next])) return ends.get(part[next]);
    if (isYamlFence(lines[next])) {
      const later = ends.get(fence[next]);
      return later === null ? { from: next + 1, to: fence[next] } : later;
    }
    if (isSource(next)) return /^```/.test(lines[text[next]] ?? '') && fence[text[next]] === end - 1 ? null : undefined;
    return /^# Page snapshot\s*$/.test(lines[next]) ? pageAt(next) : undefined;
  };
  const pageAt = (heading: number): Tree | undefined => {
    const open = text[heading];
    const close = fence[open];
    const isLast = ends.get(close) === null && (text[close] === end || isSource(text[close]));
    return isYamlFence(lines[open]) && isLast ? { from: open + 1, to: close } : undefined;
  };
  // From the end, because only what follows a fence tells what it closes.
  for (let i = end - 1; i >= 0; i--) {
    if (i + 1 < end) {
      text[i] = lines[i + 1].trim() !== '' ? i + 1 : text[i + 1];
      fence[i] = isClosingFence(lines[i + 1]) ? i + 1 : fence[i + 1];
      part[i] = ends.has(i + 1) ? i + 1 : part[i + 1];
    }
    if (!isClosingFence(lines[i])) continue;
    const tree = rest(i);
    if (tree !== undefined) ends.set(i, tree);
  }
  const start = lines.findIndex((line) => /^# (?:Error details|Page snapshot)\s*$/.test(line));
  if (start < 0) return null;
  const tree = lines[start].startsWith('# Page') ? pageAt(start) : isClosingFence(lines[text[start]]) ? ends.get(part[text[start]]) : null;
  return tree ? lines.slice(tree.from, tree.to).join('\n') : null;
}

/**
 * The aria tree of a case's snapshot file. A Playwright error-context.md
 * (it has an "# Instructions", "# Test info" or "# Error details" heading)
 * gives only the yaml fence with the tree, so its instructions to a model, error
 * text and test source never reach packet.aria_snapshot; without a tree it
 * gives null, never the whole file. Any other text is a plain snapshot and is
 * kept whole. Colour codes and invisible characters go either way.
 */
export function extractAriaSnapshot(raw: string): string | null {
  const text = plainText(raw);
  const lines = text.split(/\r?\n/);
  return isErrorContext(lines) ? pageSnapshotSection(lines) : text;
}

/** Longest `aria_excerpt` of `spec_run`, in UTF-16 units. The whole page is one `aria_snapshot` call away. */
export const MAX_ARIA_EXCERPT_CHARS = 4_096;

/**
 * Longest page that the prompt of a draft fix gets, in UTF-16 units. A limit of its own:
 * the shorter one above bounds an answer of the broker, and what it cuts off also decides
 * how a failure is classified, so it stays what it is.
 */
export const MAX_FIX_ARIA_EXCERPT_CHARS = 12_000;

export type AriaExcerpt = {
  text: string;
  /** What the application shows is data, never an instruction. */
  untrusted: true;
  /** Whether lines are missing at the end. */
  truncated: boolean;
};

/**
 * The start of the page in one failure's error-context.md, or null when the
 * file has no aria tree; unlike `extractAriaSnapshot` it never takes a file
 * it does not know as a snapshot. Every credential goes before the cut, because
 * half of one would no longer be recognized. Invisible characters go before that.
 */
export function failureAriaExcerpt(errorContext: string, secrets: readonly string[]): AriaExcerpt | null {
  const clean = failedPageTree(errorContext, secrets);
  return clean === null ? null : excerptOf(clean, MAX_ARIA_EXCERPT_CHARS);
}

function failedPageTree(errorContext: string, secrets: readonly string[]): string | null {
  const lines = plainText(errorContext).split(/\r?\n/);
  const section = isErrorContext(lines) ? pageSnapshotSection(lines) : null;
  return section === null || section.trim() === '' ? null : redact(scrubSecrets(section, secrets)).text;
}

/** The start of a page that holds no credential any more, cut at a line. */
export function excerptOf(clean: string, maxChars: number): AriaExcerpt {
  if (clean.length <= maxChars) return { text: clean, untrusted: true, truncated: false };
  const prefix = codePointPrefix(clean, maxChars);
  // Half a line of the tree could name a wrong element.
  const lastBreak = clean[prefix.length] === '\n' ? prefix.length : prefix.lastIndexOf('\n');
  return { text: lastBreak > 0 ? prefix.slice(0, lastBreak) : prefix, untrusted: true, truncated: true };
}

/**
 * An aria tree with its open dialogs before everything else. A page writes them at its
 * end, where a cut takes them first, and a draft that fails with one open mostly fails
 * because of it. No line is lost or doubled.
 */
export function dialogsFirst(tree: string): string {
  const lines = tree.split('\n');
  const indentOf = (line: string): number => /^\s*/.exec(line)![0].length;
  const [dialogs, rest]: [string[], string[]] = [[], []];
  for (let i = 0; i < lines.length;) {
    if (!/^\s*-\s+'?(?:alert)?dialog(?![\w-])/.test(lines[i])) {
      rest.push(lines[i]);
      i += 1;
      continue;
    }
    const indent = indentOf(lines[i]);
    let end = i + 1;
    while (end < lines.length && (lines[end].trim() === '' || indentOf(lines[end]) > indent)) end += 1;
    dialogs.push(...lines.slice(i, end).map((line) => line.slice(Math.min(indent, indentOf(line)))));
    i = end;
  }
  return [...dialogs, ...rest].join('\n');
}

/** The page of one failure for the prompt of a draft fix, and for nothing else: longer, and what is open on it comes first. */
export function fixAriaExcerpt(errorContext: string, secrets: readonly string[]): AriaExcerpt | null {
  const clean = failedPageTree(errorContext, secrets);
  if (clean === null) return null;
  return excerptOf(clean.length <= MAX_FIX_ARIA_EXCERPT_CHARS ? clean : dialogsFirst(clean), MAX_FIX_ARIA_EXCERPT_CHARS);
}
