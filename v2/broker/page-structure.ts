// What a page is made of, for the Stage 5 atlas: elements with their computed
// role and name, read by the browser itself (jail side). Used by
// v2/broker/aria-worker.ts and v2/broker/page-probes.ts.
//
// Structure only. No text of the page, no value of a field, no option of a list
// and no computed style is read here, so none can reach an author as something to
// expect. Nothing runs in the page's own world either: a page can neither see nor
// change what is read.
//
// Runs inside the runner jail, so it imports nothing but Playwright's types.
import type { CDPSession } from 'playwright';

export type PageElement = {
  /** The browser's own id of the node. It lives as long as the node does. */
  id: number;
  parent: PageElement | null;
  tag: string;
  attributes: ReadonlyMap<string, string>;
  /** Whether assistive technology, and so `getByRole`, sees it. */
  shown: boolean;
  /** Computed ARIA role; empty when the element is not shown or has none. */
  role: string;
  /** Computed accessible name with collapsed white space. */
  name: string;
  disabled: boolean;
};

type DomNode = {
  nodeType: number;
  localName: string;
  backendNodeId: number;
  attributes?: string[];
  children?: DomNode[];
  shadowRoots?: DomNode[];
  shadowRootType?: string;
};

const ELEMENT_NODE = 1;
/** Chromium's own names for roles that ARIA calls otherwise. */
const ROLE_NAMES: Readonly<Record<string, string>> = { image: 'img' };
/** Fields the browser shows with a role of its own, such as a date; to a test they are text boxes. */
const FIELD_TAGS: ReadonlySet<string> = new Set(['input', 'textarea']);

/** Like Playwright compares names by default: white space collapsed, case ignored. */
export const foldedName = (name: string): string => name.replace(/\s+/g, ' ').trim().toLowerCase();
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function ariaRole(raw: string, tag: string): string {
  const role = ROLE_NAMES[raw] ?? raw;
  if (/^[a-z]+$/.test(role)) return role;
  return FIELD_TAGS.has(tag) ? 'textbox' : '';
}

/** Every element of the main document and its open shadow trees, in document order. Frames are other documents. */
export async function readElements(devtools: CDPSession): Promise<PageElement[]> {
  const { root } = (await devtools.send('DOM.getDocument', { depth: -1, pierce: true })) as unknown as { root: DomNode };
  const { nodes } = await devtools.send('Accessibility.getFullAXTree');
  const seen = new Map(nodes.filter((node) => !node.ignored && node.backendDOMNodeId !== undefined).map((node) => [node.backendDOMNodeId!, node]));
  const elements: PageElement[] = [];
  const open: Array<{ node: DomNode; parent: PageElement | null }> = [{ node: root, parent: null }];
  for (let next = open.pop(); next !== undefined; next = open.pop()) {
    let { parent } = next;
    const { node } = next;
    if (node.nodeType === ELEMENT_NODE) {
      const shown = seen.get(node.backendNodeId);
      const attributes = new Map<string, string>();
      for (let i = 0; i + 1 < (node.attributes?.length ?? 0); i += 2) attributes.set(node.attributes![i].toLowerCase(), node.attributes![i + 1]);
      parent = {
        id: node.backendNodeId,
        parent,
        tag: node.localName,
        attributes,
        shown: shown !== undefined,
        role: ariaRole(String(shown?.role?.value ?? ''), node.localName),
        name: String(shown?.name?.value ?? '').replace(/\s+/g, ' ').trim(),
        disabled: shown?.properties?.some((property) => property.name === 'disabled' && property.value.value === true) ?? false,
      };
      elements.push(parent);
    }
    // The browser's own shadow trees are the inside of a field, not a part of the page.
    const shadows = (node.shadowRoots ?? []).filter((shadow) => shadow.shadowRootType !== 'user-agent');
    for (const child of [...shadows, ...(node.children ?? [])].reverse()) open.push({ node: child, parent });
  }
  return elements;
}

export function* ancestors(element: PageElement): Generator<PageElement> {
  for (let next = element.parent; next !== null; next = next.parent) yield next;
}

// ---------------------------------------------------------------- test ids and form controls

export type TestIdElement = { testid: string; tag: string; role: string; name: string };
export type FormControlMeta = { role: string; name: string; tag: string; type: string | null; required: boolean; aria_attr_names: string[] };

/** The same entry only once, in an order that does not depend on the page. */
function distinct<T>(entries: readonly T[]): T[] {
  return [...new Map(entries.map((entry) => [JSON.stringify(entry), entry]))].sort(([a], [b]) => byText(a, b)).map(([, entry]) => entry);
}

/** Every element with a `data-testid`, with its computed role and name; `none` when it has no role. */
export const testIdElements = (elements: readonly PageElement[]): TestIdElement[] => distinct(elements.flatMap(({ attributes, tag, role, name }) => {
  const testid = attributes.get('data-testid') ?? '';
  return testid === '' ? [] : [{ testid, tag, role: role || 'none', name }];
}));

const FORM_TAGS: ReadonlySet<string> = new Set(['input', 'select', 'textarea']);
const FORM_ROLES: ReadonlySet<string> = new Set(['checkbox', 'combobox', 'listbox', 'radio', 'searchbox', 'slider', 'spinbutton', 'switch', 'textbox']);

/**
 * The fields a user fills in. `aria_attr_names` are names of attributes, never what
 * they hold. The options of a list are data of the application: neither their
 * texts, nor their values, nor their number is recorded.
 */
export const formControls = (elements: readonly PageElement[]): FormControlMeta[] => distinct(elements.flatMap(({ attributes, tag, role, name, shown }) => {
  if (!shown || role === 'button' || (!FORM_TAGS.has(tag) && !FORM_ROLES.has(role))) return [];
  return [{
    role: role || 'none',
    name,
    tag,
    type: attributes.get('type')?.toLowerCase() ?? null,
    required: attributes.has('required') || attributes.get('aria-required') === 'true',
    aria_attr_names: [...attributes.keys()].filter((key) => key.startsWith('aria-')).sort(byText),
  }];
}));

// ---------------------------------------------------------------- what may be opened

const TRIGGER_ROLES: ReadonlySet<string> = new Set(['button', 'combobox', 'menuitem', 'tab', 'link']);
/** Names of what changes data or ends a session. The quarantine stops their requests; they are not even clicked. */
const DESTRUCTIVE_NAME_RE = /delete|remove|sign[\s-]*out|log[\s-]*out|approve|reject|submit|pay|confirm|cancel|archive|send/i;
/** A link that stays where it is; every other one navigates. */
const INERT_HREF_RE = /^\s*(?:#|javascript:\s*(?:;|void\s*\(?\s*0\s*\)?\s*;?)?)\s*$/i;

/** Whether a click could submit a form: its submit button, or a button in it that does not say it is none. */
function maySubmit(element: PageElement): boolean {
  const { tag, role, attributes } = element;
  const type = attributes.get('type')?.toLowerCase();
  if (type === 'submit' || (tag === 'input' && type === 'image')) return true;
  if (type === 'button' || (tag !== 'button' && role !== 'button')) return false;
  return attributes.has('form') || [...ancestors(element)].some((parent) => parent.tag === 'form');
}

const navigates = (element: PageElement): boolean =>
  [element, ...ancestors(element)].some(({ tag, attributes }) => (tag === 'a' || tag === 'area') && attributes.has('href') && !INERT_HREF_RE.test(attributes.get('href')!));

/**
 * The elements that announce something they open and that are safe to click, in an
 * order that does not depend on when the page rendered them: role, name, place.
 */
export function overlayTriggers(elements: readonly PageElement[]): PageElement[] {
  const dialogs = new Set(elements.filter(({ tag, attributes }) => tag === 'dialog' || ['dialog', 'alertdialog'].includes(attributes.get('role') ?? '')).map(({ attributes }) => attributes.get('id')));
  const announces = ({ attributes }: PageElement): boolean => {
    const popup = attributes.get('aria-haspopup');
    return (popup !== undefined && popup !== 'false') || attributes.get('aria-expanded') === 'false'
      || (attributes.get('aria-controls') ?? '').split(/\s+/).some((id) => id !== '' && dialogs.has(id));
  };
  return elements.map((element, index) => ({ element, index }))
    .filter(({ element }) => element.shown && !element.disabled && TRIGGER_ROLES.has(element.role) && element.tag !== 'select'
      && announces(element) && element.attributes.get('aria-expanded') !== 'true'
      // A trigger without a name cannot be told apart from one that deletes.
      && element.name !== '' && !DESTRUCTIVE_NAME_RE.test(element.name) && !maySubmit(element) && !navigates(element))
    .sort((a, b) => byText(a.element.role, b.element.role) || byText(foldedName(a.element.name), foldedName(b.element.name)) || a.index - b.index)
    .map(({ element }) => element);
}

/** A name that begins with what opens something: `New record`, `+ Add line`, `Edit profile`. */
const OPEN_INTENT_RE = /^(?:\+\s*)?(?:add|new|create|edit|view|open|details|preview|invite|compose|configure|manage)\b/;
/** Whole words for what a click would do at once. Only a button that announces nothing is asked for them. */
const COMMIT_NAME_RE = /\b(?:save|submit|confirm|apply|post|send|pay|charge|transfer|reset|clear|publish|upload|import|export|download|duplicate|restore|undo|retry|refresh|sync|enable|disable|activate|deactivate|lock|unlock|close|dismiss)\b/i;
/** Parts of a page whose buttons lead somewhere else, sort a list or belong to one record of it. */
const NO_OPENER_ROLES: ReadonlySet<string> = new Set([
  'navigation', 'banner', 'contentinfo', 'tablist', 'row', 'gridcell', 'cell', 'rowheader', 'columnheader', 'table', 'grid', 'treegrid',
]);
/** Chromium takes a table without header cells for mere layout and names no `table` or `row` there. Its rows are records all the same, unless the page gives it a role of its own. */
const isUnnamedTable = ({ tag, attributes }: PageElement): boolean => tag === 'table' && !attributes.has('role');
/** Attributes of a button that has a state of its own: a filter, a chosen entry, the current page. */
const STATE_ATTRIBUTES = ['aria-pressed', 'aria-selected', 'aria-current', 'aria-sort'];

/**
 * Plain buttons that announce nothing and whose name says that they open something, one
 * for each name. Many applications build their dialogs behind such a button. A name is a
 * weaker sign than an attribute, so more is asked of it: no part of the page that holds
 * records or leads away, no state, and no word for something that a click would do.
 */
export function plainOverlayTriggers(elements: readonly PageElement[], primary: readonly PageElement[]): PageElement[] {
  const taken = new Set(primary.map(({ name }) => foldedName(name)));
  const isPlain = ({ attributes }: PageElement): boolean => attributes.get('aria-expanded') !== 'true' && !['aria-haspopup', 'aria-controls', ...STATE_ATTRIBUTES].some((name) => attributes.has(name));
  const opens = (name: string): boolean => OPEN_INTENT_RE.test(foldedName(name)) && !DESTRUCTIVE_NAME_RE.test(name) && !COMMIT_NAME_RE.test(name);
  return elements.map((element, index) => ({ element, index, name: foldedName(element.name) }))
    .filter(({ element, name }) => {
      if (element.tag !== 'button' || element.role !== 'button' || !element.shown || element.disabled || !isPlain(element) || !opens(element.name)) return false;
      if (maySubmit(element) || navigates(element) || [...ancestors(element)].some((parent) => NO_OPENER_ROLES.has(parent.role) || isUnnamedTable(parent))) return false;
      return !taken.has(name) && Boolean(taken.add(name));
    })
    .sort((a, b) => byText(a.name, b.name) || a.index - b.index)
    .map(({ element }) => element);
}

/** Everything that may be opened: first what announces it, then the plain buttons. */
export function overlayCandidates(elements: readonly PageElement[]): PageElement[] {
  const primary = overlayTriggers(elements);
  return [...primary, ...plainOverlayTriggers(elements, primary)];
}

// ---------------------------------------------------------------- what has opened

export type NamedRole = { role: string; name: string };
export type OpenedOverlay = { container: NamedRole & { testid?: string }; controls: NamedRole[]; truncated?: true };

export const MAX_OVERLAY_CONTROLS = 40;
/** What an overlay is, the most telling role first. */
const OVERLAY_ROLES = ['dialog', 'alertdialog', 'menu', 'listbox', 'tree', 'grid', 'tabpanel'];
/** Roles of ordinary parts of a page. One of them is the overlay only when everything that opened lies in it. */
const PART_ROLES = ['navigation', 'complementary', 'region', 'form', 'toolbar', 'tablist', 'list', 'group'];
/** What a user operates in an overlay. The entries of a list box or a tree are data, not controls. */
const OVERLAY_CONTROL_ROLES: ReadonlySet<string> = new Set([
  'button', 'checkbox', 'combobox', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'radio', 'searchbox', 'slider', 'spinbutton', 'switch', 'tab', 'textbox',
]);

const keyOf = ({ role, name }: NamedRole): string => `${role}\0${foldedName(name)}`;

function counted(elements: readonly PageElement[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const element of elements) if (element.shown) counts.set(keyOf(element), (counts.get(keyOf(element)) ?? 0) + 1);
  return counts;
}

/** What is shown after a click and was not before it. An element that was only rendered again is not new. */
export function newlyShown(before: readonly PageElement[], after: readonly PageElement[]): PageElement[] {
  const known = new Set(before.filter(({ shown }) => shown).map(({ id }) => id));
  const [had, has] = [counted(before), counted(after)];
  return after.filter((element) => element.shown && !known.has(element.id) && has.get(keyOf(element))! > (had.get(keyOf(element)) ?? 0));
}

/** The overlay that a click opened, and the elements that make it up; null when nothing did. */
export function openedOverlay(before: readonly PageElement[], after: readonly PageElement[], trigger: PageElement): { overlay: OpenedOverlay; parts: PageElement[] } | null {
  const fresh = newlyShown(before, after);
  const isIn = (element: PageElement, container: PageElement): boolean => element === container || [...ancestors(element)].includes(container);
  const isControl = ({ role, name }: PageElement): boolean => OVERLAY_CONTROL_ROLES.has(role) && name !== '';
  const freshControls = fresh.filter(isControl);
  const target = (trigger.attributes.get('aria-controls') ?? '').split(/\s+/);
  const best = (roles: readonly string[]): PageElement | undefined => fresh.filter(({ role }) => roles.includes(role))
    .map((element, index) => ({ element, rank: roles.indexOf(element.role), named: target.includes(element.attributes.get('id') ?? '') ? 0 : 1, index }))
    .sort((a, b) => a.rank - b.rank || a.named - b.named || a.index - b.index)[0]?.element;
  const part = best(PART_ROLES);
  const container = best(OVERLAY_ROLES) ?? (part && freshControls.every((control) => isIn(control, part)) ? part : undefined);
  if (container === undefined && freshControls.length === 0) return null;
  const inside = container === undefined ? freshControls : after.filter((element) => element.shown && element !== container && isIn(element, container) && isControl(element));
  const controls = distinct(inside.map(({ role, name }) => ({ role, name })));
  const testid = container?.attributes.get('data-testid');
  return {
    overlay: {
      container: container === undefined ? { role: 'generic', name: '' } : { role: container.role, name: container.name, ...(testid ? { testid } : {}) },
      controls: controls.slice(0, MAX_OVERLAY_CONTROLS),
      ...(controls.length > MAX_OVERLAY_CONTROLS ? { truncated: true as const } : {}),
    },
    parts: container === undefined ? freshControls : [container],
  };
}
