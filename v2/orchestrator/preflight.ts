// Deterministic ($0) pre-flight of the target before any model turn or spec run,
// and the bundle drift check used while a run is in progress.
//
//   1. static: the profile, the resolved target URLs, ports and egress policy;
//   2. live: service health, the served web bundle (which API it is built
//      against) and one browser-shaped request from the web origin to the API.
//
// What is checked follows from the profile's surfaces alone: no web surface,
// web and API on one origin, or a bundle that embeds the API origin.
import { checkBundleApi, fetchSameOrigin, fetchServedBundle, normalizeOrigin } from '../../control/web-bundle.ts';
import { validateTargetProfile, type TargetProfile } from '../profile.ts';
import { InfraError, type InfraErrorCode, type InfraErrorRecord } from './infra-error.ts';
import { usesBenchRunner } from './runner.ts';
import { planTargetEgress } from './target-egress.ts';

export const DEFAULT_HEALTH_PATH = '/health';

export type PreflightMode = 'web-disabled' | 'same-origin' | 'embedded-origin';

export type PreflightCheck = {
  name: 'static' | 'health:api' | 'health:web' | 'bundle' | 'browser-api';
  status: 'passed' | 'failed' | 'skipped';
  detail?: string;
};

export type PreflightResult = {
  status: 'passed' | 'failed' | 'skipped';
  ok: boolean;
  mode: PreflightMode | null;
  checked_at: string;
  api_url: string | null;
  web_url: string | null;
  bundle_hash: string | null;
  origins: string[];
  checks: PreflightCheck[];
  error?: InfraErrorRecord;
};

export type ProbeInput = {
  apiUrl: string;
  healthUrl: string;
  webOrigin: string;
  mode: PreflightMode;
  timeoutMs: number;
};

export type ProbeFn = (input: ProbeInput) => Promise<{ ok: boolean; detail?: string }>;

export type PreflightInput = {
  profile: TargetProfile;
  /** Runtime overrides the run passes to its runner; default: API_URL / WEB_URL, then the profile. */
  apiUrl?: string;
  webUrl?: string;
  allowRemoteTarget?: boolean;
  env?: NodeJS.ProcessEnv;
  probeFn?: ProbeFn;
  timeoutMs?: number;
  log?: (message: string) => void;
};

export type PreflightRunner = (input: PreflightInput) => Promise<PreflightResult>;

export function skippedPreflight(reason: string): PreflightResult {
  return {
    status: 'skipped',
    ok: true,
    mode: null,
    checked_at: new Date().toISOString(),
    api_url: null,
    web_url: null,
    bundle_hash: null,
    origins: [],
    checks: [{ name: 'static', status: 'skipped', detail: reason }],
  };
}

const PORT_ENV = { api: ['API_URL', 'BE_PORT', '4010'], web: ['WEB_URL', 'WEB_PORT', '5173'] } as const;

/**
 * The URL a run will actually reach for one surface: the override the caller
 * passes, else the environment, else the profile. The bench runner builds its
 * URLs from BE_PORT / WEB_PORT, so for it an API_URL / WEB_URL that disagrees
 * with those ports is a split brain and is reported.
 */
function resolveSurfaceUrl(
  profile: TargetProfile,
  name: 'api' | 'web',
  override: string | undefined,
  env: NodeJS.ProcessEnv,
): { url: string; problem?: string } {
  if (override) return { url: override };
  const [urlEnv, portEnv, defaultPort] = PORT_ENV[name];
  const fromEnv = env[urlEnv];
  const bench = usesBenchRunner(profile);
  const port = bench ? env[portEnv] : undefined;
  if (port !== undefined && port !== '' && !(/^[0-9]{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535)) {
    return { url: profile.surfaces[name].base_url, problem: `${portEnv} is not a port: "${port}"` };
  }
  if (fromEnv) {
    if (bench && profile.surfaces[name].enabled) {
      let urlPort: string | null = null;
      try {
        const parsed = new URL(fromEnv);
        urlPort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
      } catch {
        return { url: fromEnv };
      }
      if (urlPort !== (port || defaultPort)) {
        return {
          url: fromEnv,
          problem: `${urlEnv} uses port ${urlPort} but the runner uses ${portEnv}=${port || defaultPort}; set them to the same target`,
        };
      }
    }
    return { url: fromEnv };
  }
  return { url: port ? `http://127.0.0.1:${port}` : profile.surfaces[name].base_url };
}

function urlProblem(label: string, value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return `${label}: invalid target URL "${value}"`;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return `${label}: target URL must use http or https`;
  if (url.username !== '' || url.password !== '') return `${label}: target URL must not embed credentials`;
  return null;
}

const joinUrl = (base: string, pathname: string): string => `${base.replace(/\/+$/, '')}${pathname}`;
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

async function checkHealth(url: string, timeoutMs: number): Promise<string | null> {
  try {
    const response = await fetchSameOrigin(url, { timeoutMs });
    await response.body?.cancel();
    return response.ok ? null : `GET ${url} returned HTTP ${response.status}`;
  } catch (error) {
    return `GET ${url} failed: ${errorText(error)}`;
  }
}

// One request shaped like the browser's: from the web origin to the API. An
// API that names a different allowed origin would be refused by the browser.
const defaultProbe: ProbeFn = async ({ healthUrl, webOrigin, mode, timeoutMs }) => {
  try {
    const response = await fetchSameOrigin(healthUrl, { timeoutMs, headers: { origin: webOrigin } });
    await response.body?.cancel();
    if (!response.ok) return { ok: false, detail: `GET ${healthUrl} returned HTTP ${response.status}` };
    if (mode === 'embedded-origin') {
      // A cross-origin response without the header is blocked by the browser.
      const allowed = response.headers.get('access-control-allow-origin');
      if (allowed === null) {
        return { ok: false, detail: `the API sends no Access-Control-Allow-Origin for the web origin ${webOrigin}` };
      }
      if (allowed !== '*' && allowed.toLowerCase() !== webOrigin.toLowerCase()) {
        return { ok: false, detail: `the API allows origin ${allowed}, not the web origin ${webOrigin}` };
      }
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, detail: `GET ${healthUrl} failed: ${errorText(error)}` };
  }
};

export async function runPreflight(input: PreflightInput): Promise<PreflightResult> {
  const { profile } = input;
  const env = input.env ?? process.env;
  const timeoutMs = input.timeoutMs ?? 5000;
  const log = input.log ?? ((message: string) => console.log(message));
  const checks: PreflightCheck[] = [];
  const result: PreflightResult = {
    status: 'passed',
    ok: true,
    mode: null,
    checked_at: new Date().toISOString(),
    api_url: null,
    web_url: null,
    bundle_hash: null,
    origins: [],
    checks,
  };
  const fail = (
    check: PreflightCheck['name'],
    code: InfraErrorCode,
    detail: string,
    extra: { expected?: string; found?: string } = {},
  ): PreflightResult => {
    checks.push({ name: check, status: 'failed', detail });
    const addresses = extra.expected === undefined ? '' : ` (expected: ${extra.expected}; found: ${extra.found ?? 'none'})`;
    return {
      ...result,
      status: 'failed',
      ok: false,
      error: { code, message: `pre-flight ${check} check failed: ${detail}${addresses}`, stage: 'preflight', ...extra },
    };
  };
  const skip = (name: PreflightCheck['name'], detail: string): void => {
    checks.push({ name, status: 'skipped', detail });
    log(`preflight: ${name} check skipped: ${detail}`);
  };

  // ------------------------------------------------------------- 1. static
  const validation = validateTargetProfile(profile);
  if ('errors' in validation) return fail('static', 'preflight_failed', `invalid target profile: ${validation.errors.join('; ')}`);
  const { api, web } = profile.surfaces;
  const apiTarget = resolveSurfaceUrl(profile, 'api', input.apiUrl, env);
  const webTarget = resolveSurfaceUrl(profile, 'web', input.webUrl, env);
  const apiUrl = api.enabled ? apiTarget.url : null;
  const webUrl = web.enabled ? webTarget.url : null;
  result.api_url = apiUrl;
  result.web_url = webUrl;
  const problems = [
    api.enabled ? apiTarget.problem : undefined,
    web.enabled ? webTarget.problem : undefined,
    apiUrl === null ? null : urlProblem('API URL', apiUrl),
    webUrl === null ? null : urlProblem('web URL', webUrl),
  ].filter((problem): problem is string => Boolean(problem));
  if (problems.length > 0) return fail('static', 'preflight_failed', problems.join('; '));
  const egress = planTargetEgress(profile, {
    allowRemoteTarget: input.allowRemoteTarget,
    ...(apiUrl === null ? {} : { apiUrl }),
    ...(webUrl === null ? {} : { webUrl }),
  });
  if ('errors' in egress) return fail('static', 'preflight_failed', `target egress refused: ${egress.errors.join('; ')}`);

  const apiOrigin = apiUrl === null ? null : normalizeOrigin(apiUrl);
  const webOrigin = webUrl === null ? null : normalizeOrigin(webUrl);
  // A web-only target is checked as same-origin: there is no API origin to
  // require, but a foreign loopback origin in the bundle is still wrong.
  const mode: PreflightMode =
    webOrigin === null
      ? 'web-disabled'
      : apiOrigin === null || webOrigin === apiOrigin
        ? 'same-origin'
        : 'embedded-origin';
  result.mode = mode;
  if (
    mode === 'embedded-origin' &&
    api.enabled &&
    normalizeOrigin(api.base_url) === normalizeOrigin(web.base_url)
  ) {
    return fail('static', 'preflight_failed', 'the profile serves web and API from one origin but the runtime URLs differ', {
      expected: webOrigin!,
      found: apiOrigin!,
    });
  }
  checks.push({ name: 'static', status: 'passed' });

  // --------------------------------------------------------------- 2. live
  const apiHealth = apiUrl === null ? null : joinUrl(apiUrl, api.health_path ?? DEFAULT_HEALTH_PATH);
  if (apiHealth !== null) {
    const problem = await checkHealth(apiHealth, timeoutMs);
    if (problem) return fail('health:api', 'preflight_failed', problem);
    checks.push({ name: 'health:api', status: 'passed' });
  } else {
    skip('health:api', 'api surface is disabled in the profile');
  }

  if (webUrl === null) {
    skip('bundle', 'web surface is disabled in the profile');
    skip('browser-api', 'web surface is disabled in the profile');
    return result;
  }
  // A web server's root is read with the bundle; a separate path only if declared.
  if (web.health_path !== undefined) {
    const problem = await checkHealth(joinUrl(webUrl, web.health_path), timeoutMs);
    if (problem) return fail('health:web', 'preflight_failed', problem);
    checks.push({ name: 'health:web', status: 'passed' });
  }

  const bundle = await fetchServedBundle(webUrl, { watchOrigins: apiOrigin === null ? [] : [apiOrigin], timeoutMs });
  if (!bundle.ok) return fail('bundle', 'preflight_failed', bundle.error ?? `cannot read the bundle at ${webUrl}`);
  result.bundle_hash = bundle.bundleHash;
  result.origins = bundle.origins;
  // In a split deployment the web app naming its own origin is not an API address.
  const apiCandidates = bundle.origins.filter((origin) => origin !== webOrigin || origin === apiOrigin);
  const bundleApi = checkBundleApi(
    apiCandidates,
    apiOrigin ?? webOrigin!,
    mode === 'same-origin' ? 'same-origin' : 'embedded-origin',
  );
  if (bundleApi.status !== 'ok') {
    return fail(
      'bundle',
      bundleApi.status === 'unknown' ? 'bundle_unknown' : 'bundle_mismatch',
      bundleApi.status === 'unknown'
        ? `the served web bundle at ${webUrl} names no API origin`
        : `the served web bundle at ${webUrl} is built against another API`,
      { expected: bundleApi.expected, found: bundleApi.found.join(', ') || 'none' },
    );
  }
  checks.push({ name: 'bundle', status: 'passed' });

  if (apiUrl === null || apiHealth === null) {
    skip('browser-api', 'api surface is disabled in the profile');
    return result;
  }
  let probe: { ok: boolean; detail?: string };
  try {
    probe = await (input.probeFn ?? defaultProbe)({ apiUrl, healthUrl: apiHealth, webOrigin: webOrigin!, mode, timeoutMs });
  } catch (error) {
    probe = { ok: false, detail: errorText(error) };
  }
  if (!probe.ok) return fail('browser-api', 'preflight_failed', probe.detail ?? `the API is not reachable from ${webOrigin}`);
  checks.push({ name: 'browser-api', status: 'passed' });
  return result;
}

/**
 * Is the API still up? Asked again before a result that depends on it is
 * written: a backend that died mid-run must not read as failing tests.
 */
export async function checkApiAlive(
  apiUrl: string,
  healthPath: string | undefined,
  opts: { stage?: string; bug_id?: string; timeoutMs?: number } = {},
): Promise<InfraErrorRecord | null> {
  const problem = await checkHealth(joinUrl(apiUrl, healthPath ?? DEFAULT_HEALTH_PATH), opts.timeoutMs ?? 5000);
  if (problem === null) return null;
  const at = [opts.stage, opts.bug_id].filter(Boolean).join(', ');
  return {
    code: 'server_crash',
    message: `the API stopped answering during the run${at ? ` (${at})` : ''}: ${problem}`,
    ...(opts.stage ? { stage: opts.stage } : {}),
    ...(opts.bug_id ? { bug_id: opts.bug_id } : {}),
  };
}

/**
 * Is the web server still serving the bundle the run was checked against?
 * Returns null when it is, else the `bundle_drift` record.
 */
export async function checkBundleDrift(
  expectedHash: string,
  webUrl: string,
  opts: { stage?: string; bug_id?: string; timeoutMs?: number } = {},
): Promise<InfraErrorRecord | null> {
  const bundle = await fetchServedBundle(webUrl, { timeoutMs: opts.timeoutMs });
  if (bundle.ok && bundle.bundleHash === expectedHash) return null;
  const found = bundle.bundleHash ?? bundle.error ?? 'unreadable';
  const at = [opts.stage, opts.bug_id].filter(Boolean).join(', ');
  return {
    code: 'bundle_drift',
    message: `served web bundle changed during the run${at ? ` (${at})` : ''}: ${webUrl} (expected: ${expectedHash}; found: ${found})`,
    expected: expectedHash,
    found,
    ...(opts.stage ? { stage: opts.stage } : {}),
    ...(opts.bug_id ? { bug_id: opts.bug_id } : {}),
  };
}

/** The error a failed pre-flight stops a run with. */
export function preflightError(result: PreflightResult): InfraError {
  return new InfraError(result.error ?? { code: 'preflight_failed', message: 'pre-flight failed', stage: 'preflight' });
}
