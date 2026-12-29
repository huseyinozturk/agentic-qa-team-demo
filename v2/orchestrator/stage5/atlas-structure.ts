// What the atlas knows about a page beside its text: named parts with a test id,
// form fields, what differs on a phone, what opens behind a control, and which
// names a locator cannot tell apart. All of it serves to find and to operate an
// element. None of it says what a test may expect.
//
// It comes from the application and is untrusted, so every text is scrubbed and cut
// here, and what has another form than expected is left out. A value of a field,
// the options of a list, the text inside an overlay and computed styles are never
// recorded: an author could take them for the expected result.
import type { CloserLook } from '../../broker/page-probes.ts';
import { looksLikeSecretLiteral } from '../../profile.ts';
import type { TestCase } from '../../schemas.ts';
import { ARIA_ROLES } from '../../ui-targets.ts';
import { foldedName, namedNodes, namedNodesWithScope, shownTexts, showsItsName, type AriaNode } from './aria-page.ts';
import { textsOf } from './contract-slice.ts';
import { byText, byteLength, isPlainObject, safeLine, scrubbed } from './shared.ts';

export const MAX_ATLAS_REGIONS = 40;
const MAX_CONTROLS_META = 40;
const MAX_DELTA = 40;
const MAX_OVERLAYS = 3;
const MAX_OVERLAY_CONTROLS = 40;
const MAX_COLLISIONS = 40;
const MAX_LISTED_NAMES = 5;
const MAX_LISTED_SCOPES = 8;
const MAX_NAME_CHARS = 200;

// ---------------------------------------------------------------- types

export type AtlasRegion = { testid: string; role: string; name: string };
export type AtlasControlMeta = { role: string; name: string; tag: string; type: string | null; required: boolean; aria_attr_names: string[] };
/** Names in lower case with single spaces, as `getByRole` compares them. */
export type ResponsiveDelta = { mobile_only: AriaNode[]; desktop_only: AriaNode[]; truncated?: true };
export type AtlasOverlay = {
  trigger: AriaNode;
  /** Null when the click was stopped from writing and nothing opened. */
  container: { role: string; name: string; testid?: string } | null;
  controls: AriaNode[];
  truncated?: true;
  /** The control wants to change something when it is clicked, so what it opened was not recorded. */
  writes_blocked?: true;
};
export type AtlasView = 'desktop' | 'mobile' | 'overlay';
/** One part of a page that holds a repeated element. `page` when no named part does; a row without its name, which is data. */
export type CollisionScope = { role: string; name: string; count: number; views: AtlasView[] };
export type AtlasCollisions = {
  /** Role and name find several elements, also with `exact: true`. */
  exact_duplicates: Array<AriaNode & { count: number; scopes: CollisionScope[] }>;
  /** The name is a part of longer names of the same role. */
  substring_collisions: Array<AriaNode & { contained_in: string[] }>;
  /** One text on elements of several roles. */
  cross_role_text_collisions: Array<{ text: string; roles: string[] }>;
};

export type AtlasStructure = {
  testid_regions: AtlasRegion[];
  controls_meta: AtlasControlMeta[];
  responsive: 'captured' | 'not-captured';
  responsive_delta: ResponsiveDelta | null;
  /** `discarded`: the page was no longer the captured one after a click, or nothing could be clicked safely. */
  overlays: AtlasOverlay[] | 'discarded';
  collisions: AtlasCollisions;
};

/** Of a page that is not the one of its route, or of which only the text is known. */
export const noStructure = (): AtlasStructure => ({
  testid_regions: [],
  controls_meta: [],
  responsive: 'not-captured',
  responsive_delta: null,
  overlays: 'discarded',
  collisions: { exact_duplicates: [], substring_collisions: [], cross_role_text_collisions: [] },
});

// ---------------------------------------------------------------- reading what the worker saw

/** Roles that single out a part of a page, for a locator to look inside. */
const REGION_ROLES: ReadonlySet<string> = new Set([
  'navigation', 'main', 'banner', 'contentinfo', 'complementary', 'region', 'dialog', 'alertdialog', 'form', 'table', 'grid', 'list', 'tablist', 'menu', 'toolbar',
]);
/** What a user operates. A repeated cell or list entry is normal and matters less than a repeated button. */
const OPERABLE_ROLES: ReadonlySet<string> = new Set([
  'button', 'checkbox', 'combobox', 'link', 'listbox', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'radio', 'searchbox', 'slider', 'spinbutton', 'switch', 'tab', 'textbox',
]);
/** Records of the application. They differ between two looks at a shared system, whatever the screen. */
const DATA_ROLES: ReadonlySet<string> = new Set(['row', 'rowheader', 'cell', 'gridcell', 'option', 'treeitem']);

/** A test id names a part of the screen. One with a number, a hash, a mail address or a token in it names a record. */
export const isValueBlindTestId = (testid: string): boolean =>
  testid !== '' && testid.length <= MAX_NAME_CHARS && !/\d{3,}|[0-9a-f]{8,}|@/i.test(testid) && !looksLikeSecretLiteral(testid);

export type StructureRules = { allowsTestId: (testid: string) => boolean; secrets: readonly string[] };

const distinct = <T>(entries: readonly T[], order: (entry: T) => readonly string[]): T[] => {
  const byOrder = (a: T, b: T): number => {
    const [left, right] = [order(a), order(b)];
    const i = left.findIndex((part, index) => part !== right[index]);
    return i < 0 ? 0 : byText(left[i], right[i]);
  };
  return [...new Map(entries.map((entry) => [JSON.stringify(entry), entry])).values()].sort((a, b) => byOrder(a, b) || byText(JSON.stringify(a), JSON.stringify(b)));
};
const byRoleAndName = ({ role, name }: AriaNode): string[] => [role, name];

const listOf = (value: unknown): Array<Record<string, unknown>> => (Array.isArray(value) ? value.filter(isPlainObject) : []);

function readerOf(secrets: readonly string[]) {
  // Half a name finds nothing, so a name that is too long to be one is none.
  const line = (value: unknown): string => {
    const text = typeof value === 'string' ? safeLine(value, MAX_NAME_CHARS + 10, secrets) : '';
    return text.length > MAX_NAME_CHARS ? '' : text;
  };
  const role = (value: unknown): string | null => (typeof value === 'string' && ARIA_ROLES.has(value) && value !== 'none' ? value : null);
  /** An element with a role and a name; null for anything else. */
  const named = (value: unknown): AriaNode | null => {
    const found = isPlainObject(value) ? role(value.role) : null;
    const name = isPlainObject(value) ? line(value.name) : '';
    return found === null || name === '' ? null : { role: found, name };
  };
  return { line, role, named };
}

function regionsOf(value: unknown, rules: StructureRules): AtlasRegion[] {
  const read = readerOf(rules.secrets);
  const regions = listOf(value).flatMap((entry): AtlasRegion[] => {
    const role = read.role(entry.role);
    const { testid } = entry;
    if (typeof testid !== 'string' || role === null || !REGION_ROLES.has(role) || !keepsTestId(testid, rules)) return [];
    const name = read.line(entry.name);
    return role === 'form' && name === '' ? [] : [{ testid, role, name }];
  });
  return distinct(regions, ({ role, testid }) => [role, testid]).slice(0, MAX_ATLAS_REGIONS);
}

/** Dropped whole when a credential stands in it: a test id with a part replaced finds nothing. */
const keepsTestId = (testid: string, { allowsTestId, secrets }: StructureRules): boolean =>
  isValueBlindTestId(testid) && scrubbed(testid, secrets) === testid && allowsTestId(testid);

function controlsMetaOf(value: unknown, rules: StructureRules): AtlasControlMeta[] {
  const read = readerOf(rules.secrets);
  const controls = listOf(value).flatMap((entry): AtlasControlMeta[] => {
    const role = read.role(entry.role);
    if (role === null || typeof entry.tag !== 'string' || !/^[a-z][a-z0-9-]{0,40}$/.test(entry.tag)) return [];
    const names = Array.isArray(entry.aria_attr_names) ? entry.aria_attr_names : [];
    return [{
      role,
      name: read.line(entry.name),
      tag: entry.tag,
      type: typeof entry.type === 'string' && /^[a-z-]{1,30}$/.test(entry.type) ? entry.type : null,
      required: entry.required === true,
      aria_attr_names: [...new Set(names.filter((name): name is string => typeof name === 'string' && /^aria-[a-z]{1,40}$/.test(name)))].sort(byText),
    }];
  });
  return distinct<AtlasControlMeta>(controls, byRoleAndName).slice(0, MAX_CONTROLS_META);
}

function overlaysOf(value: unknown, rules: StructureRules): AtlasOverlay[] | 'discarded' {
  if (!Array.isArray(value)) return 'discarded';
  const read = readerOf(rules.secrets);
  return listOf(value).slice(0, MAX_OVERLAYS).flatMap((entry): AtlasOverlay[] => {
    const trigger = read.named(entry.trigger);
    if (trigger === null) return [];
    const shell = isPlainObject(entry.container) ? entry.container : {};
    const role = read.role(shell.role);
    const { testid } = shell;
    const container = role === null ? null : { role, name: read.line(shell.name), ...(typeof testid === 'string' && keepsTestId(testid, rules) ? { testid } : {}) };
    if (entry.writes_blocked === true) return [{ trigger, container, controls: [], writes_blocked: true }];
    if (container === null) return [];
    const controls = distinct(listOf(entry.controls).flatMap((control) => read.named(control) ?? []), byRoleAndName);
    return [{ trigger, container, controls: controls.slice(0, MAX_OVERLAY_CONTROLS), ...(entry.truncated === true || controls.length > MAX_OVERLAY_CONTROLS ? { truncated: true as const } : {}) }];
  });
}

/** What only one of the two screens shows. */
function deltaOf(desktop: string, mobile: string, cut: boolean): ResponsiveDelta {
  const elements = (snapshot: string): Map<string, AriaNode> => new Map(namedNodes(snapshot).filter(({ role }) => !DATA_ROLES.has(role))
    .map(({ role, name }) => [`${role}\0${foldedName(name)}`, { role, name: foldedName(name) }]));
  const [wide, small] = [elements(desktop), elements(mobile)];
  const only = (these: Map<string, AriaNode>, others: Map<string, AriaNode>): AriaNode[] => distinct([...these].filter(([key]) => !others.has(key)).map(([, node]) => node), byRoleAndName);
  const [mobileOnly, desktopOnly] = [only(small, wide), only(wide, small)];
  return {
    mobile_only: mobileOnly.slice(0, MAX_DELTA),
    desktop_only: desktopOnly.slice(0, MAX_DELTA),
    ...(cut || mobileOnly.length > MAX_DELTA || desktopOnly.length > MAX_DELTA ? { truncated: true as const } : {}),
  };
}

/**
 * Names that a locator cannot tell apart, on the page, on a phone and in what opens.
 * Compared as Playwright compares by default: white space and letter case aside, and
 * a part of a name is enough.
 */
export function collisionsOf(desktop: string, mobile: string | null, overlays: readonly AtlasOverlay[]): AtlasCollisions {
  type Node = AriaNode & { scope: AriaNode };
  type Look = { view: AtlasView; nodes: Node[]; texts: Array<{ role: string; text: string }> };
  const page: AriaNode = { role: 'page', name: '' };
  const lookAt = (view: AtlasView, snapshot: string): Look => ({
    view,
    nodes: namedNodesWithScope(snapshot).map(({ role, name, scopes }) => {
      // The innermost part; a list without a name singles out nothing, so there the part around it says more.
      const scope = scopes.findLast((part) => part.role !== 'list' || part.name !== '') ?? scopes.at(-1) ?? page;
      return { role, name, scope: scope.role === 'row' ? { role: 'row', name: '' } : scope };
    }),
    texts: shownTexts(snapshot),
  });
  const looks: Look[] = [
    lookAt('desktop', desktop),
    ...(mobile === null ? [] : [lookAt('mobile', mobile)]),
    ...overlays.filter(({ container }) => container !== null).map(({ container, controls }): Look => ({
      view: 'overlay',
      nodes: controls.map((control) => ({ ...control, scope: { role: container!.role, name: container!.name } })),
      texts: controls.filter(({ role }) => showsItsName(role)).map(({ role, name }) => ({ role, text: name })),
    })),
  ];

  /** One role and one folded name, wherever it was seen. */
  const elements = new Map<string, AriaNode & { fold: string; scopes: Map<string, CollisionScope> }>();
  for (const { view, nodes } of looks) {
    const here = new Map<string, number>();
    for (const { role, name, scope } of nodes) {
      const key = `${role}\0${foldedName(name)}`;
      const element = elements.get(key) ?? { role, name, fold: foldedName(name), scopes: new Map<string, CollisionScope>() };
      elements.set(key, element);
      const scopeKey = `${scope.role}\0${scope.name}`;
      const count = (here.get(`${key}\0${scopeKey}`) ?? 0) + 1;
      here.set(`${key}\0${scopeKey}`, count);
      const known = element.scopes.get(scopeKey) ?? { ...scope, count: 0, views: [] };
      // The phone shows the same elements again, not more of them.
      known.count = Math.max(known.count, count);
      if (!known.views.includes(view)) known.views.push(view);
      element.scopes.set(scopeKey, known);
    }
  }
  const rank = (role: string): number => (OPERABLE_ROLES.has(role) ? 0 : 1);
  const sorted = [...elements.values()].sort((a, b) => rank(a.role) - rank(b.role) || byText(a.role, b.role) || byText(a.fold, b.fold));

  const exact = sorted.flatMap(({ role, name, scopes }) => {
    const count = [...scopes.values()].reduce((sum, scope) => sum + scope.count, 0);
    return count < 2 ? [] : [{ role, name, count, scopes: distinct<CollisionScope>([...scopes.values()], byRoleAndName).slice(0, MAX_LISTED_SCOPES) }];
  });
  const byRole = Map.groupBy(sorted, ({ role }) => role);
  const substring = sorted.flatMap(({ role, name, fold }) => {
    const longer = byRole.get(role)!.filter((other) => other.fold !== fold && other.fold.includes(fold)).map((other) => other.name);
    return longer.length === 0 ? [] : [{ role, name, contained_in: longer.slice(0, MAX_LISTED_NAMES) }];
  });
  const texts = new Map<string, { text: string; roles: Set<string> }>();
  for (const { role, text } of looks.flatMap((look) => look.texts)) {
    // A bare number or a sign is a value and no way to find anything.
    if (!/\p{L}/u.test(text)) continue;
    const entry = texts.get(foldedName(text)) ?? { text, roles: new Set<string>() };
    entry.roles.add(role);
    texts.set(foldedName(text), entry);
  }
  const crossRole = [...texts].filter(([, { roles }]) => roles.size > 1)
    .map(([fold, { text, roles }]) => ({ fold, text, roles: [...roles].sort(byText) }))
    .sort((a, b) => Math.min(...a.roles.map(rank)) - Math.min(...b.roles.map(rank)) || byText(a.fold, b.fold))
    .map(({ text, roles }) => ({ text, roles }));
  return {
    exact_duplicates: exact.slice(0, MAX_COLLISIONS),
    substring_collisions: substring.slice(0, MAX_COLLISIONS),
    cross_role_text_collisions: crossRole.slice(0, MAX_COLLISIONS),
  };
}

/**
 * The structure of one page. `page` is its aria tree, already scrubbed, and `look`
 * what the worker saw beside it, or nothing when the capture has none.
 */
export function structureOf(page: string, look: Partial<CloserLook> | undefined, rules: StructureRules, snapshotLimit: number): AtlasStructure {
  const raw = typeof look?.mobile_snapshot === 'string' ? look.mobile_snapshot : null;
  const small = raw === null ? null : scrubbed(raw, rules.secrets);
  // An empty page on a phone is one that did not load.
  const mobile = small === null || small.trim() === '' ? null : small;
  const overlays = overlaysOf(look?.overlays, rules);
  return {
    testid_regions: regionsOf(look?.testid_elements, rules),
    controls_meta: controlsMetaOf(look?.controls_meta, rules),
    responsive: mobile === null ? 'not-captured' : 'captured',
    responsive_delta: mobile === null ? null : deltaOf(page, mobile, raw!.length >= snapshotLimit || page.length >= snapshotLimit),
    overlays,
    collisions: collisionsOf(page, mobile, overlays === 'discarded' ? [] : overlays),
  };
}

// ---------------------------------------------------------------- the saved form

const isNode = (value: unknown): value is Record<string, unknown> => isPlainObject(value) && typeof value.role === 'string' && typeof value.name === 'string';
const isTexts = (value: unknown): boolean => Array.isArray(value) && value.every((entry) => typeof entry === 'string');
const isListOf = (value: unknown, max: number, check: (entry: unknown) => boolean): boolean => Array.isArray(value) && value.length <= max && value.every(check);
const mark = (value: unknown): boolean => value === undefined || value === true;

/** Whether a state read from a file has a structure of this version. */
export function isStructure(value: Record<string, unknown>): boolean {
  const { testid_regions: regions, controls_meta: meta, responsive, responsive_delta: delta, overlays, collisions } = value;
  return isListOf(regions, MAX_ATLAS_REGIONS, (entry) => isNode(entry) && typeof entry.testid === 'string')
    && isListOf(meta, MAX_CONTROLS_META, (entry) => isNode(entry) && typeof entry.tag === 'string' && (entry.type === null || typeof entry.type === 'string') && typeof entry.required === 'boolean' && isTexts(entry.aria_attr_names))
    && ['captured', 'not-captured'].includes(responsive as string) && (responsive === 'captured') === (delta !== null)
    && (delta === null || (isPlainObject(delta) && isListOf(delta.mobile_only, MAX_DELTA, isNode) && isListOf(delta.desktop_only, MAX_DELTA, isNode) && mark(delta.truncated)))
    && (overlays === 'discarded' || isListOf(overlays, MAX_OVERLAYS, (entry) => isPlainObject(entry) && isNode(entry.trigger) && (entry.container === null || isNode(entry.container))
      && isListOf(entry.controls, MAX_OVERLAY_CONTROLS, isNode) && mark(entry.truncated) && mark(entry.writes_blocked)))
    && isPlainObject(collisions)
    && isListOf(collisions.exact_duplicates, MAX_COLLISIONS, (entry) => isNode(entry) && typeof entry.count === 'number' && isListOf(entry.scopes, MAX_LISTED_SCOPES, (scope) => isNode(scope) && typeof scope.count === 'number' && isTexts(scope.views)))
    && isListOf(collisions.substring_collisions, MAX_COLLISIONS, (entry) => isNode(entry) && isTexts(entry.contained_in))
    && isListOf(collisions.cross_role_text_collisions, MAX_COLLISIONS, (entry) => isPlainObject(entry) && typeof entry.text === 'string' && isTexts(entry.roles));
}

// ---------------------------------------------------------------- the part for one packet

/** Words of any product that speak of the size of a screen. */
const VIEWPORT_RE = /\b(?:mobile|viewport|responsive|breakpoint|small[\s-]screen)|\b\d+\s?px\b/i;
export const mentionsViewport = (cases: readonly TestCase[]): boolean => cases.some((testCase) => textsOf(testCase).some((text) => VIEWPORT_RE.test(text)));

/** The parts of the structure that a slice can show, the most important first. */
export const SECTION_NAMES = ['collisions', 'overlays', 'responsive_delta', 'testid_regions', 'controls_meta'] as const;
export type SectionName = (typeof SECTION_NAMES)[number];
/** A part of the slice that can be shortened: its first `count` entries. */
type Section = { name: SectionName; total: number; render: (count: number) => unknown };

/**
 * The sections of a page that matter to a packet, the most important first. Within
 * each, what the cases name goes before the rest. Records of the application, such
 * as a repeated cell, are left out unless a case names them.
 */
function sectionsOf(state: Partial<AtlasStructure>, designed: ReadonlyArray<AriaNode>, viewport: boolean): Section[] {
  const wanted = new Set(designed.map(({ role, name }) => `${role}\0${foldedName(name)}`));
  const names = new Set(designed.map(({ name }) => foldedName(name)));
  const isWanted = ({ role, name }: AriaNode): boolean => wanted.has(`${role}\0${foldedName(name)}`);
  const first = <T>(entries: readonly T[], matters: (entry: T) => boolean): T[] => [...entries.filter(matters), ...entries.filter((entry) => !matters(entry))];
  const cut = (all: number, shown: number): { truncated?: true } => (shown < all ? { truncated: true } : {});
  const sections: Section[] = [];

  if (state.collisions) {
    const { exact_duplicates, substring_collisions, cross_role_text_collisions } = state.collisions;
    const plain = ({ role, name, count, views }: CollisionScope): Record<string, unknown> =>
      ({ role, ...(name === '' ? {} : { name }), ...(count > 1 ? { count } : {}), ...(views.join() === 'desktop' ? {} : { views }) });
    const entries = first([
      ...exact_duplicates.filter((entry) => OPERABLE_ROLES.has(entry.role) || isWanted(entry))
        .map((entry) => ({ tier: 'exact_duplicates', matters: isWanted(entry), entry: { ...entry, scopes: entry.scopes.map(plain) } as unknown })),
      ...substring_collisions.filter((entry) => OPERABLE_ROLES.has(entry.role) || isWanted(entry))
        .map((entry) => ({ tier: 'substring_collisions', matters: isWanted(entry), entry: entry as unknown })),
      ...cross_role_text_collisions.filter(({ text, roles }) => roles.some((role) => OPERABLE_ROLES.has(role)) || names.has(foldedName(text)))
        .map((entry) => ({ tier: 'cross_role_text_collisions', matters: names.has(foldedName(entry.text)), entry: entry as unknown })),
    ], ({ matters }) => matters);
    sections.push({
      name: 'collisions',
      total: entries.length,
      render: (count) => ({ ...Object.fromEntries([...Map.groupBy(entries.slice(0, count), ({ tier }) => tier)].map(([tier, group]) => [tier, group.map(({ entry }) => entry)])), ...cut(entries.length, count) }),
    });
  }
  if (Array.isArray(state.overlays)) {
    const overlays = first(state.overlays, ({ trigger, controls }) => isWanted(trigger) || controls.some(isWanted));
    sections.push({ name: 'overlays', total: overlays.length, render: (count) => overlays.slice(0, count) });
  }
  const delta = state.responsive_delta;
  if (delta && (viewport || [...delta.mobile_only, ...delta.desktop_only].some(isWanted))) {
    const [mobile, desktop] = [first(delta.mobile_only, isWanted), first(delta.desktop_only, isWanted)];
    const total = mobile.length + desktop.length;
    // Both sides are shortened alike.
    const share = (count: number): number => Math.min(mobile.length, Math.max(Math.ceil((count * mobile.length) / total), count - desktop.length));
    sections.push({
      name: 'responsive_delta',
      total,
      render: (count) => ({ mobile_only: mobile.slice(0, share(count)), desktop_only: desktop.slice(0, count - share(count)), ...(delta.truncated ? { truncated: true } : cut(total, count)) }),
    });
  }
  const regions = state.testid_regions ?? [];
  sections.push({ name: 'testid_regions', total: regions.length, render: (count) => regions.slice(0, count).map(({ testid, role, name }) => ({ testid, role, ...(name === '' ? {} : { name }) })) });
  const controls = (state.controls_meta ?? []).filter(isWanted);
  sections.push({ name: 'controls_meta', total: controls.length, render: (count) => controls.slice(0, count) });
  return sections.filter(({ total }) => total > 0);
}

/**
 * As much of the structure as fits in `maxBytes`, section by section in order of
 * importance, and the names of those of which nothing fits.
 */
export function fittedSections(
  state: Partial<AtlasStructure>,
  packet: { designed: ReadonlyArray<AriaNode>; viewport: boolean },
  maxBytes: number,
): { shown: Partial<Record<SectionName, unknown>>; omitted: SectionName[] } {
  const shown: Partial<Record<SectionName, unknown>> = {};
  const omitted: SectionName[] = [];
  let left = maxBytes;
  for (const { name, total, render } of sectionsOf(state, packet.designed, packet.viewport)) {
    let count = total;
    // `,"name":` and the value.
    const size = (): number => byteLength(JSON.stringify(render(count))) + name.length + 4;
    while (count > 0 && size() > left) count = Math.floor(count * 0.75);
    if (count === 0) {
      omitted.push(name);
      continue;
    }
    left -= size();
    shown[name] = render(count);
  }
  return { shown, omitted };
}
