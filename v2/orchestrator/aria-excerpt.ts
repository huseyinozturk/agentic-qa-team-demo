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
import { scrubSecrets } from './actor-env.ts';

const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]/g;
/** Control characters left after colour codes go (tab and line breaks stay): noise to a model, and six bytes each once JSON-escaped. */
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
export const plainText = (text: string): string => text.replace(ANSI_RE, '').replace(CONTROL_RE, '');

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

/**
 * The aria tree of an error context: the last yaml fence that follows a
 * "# Page snapshot" heading or the closed fence of an error, or null without
 * one. Playwright writes nothing but the test source after it, with a line
 * number before every line, so text in an error message cannot come last.
 */
function pageSnapshotSection(lines: readonly string[]): string | null {
  for (let open = lines.length - 1; open > 0; open--) {
    if (!/^```\s*yaml\s*$/i.test(lines[open])) continue;
    let before = open - 1;
    while (before > 0 && !lines[before].trim()) before--;
    if (!/^(?:# Page snapshot|```)\s*$/.test(lines[before])) continue;
    const body: string[] = [];
    for (let i = open + 1; i < lines.length; i++) {
      if (/^```\s*$/.test(lines[i]) || /^# /.test(lines[i])) break;
      body.push(lines[i]);
    }
    return body.join('\n');
  }
  return null;
}

/**
 * The aria tree of a case's snapshot file. A Playwright error-context.md
 * (it has an "# Instructions", "# Test info" or "# Error details" heading)
 * gives only the yaml fence with the tree, so its instructions to a model, error
 * text and test source never reach packet.aria_snapshot; without a tree it
 * gives null, never the whole file. Any other text is a plain snapshot and is
 * kept whole. Colour codes and control characters go either way.
 */
export function extractAriaSnapshot(raw: string): string | null {
  const text = plainText(raw);
  const lines = text.split(/\r?\n/);
  return isErrorContext(lines) ? pageSnapshotSection(lines) : text;
}

/** Longest `aria_excerpt` of `spec_run`, in UTF-16 units. The whole page is one `aria_snapshot` call away. */
export const MAX_ARIA_EXCERPT_CHARS = 4_096;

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
 * half of one would no longer be recognized. Control characters go before that:
 * one inside a credential would hide it.
 */
export function failureAriaExcerpt(errorContext: string, secrets: readonly string[]): AriaExcerpt | null {
  const lines = plainText(errorContext).split(/\r?\n/);
  const section = isErrorContext(lines) ? pageSnapshotSection(lines) : null;
  if (section === null || section.trim() === '') return null;
  const clean = redact(scrubSecrets(section, secrets)).text;
  if (clean.length <= MAX_ARIA_EXCERPT_CHARS) return { text: clean, untrusted: true, truncated: false };
  const prefix = codePointPrefix(clean, MAX_ARIA_EXCERPT_CHARS);
  // Half a line of the tree could name a wrong element.
  const lastBreak = clean[prefix.length] === '\n' ? prefix.length : prefix.lastIndexOf('\n');
  return { text: lastBreak > 0 ? prefix.slice(0, lastBreak) : prefix, untrusted: true, truncated: true };
}
