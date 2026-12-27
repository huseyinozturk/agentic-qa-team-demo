// Suite selection for repository-event triggers (docs/real-world-adoption.md
// section 1 "Triggers" and "Suites", section 3 "Suite selection").
//
// Pure validation and selection: no filesystem, no model calls. The result hash
// is part of the Stage 6 execution checkpoint so switching suite reruns Stage 6.
import crypto from 'node:crypto';
import type { TestCase } from '../schemas.ts';

export const SUITE_MODES = ['regression', 'smoke', 'merge', 'nightly', 'release'] as const;
export type SuiteMode = (typeof SUITE_MODES)[number];

export type SuiteSelectionInput = {
  suite?: string;
  flows?: string[];
  tickets?: string[];
  prRef?: string;
};

export type ValidatedSuiteSelectionInput = {
  mode: SuiteMode;
  flows: string[];
  tickets: string[];
  prRef?: string;
};

export type SuiteSelectionResult = {
  mode: SuiteMode;
  selectedCaseIds: string[] | null;
  selectedFlows: string[];
  matchedTickets: string[];
  warnings: string[];
  missingTicketLink: boolean;
  hardGate: boolean;
  selectionHash: string;
};

export type SuiteSelectionOptions = {
  /**
   * Case ids that have an automated spec on disk (the `// case:` header of a
   * spec under `e2e/web/`). When given, a subset suite keeps only these: a
   * ready case without a spec (automation state `not-in-app` or
   * `not-automated`) is not run by the full regression suite either, and the
   * runner rejects an unknown `--cases` id. Every dropped case is a warning.
   */
  runnableCaseIds?: Iterable<string>;
  /**
   * Additional known tracker ticket keys (e.g. from `inputs/tracker/all-tickets.json`)
   * whose project prefixes count when extracting ticket keys from `--pr-ref`,
   * even before any case cites those tickets.
   */
  knownTicketKeys?: Iterable<string>;
  /** Cases whose spec never passed its checks. No suite runs them, and each selected one is a warning. */
  unverifiedCaseIds?: ReadonlySet<string>;
};

const SUITE_MODE_SET = new Set<string>(SUITE_MODES);
const FLOW_RE = /^[a-z0-9][a-z0-9-]*$/;
const TICKET_RE = /^[A-Z][A-Z0-9]+-\d+$/;
const TICKET_KEY_RE = /(?<![A-Za-z0-9])[A-Z][A-Z0-9]+-\d+(?![A-Za-z0-9])/g;
// Case-insensitive candidate keys for a PR branch or title; only a candidate
// whose project key is known counts, so `utf-8` or `SHA-256` never does.
const TICKET_KEY_CANDIDATE_RE = /(?<![A-Za-z0-9])([A-Za-z][A-Za-z0-9]+)-(\d+)(?![A-Za-z0-9])/g;
// Same rejection set as `validateAppBuild` in engine.ts: C0/C1 controls,
// invisible format / default-ignorable characters (bidi overrides, zero
// width), lone surrogates, line/paragraph separators and non-ASCII spaces.
const PR_REF_FORBIDDEN_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]|[^\S ]/u;

export function validateSuiteSelectionInput(input: SuiteSelectionInput): ValidatedSuiteSelectionInput {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('suite selection input must be an object');
  }
  const rawMode = input.suite;
  if (rawMode !== undefined && (typeof rawMode !== 'string' || !SUITE_MODE_SET.has(rawMode))) {
    throw new Error(`invalid suite mode "${String(rawMode)}" (allowed: ${SUITE_MODES.join(', ')})`);
  }
  const mode = (rawMode ?? 'regression') as SuiteMode;

  const rawFlows = input.flows ?? [];
  if (!Array.isArray(rawFlows)) throw new Error('flows must be an array');
  const rawTickets = input.tickets ?? [];
  if (!Array.isArray(rawTickets)) throw new Error('tickets must be an array');

  if (mode !== 'merge') {
    if (rawFlows.length > 0) throw new Error(`--flow is only valid with --suite merge (got --suite ${mode})`);
    if (rawTickets.length > 0) throw new Error(`--ticket is only valid with --suite merge (got --suite ${mode})`);
    if (input.prRef !== undefined) throw new Error(`--pr-ref is only valid with --suite merge (got --suite ${mode})`);
  }

  const flows: string[] = [];
  for (const raw of rawFlows) {
    if (typeof raw !== 'string' || !FLOW_RE.test(raw)) {
      throw new Error(`invalid flow "${String(raw)}" (must be lowercase kebab-case)`);
    }
    flows.push(raw);
  }

  const tickets: string[] = [];
  for (const raw of rawTickets) {
    if (typeof raw !== 'string') throw new Error(`invalid ticket key "${String(raw)}"`);
    const trimmed = raw.trim();
    if (!TICKET_RE.test(trimmed)) {
      throw new Error(`invalid ticket key "${raw}" (must match PROJECT-123)`);
    }
    tickets.push(trimmed);
  }

  let prRef: string | undefined;
  if (input.prRef !== undefined) {
    if (typeof input.prRef !== 'string') throw new Error('prRef must be a string');
    const trimmed = input.prRef.trim();
    if (trimmed.length === 0) throw new Error('prRef must not be empty');
    if (trimmed.length > 512) throw new Error('prRef must be at most 512 characters');
    if (PR_REF_FORBIDDEN_RE.test(trimmed)) {
      throw new Error('prRef must be a single-line string without control, invisible formatting or non-ASCII space characters');
    }
    prRef = trimmed;
  }

  const validated: ValidatedSuiteSelectionInput = {
    mode,
    flows: [...new Set(flows)].sort(),
    tickets: [...new Set(tickets)].sort(),
  };
  if (prRef !== undefined) validated.prRef = prRef;
  return validated;
}

/**
 * Ticket keys in a PR branch name or title. Without `knownProjects` only
 * uppercase `PROJECT-123` keys count. With `knownProjects` (uppercase project
 * keys such as `SHOP`) matching is case-insensitive, keys are normalized to
 * uppercase, and only keys of a known project count: `feat/shop-12-basket`
 * yields `SHOP-12`, while `UTF-8`, `SHA-256` or `ISO-8601` yield nothing.
 */
export function extractTicketKeys(text: string, knownProjects?: Iterable<string>): string[] {
  if (typeof text !== 'string') return [];
  if (knownProjects === undefined) return [...new Set(text.match(TICKET_KEY_RE) ?? [])].sort();
  const projects = new Set([...knownProjects].map((project) => project.toUpperCase()));
  const keys = new Set<string>();
  for (const match of text.matchAll(TICKET_KEY_CANDIDATE_RE)) {
    const project = match[1].toUpperCase();
    if (projects.has(project)) keys.add(`${project}-${match[2]}`);
  }
  return [...keys].sort();
}

/** Project keys (`SHOP` of `SHOP-12`) of every well-formed ticket key given. */
export function ticketProjects(keys: Iterable<string>): string[] {
  const projects = new Set<string>();
  for (const key of keys) {
    if (typeof key === 'string' && TICKET_RE.test(key)) projects.add(key.slice(0, key.lastIndexOf('-')));
  }
  return [...projects].sort();
}

function selectionHashFor(
  value: Pick<
    SuiteSelectionResult,
    'mode' | 'selectedCaseIds' | 'selectedFlows' | 'matchedTickets' | 'hardGate'
  >,
): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({
      mode: value.mode,
      selectedCaseIds: value.selectedCaseIds,
      selectedFlows: value.selectedFlows,
      matchedTickets: value.matchedTickets,
      hardGate: value.hardGate,
    }))
    .digest('hex');
}

export function selectSuiteCases(
  allCases: TestCase[],
  input: ValidatedSuiteSelectionInput,
  opts: SuiteSelectionOptions = {},
): SuiteSelectionResult {
  const readyCases = allCases.filter((c) => c.status === 'ready');
  const runnable = opts.runnableCaseIds === undefined ? null : new Set(opts.runnableCaseIds);
  const isUnverified = (id: string): boolean => opts.unverifiedCaseIds?.has(id) === true;
  const warnUnverified = (ids: string[], warnings: string[]): void => {
    if (ids.length > 0) warnings.push(`${ids.length} selected ready case(s) are unverified and are not run: ${ids.join(', ')}`);
  };
  // A subset keeps only cases the runner can run; a dropped case is reported.
  const keepRunnable = (ids: Iterable<string>, warnings: string[]): string[] => {
    const selected = [...new Set(ids)].sort();
    warnUnverified(selected.filter(isUnverified), warnings);
    const sorted = selected.filter((id) => !isUnverified(id));
    if (runnable === null) return sorted;
    const dropped = sorted.filter((id) => !runnable.has(id));
    if (dropped.length > 0) {
      warnings.push(
        `${dropped.length} selected ready case(s) have no automated spec in e2e/web and are not run: ${dropped.join(', ')}`,
      );
    }
    return sorted.filter((id) => runnable.has(id));
  };

  if (input.mode === 'regression' || input.mode === 'nightly' || input.mode === 'release') {
    const hardGate = input.mode === 'release';
    const result = {
      mode: input.mode,
      selectedCaseIds: null,
      selectedFlows: [] as string[],
      matchedTickets: [] as string[],
      warnings: [] as string[],
      missingTicketLink: false,
      hardGate,
      selectionHash: '',
    };
    result.selectionHash = selectionHashFor(result);
    warnUnverified(readyCases.map((c) => c.id).filter(isUnverified).sort(), result.warnings);
    return result;
  }

  if (input.mode === 'smoke') {
    const warnings: string[] = [];
    const selectedCaseIds = keepRunnable(readyCases.filter((c) => c.suite === 'smoke').map((c) => c.id), warnings);
    const result = {
      mode: input.mode,
      selectedCaseIds,
      selectedFlows: [] as string[],
      matchedTickets: [] as string[],
      warnings,
      missingTicketLink: false,
      hardGate: false,
      selectionHash: '',
    };
    result.selectionHash = selectionHashFor(result);
    return result;
  }

  // merge: smoke + every ready case in a flow touched by a linked ticket. A
  // PR ref counts only for project keys the cases, tracker or explicit tickets use.
  const knownProjects = ticketProjects([
    ...allCases.flatMap((c) => (Array.isArray(c.tickets) ? c.tickets : [])),
    ...(opts.knownTicketKeys ?? []),
    ...input.tickets,
  ]);
  const matchedTickets = [...new Set([
    ...input.tickets,
    ...extractTicketKeys(input.prRef ?? '', knownProjects),
  ])].sort();
  const selectedSet = new Set<string>(readyCases.filter((c) => c.suite === 'smoke').map((c) => c.id));
  const touchedFlows = new Set<string>(input.flows);
  const warnings: string[] = [];

  const readyByFlow = new Map<string, string[]>();
  for (const c of readyCases) {
    if (!c.flow) continue;
    const list = readyByFlow.get(c.flow) ?? [];
    list.push(c.id);
    readyByFlow.set(c.flow, list);
  }

  for (const key of matchedTickets) {
    const matchedCases = allCases.filter((c) => Array.isArray(c.tickets) && c.tickets.includes(key));
    if (matchedCases.length === 0) {
      warnings.push(`ticket ${key} matched no cases; running smoke + other matched flows`);
      continue;
    }
    let contributes = false;
    for (const c of matchedCases) {
      if (c.flow) {
        touchedFlows.add(c.flow);
        if ((readyByFlow.get(c.flow) ?? []).length > 0) contributes = true;
      } else if (c.status === 'ready') {
        selectedSet.add(c.id);
        contributes = true;
      }
    }
    if (!contributes) {
      warnings.push(`ticket ${key} matched no ready cases; running smoke + other matched flows`);
    }
  }

  for (const flow of touchedFlows) {
    for (const id of readyByFlow.get(flow) ?? []) selectedSet.add(id);
  }

  for (const flow of input.flows) {
    if ((readyByFlow.get(flow) ?? []).length === 0) {
      warnings.push(`flow ${flow} matched no ready cases; running smoke + other matched flows`);
    }
  }

  let missingTicketLink = false;
  if (matchedTickets.length === 0 && input.flows.length === 0) {
    missingTicketLink = true;
    warnings.push('pull request / merge run has no linked ticket or flow; flagged and running smoke suite');
  }

  const result = {
    mode: input.mode,
    selectedCaseIds: keepRunnable(selectedSet, warnings),
    selectedFlows: [...touchedFlows].sort(),
    matchedTickets,
    warnings,
    missingTicketLink,
    hardGate: false,
    selectionHash: '',
  };
  result.selectionHash = selectionHashFor(result);
  return result;
}
