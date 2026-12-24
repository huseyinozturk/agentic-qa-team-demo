// What a performance profile is made of (real, Phase 4a of
// docs/adr/startup-onboarding-roadmap.md).
//
// `Raw...` types travel from the jail to the host in memory and are not trusted.
// The other types are what the host writes, after it checked and cleaned them.
// There is no field for a header value, a query value, a body or an expected
// result, so none can be saved by mistake.
//
// Pure and without imports: the jailed side can read only a few files.

/** Limits of one profile: the default and the accepted range. */
export const PERF_LIMITS = {
  maxRoutes: { default: 10, min: 1, max: 50 },
  /** All route visits together, or one run of a spec (whose default is higher, `SPEC_DURATION_MS`). */
  maxDurationMs: { default: 60_000, min: 1_000, max: 300_000 },
  largePayloadBytes: { default: 512 * 1024, min: 1, max: 100_000_000 },
} as const;
export const SPEC_DURATION_MS = 180_000;
/** Further requests of a journey are counted, not recorded. */
export const MAX_REQUESTS = 5_000;
export const MAX_MARKS = 20_000;

// ---------------------------------------------------------------- jail to host

/**
 * Environment variable with the random prefix of the lines that the preload and
 * the reporter print. Everything else a spec prints is not theirs.
 */
export const LINE_PREFIX_ENV = 'QA_PERF_LINE_PREFIX';

export const RAW_OUTCOMES = ['answered', 'failed', 'aborted', 'blocked', 'pending'] as const;
export type RawOutcome = (typeof RAW_OUTCOMES)[number];

/** One network call. Times are milliseconds since the epoch, by the browser's clock. */
export type RawRequest = {
  method: string;
  /** Scheme, host and port. */
  origin: string;
  path: string;
  /** Names only, sorted; the values stay in the browser. */
  query_params: string[];
  /** Calls with the same method, address, query values and body share this number. It says "the same again" without saying what. */
  resource: number;
  resource_type: string;
  navigation: boolean;
  /** Route of the page that made the call; null when it is not a page of the application. */
  page_route: string | null;
  /** The route visit it belongs to, from 1; 0 in a spec, where the actions decide. */
  visit: number;
  outcome: RawOutcome;
  status: number | null;
  started_at: number;
  ended_at: number | null;
  request_content_type: string | null;
  response_content_type: string | null;
  request_body_bytes: number;
  /** Decoded size; null when only the compressed size is known. */
  response_body_bytes: number | null;
  /** Bytes on the wire, headers included; null when the size is unknown. */
  transfer_bytes: number | null;
  /** Names of the headers the application set itself; never a value. */
  request_header_names: string[];
  /** Whether it is the next hop of a redirect. */
  redirected: boolean;
};

export type RawVisit = {
  /** Position in the list of requested routes, from 1. */
  visit: number;
  outcome: 'page' | 'not_html' | 'left_app' | 'failed';
  status: number | null;
  /** Route that was finally shown; null when there is none. */
  shown_route: string | null;
  /** The page tried to open another page by itself, which was stopped. */
  tried_to_leave: boolean;
  started_at: number;
  ended_at: number;
};

export type RawRouteRun = {
  started_at: number;
  ended_at: number;
  visits: RawVisit[];
  requests: RawRequest[];
  /** Requests beyond `MAX_REQUESTS`. */
  omitted: number;
  time_limit_reached: boolean;
};

/**
 * What the reporter saw of the test: a check (`expect`), a `test.step`, or an
 * action such as a click. Titles never leave the jail: only the check item ids
 * in the title of a check or a step do.
 */
export type RawMark = {
  kind: 'action' | 'expect' | 'step';
  /** Which test of the file, from 1. */
  test: number;
  item_ids: string[];
  /** Position of the nearest enclosing `step` mark in the list; null when there is none. */
  inside: number | null;
  started_at: number;
  ended_at: number;
};

export type RawSpecRun = {
  started_at: number;
  ended_at: number;
  /** Status of every test that ran. */
  tests: string[];
  /** Browser projects of the Playwright config that ran the spec. */
  projects: number;
  /** Browser contexts that were opened, and those whose calls arrived. */
  contexts_opened: number;
  contexts_recorded: number;
  /** Contexts whose session values could not be read, so that nothing of them was kept. */
  contexts_unreadable: number;
  /** A test ended because it tried to write a file, which the jail refuses. */
  write_refused: boolean;
  marks: RawMark[];
  requests: RawRequest[];
  omitted: number;
};

// ---------------------------------------------------------------- the saved trace

export type PerfMode = 'spec-attached' | 'standalone';
export type StatusClass = '1xx' | '2xx' | '3xx' | '4xx' | '5xx' | 'failed' | 'aborted' | 'blocked' | 'pending';
export type AttributionBasis = 'step' | 'expect' | 'before_expect';

/**
 * Which check item a call belongs to. Only a spec has check items: a call of a
 * route profile is always `unattributed`.
 */
export type Attribution =
  | { attribution: 'attributed'; item_id: string; attribution_basis: AttributionBasis }
  | { attribution: 'unattributed'; item_id: null; attribution_basis: null };

export const UNATTRIBUTED: Attribution = { attribution: 'unattributed', item_id: null, attribution_basis: null };

export type TraceRequest = {
  /** Order of the start times, from 1. */
  seq: number;
  method: string;
  surface: 'web' | 'api' | 'other';
  /** Host and port, only for a surface the profile does not name. */
  host: string | null;
  path: string;
  /** The path with `:id` for every record. */
  path_template: string;
  query_params: string[];
  resource: number;
  resource_type: string;
  navigation: boolean;
  route: string | null;
  /** Route visit, or how many actions of the test had started. Calls of one step were set off together. */
  journey_step: number;
  status: number | null;
  status_class: StatusClass;
  /** Milliseconds since the journey began. */
  start_ms: number;
  end_ms: number | null;
  duration_ms: number | null;
  /** Other calls that were running when this one started. */
  in_flight: number;
  request_content_type: string | null;
  response_content_type: string | null;
  request_body_bytes: number;
  response_body_bytes: number | null;
  transfer_bytes: number | null;
  request_header_names: string[];
  redirected: boolean;
  observed_only: true;
} & Attribution;

/** The window in which a call counts for a check, as evidence for the attribution. */
export type TraceCheck = {
  item_id: string;
  kind: 'expect' | 'step';
  window_start_ms: number;
  start_ms: number;
  end_ms: number;
};

export type TraceVisit = {
  visit: number;
  route: string;
  outcome: RawVisit['outcome'];
  status: number | null;
  shown_route: string | null;
  tried_to_leave: boolean;
  duration_ms: number;
};

export type PerfTrace = {
  version: 1;
  kind: 'perf-trace';
  observed_only: true;
  /** File name stem in `<controlDir>/perf/`. */
  journey: string;
  mode: PerfMode;
  /** `guest`, a profile actor, or `as-the-spec-signs-in`. */
  actor: string;
  web_url: string;
  api_url: string | null;
  spec: { path: string; case_id: string; outcome: 'passed' | 'not_passed' } | null;
  visits: TraceVisit[];
  captured_at: string;
  duration_ms: number;
  /** False when a limit cut the journey short, a call was not recorded, or the spec did not pass. */
  complete: boolean;
  omitted_requests: number;
  checks: TraceCheck[];
  requests: TraceRequest[];
  warnings: string[];
};

// ---------------------------------------------------------------- the analysis

export const FINDING_KINDS = ['duplicate_call', 'n_plus_one', 'waterfall', 'polling', 'large_payload'] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];

export type PerfFinding = {
  kind: FindingKind;
  observed_only: true;
  route: string | null;
  /** The one check item all calls of the finding belong to, else null. */
  item_id: string | null;
  journey_step: number;
  method: string;
  path_template: string;
  count: number;
  /** `seq` of the calls in the trace. */
  requests: number[];
  message: string;
};

export type InventoryRow = {
  route: string | null;
  item_id: string | null;
  method: string;
  path_template: string;
  surface: TraceRequest['surface'];
  host: string | null;
  count: number;
  status_classes: Partial<Record<StatusClass, number>>;
  duration_ms: { min: number; p95: number; max: number } | null;
  /** Known bytes on the wire. */
  transfer_bytes: number;
};

/** What a page loads to render: counted, not listed one by one. */
export type AssetRow = { resource_type: string; count: number; transfer_bytes: number };

export type PerfCaveat = { code: string; text: string };

export type PerfProfile = {
  version: 1;
  kind: 'perf-profile';
  observed_only: true;
  journey: {
    id: string;
    mode: PerfMode;
    actor: string;
    web_url: string;
    api_url: string | null;
    spec: PerfTrace['spec'];
    visits: TraceVisit[];
    captured_at: string;
    complete: boolean;
  };
  totals: {
    requests: number;
    duration_ms: number;
    /** Known bytes on the wire; `unknown_sizes` calls are not in it. */
    transfer_bytes: number;
    unknown_sizes: number;
    blocked: number;
  };
  attribution: { attributed: number; unattributed: number; by_item: Record<string, number> };
  thresholds: AnalysisThresholds;
  /** Documents and data calls. */
  inventory: InventoryRow[];
  assets: AssetRow[];
  findings: PerfFinding[];
  caveats: PerfCaveat[];
  warnings: string[];
};

export type AnalysisThresholds = {
  duplicate_window_ms: number;
  n_plus_one_min_calls: number;
  waterfall_min_depth: number;
  waterfall_max_gap_ms: number;
  polling_min_calls: number;
  polling_min_interval_ms: number;
  polling_max_jitter: number;
  large_payload_bytes: number;
};

/** A profile that was refused or failed; the message is safe to show. */
export class PerfProfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PerfProfileError';
  }
}

// ---------------------------------------------------------------- the load script (Phase 4b)

/** Parallel calls to one host: the default of k6 and of browsers, and the accepted range. */
export const BATCH_PER_HOST = { default: 6, min: 1, max: 20 } as const;

/** Environment variables of every generated script, beside those a rule names. */
export const WEB_ORIGIN_ENV = 'QA_PERF_WEB_ORIGIN';
export const API_ORIGIN_ENV = 'QA_PERF_API_ORIGIN';

/** One call as the trace says it was made. The same facts are read back from k6 and compared. */
export type ExpectedCall = {
  /** `seq` of the call in the trace; 0 is the sign-in that a signed-in route profile leaves out. */
  seq: number;
  method: string;
  surface: 'web' | 'api';
  path_template: string;
  status_class: StatusClass;
  /** Only for a call of a spec that belongs to a check item. */
  item_id?: string;
};

/** Calls that are sent at the same time (`parallel`), or one call. Wave 0 is the sign-in. */
export type ExpectedWave = { wave: number; parallel: boolean; calls: ExpectedCall[] };

/** A call that was really sent. It has no field for an address, a value, a header or a body. */
export type ReplayFact = {
  wave: number;
  method: string;
  surface: 'web' | 'api' | 'other';
  path_template: string;
  status_class: StatusClass;
};

/** `replay` stands for a replay that ended early or whose own numbers do not agree. */
export const FIDELITY_DIMENSIONS = ['count', 'method', 'path_template', 'status_class', 'order', 'replay'] as const;
export type FidelityDimension = (typeof FIDELITY_DIMENSIONS)[number];

export type FidelityDifference = {
  dimension: FidelityDimension;
  /** Null when the difference is about the whole journey. */
  wave: number | null;
  expected: string;
  observed: string;
};

export type Fidelity =
  | { status: 'not_run'; fidelity_verified: false }
  | {
      status: 'passed';
      fidelity_verified: true;
      verified_at: string;
      verified_target_hosts: string[];
      /** Hash of the script that k6 really ran. */
      script_sha256: string;
      k6_version: string;
      k6_exit_code: number;
    }
  | {
      status: 'failed';
      fidelity_verified: false;
      checked_at: string;
      checked_target_hosts: string[];
      script_sha256: string;
      k6_version: string;
      k6_exit_code: number;
      differences: FidelityDifference[];
      /** Differences beyond the listed ones. */
      omitted_differences: number;
    };

/** Why calls of the trace are not in the script, and how many. */
export const EXCLUSIONS = ['blocked', 'aborted', 'pending', 'static_asset', 'stream', 'other_host'] as const;
export type Exclusion = (typeof EXCLUSIONS)[number];

/**
 * Scheme, host and port of each surface, as `URL.origin` spells them. A list of
 * hosts does not say which one is the API, or whether a call is encrypted.
 * `api` is null when the journey has no API surface.
 */
export type TargetOrigins = { web: string; api: string | null };

/**
 * What is known about a generated script. Phase 4c may run a script only when
 * `fidelity.status` is `passed` and both hashes still match the files.
 */
export type PerfScriptMeta = {
  version: 1;
  kind: 'perf-script-meta';
  observed_only: true;
  journey: string;
  mode: PerfMode;
  trace_sha256: string;
  /** Null when the journey needed no rules. */
  correlations_sha256: string | null;
  script_sha256: string;
  batch_per_host: number;
  target_hosts: string[];
  target_origins: TargetOrigins;
  /** Names only. The values are given to k6 at run time. */
  required_env_vars: string[];
  expected_waves: ExpectedWave[];
  excluded_calls: Partial<Record<Exclusion, number>>;
  warnings: string[];
  fidelity: Fidelity;
};

/** One value of the journey that no rule supplies. */
export type Unresolved = {
  /** Null when it is about the whole journey. */
  seq: number | null;
  /** Method and path template. */
  call: string;
  problem: string;
};

/** A script that was refused or a check that could not run; the message is safe to show. */
export class PerfSynthError extends Error {
  readonly unresolved: Unresolved[];
  constructor(message: string, unresolved: Unresolved[] = []) {
    super(message);
    this.name = 'PerfSynthError';
    this.unresolved = unresolved;
  }
}

// ---------------------------------------------------------------- the load run (Phase 4c)

/** The most an approval can allow. A larger load belongs on the customer's own infrastructure (`perf-export`). */
export const SMOKE_CEILINGS = { max_vus: 10, max_duration_s: 60, max_rps: 25 } as const;
/** k6 starts no new journey after the duration, and lets the running ones finish for at most this time. No flag changes it. */
export const K6_GRACE_S = 30;

export const APPROVAL_STATUSES = ['active', 'revoked'] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

/** What a person allowed: exactly this script, with exactly this origin for each surface, up to these caps. */
export type PerfApproval = {
  /** `PERF-APR-<n>`, by the position in the file. */
  id: string;
  journey: string;
  script_sha256: string;
  /** Hosts of the check with one virtual user, sorted. */
  target_hosts: string[];
  /** The same check, by surface and with the scheme. */
  target_origins: TargetOrigins;
  batch_per_host: number;
  max_vus: number;
  max_duration_s: number;
  max_rps: number;
  approved_by: string;
  approved_at: string;
  /** Null: until it is revoked. */
  expires_at: string | null;
  status: ApprovalStatus;
  revoked_at: string | null;
  /** Hash of the other fields. It shows an edit by hand; it is no signature. */
  entry_sha256: string;
};

export type LoadCaps = { vus: number; duration_s: number; rps: number };

/** What k6 measured, as numbers. */
export type LoadMetrics = {
  /** Journeys that ran to their end. */
  iterations: number;
  requests: number;
  /** k6 counts every answer from 400 on as failed, also one that the recording had. */
  failed_requests: { count: number; rate: number } | null;
  /** The answers compared with the recording, and whether each journey reached its end. */
  checks: { passed: number; failed: number; rate: number } | null;
  latency_ms: { min: number; avg: number; med: number; p90: number; p95: number; max: number } | null;
  effective_rps: number;
  /** From the start to the end of the last journey. Without a request k6 does not say it; then it is how long k6 ran. */
  duration_s: number;
  max_vus: number;
  thresholds: 'passed' | 'crossed' | 'not_evaluated';
};

/** One load run. It has no field for an address, a value, a header or a body. */
export type PerfLoadRun = {
  version: 1;
  kind: 'perf-load-run';
  observed_only: true;
  run_id: string;
  approval_id: string;
  approved_by: string;
  journey: string;
  mode: PerfMode;
  script_sha256: string;
  target_hosts: string[];
  target_origins: TargetOrigins;
  batch_per_host: number;
  approved_caps: LoadCaps;
  caps: LoadCaps;
  started_at: string;
  k6_version: string;
  k6_exit_code: number;
  /** `failed`: at least one of `problems`; the numbers are then no measurement of the journey. */
  status: 'completed' | 'failed';
  problems: string[];
  metrics: LoadMetrics;
  caveats: string[];
};

export type PerfExportManifest = {
  version: 1;
  kind: 'perf-export-manifest';
  observed_only: true;
  journey: string;
  mode: PerfMode;
  script_file: string;
  script_sha256: string;
  trace_sha256: string;
  batch_per_host: number;
  target_hosts: string[];
  target_origins: TargetOrigins;
  /** Names only. */
  required_env_vars: string[];
  fidelity: Extract<Fidelity, { status: 'passed' }>;
};

/** An approval, a load run or an export that was refused or failed; the message is safe to show. */
export class PerfLoadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PerfLoadError';
  }
}
