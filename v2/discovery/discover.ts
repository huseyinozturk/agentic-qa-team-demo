// One discovery run (real, Phase 3 of docs/adr/startup-onboarding-roadmap.md):
// observe, compare with the documents, write the ledger. `$0`: no model is
// called, and the pipeline neither starts nor needs a discovery.
//
// Two observers exist today: the crawl of the web surface
// (v2/discovery/crawler.ts) and API descriptions (v2/discovery/schema-intake.ts).
// Both only produce surfaces for the comparison (v2/discovery/diff.ts), so
// another kind of application needs an observer of its own and nothing else.
//
// Everything that can be refused is refused before the application is opened. A
// run that fails leaves the ledger as it was.
import { loadBuiltinTokenMartProfile, loadEffectiveProfile, type TargetProfile } from '../profile.ts';
import { excludedSourceRoots, loadRequirementStatements, openInputsTarget } from '../requirements-intake.ts';
import { crawlLimits, resolveCrawlTarget, runCrawl, type CrawlFn, type CrawlObservation, type CrawlTarget } from './crawler.ts';
import {
  classifySurfaces,
  crawlSurfaces,
  documentedSeeds,
  pageOfForm,
  schemaScope,
  schemaSurfaces,
  webScope,
  type AppAddress,
  type ClassifiedSurface,
} from './diff.ts';
import { DiscoveryError } from './ids.ts';
import {
  DISCOVERY_LEDGER_FILE,
  discoveryConfirmations,
  loadDiscoveryLedgerFailClosed,
  mergeDiscovery,
  summarizeDiscovery,
  writeDiscoveryLedger,
  type DiscoveredFacts,
  type DiscoveryChanges,
  type DiscoveryItem,
  type DiscoveryScope,
  type DiscoverySummary,
} from './ledger.ts';
import type { CrawlLimits } from './routes.ts';
import { readSchemas, type SchemaInventory } from './schema-intake.ts';

export type DiscoverOptions = {
  workspaceDir: string;
  /** False with `--no-crawl`: only the API descriptions are read. */
  crawl?: boolean;
  webUrl?: string;
  actor?: string;
  allowRemoteTarget?: boolean;
  limits?: Partial<CrawlLimits>;
  schemas?: string[];
  env?: NodeJS.ProcessEnv;
  tmpRoot?: string;
  now?: string;
  /** Replaces the jailed browser in tests. */
  crawlFn?: CrawlFn;
};

export type DiscoverResult = {
  version: 1;
  observed_only: true;
  /** File name in the control folder. */
  ledger: string;
  crawl: CrawlObservation | null;
  schemas: SchemaInventory[];
  summary: DiscoverySummary;
  changes: DiscoveryChanges;
  warnings: string[];
};

/**
 * What a full web address in a document may point to: the enabled surfaces of
 * the profile, and the addresses a crawl really uses. Without a crawl there is
 * no page to compare, so there is no base path to take off either.
 */
function appAddress(profile: TargetProfile, target: CrawlTarget | null): AppAddress {
  const originsOf = ({ enabled, base_url }: { enabled: boolean; base_url: string }, running: string | undefined): string[] =>
    [...(running === undefined ? [] : [running]), ...(enabled ? [base_url] : [])].map((url) => new URL(url).origin);
  const pages = originsOf(profile.surfaces.web, target?.webUrl);
  const api = originsOf(profile.surfaces.api, target?.apiUrl);
  return {
    basePath: target === null ? '' : new URL(target.webUrl).pathname.replace(/\/+$/, ''),
    origins: [...new Set([...pages, ...api])],
    apiOnlyOrigins: api.filter((origin) => !pages.includes(origin)),
  };
}

/** The profile that a crawl would use too. */
function profileOf(controlDir: string): TargetProfile {
  try {
    return loadEffectiveProfile(controlDir) ?? loadBuiltinTokenMartProfile();
  } catch (error) {
    throw new DiscoveryError(error instanceof Error ? error.message : String(error));
  }
}

function factsOf({ id, kind, key, classification, reason, statements, presence, seen_by, observed, parameters }: ClassifiedSurface): DiscoveredFacts {
  return { id, kind, key, classification, reason, statements, presence, seen_by, observed, parameters };
}

function crawlScope(crawl: CrawlObservation, unproven: ReadonlySet<string>): DiscoveryScope {
  return {
    name: webScope(crawl.as),
    complete: crawl.complete,
    unproven: (item: DiscoveryItem) => unproven.has(item.kind === 'form' ? pageOfForm(item.key) : item.key),
  };
}

function warningsOf(crawl: CrawlObservation | null, schemas: readonly SchemaInventory[], changes: DiscoveryChanges): string[] {
  const failed = crawl?.routes.filter((route) => route.outcome === 'failed').length ?? 0;
  const cut = crawl?.routes.reduce((sum, route) => sum + route.omitted, 0) ?? 0;
  return [
    ...(crawl && !crawl.complete
      ? [`the crawl is incomplete (limits reached: ${crawl.limits_reached.join(', ')}); a route that is missing may still exist`]
      : []),
    ...(failed > 0 ? [`${failed} route(s) gave no readable page and prove nothing`] : []),
    ...(crawl && crawl.denied_seeds.length > 0 ? [`not opened because of the deny-list: ${crawl.denied_seeds.join(', ')}`] : []),
    ...(cut > 0 ? [`${cut} fact(s) of pages were left out because they were too long or too many`] : []),
    ...schemas.filter((schema) => schema.omitted > 0).map((schema) => `${schema.file}: ${schema.omitted} reference(s) or name(s) could not be used`),
    ...(changes.not_seen.length > 0
      ? [`${changes.not_seen.length} earlier item(s) were not seen and could not be proven gone, so they keep their status`]
      : []),
  ];
}

/** What only a crawl understands is an error without one, never ignored. */
function assertCrawlOptions(opts: DiscoverOptions, files: readonly string[]): void {
  if (files.length === 0) throw new DiscoveryError('--no-crawl needs at least one --schema: there would be nothing to observe');
  const limited = Object.values(opts.limits ?? {}).some((value) => value !== undefined);
  if (opts.webUrl !== undefined || opts.actor !== undefined || opts.allowRemoteTarget === true || limited) {
    throw new DiscoveryError('--web-url, --actor, --allow-remote-target and the --max-... limits belong to a crawl and cannot be combined with --no-crawl');
  }
}

/** Observe the application, compare it with the documents and update the ledger. */
export async function discover(opts: DiscoverOptions): Promise<DiscoverResult> {
  const { wsAbs, ctrlDir, controlExists } = openInputsTarget(opts.workspaceDir);
  if (!controlExists) throw new DiscoveryError('the workspace has no control folder; create it with init first');
  const files = opts.schemas ?? [];
  if (opts.crawl === false) assertCrawlOptions(opts, files);
  loadDiscoveryLedgerFailClosed(wsAbs);
  const before = loadRequirementStatements(wsAbs);
  const schemas = readSchemas(files, excludedSourceRoots(wsAbs, ctrlDir));

  let app: AppAddress;
  let crawl: CrawlObservation | null = null;
  if (opts.crawl === false) {
    app = appAddress(profileOf(ctrlDir), null);
  } else {
    const limits = crawlLimits(opts.limits);
    const target = resolveCrawlTarget(ctrlDir, opts, opts.env);
    app = appAddress(target.profile, target);
    const seeds = [...new Set([...target.seeds, ...documentedSeeds(before.statements, app)])];
    crawl = await runCrawl({ workspaceDir: wsAbs, controlDir: ctrlDir, target: { ...target, seeds }, limits, tmpRoot: opts.tmpRoot }, opts.crawlFn);
  }

  // Read again: a person may have decided something while the crawl was running.
  const { statements, answers } = loadRequirementStatements(wsAbs);
  const confirmations = new Map([...discoveryConfirmations(answers)].map(([id, entry]) => [id, entry.id]));
  const seen = crawl === null ? { surfaces: [], unproven: new Set<string>() } : crawlSurfaces(crawl);
  const classified = classifySurfaces([...seen.surfaces, ...schemaSurfaces(schemas)], { statements, confirmations, app });
  const scopes: DiscoveryScope[] = [
    ...(crawl === null ? [] : [crawlScope(crawl, seen.unproven)]),
    ...schemas.map((schema) => ({ name: schemaScope(schema.file), complete: true, unproven: () => false })),
  ];
  const ledger = loadDiscoveryLedgerFailClosed(wsAbs);
  // A documented operation can be declared in an API description that was not
  // given this time. Only an observer that saw it counts for that, not one that
  // missed it too.
  const elsewhere = new Set(
    (ledger?.items ?? [])
      .filter((item) => item.presence === 'seen' && item.seen_by.some((name) => !scopes.some((scope) => scope.name === name)))
      .map((item) => item.id),
  );
  const facts = classified.filter((item) => item.presence === 'seen' || !elsewhere.has(item.id)).map(factsOf);
  const merged = mergeDiscovery(ledger, facts, scopes, answers, opts.now ?? new Date().toISOString());
  writeDiscoveryLedger(wsAbs, merged.ledger);
  return {
    version: 1,
    observed_only: true,
    ledger: DISCOVERY_LEDGER_FILE,
    crawl,
    schemas,
    summary: summarizeDiscovery(merged.ledger.items),
    changes: merged.changes,
    warnings: warningsOf(crawl, schemas, merged.changes),
  };
}
