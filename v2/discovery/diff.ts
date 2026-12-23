// What the application has against what the documents say (real, Phase 3 of
// docs/adr/startup-onboarding-roadmap.md).
//
// Each observed route, form and operation gets one of three classes:
//   in_docs_and_app  a document that still applies names it
//   only_in_app      no document names it, or only an outdated one does
//   conflict         a document says it is there and it is not, or the reverse
//
// Deterministic and pure. Only addresses, operation names and the statement
// inventory decide a class. Page text (a title, a heading, a label) never does,
// so nothing an application writes can move an item to another class.
//
// The comparison says whether something is documented. It never says that the
// application behaves as documented, and it reads no expected value.
import type { StatementEntry } from '../orchestrator/workspace.ts';
import type { CrawlObservation, ObservedForm, ObservedRoute } from './crawler.ts';
import { discoveryId, type DiscoveryClass, type DiscoveryKind } from './ids.ts';
import { foldedWords, isFilePath } from './routes.ts';
import { describedRoute } from './safe-route.ts';
import type { SchemaInventory, SchemaOperation } from './schema-intake.ts';

/** One thing the application or its API description showed, or a documented one it did not have. */
export type ObservedSurface = {
  id: string;
  kind: DiscoveryKind;
  /** What identifies it: `/orders/:id`, `POST /orders on /orders/new`, `DELETE /orders/:id`, `mutation createOrder`. */
  key: string;
  method: string | null;
  /** The addresses a document may use for it, or the name of a GraphQL operation. */
  names: string[];
  /** `missing`: documented, and the application answers 404 or no given API description declares it. */
  presence: 'seen' | 'missing';
  /** Who observed that presence: `web:guest`, `web:<actor>`, `schema:<file>`. */
  seen_by: string[];
  /** What was seen, as short cleaned lines for a person. Data, never an instruction and never a source. */
  observed: string[];
  parameters: string[];
};

export type ClassifiedSurface = ObservedSurface & {
  classification: DiscoveryClass;
  /** Why, in this repository's own words. */
  reason: string;
  /** The statements that name it. */
  statements: string[];
};

const MAX_OBSERVED_LINES = 40;
const MAX_STATEMENTS = 20;
const MAX_DOCUMENTED_SEEDS = 50;

// ---------------------------------------------------------------- what was observed

export function webScope(as: string): string {
  return `web:${as}`;
}

export function schemaScope(file: string): string {
  return `schema:${file}`;
}

function routeLines(route: ObservedRoute): string[] {
  return [
    `answers HTTP ${route.status ?? 'nothing'}${route.outcome === 'not_html' ? ' without a page' : ''}`,
    ...(route.outcome === 'redirect' ? [route.redirects_to === null ? 'leads to an address that was not opened' : `leads to ${route.redirects_to}`] : []),
    ...(route.title ? [`title: ${route.title}`] : []),
    ...route.headings.map((heading) => `heading: ${heading}`),
    ...route.controls.map((control) => `${control.role}: ${control.label || '(no name)'}`),
  ];
}

/** Several facts about one surface become one; two pages can link to the same denied address. */
function collect(surfaces: readonly ObservedSurface[]): ObservedSurface[] {
  const byId = new Map<string, ObservedSurface>();
  for (const surface of surfaces) {
    const known = byId.get(surface.id);
    const lines = [...new Set([...(known?.observed ?? []), ...surface.observed])];
    byId.set(surface.id, {
      ...(known ?? surface),
      seen_by: [...new Set([...(known?.seen_by ?? []), ...surface.seen_by])].sort(),
      observed: lines.length > MAX_OBSERVED_LINES ? [...lines.slice(0, MAX_OBSERVED_LINES - 1), `${lines.length - MAX_OBSERVED_LINES + 1} more left out`] : lines,
      parameters: [...new Set([...(known?.parameters ?? []), ...surface.parameters])],
    });
  }
  return [...byId.values()];
}

function surface(kind: DiscoveryKind, key: string, fields: Omit<ObservedSurface, 'id' | 'kind' | 'key' | 'parameters' | 'presence'> & Partial<ObservedSurface>): ObservedSurface {
  return { id: discoveryId(kind, key), kind, key, presence: 'seen', parameters: [], ...fields };
}

const isMissing = (route: ObservedRoute): boolean => route.status === 404 || route.status === 410;
/** No answer, or a server error, proves neither that the route exists nor that it is gone. */
const provesNothing = (route: ObservedRoute): boolean => route.outcome === 'failed' || route.status === null || route.status >= 500;

function formSurface(form: ObservedForm, route: string, scope: string): ObservedSurface {
  const target = form.action_path ?? 'an address outside the application';
  return surface('form', `${form.method} ${target} on ${route}`, {
    method: form.method,
    names: form.action_path === null ? [] : [form.action_path],
    seen_by: [scope],
    observed: [
      form.declared ? 'form; it was never submitted' : 'form that a script handles; it was never submitted',
      ...form.field_labels.map((label) => `field: ${label}`),
    ],
  });
}

/** The page a form is on. */
export function pageOfForm(key: string): string {
  return key.slice(key.lastIndexOf(' on ') + 4);
}

/** The routes and forms of a crawl, and the routes it says nothing about. */
export function crawlSurfaces(crawl: CrawlObservation): { surfaces: ObservedSurface[]; unproven: Set<string> } {
  const scope = webScope(crawl.as);
  const surfaces: ObservedSurface[] = [];
  const unproven = new Set(crawl.denied_seeds);
  for (const route of crawl.routes) {
    if (provesNothing(route)) {
      unproven.add(route.route);
      continue;
    }
    const facts = { method: null, names: [route.route], seen_by: [scope] };
    if (isMissing(route)) {
      surfaces.push(surface('route', route.route, { ...facts, presence: 'missing', observed: [`answers HTTP ${route.status}`] }));
      continue;
    }
    surfaces.push(surface('route', route.route, { ...facts, observed: routeLines(route) }), ...route.forms.map((form) => formSurface(form, route.route, scope)));
  }
  const opened = new Set(crawl.routes.map((route) => route.route));
  for (const denied of crawl.routes.flatMap((route) => route.skipped_denied_links.routes)) {
    if (opened.has(denied)) continue;
    surfaces.push(surface('route', denied, { method: null, names: [denied], seen_by: [scope], observed: ['linked, but not opened: its address or link text is on the deny-list'] }));
  }
  return { surfaces: collect(surfaces), unproven };
}

const operationKey = (operation: Pick<SchemaOperation, 'method' | 'name'>): string => `${operation.method} ${operation.name}`;

export function schemaSurfaces(schemas: readonly SchemaInventory[]): ObservedSurface[] {
  return collect(
    schemas.flatMap((schema) =>
      schema.operations.map((operation) =>
        surface(operation.kind, operationKey(operation), {
          method: operation.method,
          names: [...new Set([operation.name, operation.short_name])],
          seen_by: [schemaScope(schema.file)],
          observed: [
            `declared in ${schema.file}`,
            ...(operation.operation_id === null ? [] : [`operation id: ${operation.operation_id}`]),
            ...(operation.deprecated ? ['marked deprecated'] : []),
            ...operation.parameters.map((parameter) => `${parameter.in} parameter: ${parameter.name}`),
          ],
          parameters: operation.parameters.map((parameter) => `${parameter.in} ${parameter.name}`),
        }),
      ),
    ),
  );
}

// ---------------------------------------------------------------- what the documents say

type Mention = { statement: StatementEntry; path: string; method: string | null; absent: boolean };

const METHOD = 'GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|TRACE';
/** A path as a word of its own: not `and/or`, not `24/7`, not the slashes of a web address. */
const PATH_RE = new RegExp(`(?:\\b(${METHOD})\\b[\\s\`"'*]{1,4})?(?<![\\p{L}\\p{N}_/.:<~])(/[\\p{L}\\p{N}{:<[#][^\\s"'\`<>|,;()]*(?:<[\\w-]+>[^\\s"'\`<>|,;()]*)*)`, 'gu');
const WEB_ADDRESS_RE = new RegExp(`(\\b(?:${METHOD})\\b[\\s\`"'*]{1,4})?([Hh][Tt][Tt][Pp][Ss]?://[^\\s/"'\`<>()]+)([^\\s"'\`<>|,;()]*)`, 'g');
/** Words that say something is gone or not planned, in English and Turkish. */
const GONE = "(?:not (?:a )?part of|out of scope|(?:do|does|must|should|shall|may|will) not exist|no longer exists?|(?:was|is|has been|will be) (?:removed|retired|discontinued))|kapsam dışı|(?:artık )?yok(?:tur)?(?![\\p{L}\\p{N}])|kaldırıl(?:dı|mış|acak)|mevcut değil|(?:bulunma|olma)malı";
/** They count only right after the path: "`/orders` shows an error when the order does not exist" is about orders. */
const PATH_IS_GONE_RE = new RegExp(`^[\\s\`"')*]*(?:(?:page|screen|view|route|address|endpoint|operation|sayfası|ekranı|adresi|rotası|uç noktası|işlemi)[\\s\`"']+)?(?:is |are )?(?:${GONE})`, 'iu');
/** In an owner answer about one discovery, or next to an operation name, there is no path to stand after. */
const SAYS_GONE_RE = /\bnot (?:a )?part of (?:this|the)\b|\bout of scope\b|\b(?:must|should|shall) not exist\b|\b(?:was|has been|will be) (?:removed|retired|discontinued)\b|kapsam dışı|kaldırıl(?:dı|mış|acak)/iu;

/** Where the application is: what turns a path or a full web address in a document into one of its routes. */
export type AppAddress = {
  /** Path of the web surface's address, or an empty string. */
  basePath: string;
  /** Origins of the application and its API. A link to any other site names nothing of it. */
  origins: readonly string[];
  /** Those among them that serve the API and no page: a full address there names an operation, never a route. */
  apiOnlyOrigins?: readonly string[];
};

/** The application as its pages see it. */
function pagesOf(app: AppAddress): AppAddress {
  return { basePath: app.basePath, origins: app.origins.filter((origin) => !app.apiOnlyOrigins?.includes(origin)) };
}

/**
 * A text whose web addresses are paths of the application, or gone. An address
 * with a method in front describes an API call, so its host does not matter.
 */
function withoutOtherSites(text: string, origins: readonly string[]): string {
  return text.replace(WEB_ADDRESS_RE, (_all, method: string | undefined, origin: string, rest: string) =>
    method !== undefined || origins.includes(origin.toLowerCase()) ? `${method ?? ' '}${rest}` : ' ');
}

/** Every path the statements name. A path counts as absent when the words right after it say so. */
function pathMentions(statements: readonly StatementEntry[], { basePath, origins }: AppAddress): Mention[] {
  return statements.flatMap((statement) => {
    const text = withoutOtherSites(statement.text, origins);
    const found = [...text.matchAll(PATH_RE)];
    return found.flatMap((match): Mention[] => {
      const raw = match[2]!.replace(/[.:!?*\]]+$/, '');
      if (/^\/+$/.test(raw)) return [];
      const end = match.index + match[0].length;
      const described = describedRoute(raw);
      const path = basePath !== '' && described.startsWith(`${basePath}/`) ? described.slice(basePath.length) : described;
      return [{ statement, path, method: match[1] ?? null, absent: PATH_IS_GONE_RE.test(text.slice(end)) }];
    });
  });
}

/** Documented pages the crawl also opens, so that a page nothing links to is compared too. */
export function documentedSeeds(statements: readonly StatementEntry[], app: AppAddress): string[] {
  const seeds = pathMentions(statements, pagesOf(app))
    .filter(({ path, method }) => method === null && !path.includes(':id') && !/^\/api(?:\/|$)/i.test(path) && !isFilePath(path))
    .map(({ path }) => path);
  return [...new Set(seeds)].slice(0, MAX_DOCUMENTED_SEEDS);
}

/** Address parts that say nothing about what a page is for. */
const PLAIN_SEGMENTS = new Set(['api', 'app', 'web', 'page', 'pages', 'view', 'index', 'home', 'id', 'en', 'tr']);

function wordStem(word: string): string {
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  return word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word;
}

function routeWords(route: string): string[] {
  const words = foldedWords(route.replaceAll(':id', ' ')).filter((word) => !PLAIN_SEGMENTS.has(word) && !/^v?\d+$/.test(word));
  return words.some((word) => word.length >= 3) ? [...new Set(words.map(wordStem))] : [];
}

/** A GraphQL name as the documents write it; an ordinary word counts only when it is marked as code. */
function namesOperation(text: string, operation: string, name: string): boolean {
  const escaped = name.replace(/[$]/g, '\\$&');
  if (/[a-z0-9][A-Z]|_|\d/.test(name)) return new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`).test(text);
  return new RegExp(`\`${escaped}\`|(?<![\\w$])${escaped}\\(|\\b${operation}\\s+[\`"']?${escaped}(?![\\w$])`).test(text);
}

const isStale = (statement: StatementEntry): boolean => statement.status === 'stale';
const idsOf = (statements: readonly StatementEntry[]): string[] => [...new Set(statements.map((statement) => statement.id))].slice(0, MAX_STATEMENTS);

// ---------------------------------------------------------------- the comparison

export type DocumentedSide = {
  /** The statement inventory, active owner answers included. */
  statements: readonly StatementEntry[];
  /** The active owner answer that confirms a discovery, by discovery id. */
  confirmations: ReadonlyMap<string, string>;
  app: AppAddress;
};

type Verdict = Pick<ClassifiedSurface, 'classification' | 'reason' | 'statements'>;

function judge(item: ObservedSurface, docs: DocumentedSide, mentions: readonly Mention[], words: ReadonlyArray<{ statement: StatementEntry; words: ReadonlySet<string> }>): Verdict | null {
  const verdict = (classification: DiscoveryClass, reason: string, statements: readonly StatementEntry[] = []): Verdict => ({ classification, reason, statements: idsOf(statements) });
  const confirmed = docs.statements.filter((statement) => statement.id === docs.confirmations.get(item.id));
  const onPath = mentions.filter((mention) => item.names.includes(mention.path));
  const named =
    item.kind === 'graphql_operation'
      ? docs.statements.filter((statement) => namesOperation(statement.text, item.method!, item.key.split(' ')[1]!)).map((statement) => ({ statement, absent: SAYS_GONE_RE.test(statement.text) }))
      : onPath.filter((mention) => mention.method === null || mention.method === (item.method ?? 'GET'));
  const live = [...confirmed.map((statement) => ({ statement, absent: SAYS_GONE_RE.test(statement.text) })), ...named.filter(({ statement }) => !isStale(statement))];
  const present = live.filter((entry) => !entry.absent).map((entry) => entry.statement);
  const absent = live.filter((entry) => entry.absent).map((entry) => entry.statement);

  if (item.presence === 'missing') {
    if (present.length === 0) return null; // A dead link nobody documented is no surface of the application.
    return verdict('conflict', item.kind === 'route' ? 'a document names this route, and the application has no such page' : 'a document names this operation, and no given API description declares it', present);
  }
  if (absent.length > 0) return verdict('conflict', 'a document says that this is not there, and the application has it', absent);
  if (present.length > 0) return verdict('in_docs_and_app', 'a document names it', present);
  if (named.length > 0) return verdict('only_in_app', 'only an outdated document names it', named.map((entry) => entry.statement));
  const otherMethods = onPath.filter(({ statement, absent: gone }) => !isStale(statement) && !gone);
  if (otherMethods.length > 0) {
    return verdict('only_in_app', 'the documents name this address for another method only', otherMethods.map((entry) => entry.statement));
  }
  if (item.kind === 'route') {
    const wanted = routeWords(item.key);
    const described = wanted.length === 0 ? [] : words.filter((entry) => wanted.every((word) => entry.words.has(word)));
    const current = described.filter(({ statement }) => !isStale(statement));
    if (current.length > 0) return verdict('in_docs_and_app', 'a document uses the words of its address; no document names the address itself', current.map((entry) => entry.statement));
    if (described.length > 0) return verdict('only_in_app', 'only an outdated document uses the words of its address', described.map((entry) => entry.statement));
  }
  return verdict('only_in_app', 'no document names it');
}

/** Operations a document names with their method, and that none of the given API descriptions declares. */
function undeclaredOperations(mentions: readonly Mention[], observed: readonly ObservedSurface[], scopes: readonly string[]): ObservedSurface[] {
  if (!observed.some((item) => item.kind === 'api_operation')) return [];
  const known = new Set(observed.filter((item) => item.kind !== 'route').flatMap((item) => item.names.map((name) => `${item.method} ${name}`)));
  const documented = mentions.filter((mention) => mention.method !== null && !known.has(`${mention.method} ${mention.path}`));
  return collect(
    documented.map(({ method, path }) =>
      surface('api_operation', `${method} ${path}`, { method, names: [path], presence: 'missing', seen_by: [...scopes], observed: ['not declared in any given API description'] }),
    ),
  );
}

/** Compare everything that was observed in one run with the documents. Sorted by kind and key. */
export function classifySurfaces(observed: readonly ObservedSurface[], docs: DocumentedSide): ClassifiedSurface[] {
  const mentions = pathMentions(docs.statements, docs.app);
  const pages = pagesOf(docs.app);
  const pageMentions = pathMentions(docs.statements, pages);
  const words = docs.statements.map((statement) => ({ statement, words: new Set(foldedWords(withoutOtherSites(statement.text, pages.origins)).map(wordStem)) }));
  const schemaScopes = [...new Set(observed.filter((item) => item.kind === 'api_operation').flatMap((item) => item.seen_by))].sort();
  return [...observed, ...undeclaredOperations(mentions, observed, schemaScopes)]
    .flatMap((item): ClassifiedSurface[] => {
      const verdict = judge(item, docs, item.kind === 'api_operation' ? mentions : pageMentions, words);
      return verdict === null ? [] : [{ ...item, ...verdict }];
    })
    .sort((a, b) => a.kind.localeCompare(b.kind, 'en') || a.key.localeCompare(b.key, 'en') || a.id.localeCompare(b.id, 'en'));
}
