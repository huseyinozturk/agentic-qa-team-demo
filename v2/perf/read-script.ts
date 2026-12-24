// A saved load script that passed its check, read back for an approval, a load run
// and an export (real, Phase 4c of docs/adr/startup-onboarding-roadmap.md).
//
// Both files were written by synth.ts, but a file can be changed. The meta file is
// checked like a saved trace: the exact structure, bounded values, no prototype
// key. The script counts only when its bytes have the hash of the meta file and of
// the check with one virtual user, and when the saved recording is still the one it
// was compiled from. The bytes that were hashed are the bytes that are returned, so
// nothing can change between the check and the use. No error repeats a value.
import { readOptionalRegularFileBytes } from '../orchestrator/safe-fs.ts';
import { parseStrictJson, prototypeKeyPath } from '../owner-answers.ts';
import { readSavedTrace, type ReplayTrace } from './read-trace.ts';
import { count, list, object, oneOf, optional, text, word } from './redact-trace.ts';
import { SAVED_JOURNEY_RE, scriptFiles, sha256Hex } from './store.ts';
import { hostsOf } from './target.ts';
import {
  API_ORIGIN_ENV,
  BATCH_PER_HOST,
  EXCLUSIONS,
  MAX_REQUESTS,
  PerfLoadError,
  WEB_ORIGIN_ENV,
  type ExpectedCall,
  type ExpectedWave,
  type Fidelity,
  type PerfScriptMeta,
  type StatusClass,
  type TargetOrigins,
} from './types.ts';

const MAX_META_BYTES = 32 * 1024 * 1024;
const MAX_SCRIPT_BYTES = 32 * 1024 * 1024;
export const SHA256_RE = /^[0-9a-f]{64}$/;
const VERSION_RE = /^v\d+\.\d+\.\d+[\w.+-]{0,40}$/;
/** The names that synth.ts gives to a script. A name outside of them could be any variable of the host. */
const ENV_NAME_RE = new RegExp(`^(?:${WEB_ORIGIN_ENV}|${API_ORIGIN_ENV}|QA_PERF_VALUE_[A-Z0-9_]{1,80}|QA_ACTOR_[A-Z0-9_]{1,100}_(?:USER|SECRET))$`);
const STATUS_CLASSES: readonly StatusClass[] = ['1xx', '2xx', '3xx', '4xx', '5xx', 'failed'];

const META_KEYS: ReadonlyArray<keyof PerfScriptMeta> = [
  'version', 'kind', 'observed_only', 'journey', 'mode', 'trace_sha256', 'correlations_sha256', 'script_sha256', 'batch_per_host', 'target_hosts', 'target_origins',
  'required_env_vars', 'expected_waves', 'excluded_calls', 'warnings', 'fidelity',
];
type PassedFidelity = Extract<Fidelity, { status: 'passed' }>;
const PASSED_KEYS: ReadonlyArray<keyof PassedFidelity> = ['status', 'fidelity_verified', 'verified_at', 'verified_target_hosts', 'script_sha256', 'k6_version', 'k6_exit_code'];

export type VerifiedScript = {
  script: Buffer;
  meta: PerfScriptMeta & { fidelity: PassedFidelity };
  /** The recording that the script was compiled from. */
  trace: ReplayTrace;
};

function fail(message: string): never {
  throw new Error(message);
}

export function isTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parsed = new Date(value);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === value;
}

/** One or two hosts with their port, as `URL.host` spells them, sorted and without a repetition. */
export function readHosts(value: unknown, where: string): string[] {
  const hosts = list(value, 2, where).map((entry) => {
    const host = word(entry, /^[a-z0-9.\-:[\]]{1,260}$/, where);
    // `https` leaves out port 443 and `http` port 80, so one of the two spells it as it is.
    const spelled = ['http:', 'https:'].some((scheme) => URL.canParse(`${scheme}//${host}`) && new URL(`${scheme}//${host}`).host === host);
    return spelled ? host : fail(`${where} is no host`);
  });
  if (hosts.length === 0 || hosts.join('\n') !== [...new Set(hosts)].sort().join('\n')) fail(`${where} must name each host once, in order`);
  return hosts;
}

/** `http` or `https` with a host and a port, exactly as `URL.origin` spells it: no path, query, account or usual port. */
function readOrigin(value: unknown, where: string): string {
  const given = text(value, 300, where);
  const url = URL.canParse(given) ? new URL(given) : fail(`${where} is no origin`);
  return ['http:', 'https:'].includes(url.protocol) && url.origin === given ? given : fail(`${where} is no origin`);
}

/** The origin of each surface, which must be on exactly these hosts. */
export function readOrigins(value: unknown, hosts: readonly string[], where: string): TargetOrigins {
  const { web, api } = object<TargetOrigins>(value, ['web', 'api'], where);
  const origins = { web: readOrigin(web, `${where}.web`), api: optional(api, (given) => readOrigin(given, `${where}.api`)) };
  return hostsOf(origins).join('\n') === hosts.join('\n') ? origins : fail(`${where} and target_hosts do not agree`);
}

function readCall(raw: unknown, where: string): ExpectedCall {
  const named = raw !== null && typeof raw === 'object' && Object.hasOwn(raw, 'item_id');
  const call = object<ExpectedCall>(raw, ['seq', 'method', 'surface', 'path_template', 'status_class', ...(named ? ['item_id' as const] : [])], where);
  return {
    seq: count(call.seq, where),
    method: word(call.method, /^[A-Z]{1,20}$/, where),
    surface: oneOf(call.surface, ['web', 'api'], where),
    path_template: text(call.path_template, 1_000, where),
    status_class: oneOf(call.status_class, STATUS_CLASSES, where),
    ...(named ? { item_id: text(call.item_id, 200, where) } : {}),
  };
}

function readWaves(value: unknown): ExpectedWave[] {
  const waves = list(value, MAX_REQUESTS + 1, 'expected_waves').map((raw, index): ExpectedWave => {
    const where = `expected_waves[${index}]`;
    const wave = object<ExpectedWave>(raw, ['wave', 'parallel', 'calls'], where);
    const calls = list(wave.calls, MAX_REQUESTS, where).map((call) => readCall(call, where));
    if (calls.length === 0 || typeof wave.parallel !== 'boolean') fail(`${where} is no wave`);
    return { wave: count(wave.wave, where), parallel: wave.parallel as boolean, calls };
  });
  return waves.length === 0 ? fail('expected_waves is empty') : waves;
}

function readPassed(raw: unknown, journey: string): PassedFidelity {
  const status = raw !== null && typeof raw === 'object' ? (raw as { status?: unknown }).status : undefined;
  if (status === 'not_run') fail(`the script of ${journey} was never compared with its recording; run perf-synth with --verify first`);
  if (status === 'failed') fail(`the script of ${journey} failed its check with 1 virtual user, so it is not the journey that was recorded; correct its rules and run perf-synth with --verify`);
  const fidelity = object<PassedFidelity>(raw, PASSED_KEYS, 'fidelity');
  if (status !== 'passed' || fidelity.fidelity_verified !== true) fail('fidelity does not say that the check passed');
  if (!isTimestamp(fidelity.verified_at)) fail('fidelity.verified_at is no timestamp');
  if (fidelity.k6_exit_code !== 0) fail('fidelity.k6_exit_code is not that of a passed check');
  return {
    status: 'passed',
    fidelity_verified: true,
    verified_at: fidelity.verified_at,
    verified_target_hosts: readHosts(fidelity.verified_target_hosts, 'fidelity.verified_target_hosts'),
    script_sha256: word(fidelity.script_sha256, SHA256_RE, 'fidelity.script_sha256'),
    k6_version: word(fidelity.k6_version, VERSION_RE, 'fidelity.k6_version'),
    k6_exit_code: 0,
  };
}

function readMeta(raw: unknown, journey: string): VerifiedScript['meta'] {
  if (prototypeKeyPath(raw)) fail('it contains a prototype key');
  const meta = object<PerfScriptMeta>(raw, META_KEYS, 'the file');
  if (meta.kind !== 'perf-script-meta' || meta.version !== 1 || meta.observed_only !== true) fail('kind, version or observed_only is not that of a script');
  if (meta.journey !== journey) fail('it belongs to another journey');
  const batch = count(meta.batch_per_host, 'batch_per_host');
  if (batch < BATCH_PER_HOST.min || batch > BATCH_PER_HOST.max) fail('batch_per_host is out of range');
  const env = list(meta.required_env_vars, MAX_REQUESTS, 'required_env_vars').map((name) => word(name, ENV_NAME_RE, 'required_env_vars'));
  if (new Set(env).size !== env.length) fail('required_env_vars names something twice');
  const excluded = meta.excluded_calls;
  if (!excluded || typeof excluded !== 'object' || Array.isArray(excluded)) fail('excluded_calls is no object');
  const targets = readHosts(meta.target_hosts, 'target_hosts');
  const fidelity = readPassed(meta.fidelity, journey);
  if (targets.join('\n') !== fidelity.verified_target_hosts.join('\n')) fail('target_hosts are not the hosts of the check');
  return {
    version: 1,
    kind: 'perf-script-meta',
    observed_only: true,
    journey,
    mode: oneOf(meta.mode, ['spec-attached', 'standalone'], 'mode'),
    trace_sha256: word(meta.trace_sha256, SHA256_RE, 'trace_sha256'),
    correlations_sha256: optional(meta.correlations_sha256, (given) => word(given, SHA256_RE, 'correlations_sha256')),
    script_sha256: word(meta.script_sha256, SHA256_RE, 'script_sha256'),
    batch_per_host: batch,
    target_hosts: targets,
    target_origins: readOrigins(meta.target_origins, targets, 'target_origins'),
    required_env_vars: env,
    expected_waves: readWaves(meta.expected_waves),
    excluded_calls: Object.fromEntries(Object.entries(excluded).map(([name, value]) => [oneOf(name, EXCLUSIONS, 'excluded_calls'), count(value, 'excluded_calls')])),
    warnings: list(meta.warnings, MAX_REQUESTS, 'warnings').map((entry) => text(entry, 10_000, 'warnings')),
    fidelity,
  };
}

function readFile(controlDir: string, file: string, maxBytes: number): Buffer {
  let bytes: Buffer | null;
  try {
    bytes = readOptionalRegularFileBytes(controlDir, file, { maxBytes });
  } catch (error) {
    throw new PerfLoadError(`the load script is unreadable or unsafe (fail-closed): ${(error as Error).message}`);
  }
  if (bytes === null) throw new PerfLoadError(`the control folder has no ${file}; compile and check the journey with perf-synth --verify first`);
  return bytes;
}

/** The recording of a script. A journey that was recorded again needs a new script. */
function readTraceOf({ journey, trace_sha256: expected }: PerfScriptMeta, controlDir: string): ReplayTrace {
  let saved: ReturnType<typeof readSavedTrace>;
  try {
    saved = readSavedTrace(controlDir, journey);
  } catch (error) {
    throw new PerfLoadError((error as Error).message);
  }
  if (saved.sha256 !== expected) throw new PerfLoadError(`the journey ${journey} was recorded again after its script was compiled; compile and check it again with perf-synth --verify`);
  return saved.trace;
}

/** The script of a journey and what is known about it. Throws unless it passed its check and neither it nor its recording has changed since. */
export function readVerifiedScript(controlDir: string, journey: string): VerifiedScript {
  if (typeof journey !== 'string' || !SAVED_JOURNEY_RE.test(journey)) {
    throw new PerfLoadError('--journey must be the name of a saved journey, for example routes-guest or spec-orders-001');
  }
  const files = scriptFiles(journey);
  const metaBytes = readFile(controlDir, files.meta, MAX_META_BYTES);
  const script = readFile(controlDir, files.script, MAX_SCRIPT_BYTES);
  let meta: VerifiedScript['meta'];
  try {
    meta = readMeta(parseStrictJson(metaBytes, 'the file'), journey);
  } catch (error) {
    // The checks are shared with the capture, whose messages name a capture result.
    throw new PerfLoadError(`${files.meta} is refused (fail-closed): ${(error as Error).message.replace(/^malformed capture result: /, '')}`);
  }
  const actual = sha256Hex(script);
  if (actual !== meta.script_sha256 || actual !== meta.fidelity.script_sha256) {
    throw new PerfLoadError(`${files.script} is not the script that was checked: its SHA-256 differs (refused); compile and check it again with perf-synth --verify`);
  }
  return { script, meta, trace: readTraceOf(meta, controlDir) };
}

/** What one virtual user sends in one iteration: all calls, and those that can change something, by method. */
export function callsPerIteration(meta: PerfScriptMeta): { calls: number; signs_in: boolean; writes: Record<string, number> } {
  const calls = meta.expected_waves.flatMap((wave) => wave.calls);
  const writes: Record<string, number> = {};
  for (const { seq, method } of calls) if (seq !== 0 && !['GET', 'HEAD', 'OPTIONS'].includes(method)) writes[method] = (writes[method] ?? 0) + 1;
  return { calls: calls.length, signs_in: calls.some(({ seq }) => seq === 0), writes };
}
