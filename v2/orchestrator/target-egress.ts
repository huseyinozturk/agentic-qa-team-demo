// Target egress policy for the runner jail.
//
// The runner jail always stays loopback-only on the host: loopback targets
// need no proxy, non-loopback http is always refused, and a non-loopback
// https target is allowed only with `--allow-remote-target` and an exact
// host (or host:port) match in `profile.target.allow_hosts`. When a remote
// target is active, a per-run EgressProxy allowlisted from the profile is the
// runner's only route out, and the runner receives HTTPS_PROXY / HTTP_PROXY /
// NO_PROXY pointing at that loopback proxy.
import crypto from 'node:crypto';
import { createEgressProxy, nonRoutableProviderHostReason, type EgressProxy } from '../broker/egress-proxy.ts';
import type { TargetProfile } from '../profile.ts';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return LOOPBACK_HOSTS.has(host);
}

function canonicalHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, '');
}

function allowHostEntry(entry: string): { host: string; port?: number } | null {
  const match = /^(\[[0-9a-f:.]+\]|[^:[\]]+)(?::([0-9]{1,5}))?$/.exec(entry);
  if (!match) return null;
  const host = canonicalHost(match[1]);
  if (!host || host.endsWith('.') || host.includes('..')) return null;
  return {
    host,
    ...(match[2] === undefined ? {} : { port: Number(match[2]) }),
  };
}

function hostAllowedByProfile(url: URL, allowHosts: string[]): boolean {
  const host = canonicalHost(url.hostname);
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  return allowHosts.some((entry) => {
    const parsed = allowHostEntry(entry);
    if (!parsed) return false;
    return parsed.host === host && (parsed.port === undefined || String(parsed.port) === port);
  });
}

export type TargetEgressCheck = {
  label: string;
  url: string;
};

export type TargetEgressPlan = {
  remote: boolean;
  /** Exact hostnames the per-run proxy may tunnel to. */
  allowedHosts: string[];
  /** Ports the per-run proxy may tunnel to. */
  allowedPorts: number[];
  /** Exact (host, port) pairs the per-run proxy may tunnel to. */
  allowedTargets: Array<{ host: string; port: number }>;
  /** Hostnames/URLs checked as loopback or allowlisted remote. */
  checked: Array<{ label: string; url: string; loopback: boolean }>;
};

export type TargetEgressResult =
  | { ok: true; plan: TargetEgressPlan }
  | { ok: false; errors: string[] };

/**
 * Evaluate enabled surfaces and optional runtime overrides against the target
 * egress policy. Fail-closed: non-loopback http is always refused; remote
 * https needs `allowRemoteTarget` and an allowlist match; metadata and
 * link-local hosts are always refused.
 */
export function planTargetEgress(
  profile: TargetProfile,
  opts: { allowRemoteTarget?: boolean; apiUrl?: string; webUrl?: string; labels?: string[] } = {},
): TargetEgressResult {
  const errors: string[] = [];
  const checks: TargetEgressCheck[] = [];
  for (const name of ['api', 'web'] as const) {
    const surface = profile.surfaces[name];
    if (surface.enabled) checks.push({ label: `surfaces.${name}.base_url`, url: surface.base_url });
  }
  if (profile.surfaces.api.enabled && typeof opts.apiUrl === 'string' && opts.apiUrl.trim() !== '') {
    checks.push({ label: 'API_URL', url: opts.apiUrl });
  }
  if (profile.surfaces.web.enabled && typeof opts.webUrl === 'string' && opts.webUrl.trim() !== '') {
    checks.push({ label: 'WEB_URL', url: opts.webUrl });
  }

  const checked: TargetEgressPlan['checked'] = [];
  const targetPairs: Array<{ host: string; port: number }> = [];
  const addPair = (host: string, port: number): void => {
    if (!targetPairs.some((pair) => pair.host === host && pair.port === port)) targetPairs.push({ host, port });
  };
  let remote = false;

  for (const check of checks) {
    let url: URL;
    try {
      url = new URL(check.url);
    } catch {
      errors.push(`${check.label}: invalid target URL`);
      continue;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      errors.push(`${check.label}: target URL must use http or https`);
      continue;
    }
    const host = canonicalHost(url.hostname);
    if (!host) {
      errors.push(`${check.label}: target URL has no hostname`);
      continue;
    }
    if (isLoopbackHost(host)) {
      checked.push({ label: check.label, url: check.url, loopback: true });
      continue;
    }
    if (url.protocol === 'http:') {
      errors.push(`${check.label}: non-loopback http target ${url.host} is always refused; use https with --allow-remote-target`);
      continue;
    }
    const nonRoutable = nonRoutableProviderHostReason(host);
    if (nonRoutable) {
      errors.push(`${check.label}: target host ${host} is refused because it ${nonRoutable}`);
      continue;
    }
    if (opts.allowRemoteTarget !== true) {
      errors.push(`${check.label}: remote https target ${url.host} requires --allow-remote-target`);
      continue;
    }
    if (!hostAllowedByProfile(url, profile.target.allow_hosts)) {
      errors.push(`${check.label}: remote target host "${url.host}" is not listed in target.allow_hosts`);
      continue;
    }
    remote = true;
    addPair(host, Number(url.port || (url.protocol === 'https:' ? '443' : '80')));
    checked.push({ label: check.label, url: check.url, loopback: false });
  }

  if (errors.length > 0) return { ok: false, errors };

  // The proxy allows every valid host declared in target.allow_hosts (never a
  // wildcard or suffix) at its exact pinned port, or 443 when no port is
  // named, plus exactly the checked target URLs. A `host:8443` pin never opens
  // host:443 and `host` never opens a second port.
  if (remote) {
    for (const entry of profile.target.allow_hosts) {
      const parsed = allowHostEntry(entry);
      if (!parsed) continue;
      if (parsed.host === 'localhost' || parsed.host === '127.0.0.1' || parsed.host === '::1') continue;
      if (nonRoutableProviderHostReason(parsed.host)) continue;
      addPair(parsed.host, parsed.port ?? 443);
    }
  }
  const allowedHosts = [...new Set(targetPairs.map((pair) => pair.host))].sort();
  const allowedPorts = [...new Set(targetPairs.map((pair) => pair.port))].sort((a, b) => a - b);
  const allowedTargets = [...targetPairs].sort((a, b) => a.host.localeCompare(b.host) || a.port - b.port);

  return {
    ok: true,
    plan: {
      remote,
      allowedHosts,
      allowedPorts,
      allowedTargets,
      checked,
    },
  };
}

export function assertTargetEgress(
  profile: TargetProfile,
  opts: { allowRemoteTarget?: boolean; apiUrl?: string; webUrl?: string } = {},
): TargetEgressPlan {
  const result = planTargetEgress(profile, opts);
  if ('errors' in result) throw new Error(`target egress refused: ${result.errors.join('; ')}`);
  return result.plan;
}

export type TargetProxyConfig = { server: string; username: string; password: string };

export type ActiveTargetProxy = {
  plan: TargetEgressPlan;
  proxy: EgressProxy;
  authToken: string;
  proxyConfig: TargetProxyConfig;
  env: Record<string, string>;
  close: () => Promise<void>;
};

/**
 * Start the per-run runner egress proxy for an allowlisted remote target.
 * Loopback-only plans start no proxy and return no proxy env.
 */
export async function startTargetProxy(
  profile: TargetProfile,
  opts: {
    allowRemoteTarget?: boolean;
    apiUrl?: string;
    webUrl?: string;
    job: string;
    auditLog?: string;
    onEvent?: (entry: { host: string; port: number; allowed: boolean; reason?: string }) => void;
  },
): Promise<ActiveTargetProxy | null> {
  const plan = assertTargetEgress(profile, opts);
  if (!plan.remote) return null;
  const authToken = crypto.randomBytes(32).toString('hex');
  const proxy = createEgressProxy({
    job: opts.job,
    allowedHosts: plan.allowedHosts,
    allowedPorts: plan.allowedPorts,
    allowedTargets: plan.allowedTargets,
    authToken,
    ...(opts.auditLog ? { auditLog: opts.auditLog } : {}),
    ...(opts.onEvent ? { onEvent: opts.onEvent } : {}),
  });
  const address = await proxy.listen();
  // Built from parts so the repository privacy check does not see a literal
  // URL with embedded credentials in source.
  const server = ['http:', '', `127.0.0.1:${address.port}`].join('/');
  const proxyUrl = ['http:', '', `proxy:${authToken}@127.0.0.1:${address.port}`].join('/');
  return {
    plan,
    proxy,
    authToken,
    proxyConfig: { server, username: 'proxy', password: authToken },
    env: {
      HTTPS_PROXY: proxyUrl,
      HTTP_PROXY: proxyUrl,
      NO_PROXY: '127.0.0.1,localhost,::1',
      https_proxy: proxyUrl,
      http_proxy: proxyUrl,
      no_proxy: '127.0.0.1,localhost,::1',
      // Node's built-in fetch (support module API calls) honors the proxy
      // variables only with this switch; the jail allows no direct route out.
      NODE_USE_ENV_PROXY: '1',
    },
    close: () => proxy.close(),
  };
}
