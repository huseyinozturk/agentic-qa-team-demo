// Step 5.1: what the pages of the application show, seen once by code and handed
// to every author (docs/adr/stage5-packet-decomposition.md). No model is called.
//
// The atlas helps to find an element. It never changes what a case expects:
// `designed` comes from the case and is copied as it is, `observed` is untrusted
// text of the application, and `drift` is the difference between the two, which
// goes to triage. Nothing here writes to a case.
//
// The file `stage5-atlas.json` holds only what was observed. It lies in the
// control folder, which no role can write.
import { signInActors, type TargetProfile } from '../../profile.ts';
import type { AutomationDriftFinding, TestCase } from '../../schemas.ts';
import { readOptionalRegularFileBytes, writeRegularFileAtomic } from '../safe-fs.ts';
import type { CloserLook } from '../../broker/page-probes.ts';
import { locatorPolicy, policyAllowsTestId } from '../locator-policy.ts';
import { namedNodes, printedErrorStatus } from './aria-page.ts';
import { fittedSections, isStructure, mentionsViewport, noStructure, SECTION_NAMES, structureOf, type AtlasStructure, type SectionName } from './atlas-structure.ts';
import { designedControls, seesAsVisitor, webScreens, type PageFocus } from './case-facts.ts';
import { stemsOf, textsOf } from './contract-slice.ts';
import type { Packet } from './plan.ts';
import { byText, byteLength, BYTES_PER_TOKEN, cutAtLine, fitText, isPlainObject, safeLine, scrubbed, sha256, SHA256_RE } from './shared.ts';

export const ATLAS_FILE = 'stage5-atlas.json';
/** Longest text of one page in the atlas, in UTF-8 bytes. */
export const MAX_ATLAS_STATE_BYTES = 12_000;
const MAX_ATLAS_FILE_BYTES = 64 * 1024 * 1024;
const MAX_ROUTE_CHARS = 200;
/** Named elements kept per page; those a user acts on come first. */
const MAX_CONTROLS = 400;
const MAX_NON_UNIQUE = 40;
/** Where `aria_snapshot` cuts a page itself. */
const SNAPSHOT_LIMIT_CHARS = 60_000;

// ---------------------------------------------------------------- types

/** Whose view of which route. `null` is a visitor who is not signed in. */
export type AtlasPair = { actor: string | null; route: string };

/** What a capture answers. It throws when the page could not be opened. */
export type AtlasPage = {
  snapshot: string;
  final_url?: string;
  /** HTTP status of the document, when the capture knows it. */
  status?: number;
  /** What the capture saw beside the page: its parts, the page on a phone, what opens behind its controls. */
  look?: Partial<CloserLook>;
};
/** `closer`: also look at the structure. Not asked for a page that others are only compared with. */
export type AtlasCapture = (pair: AtlasPair, opts: { closer: boolean }) => Promise<AtlasPage>;

export type AtlasHealth = 'ok' | 'error-page' | 'login-redirect' | 'unreachable';
export type AtlasControl = { role: string; name: string; count: number };

export type AtlasState = AtlasPair & {
  health: AtlasHealth;
  /** Why the health is not `ok`. */
  problem: string | null;
  /** Where the browser ended, when that is another route of the application. */
  redirected_to: string | null;
  /** An earlier route that shows this actor exactly the same page. */
  alias_of: string | null;
  /** Null for a page that is not the one of the route. */
  observed: { text: string; untrusted: true; truncated: boolean } | null;
  /** The named elements of the whole page, also of the part that `observed` cuts off. */
  controls: AtlasControl[];
  /** Elements for which role and name alone find more than one. */
  non_unique_controls: AtlasControl[];
  /**
   * Hash of the normalized page. Equal hashes are the same page. Only the page as it
   * opened counts: nothing of its structure below goes into the hash.
   */
  page_sha256: string | null;
} & AtlasStructure;

/** A page that is no route of the packet work but tells another page apart: the sign-in, the start page, an address that does not exist. */
type AtlasReference = AtlasPair & { purpose: 'sign-in' | 'root' | 'unknown'; page_sha256: string };

export type Stage5Atlas = {
  /** 1 had no structure of a page, and 2 nothing of what a plain button opens. Such a file is not read again, so the pages are captured anew. */
  version: 3;
  /** Null when the build is not known. Such an atlas is never used a second time. */
  app_build_sha256: string | null;
  profile_sha256: string;
  states: AtlasState[];
  references: AtlasReference[];
};

// ---------------------------------------------------------------- reading a page

/** What a user operates. A repeated cell or list entry is normal and matters less than a repeated button. */
const OPERABLE_ROLES: ReadonlySet<string> = new Set([
  'button', 'checkbox', 'combobox', 'link', 'listbox', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'radio',
  'searchbox', 'slider', 'spinbutton', 'switch', 'tab', 'textbox', 'treeitem',
]);

function countedControls(snapshot: string): AtlasControl[] {
  const counted = new Map<string, AtlasControl>();
  for (const { role, name } of namedNodes(snapshot)) {
    const key = `${role}\0${name}`;
    const known = counted.get(key);
    if (known) known.count += 1;
    else counted.set(key, { role, name, count: 1 });
  }
  const rank = (control: AtlasControl): number => (OPERABLE_ROLES.has(control.role) ? 0 : 1);
  return [...counted.values()].sort((a, b) => rank(a) - rank(b) || byText(a.role, b.role) || byText(a.name, b.name));
}

const trimmedRoute = (route: string): string => route.replace(/\?[^#]*/g, '').replace(/\/+$/, '').toLowerCase();
const sameRoute = (a: string, b: string): boolean => trimmedRoute(a) === trimmedRoute(b);

/** Path and hash of an address below the base path of the application; null when it lies outside, on another host too, or is no address. */
function routeOfUrl(finalUrl: string | undefined, baseUrl: string | undefined): string | null {
  if (!finalUrl) return null;
  try {
    const base = new URL(baseUrl ?? finalUrl);
    const url = new URL(finalUrl, base);
    if (baseUrl !== undefined && url.origin !== base.origin) return null;
    const basePath = baseUrl === undefined ? '' : base.pathname.replace(/\/+$/, '');
    if (basePath !== '' && url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`)) return null;
    // `#name` is a place on a page; only `#/name` is a route.
    return `${url.pathname.slice(basePath.length) || '/'}${/^#!?\//.test(url.hash) ? url.hash.split('?')[0] : ''}`;
  } catch {
    return null;
  }
}

/**
 * The page without what differs between two looks at the same page: element
 * references, the focus, and the address, which an error page likes to repeat.
 * An address in a link stays, or two pages with equal links would differ.
 */
function normalizedPage(snapshot: string, route: string): string {
  const echoes = [route, route.slice(route.indexOf('#') + 1)].filter((text) => text.length > 1)
    .map((text) => new RegExp(`(?<![\\w/#.-])${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w/-])`, 'g'));
  return snapshot.split('\n').map((line) => {
    const plain = line.replace(/ ?\[(?:(?:ref|cursor)=[^\]]*|active)\]/g, '').trimEnd();
    return /^\s*-\s+\/url:/.test(plain) ? plain : echoes.reduce((text, echo) => text.replace(echo, '<route>'), plain);
  }).filter((line) => line.trim() !== '').join('\n');
}

// ---------------------------------------------------------------- one state

type Judge = { baseUrl?: string; loginPath?: string; secrets: readonly string[]; allowsTestId: (testid: string) => boolean };

function unreachable(pair: AtlasPair, reason: string, secrets: readonly string[]): AtlasState {
  return {
    ...pair, health: 'unreachable', problem: safeLine(reason, 300, secrets) || 'the page could not be opened',
    redirected_to: null, alias_of: null, observed: null, controls: [], non_unique_controls: [], page_sha256: null, ...noStructure(),
  };
}

/** What one capture proves without looking at any other page. */
function stateOf(pair: AtlasPair, page: AtlasPage, judge: Judge): AtlasState {
  if (typeof page?.snapshot !== 'string') return unreachable(pair, 'the capture returned no page', judge.secrets);
  // Credentials go before anything is cut or compared.
  const clean = scrubbed(page.snapshot, judge.secrets);
  const ended = routeOfUrl(page.final_url, judge.baseUrl);
  const redirected = ended !== null && !sameRoute(ended, pair.route) ? safeLine(ended, MAX_ROUTE_CHARS, judge.secrets) : null;
  const printed = printedErrorStatus(clean);
  const fault = ((): { health: AtlasHealth; problem: string } | null => {
    if (pair.actor !== null && judge.loginPath !== undefined && redirected !== null && sameRoute(redirected, judge.loginPath)) {
      return { health: 'login-redirect', problem: `the application sent the signed-in actor ${pair.actor} to the sign-in at ${judge.loginPath}` };
    }
    if (page.status !== undefined && !(page.status < 400)) return { health: 'error-page', problem: `the server answered with status ${page.status}` };
    if (clean.trim() === '') return { health: 'error-page', problem: 'the page is empty' };
    return printed === null ? null : { health: 'error-page', problem: `the page says status ${printed}` };
  })();
  const controls = countedControls(clean);
  const cut = cutAtLine(clean, MAX_ATLAS_STATE_BYTES);
  return {
    ...pair,
    health: fault?.health ?? 'ok',
    problem: fault?.problem ?? null,
    redirected_to: redirected,
    alias_of: null,
    observed: fault ? null : { text: cut.text, untrusted: true, truncated: cut.truncated || page.snapshot.length >= SNAPSHOT_LIMIT_CHARS },
    controls: fault ? [] : controls.slice(0, MAX_CONTROLS),
    non_unique_controls: fault ? [] : controls.filter((control) => control.count > 1).slice(0, MAX_NON_UNIQUE),
    page_sha256: clean.trim() === '' ? null : sha256(normalizedPage(clean, pair.route)),
    ...(fault ? noStructure() : structureOf(clean, page.look, judge, SNAPSHOT_LIMIT_CHARS)),
  };
}

// ---------------------------------------------------------------- comparing pages

/** `/` for `/orders`, `/app#/` for `/app#/orders`: where the routes of one router start. */
const routerRoot = (route: string): string => (route.includes('#') ? `${route.slice(0, route.indexOf('#'))}#/` : '/');
const unknownRoute = (root: string): string => `${root}stage5-atlas-no-such-page`;

/**
 * What only shows when pages are compared. Works on every state again, so it
 * does not matter which of them came from the cache.
 *
 * - The sign-in form on a protected address, without a redirect.
 * - The page of an address that does not exist, in whatever language it says so.
 *   An application that shows its start page there has no such page.
 * - Two routes with one page for the same actor, for example because the role may
 *   not see the second and falls through to the first.
 */
function compared(states: readonly AtlasState[], references: readonly AtlasReference[], judge: Judge): AtlasState[] {
  const reference = (purpose: AtlasReference['purpose'], actor: string | null, route?: string): string | undefined =>
    references.find((entry) => entry.purpose === purpose && entry.actor === actor && (route === undefined || entry.route === route))?.page_sha256;
  const faulty = (state: AtlasState, health: AtlasHealth, problem: string): AtlasState =>
    ({ ...state, health, problem, alias_of: null, observed: null, controls: [], non_unique_controls: [], ...noStructure() });
  const judged = states.map((state): AtlasState => {
    if (state.health !== 'ok' || state.page_sha256 === null) return { ...state, alias_of: null };
    if (state.actor !== null && !(judge.loginPath !== undefined && sameRoute(state.route, judge.loginPath)) && state.page_sha256 === reference('sign-in', null)) {
      return faulty(state, 'login-redirect', `the signed-in actor ${state.actor} sees the sign-in page here`);
    }
    const root = routerRoot(state.route);
    const missing = reference('unknown', state.actor, unknownRoute(root));
    if (state.page_sha256 === missing && !sameRoute(state.route, root) && reference('root', state.actor, root) !== missing) {
      return faulty(state, 'error-page', 'the route shows the same page as an address that does not exist');
    }
    return { ...state, alias_of: null };
  });
  const firstOf = new Map<string, AtlasState>();
  // A route that shows its own address is the page; one that sent the browser away is the alias.
  for (const ownAddress of [true, false]) {
    for (const state of judged) {
      const key = `${state.actor ?? ''}\0${state.page_sha256}`;
      if (state.health === 'ok' && (state.redirected_to === null) === ownAddress && !firstOf.has(key)) firstOf.set(key, state);
    }
  }
  return judged.map((state) => {
    const first = state.health === 'ok' ? firstOf.get(`${state.actor ?? ''}\0${state.page_sha256}`) : undefined;
    return first === undefined || first.route === state.route ? state : { ...state, alias_of: first.route };
  });
}

// ---------------------------------------------------------------- the file

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const textOrNull = (value: unknown): boolean => value === null || typeof value === 'string';
const hashOrNull = (value: unknown): boolean => value === null || (typeof value === 'string' && SHA256_RE.test(value));
const isControls = (value: unknown): boolean =>
  Array.isArray(value) && value.every((entry) => isPlainObject(entry) && typeof entry.role === 'string' && typeof entry.name === 'string' && isCount(entry.count));

function isState(value: unknown): value is AtlasState {
  return isPlainObject(value) && textOrNull(value.actor) && typeof value.route === 'string'
    && ['ok', 'error-page', 'login-redirect', 'unreachable'].includes(value.health as string)
    && textOrNull(value.problem) && textOrNull(value.redirected_to) && textOrNull(value.alias_of) && hashOrNull(value.page_sha256)
    && isControls(value.controls) && isControls(value.non_unique_controls)
    && (value.observed === null || (isPlainObject(value.observed) && value.observed.untrusted === true && typeof value.observed.text === 'string'
      && byteLength(value.observed.text) <= MAX_ATLAS_STATE_BYTES && typeof value.observed.truncated === 'boolean'))
    && isStructure(value)
    // A page that is not the one of its route may not be shown.
    && (value.health === 'ok') === (value.observed !== null);
}

const isReference = (value: unknown): value is AtlasReference =>
  isPlainObject(value) && textOrNull(value.actor) && typeof value.route === 'string' && ['sign-in', 'root', 'unknown'].includes(value.purpose as string)
  && typeof value.page_sha256 === 'string' && SHA256_RE.test(value.page_sha256);

/**
 * The saved atlas of exactly this build and profile, or null. A link in the path
 * throws. A damaged file or one of another build counts as none, because the
 * pages can be looked at again.
 */
export function loadAtlas(controlDir: string, key: { appBuildSha256: string | null; profileSha256: string }): Stage5Atlas | null {
  const bytes = readOptionalRegularFileBytes(controlDir, ATLAS_FILE, { maxBytes: MAX_ATLAS_FILE_BYTES });
  if (bytes === null || key.appBuildSha256 === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    return null;
  }
  if (!isPlainObject(value) || value.version !== 3 || value.app_build_sha256 !== key.appBuildSha256 || value.profile_sha256 !== key.profileSha256) return null;
  if (!Array.isArray(value.states) || !value.states.every(isState) || !Array.isArray(value.references) || !value.references.every(isReference)) return null;
  return value as Stage5Atlas;
}

// ---------------------------------------------------------------- building it

const pairKey = (pair: AtlasPair): string => JSON.stringify([pair.actor, pair.route]);

/** Every declared route as every actor that can sign in, and the sign-in itself as a visitor. Without actors, every route as a visitor. */
export function declaredPairs(profile: TargetProfile, actors: readonly string[] = signInActors(profile), routes: readonly string[] = profile.target.routes ?? []): AtlasPair[] {
  const login = profile.auth?.login_path;
  const signedIn = actors.flatMap((actor) => routes.filter((route) => login === undefined || !sameRoute(route, login)).map((route) => ({ actor, route })));
  const visitor = signedIn.length === 0 ? [...routes] : routes.filter((route) => login !== undefined && sameRoute(route, login));
  return [...signedIn, ...visitor.map((route) => ({ actor: null, route }))];
}

/** Only the pages that some packet needs, so a large application is not walked for a small area. */
export function pairsForPackets(packets: ReadonlyArray<Pick<Packet, 'kind' | 'primary_actor' | 'actors' | 'routes'>>, profile: TargetProfile): AtlasPair[] {
  const pairs = packets.filter((packet) => packet.kind === 'web').flatMap((packet) => {
    const routes = packet.routes.length > 0 ? packet.routes : profile.target.routes ?? [];
    return [...(seesAsVisitor(packet) ? declaredPairs(profile, [], routes) : []), ...declaredPairs(profile, packet.actors, routes)];
  });
  return [...new Map(pairs.map((pair) => [pairKey(pair), pair])).values()];
}

export type BuildAtlasOptions = {
  profile: TargetProfile;
  profileSha256: string;
  appBuildSha256: string | null;
  controlDir: string;
  capture: AtlasCapture;
  /** Where the application of this run answers, when that is not the address in the profile. */
  webUrl?: string;
  /** Default: `declaredPairs(profile)`. */
  pairs?: readonly AtlasPair[];
  /** Values that may appear in no text: the credentials of the actors. */
  secrets?: readonly string[];
};

/**
 * The atlas with at least the asked pages. What the cache of this build and
 * profile already has is not opened again, except a page that could not be
 * opened, because that may have been the network. That goes for the pages the
 * others are compared with too: without them an error page passes for a page.
 */
export async function buildAtlas(options: BuildAtlasOptions): Promise<Stage5Atlas> {
  const { profile, capture, controlDir } = options;
  const policy = locatorPolicy(profile);
  const judge: Judge = { baseUrl: options.webUrl ?? profile.surfaces.web.base_url, loginPath: profile.auth?.login_path, secrets: options.secrets ?? [], allowsTestId: (testid) => policyAllowsTestId(policy, testid) };
  const pairs = options.pairs ?? declaredPairs(profile);
  const cached = loadAtlas(controlDir, options);
  const states = new Map((cached?.states ?? []).filter((state) => state.health !== 'unreachable').map((state) => [pairKey(state), state]));
  const missing = [...new Map(pairs.map((pair) => [pairKey(pair), pair])).values()].filter((pair) => !states.has(pairKey(pair)));
  const references = new Map((cached?.references ?? []).map((entry) => [`${entry.purpose}${pairKey(entry)}`, entry]));
  /** The pages that every page found so far is compared with, as far as they are not known. */
  const missingReferences = (): Array<Omit<AtlasReference, 'page_sha256'>> => {
    const shown = [...states.values()].filter((state) => state.health === 'ok');
    const signIn = judge.loginPath !== undefined && shown.some((state) => state.actor !== null) ? [{ purpose: 'sign-in' as const, actor: null, route: judge.loginPath }] : [];
    const compareWith = shown.flatMap(({ actor, route }) => [{ purpose: 'root' as const, actor, route: routerRoot(route) }, { purpose: 'unknown' as const, actor, route: unknownRoute(routerRoot(route)) }]);
    return [...signIn, ...compareWith].filter((entry) => !references.has(`${entry.purpose}${pairKey(entry)}`));
  };
  if (cached && missing.length === 0 && missingReferences().length === 0) return cached;

  const open = async (pair: AtlasPair, closer: boolean): Promise<AtlasState> => {
    try {
      return stateOf(pair, await capture({ ...pair }, { closer }), judge);
    } catch (error) {
      return unreachable(pair, error instanceof Error ? error.message : String(error), judge.secrets);
    }
  };
  for (const pair of missing) states.set(pairKey(pair), await open(pair, true));

  // One look per page, however many routes are compared with it.
  for (const [key, { purpose, actor, route }] of new Map(missingReferences().map((entry) => [`${entry.purpose}${pairKey(entry)}`, entry]))) {
    const hash = (states.get(pairKey({ actor, route })) ?? await open({ actor, route }, false)).page_sha256;
    if (hash !== null) references.set(key, { purpose, actor, route, page_sha256: hash });
  }

  // The order of the profile, whatever was asked first.
  const order = (list: readonly string[], value: string | null): number => (value === null || !list.includes(value) ? list.length : list.indexOf(value));
  const actors = Object.keys(profile.actors ?? {});
  const routes = profile.target.routes ?? [];
  const sorted = <T extends AtlasPair>(list: Iterable<T>): T[] => [...list].sort((a, b) => order(actors, a.actor) - order(actors, b.actor) || byText(a.actor ?? '', b.actor ?? '')
    || order(routes, a.route) - order(routes, b.route) || byText(a.route, b.route));
  const known = sorted(references.values());
  const atlas: Stage5Atlas = {
    version: 3,
    app_build_sha256: options.appBuildSha256,
    profile_sha256: options.profileSha256,
    states: compared(sorted(states.values()), known, judge),
    references: known,
  };
  writeRegularFileAtomic(controlDir, ATLAS_FILE, `${JSON.stringify(atlas, null, 2)}\n`);
  return atlas;
}

// ---------------------------------------------------------------- designed against observed

export type AtlasComparison = {
  state: AtlasState;
  /** What the cases of the packet name on this page, as they name it. */
  designed: Array<{ role: string; name: string }>;
  /** A designed control that this page shows under another name. */
  drift: Array<{ role: string; designed: string; observed: string; case_ids: string[] }>;
  /** Designed controls the page does not show when it opens. They may come later, for example in a dialog. */
  not_seen: Array<{ role: string; name: string }>;
};

/** Letters and digits of a name in one case, without accents, for a comparison in any script. */
const comparable = (name: string): string =>
  name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replaceAll('ı', 'i').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const exact = (name: string): string => name.replace(/\s+/g, ' ').trim();

/** The elements a designed name can mean: those that differ from it only in form, or else those with more or fewer words around it. */
function alikeControls(controls: readonly AtlasControl[], name: string): AtlasControl[] {
  const wanted = comparable(name);
  if (wanted === '') return [];
  const sameWords = controls.filter((control) => comparable(control.name) === wanted);
  if (sameWords.length > 0) return sameWords;
  return controls.filter((control) => {
    const seen = comparable(control.name);
    return seen !== '' && (` ${seen} `.includes(` ${wanted} `) || ` ${wanted} `.includes(` ${seen} `));
  });
}

type PacketView = Pick<Packet, 'kind' | 'primary_actor' | 'actors' | 'routes' | 'cases'>;

/**
 * The pages of a packet, the main one first, each with what the cases design
 * there. A name counts as drift only when exactly one element of the same role
 * resembles it and no other designed control has that name; anything less clear
 * is `not_seen` and proves nothing.
 */
export function compareWithDesign(atlas: Stage5Atlas, packet: PacketView): AtlasComparison[] {
  if (packet.kind !== 'web') return [];
  const viewers: Array<string | null> = seesAsVisitor(packet) ? [null, ...packet.actors] : [...packet.actors.slice(0, 1), null, ...packet.actors.slice(1)];
  const wanted = (state: AtlasState): boolean => viewers.includes(state.actor) && (packet.routes.length === 0 || packet.routes.includes(state.route));
  const rank = (state: AtlasState): number => viewers.indexOf(state.actor) * 10_000 + Math.max(0, packet.routes.indexOf(state.route));
  const states = atlas.states.filter(wanted).sort((a, b) => rank(a) - rank(b));

  const routes = [...new Set(atlas.states.map((state) => state.route))];
  const designed = packet.cases.flatMap((testCase: TestCase) => designedControls(testCase, routes)).map((control) => ({ ...control, name: exact(control.name) }));
  const names = new Map<string, Set<string>>();
  for (const { role, name } of designed) names.set(role, (names.get(role) ?? new Set()).add(name));
  const on = (control: (typeof designed)[number], state: AtlasState): boolean => control.routes.length === 0 || control.routes.includes(state.route);
  const shows = (state: AtlasState, role: string, name: string): boolean => state.controls.some((control) => control.role === role && control.name === name);

  return states.map((state) => {
    const here = designed.filter((control) => on(control, state));
    const result: AtlasComparison = { state, designed: [], drift: [], not_seen: [] };
    for (const [key, group] of Map.groupBy(here, ({ role, name }) => JSON.stringify([role, name]))) {
      const [role, name] = JSON.parse(key) as [string, string];
      result.designed.push({ role, name });
      if (state.health !== 'ok' || shows(state, role, name)) continue;
      // Seen on another page the control may be on: then this page is simply not its place.
      const elsewhere = states.some((other) => other !== state && other.health === 'ok' && group.some((control) => on(control, other)) && shows(other, role, name));
      const alike = elsewhere || state.alias_of !== null ? [] : alikeControls(state.controls.filter((control) => control.role === role && !names.get(role)!.has(control.name)), name);
      if (alike.length === 1) result.drift.push({ role, designed: name, observed: alike[0].name, case_ids: [...new Set(group.map((control) => control.case_id))].sort(byText) });
      else if (!elsewhere) result.not_seen.push({ role, name });
    }
    return result;
  });
}

/** The drift of all packets for the manifest of the area. Triage reads it; no case changes. */
export function driftFindings(atlas: Stage5Atlas, packets: readonly PacketView[]): AutomationDriftFinding[] {
  const found = new Map<string, AutomationDriftFinding>();
  for (const packet of packets) {
    for (const { state, drift } of compareWithDesign(atlas, packet)) {
      for (const { role, designed, observed, case_ids } of drift) {
        const entry = { actor: state.actor ?? 'guest', route: state.route, role, designed, observed };
        const key = JSON.stringify(Object.values(entry));
        found.set(key, { ...entry, case_ids: [...new Set([...(found.get(key)?.case_ids ?? []), ...case_ids])].sort(byText) });
      }
    }
  }
  return [...found].sort(([a], [b]) => byText(a, b)).map(([, finding]) => finding);
}

// ---------------------------------------------------------------- the part for one packet

/** Pages for a case that names none: the few that fit it best, or a first look at the application. */
const MAX_GUESSED_PAGES = 3;
/** A page with less room than this shows little more than its own frame, so the least important ones go first. */
const MIN_PAGE_ROOM = 1_500;

/**
 * The pages that the cases of a packet are about, the most important first.
 *
 * A case that names a route gets that route as every actor it is about, always. A
 * case that names none gets the pages that show a control it designs or whose
 * address speaks of its words, and without either a first look at the
 * application. So one packet does not carry every screen of every actor, which
 * makes a first turn slow and leaves a small window without room.
 */
function relevantPages(packet: PacketView & Partial<Pick<Packet, 'page_focus'>>, all: readonly AtlasComparison[], maxBytes: number): { pages: AtlasComparison[]; cut: number } {
  // Tier 0 is what a case is about, 1 what it may be about, 2 a first look at the application.
  const found = new Map<AtlasComparison, { tier: number; fit: number; cases: number }>();
  const add = (page: AtlasComparison, tier: number, fit: number): void => {
    const before = found.get(page);
    found.set(page, { tier: Math.min(before?.tier ?? tier, tier), fit: Math.max(before?.fit ?? 0, fit), cases: (before?.cases ?? 0) + 1 });
  };
  const routes = [...new Set(all.map(({ state }) => state.route))];
  let guessed = false;
  for (const testCase of packet.cases) {
    const focus: PageFocus = packet.page_focus?.[testCase.id] ?? { actors: [...packet.actors], others: [], routes: webScreens(testCase, routes) };
    const seenBy = ({ state }: AtlasComparison): number | null => (state.actor === null || focus.actors.includes(state.actor) ? 0 : focus.others.includes(state.actor) ? 1 : null);
    const named = all.filter(({ state }) => focus.routes.includes(state.route));
    // The page of its actor can be an error, a redirect or missing, for example because that actor cannot sign in. Then the best whole
    // view of the route stands in for it and goes first: it is the only one that shows what is there.
    const [best] = named.filter(({ state }) => state.health === 'ok' && state.alias_of === null).sort((a, b) => (seenBy(a) ?? 2) - (seenBy(b) ?? 2));
    const visible = best === undefined ? named.some((page) => seenBy(page) !== null) : seenBy(best) !== null;
    for (const page of named) {
      const by = seenBy(page);
      const isStandIn = page === best && by !== 0;
      if (!visible || by !== null) add(page, isStandIn ? 0 : by ?? 1, isStandIn ? 1 : 0);
    }
    if (focus.routes.length > 0) continue;
    guessed = true;
    const words = new Set(textsOf(testCase).flatMap(stemsOf));
    const controls = designedControls(testCase, routes);
    const fits = all.flatMap((page) => {
      const by = seenBy(page);
      if (by === null) return [];
      const shown = controls.filter(({ role, name }) => page.state.controls.some((control) => control.role === role && comparable(control.name) === comparable(name))).length;
      return [{ page, by, fit: shown * 3 + new Set(stemsOf(page.state.route).filter((stem) => words.has(stem))).size }];
    });
    const fitting = fits.filter(({ fit }) => fit > 0).sort((a, b) => b.fit - a.fit || a.by - b.by).slice(0, MAX_GUESSED_PAGES);
    if (fitting.length > 0) for (const { page, by, fit } of fitting) add(page, by, fit);
    else for (const { page, by } of fits.sort((a, b) => a.by - b.by).slice(0, MAX_GUESSED_PAGES)) add(page, 2 + by, 0);
  }
  const ranked = [...found].sort(([a, x], [b, y]) => x.tier - y.tier || y.fit - x.fit || y.cases - x.cases || all.indexOf(a) - all.indexOf(b));
  const room = Math.max(1, Math.floor(maxBytes / MIN_PAGE_ROOM));
  const pages = ranked.filter(([, { tier }], i) => i < room || (tier === 0 && !guessed)).map(([page]) => page);
  return { pages, cut: guessed ? all.length - pages.length : ranked.length - pages.length };
}

export type AtlasSlice = {
  /** One JSON object per line and page. As JSON, no text of a page can end its own string. */
  text: string;
  sha256: string;
  /** Pages that had no room at all. For a case that names no route also those that seemed to be about something else. */
  omitted_states: number;
  /** Parts of the structure of a shown page for which there was no room, as `<actor> <route>: <part>`. */
  omitted_sections: string[];
};

const MAX_LISTED = 25;
/** What the structure of a page may take of the room that its facts leave. The rest is for the page itself. */
const STRUCTURE_SHARE = 0.4;

/**
 * What the atlas says about the pages that the cases of one packet are about, in at
 * most `maxBytes` UTF-8 bytes. Names, drift and warnings go before page text, and the main page
 * gets twice the room of another.
 */
export function atlasSliceForPacket(
  atlas: Stage5Atlas,
  packet: PacketView & Pick<Packet, 'budget'> & Partial<Pick<Packet, 'page_focus'>>,
  maxBytes: number = packet.budget.atlas_tokens * BYTES_PER_TOKEN,
): AtlasSlice {
  const all = compareWithDesign(atlas, packet);
  const { pages: comparisons, cut } = relevantPages(packet, all, maxBytes);
  const shownRoutes = new Set(all.map(({ state }) => state.route));
  const lines: string[] = [];
  const notCaptured = packet.kind === 'web' ? packet.routes.filter((route) => !shownRoutes.has(route)) : [];
  const note = (omitted: number, sections: string[] | number): string =>
    JSON.stringify({ omitted_pages: omitted || undefined, omitted_sections: (Array.isArray(sections) ? sections.length : sections) > 0 ? sections : undefined });
  // Room for the note with the number of parts; their names stand there only when something is left for them.
  const noteRoom = byteLength(note(all.length, all.length * SECTION_NAMES.length));
  let left = maxBytes - noteRoom - 1;
  let omitted = cut;
  const omittedSections: string[] = [];
  const viewport = mentionsViewport(packet.cases);
  const put = (line: string): boolean => {
    const size = byteLength(line) + 1;
    if (size > left) return false;
    lines.push(line);
    left -= size;
    return true;
  };
  if (notCaptured.length > 0) put(JSON.stringify({ not_captured: notCaptured.slice(0, MAX_LISTED) }));

  comparisons.forEach((comparison, index) => {
    const { state, designed, drift, not_seen } = comparison;
    const sameAsShown = state.alias_of !== null && comparisons.slice(0, index).some((other) => other.state.actor === state.actor && other.state.route === state.alias_of);
    const filled = (value: unknown[]): unknown[] | undefined => (value.length > 0 ? value.slice(0, MAX_LISTED) : undefined);
    const facts = {
      actor: state.actor ?? 'guest',
      route: state.route,
      health: state.health,
      problem: state.problem ?? undefined,
      redirected_to: state.redirected_to ?? undefined,
      alias_of: state.alias_of ?? undefined,
      designed: filled(designed),
      drift: filled(drift.map(({ role, designed: name, observed }) => ({ role, designed: name, observed }))),
      not_seen_when_opened: filled(not_seen),
      non_unique_controls: filled(state.non_unique_controls),
    };
    const pages = comparisons.length - index;
    const room = Math.floor(index === 0 ? (left * 2) / (pages + 1) : left / pages);
    if (state.observed === null || sameAsShown) {
      if (!put(JSON.stringify(facts))) omitted += 1;
      return;
    }
    // Which names collide and what opens where comes before the text of the page, but never takes the place of a fact above.
    const { shown, omitted: unfit } = fittedSections(state, { designed, viewport }, Math.floor((room - 1 - byteLength(JSON.stringify(facts))) * STRUCTURE_SHARE));
    const { text, truncated } = state.observed;
    const line = (part: string, isCut: boolean): string => JSON.stringify({ ...facts, ...shown, observed: { untrusted: true, truncated: isCut, text: part } });
    const full = fitText(text, room - 1, (part, cut) => line(part, cut || truncated));
    // Without room for any page text, the warnings alone may still fit.
    if (put(full ?? JSON.stringify({ ...facts, designed: undefined, not_seen_when_opened: undefined }))) {
      const missing: SectionName[] = full === null ? [...(Object.keys(shown) as SectionName[]), ...unfit] : unfit;
      omittedSections.push(...missing.map((name) => `${state.actor ?? 'guest'} ${state.route}: ${name}`));
    } else omitted += 1;
  });
  const listed = note(omitted, omittedSections);
  const last = byteLength(listed) <= left + noteRoom ? listed : note(omitted, omittedSections.length);
  const text = [...lines, ...(omitted > 0 || omittedSections.length > 0 ? [last] : [])].join('\n');
  return { text, sha256: sha256(text), omitted_states: omitted, omitted_sections: omittedSections };
}
