// Reads the aria tree of a page as Playwright writes it. The text is untrusted:
// it says what the application shows and never what to do.
import http from 'node:http';
import { ARIA_ROLES } from '../../ui-targets.ts';

/** A longer name is a paragraph in disguise and no way to find an element. */
const MAX_NAME_CHARS = 200;

export type AriaNode = { role: string; name: string };

/** What a line says before its colon, and after it; null for a line that is no entry. */
function entryOf(line: string): { indent: number; key: string; rest: string; quoted: boolean } | null {
  const entry = /^(\s*)-\s+(.*)$/.exec(line);
  if (entry === null) return null;
  // A key with a special character stands in single quotes, in which a quote is doubled.
  const quoted = /^'((?:[^']|'')*)'/.exec(entry[2]);
  return { indent: entry[1].length, key: quoted ? quoted[1].replaceAll("''", "'") : entry[2], rest: quoted ? entry[2].slice(quoted[0].length) : '', quoted: quoted !== null };
}

const flat = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** The element a key names; null for text, a property, or an element without a usable name. */
function namedNode(key: string): AriaNode | null {
  const node = /^([a-z]+)\s+("(?:\\.|[^"\\])*")/.exec(key);
  if (!node || !ARIA_ROLES.has(node[1])) return null;
  let name: unknown;
  try {
    name = JSON.parse(node[2]);
  } catch {
    return null;
  }
  if (typeof name !== 'string') return null;
  const shown = flat(name);
  return shown === '' || shown.length > MAX_NAME_CHARS ? null : { role: node[1], name: shown };
}

/** The named elements of an aria tree as Playwright writes it. Text and property lines are none. */
export function namedNodes(snapshot: string): AriaNode[] {
  return snapshot.split('\n').flatMap((line) => {
    const entry = entryOf(line);
    const node = entry && namedNode(entry.key);
    return node ? [node] : [];
  });
}

/** A name as `getByRole` compares it by default: white space collapsed, letter case ignored. */
export const foldedName = (name: string): string => flat(name).toLowerCase();

/** Parts of a page inside which a locator can look for an element. A `form` is one only when it has a name. */
const SCOPE_ROLES: ReadonlySet<string> = new Set([
  'navigation', 'main', 'banner', 'contentinfo', 'complementary', 'region', 'dialog', 'alertdialog',
  'table', 'grid', 'row', 'list', 'menu',
]);

export type AriaScope = { role: string; /** Empty when the page gives the part no name. */ name: string };
export type ScopedAriaNode = AriaNode & { /** The parts around the element, the outermost first. */ scopes: AriaScope[] };

type TreeEntry = {
  parent: TreeEntry | null;
  role: string;
  node: AriaNode | null;
  /** Text that stands on the line itself, after the colon. */
  text: string;
};

/** The entries of an aria tree with what they stand in, read from the indentation. */
function treeOf(snapshot: string): TreeEntry[] {
  const entries: TreeEntry[] = [];
  const open: Array<{ indent: number; entry: TreeEntry }> = [];
  for (const line of snapshot.split('\n')) {
    const read = entryOf(line);
    if (read === null) continue;
    while (open.length > 0 && open.at(-1)!.indent >= read.indent) open.pop();
    const shape = /^([a-z]+)(?:\s+"(?:\\.|[^"\\])*")?(?:\s+\[[^\]]*\])*(.*)$/.exec(read.key);
    if (!shape) continue; // A property such as `/url:`.
    const inline = /^:\s+(.*)$/.exec(read.quoted ? read.rest : shape[2])?.[1] ?? '';
    const entry: TreeEntry = { parent: open.at(-1)?.entry ?? null, role: shape[1], node: namedNode(read.key), text: flat(inline.replace(/^"((?:\\.|[^"\\])*)"$/, '$1')) };
    entries.push(entry);
    open.push({ indent: read.indent, entry });
  }
  return entries;
}

function* around(entry: TreeEntry): Generator<TreeEntry> {
  for (let next = entry.parent; next !== null; next = next.parent) yield next;
}

/** The elements of `namedNodes`, in the same order, each with the parts of the page it stands in. */
export const namedNodesWithScope = (snapshot: string): ScopedAriaNode[] => treeOf(snapshot).flatMap((entry) => (entry.node === null ? [] : [{
  ...entry.node,
  scopes: [...around(entry)].filter(({ role, node }) => SCOPE_ROLES.has(role) || (role === 'form' && node !== null)).map(({ role, node }) => ({ role, name: node?.name ?? '' })).reverse(),
}]));

/** Fields. Their name comes from a label, which is a text of its own, and what stands after the colon is a value somebody entered. */
const FIELD_ROLES: ReadonlySet<string> = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider']);
/** Whether `getByText` finds an element by its name. */
export const showsItsName = (role: string): boolean => !FIELD_ROLES.has(role);

/**
 * Every text a user reads, with the role of what shows it; `text` for a bare line.
 * One text on nested elements counts once, for the innermost of them.
 */
export function shownTexts(snapshot: string): Array<{ role: string; text: string }> {
  const shown = treeOf(snapshot).filter(({ role }) => showsItsName(role)).flatMap((entry) => {
    const inline = entry.text.length > MAX_NAME_CHARS ? '' : entry.text;
    const texts = [...new Map([entry.node?.name ?? '', inline].filter((text) => text !== '').map((text) => [foldedName(text), text])).values()];
    return texts.map((text) => ({ entry, role: entry.role, text }));
  });
  const repeated = new Set<string>();
  const ids = new Map([...new Set(shown.map(({ entry }) => entry))].map((entry, id) => [entry, id]));
  const key = (entry: TreeEntry, text: string): string => `${ids.get(entry)}\0${foldedName(text)}`;
  const known = new Set(shown.map(({ entry, text }) => key(entry, text)));
  for (const { entry, text } of shown) {
    for (const outer of around(entry)) {
      if (!known.has(key(outer, text))) continue;
      // The bare text of a button is the button; the text of a cell around a button is the button too.
      repeated.add(entry.role === 'text' ? key(entry, text) : key(outer, text));
    }
  }
  return shown.filter(({ entry, text }) => !repeated.has(key(entry, text))).map(({ role, text }) => ({ role, text }));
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
