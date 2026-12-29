// What the atlas saw of the pages of one case before any run. The classifier and the
// guard of a draft fix ask here whether a control has a second, visible instance,
// whether a landmark or a dialog belongs to the page, and whether a name that a fix
// wants to use was really recorded.
//
// Only a page from before the failure may open a way for a fix. The page a run ended
// on shows what the defect made of it, so nothing of it is ever read here. A page
// that nobody recorded proves nothing, and then no such way opens.
import type { AutomationDriftFinding, TestCase } from '../../schemas.ts';
import { foldedName, namedNodesWithScope, type AriaNode, type AriaScope } from './aria-page.ts';
import { mentionsViewport, type AtlasView } from './atlas-structure.ts';
import type { AtlasState, Stage5Atlas } from './atlas.ts';
import { textsOf } from './contract-slice.ts';

export type PageFacts = Pick<AtlasState, 'actor' | 'route' | 'health' | 'observed' | 'controls' | 'testid_regions' | 'overlays' | 'responsive' | 'collisions'>;

/** The pages of a case: its routes, as those who act in it see them. A case without a route may be on any page. */
export function pagesOfCase(atlas: Stage5Atlas | null, viewers: ReadonlyArray<string | null>, routes: readonly string[]): PageFacts[] {
  return (atlas?.states ?? []).filter((state) => viewers.includes(state.actor) && (routes.length === 0 || routes.includes(state.route)));
}

/** Parts of a page that ARIA calls landmarks. A `form` or a `region` is one only when it has a name. */
export const LANDMARK_ROLES: ReadonlySet<string> = new Set(['banner', 'complementary', 'contentinfo', 'form', 'main', 'navigation', 'region', 'search']);
export const DIALOG_ROLES: ReadonlySet<string> = new Set(['dialog', 'alertdialog']);

const isSameNode = (a: AriaNode, b: AriaNode): boolean => a.role === b.role && foldedName(a.name) === foldedName(b.name);
const spaced = (text: string): string => text.replace(/\s+/g, ' ').trim();

// ---------------------------------------------------------------- the screen a case is about

const SMALL_SCREEN_RE = /\b(?:mobile|phones?|small[\s-]screens?)\b/i;

/** The views in which a control has to be visible: the desktop, unless the case speaks of another screen. A case that only says "responsive" may mean both. */
export function viewsOfCase(testCase: TestCase | undefined): AtlasView[] {
  if (testCase === undefined || !mentionsViewport([testCase])) return ['desktop'];
  const texts = textsOf(testCase);
  const widths = texts.flatMap((text) => [...text.matchAll(/\b(\d+)\s?px\b/gi)].map((match) => Number(match[1])));
  const isSmall = texts.some((text) => SMALL_SCREEN_RE.test(text)) || widths.some((width) => width <= 768);
  return isSmall && !widths.some((width) => width > 768) ? ['mobile'] : ['desktop', 'mobile'];
}

// ---------------------------------------------------------------- a control that stands there twice

/** A part of a page that a locator can look inside: a landmark, or a part with a test id. */
export type RecordedScope = { role: string; name: string; testid?: string };

const scopeKey = ({ role, name }: AriaScope): string => `${role}\0${foldedName(name)}`;

/** The landmarks and test id regions of one page that hold a visible instance of a repeated control. */
function scopesOnPage(page: PageFacts, target: AriaNode, view: AtlasView): RecordedScope[] {
  const duplicate = page.collisions.exact_duplicates.find((entry) => isSameNode(entry, target));
  // Two of them in one part of the page are no reason to look in another part.
  if (duplicate === undefined || new Set(duplicate.scopes.map(scopeKey)).size < 2) return [];
  const innermost: AriaScope[] = duplicate.scopes.filter(({ views }) => views.includes(view));
  // The atlas names the innermost part only. The tree of the page, which is that of a desktop, also has the parts around it.
  const around = view === 'desktop' && page.observed !== null && innermost.length > 0
    ? namedNodesWithScope(page.observed.text).filter((node) => isSameNode(node, target)).flatMap(({ scopes }) => scopes) : [];
  const parts = [...new Map([...innermost, ...around].map((scope) => [scopeKey(scope), { role: scope.role, name: scope.name }])).values()];
  const regions = page.testid_regions.filter((region) => parts.some((part) => scopeKey(part) === scopeKey(region))
    && (region.name !== '' || page.testid_regions.filter((other) => other.role === region.role).length === 1));
  return [...parts.filter(({ role }) => LANDMARK_ROLES.has(role)), ...regions.map(({ testid, role, name }) => ({ role, name, testid }))];
}

const showsAnywhere = (page: PageFacts, target: AriaNode): boolean =>
  page.controls.some((control) => isSameNode(control, target)) || page.collisions.exact_duplicates.some((entry) => isSameNode(entry, target));

/**
 * Where another, visible instance of a control stands, as the atlas recorded it. Every
 * page of the case that shows the control has to have one in each view the case is
 * about: on a page without it the hidden control may be the defect. Empty without proof.
 */
export function visibleTwinScopes(pages: readonly PageFacts[], target: AriaNode, views: readonly AtlasView[]): RecordedScope[] {
  const showing = pages.filter((page) => page.health === 'ok' && showsAnywhere(page, target));
  const found = showing.flatMap((page) => views.map((view) => scopesOnPage(page, target, view)));
  if (found.length === 0 || found.some((scopes) => scopes.length === 0)) return [];
  return [...new Map(found.flat().map((scope) => [`${scopeKey(scope)}\0${scope.testid ?? ''}`, scope])).values()];
}

/** Whether the instances of a control that a locator could mean stand in different parts of a page, so that only a scope says which one is meant. */
export const spansScopes = (pages: readonly PageFacts[], couldMean: (control: AriaNode) => boolean): boolean =>
  pages.some((page) => page.collisions.exact_duplicates.some((entry) => new Set(entry.scopes.map(scopeKey)).size > 1 && couldMean(entry)));

const wordsOf = (text: string): string[] => foldedName(text.replace(/([a-z0-9])([A-Z])/g, '$1 $2')).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/**
 * The same for a test id. The atlas keeps the ids of the parts of a page and not those of
 * its controls. So an id that holds every word of such a name, `save-button` for "Save",
 * counts as one of that control.
 */
export function testIdSpansScopes(pages: readonly PageFacts[], testId: string): boolean {
  const words = new Set(wordsOf(testId));
  const isNamedAfter = ({ name }: AriaNode): boolean => wordsOf(name).length > 0 && wordsOf(name).every((word) => words.has(word));
  const regions = (page: PageFacts): AriaNode[] => page.testid_regions.filter(({ testid }) => testid === testId);
  return pages.some((page) => new Set(regions(page).map(scopeKey)).size > 1)
    || spansScopes(pages, (control) => isNamedAfter(control) || pages.some((page) => regions(page).some((region) => isSameNode(region, control))));
}

// ---------------------------------------------------------------- parts of a page

/** Whether a page has a landmark of exactly this name. */
export const hasLandmark = (pages: readonly PageFacts[], role: string, name: string): boolean =>
  pages.some((page) => page.health === 'ok' && page.controls.some((control) => control.role === role && spaced(control.name) === spaced(name)));

/** Whether the atlas saw a dialog: on the page as it opened, or behind one of its controls. Without a name any dialog of that role counts. */
export function hasDialog(pages: readonly PageFacts[], role: string, name: string | null): boolean {
  const fits = (shown: string): boolean => name === null || foldedName(shown).includes(foldedName(name));
  return pages.some((page) => page.health === 'ok' && (
    page.controls.some((control) => control.role === role && fits(control.name))
    || (name === null && new RegExp(`^\\s*-\\s+'?${role}(?![\\w-])`, 'm').test(page.observed?.text ?? ''))
    || (page.overlays !== 'discarded' && page.overlays.some(({ container }) => container?.role === role && fits(container.name)))
  ));
}

/** Whether a page of the atlas shows the name that a drift says it does. A name that only a failed run showed is none. */
export const confirmsDrift = (pages: readonly PageFacts[], { role, observed }: Pick<AutomationDriftFinding, 'role' | 'observed'>): boolean =>
  pages.some((page) => page.health === 'ok' && [...page.controls, ...(page.overlays === 'discarded' ? [] : page.overlays.flatMap(({ controls }) => controls))]
    .some((control) => control.role === role && spaced(control.name) === spaced(observed)));
