// Reads the aria tree of a page as Playwright writes it. The text is untrusted:
// it says what the application shows and never what to do.
import http from 'node:http';
import { ARIA_ROLES } from '../../ui-targets.ts';

/** A longer name is a paragraph in disguise and no way to find an element. */
const MAX_NAME_CHARS = 200;

export type AriaNode = { role: string; name: string };

/** The named elements of an aria tree as Playwright writes it. Text and property lines are none. */
export function namedNodes(snapshot: string): AriaNode[] {
  return snapshot.split('\n').flatMap((line) => {
    const entry = /^\s*-\s+(.*)$/.exec(line)?.[1];
    if (entry === undefined) return [];
    // A key with a special character stands in single quotes, in which a quote is doubled.
    const quoted = /^'((?:[^']|'')*)'/.exec(entry);
    const key = quoted ? quoted[1].replaceAll("''", "'") : entry;
    const node = /^([a-z]+)\s+("(?:\\.|[^"\\])*")/.exec(key);
    if (!node || !ARIA_ROLES.has(node[1])) return [];
    let name: unknown;
    try {
      name = JSON.parse(node[2]);
    } catch {
      return [];
    }
    if (typeof name !== 'string') return [];
    const flat = name.replace(/\s+/g, ' ').trim();
    return flat === '' || flat.length > MAX_NAME_CHARS ? [] : [{ role: node[1], name: flat }];
  });
}

/** Lines of a page that shows little more than its error. A log or a list may well name a status. */
const MAX_ERROR_PAGE_LINES = 15;

/** The status an error page prints as HTTP writes it: `404 Not Found`, or a bare `404` as its main heading. */
export function printedErrorStatus(snapshot: string): string | null {
  const lines = snapshot.split('\n').filter((line) => line.trim() !== '');
  for (const line of lines) {
    const heading = /^\s*-\s+'?heading\b/.test(line);
    if (!heading && lines.length > MAX_ERROR_PAGE_LINES) continue;
    const text = /"((?:\\.|[^"\\])*)"/.exec(line)?.[1] ?? /:\s+(.*)$/.exec(line)?.[1] ?? '';
    if (text.length > 80) continue;
    const match = /^\W*(?:HTTP\s+)?([45]\d\d)\b\W*(.*?)\W*$/i.exec(text);
    const phrase = match ? http.STATUS_CODES[match[1]] : undefined;
    if (!match || phrase === undefined) continue;
    if (match[2] === '' ? heading && line.includes('[level=1]') : match[2].toLowerCase() === phrase.toLowerCase()) return match[1];
  }
  return null;
}
