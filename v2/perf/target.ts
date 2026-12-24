// Where a load script sends its calls, and the variables it needs (real, Phases 4b
// and 4c of docs/adr/startup-onboarding-roadmap.md). The check with one virtual
// user and an approved load run resolve both here, so a load run can reach no
// address and read no variable that the check could not.
import { resolveVisualWebUrl } from '../visual-check.ts';
import { assertTargetEgress } from '../orchestrator/target-egress.ts';
import type { TargetProfile } from '../profile.ts';
import { VALUE_ENV_RE } from './correlations.ts';
import { apiAddress } from './profile.ts';
import type { ReplayTrace } from './read-trace.ts';
import { API_ORIGIN_ENV, PerfSynthError, WEB_ORIGIN_ENV, type TargetOrigins } from './types.ts';

function fail(message: string): never {
  throw new PerfSynthError(message);
}

export type ReplayTarget = { webUrl: string; apiUrl?: string };
/** Both addresses default to the ones the journey was recorded on. */
export type TargetOptions = { webUrl?: string; apiUrl?: string; allowRemoteTarget?: boolean };

export const basePath = (url: string): string => new URL(url).pathname.replace(/\/+$/, '');

/** The addresses to replay on. The egress policy decides about the hosts, for a saved script too, because its meta file names them. */
export function resolveReplayTarget(opts: TargetOptions, env: NodeJS.ProcessEnv, profile: TargetProfile, trace: ReplayTrace): ReplayTarget {
  if (!profile.surfaces.web.enabled) fail(`the web surface is disabled in target profile "${profile.project}"`);
  const webUrl = resolveVisualWebUrl(opts.webUrl ?? trace.web_url, env, { allowRemote: true });
  if (trace.api_url === null && opts.apiUrl !== undefined) fail('--api-url is not used: the journey was recorded without an API surface');
  if (trace.api_url !== null && !profile.surfaces.api.enabled) fail(`the journey has an API surface, which target profile "${profile.project}" disables`);
  const target: ReplayTarget = { webUrl, ...(trace.api_url === null ? {} : { apiUrl: apiAddress(opts.apiUrl ?? trace.api_url, '--api-url') }) };
  // A recorded path starts with the base path, so it fits only an address with the same one.
  if (basePath(target.webUrl) !== basePath(trace.web_url)) fail('--web-url must have the same base path as the address the journey was recorded on');
  if (target.apiUrl !== undefined && basePath(target.apiUrl) !== basePath(trace.api_url!)) fail('--api-url must have the same base path as the address the journey was recorded on');
  assertTargetEgress(profile, { allowRemoteTarget: opts.allowRemoteTarget === true, ...target });
  return target;
}

/** Scheme, host and port of each surface, as the meta file of a script and an approval name them. */
export function originsOf(target: ReplayTarget): TargetOrigins {
  return { web: new URL(target.webUrl).origin, api: target.apiUrl === undefined ? null : new URL(target.apiUrl).origin };
}

/** Host and port of each origin, sorted and without a repetition. */
export function hostsOf({ web, api }: TargetOrigins): string[] {
  return [...new Set([web, ...(api === null ? [] : [api])].map((origin) => new URL(origin).host))].sort();
}

export const sameOrigins = (one: TargetOrigins, other: TargetOrigins): boolean => one.web === other.web && one.api === other.api;
export const describeOrigins = ({ web, api }: TargetOrigins): string => `web ${web}${api === null ? '' : `, API ${api}`}`;

/** The values of the script's variables, all of them, or an error that names the missing and the unusable ones. */
export function scriptEnv(names: readonly string[], target: ReplayTarget, credentials: Record<string, string>, env: NodeJS.ProcessEnv, what: string): Record<string, string> {
  const known: Record<string, string | undefined> = {
    ...credentials,
    [WEB_ORIGIN_ENV]: new URL(target.webUrl).origin,
    ...(target.apiUrl === undefined ? {} : { [API_ORIGIN_ENV]: new URL(target.apiUrl).origin }),
  };
  const values = names.map((name) => [name, VALUE_ENV_RE.test(name) ? env[name] : known[name]] as const);
  const named = (unusable: (value: string | undefined) => boolean): string => values.filter(([, value]) => unusable(value)).map(([name]) => name).join(', ');
  const missing = named((value) => !value?.trim());
  if (missing !== '') fail(`${what} needs environment variables that are not set: ${missing} (QA_ACTOR_* come from user_env and secret_env of the actor)`);
  // One could end a header or a line of a form; a program cannot even be started with a NUL.
  const broken = named((value) => /[\r\n\0]/.test(value!));
  if (broken !== '') fail(`${what} cannot use a value with a line break or a NUL character: ${broken} (QA_ACTOR_* come from user_env and secret_env of the actor)`);
  return Object.fromEntries(values) as Record<string, string>;
}
