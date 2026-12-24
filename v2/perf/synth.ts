// `perf-synth` (real, Phase 4b of docs/adr/startup-onboarding-roadmap.md): turn
// the saved trace of one journey into a k6 load script, and check with one
// virtual user that the script does what the trace says. `$0`: no model is
// called, and no model ever writes a load script.
//
// Like perf-profile, this is a tool beside the pipeline: no surface, no role, and
// read by no gate. It only answers "is this script the journey that was
// recorded?". It says nothing about speed, and it is not a load test.
//
// 1. read-trace.ts reads the trace strictly.
// 2. correlations.ts reads the rules a person wrote for the values that a trace
//    does not hold.
// 3. replay-plan.ts decides which calls are sent and when. One value without a
//    rule stops here: nothing is written.
// 4. k6-script.ts writes the script. The same input gives the same bytes.
// 5. With `verify`, k6-runner.ts replays it once and fidelity.ts compares. Only a
//    script without any difference is marked as checked, for Phase 4c.
import path from 'node:path';
import { actorEnvKey, resolveActorEnv } from '../orchestrator/actor-env.ts';
import { assertTargetEgress, startTargetProxy } from '../orchestrator/target-egress.ts';
import { loadBuiltinTokenMartProfile, loadEffectiveProfile, type TargetProfile } from '../profile.ts';
import { openInputsTarget } from '../requirements-intake.ts';
import { resolveVisualWebUrl } from '../visual-check.ts';
import { loadCorrelations, VALUE_ENV_RE, type Correlations, type RuleContext } from './correlations.ts';
import { compareReplay } from './fidelity.ts';
import { findK6, replayOnce, type ReplayJob } from './k6-runner.ts';
import { renderK6Script, requiredEnv } from './k6-script.ts';
import { apiAddress } from './profile.ts';
import { readSavedTrace, type ReplayTrace } from './read-trace.ts';
import { expectedWaves, planReplay, type SignIn } from './replay-plan.ts';
import { assertPerfDir, sha256Hex, writePerfScript, writePerfScriptMeta, type PerfScriptFiles } from './store.ts';
import { API_ORIGIN_ENV, BATCH_PER_HOST, PerfSynthError, WEB_ORIGIN_ENV, type Fidelity, type PerfScriptMeta } from './types.ts';

/** A script that differs everywhere needs no longer list. */
const MAX_DIFFERENCES = 50;

function fail(message: string): never {
  throw new PerfSynthError(message);
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export type PerfSynthOptions = {
  workspaceDir: string;
  /** Name of a saved trace, as perf-profile reported it. */
  journey: string;
  /** Rules file; defaults to `perf/perf-correlations.json` in the control folder, if there is one. */
  correlations?: string;
  batchPerHost?: number;
  /** Replay the script once and compare it with the trace. */
  verify?: boolean;
  /** Both default to the addresses the journey was recorded on. */
  webUrl?: string;
  apiUrl?: string;
  /** The test account that signs in; defaults to the one of the trace. */
  actor?: string;
  allowRemoteTarget?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Parent of the private folder of the replay; defaults to the system's temporary folder. */
  tmpRoot?: string;
  now?: string;
};

export type PerfSynthResult = { version: 1; observed_only: true; files: PerfScriptFiles; meta: PerfScriptMeta };

// ---------------------------------------------------------------- the target

type Target = { webUrl: string; apiUrl?: string };

const basePath = (url: string): string => new URL(url).pathname.replace(/\/+$/, '');

/** The addresses to replay on. The egress policy decides about the hosts, for the saved script too, because its meta file names them. */
function resolveTarget(opts: PerfSynthOptions, env: NodeJS.ProcessEnv, profile: TargetProfile, trace: ReplayTrace): Target {
  if (!profile.surfaces.web.enabled) fail(`the web surface is disabled in target profile "${profile.project}"`);
  const webUrl = resolveVisualWebUrl(opts.webUrl ?? trace.web_url, env, { allowRemote: true });
  if (trace.api_url === null && opts.apiUrl !== undefined) fail('--api-url is not used: the journey was recorded without an API surface');
  if (trace.api_url !== null && !profile.surfaces.api.enabled) fail(`the journey has an API surface, which target profile "${profile.project}" disables`);
  const target: Target = { webUrl, ...(trace.api_url === null ? {} : { apiUrl: apiAddress(opts.apiUrl ?? trace.api_url, '--api-url') }) };
  // A recorded path starts with the base path, so it fits only an address with the same one.
  if (basePath(target.webUrl) !== basePath(trace.web_url)) fail('--web-url must have the same base path as the address the journey was recorded on');
  if (target.apiUrl !== undefined && basePath(target.apiUrl) !== basePath(trace.api_url!)) fail('--api-url must have the same base path as the address the journey was recorded on');
  assertTargetEgress(profile, { allowRemoteTarget: opts.allowRemoteTarget === true, ...target });
  return target;
}

// ---------------------------------------------------------------- the sign-in

/**
 * A route profile signs in before it starts to watch, so the script has to do it
 * too. A spec signs in with calls of its own, which are in the trace; it gets a
 * sign-in only when the rules ask for one.
 */
function resolveSignIn(opts: PerfSynthOptions, profile: TargetProfile, trace: ReplayTrace, rules: Correlations, target: Target): { signIn: SignIn | null; problem: string | null } {
  const none = { signIn: null, problem: null };
  if (trace.mode === 'standalone' && trace.actor === 'guest') {
    return rules.auth === null && opts.actor === undefined ? none : fail('the journey was recorded as a guest, so nobody signs in; leave out "auth" and --actor');
  }
  if (trace.mode === 'spec-attached' && rules.auth === null) {
    return opts.actor === undefined ? none : fail('--actor needs "auth" in perf-correlations.json: a recorded spec signs in with its own calls');
  }
  const recorded = trace.mode === 'standalone' || Object.hasOwn(profile.actors, trace.actor) ? trace.actor : profile.auth?.default_actor;
  const name = opts.actor ?? recorded ?? fail('name the test account that signs in with --actor');
  const actor = Object.hasOwn(profile.actors, name) ? profile.actors[name] : undefined;
  if (actor?.user_env === undefined || actor.secret_env === undefined) fail(`the target profile has no actor ${JSON.stringify(name.slice(0, 40))} with user_env and secret_env; name one with --actor`);

  const own = rules.auth === 'profile' ? null : rules.auth;
  const request = own ?? profile.auth?.request;
  if (request === undefined) {
    return { signIn: null, problem: 'the journey was recorded signed in, but the target profile has no sign-in request (auth.mode api-cookie or api-json); describe it with "auth"' };
  }
  const url = request.surface === 'web' ? target.webUrl : (target.apiUrl ?? fail('the sign-in goes to the API surface, which the journey was recorded without'));
  const token = own === null ? profile.auth?.token : undefined;
  return {
    signIn: {
      surface: request.surface,
      path: `${basePath(url)}${request.path}`,
      user_field: request.user_field,
      secret_field: request.secret_field,
      user_env: actorEnvKey(name, 'USER'),
      secret_env: actorEnvKey(name, 'SECRET'),
      token: own?.token_field
        ? { path: own.token_field, cookie: null }
        : token === undefined ? null : { path: token.response_field.split('.'), cookie: token.store === 'cookie' ? token.key : null },
    },
    problem: null,
  };
}

/** Credential variables a rule may name: as the profile spells them, or as the script does. */
function credentialNames(profile: TargetProfile): Map<string, string> {
  return new Map(Object.entries(profile.actors).flatMap(([name, { user_env: user, secret_env: secret }]) => [
    ...(user === undefined ? [] : [user, actorEnvKey(name, 'USER')].map((given) => [given, actorEnvKey(name, 'USER')] as const)),
    ...(secret === undefined ? [] : [secret, actorEnvKey(name, 'SECRET')].map((given) => [given, actorEnvKey(name, 'SECRET')] as const)),
  ]));
}

// ---------------------------------------------------------------- the check

/** The values of the script's variables, all of them, or an error that names the missing ones. */
function scriptEnv(names: readonly string[], target: Target, credentials: Record<string, string>, env: NodeJS.ProcessEnv): Record<string, string> {
  const known: Record<string, string | undefined> = {
    ...credentials,
    [WEB_ORIGIN_ENV]: new URL(target.webUrl).origin,
    ...(target.apiUrl === undefined ? {} : { [API_ORIGIN_ENV]: new URL(target.apiUrl).origin }),
  };
  const values = names.map((name) => [name, VALUE_ENV_RE.test(name) ? env[name] : known[name]] as const);
  const unusable = values.filter(([, value]) => !value?.trim() || value.includes('\0')).map(([name]) => name);
  if (unusable.length > 0) fail(`the check needs environment variables that are not set: ${unusable.join(', ')} (QA_ACTOR_* come from user_env and secret_env of the actor)`);
  return Object.fromEntries(values) as Record<string, string>;
}

async function checkFidelity(opts: PerfSynthOptions, target: Target, meta: PerfScriptMeta, job: Omit<ReplayJob, 'proxyEnv' | 'webUrl' | 'apiUrl'>): Promise<Fidelity> {
  const proxy = await startTargetProxy(job.profile, {
    allowRemoteTarget: opts.allowRemoteTarget === true, ...target, job: 'perf-synth', auditLog: path.join(job.controlDir, 'egress.jsonl'),
  });
  try {
    const { replay, exitCode, k6Version } = await replayOnce({
      ...job, ...target, proxyEnv: proxy?.env ?? {}, secrets: [...job.secrets, ...(proxy ? [proxy.authToken] : [])],
    });
    const differences = compareReplay(meta.expected_waves, replay);
    // The script compares the status classes itself. If it saw a problem that the facts do not show, one of the two is wrong.
    if (differences.length === 0 && exitCode !== 0) differences.push({ dimension: 'replay', wave: null, expected: 'exit code 0 of k6', observed: `exit code ${exitCode}` });
    const common = { script_sha256: sha256Hex(job.script), k6_version: k6Version, k6_exit_code: exitCode };
    const at = opts.now ?? new Date().toISOString();
    return differences.length === 0
      ? { status: 'passed', fidelity_verified: true, verified_at: at, verified_target_hosts: meta.target_hosts, ...common }
      : {
          status: 'failed', fidelity_verified: false, checked_at: at, checked_target_hosts: meta.target_hosts, ...common,
          differences: differences.slice(0, MAX_DIFFERENCES), omitted_differences: Math.max(0, differences.length - MAX_DIFFERENCES),
        };
  } finally {
    await proxy?.close().catch(() => {});
  }
}

// ---------------------------------------------------------------- the command

/**
 * Compile one journey and, with `verify`, check it. Everything that can be
 * refused is refused before a file is written. A failed check is a result, not an
 * error: the meta file says so, and the caller decides the exit code.
 */
export async function perfSynth(opts: PerfSynthOptions): Promise<PerfSynthResult> {
  try {
    const env = opts.env ?? process.env;
    const batchPerHost = opts.batchPerHost ?? BATCH_PER_HOST.default;
    if (!Number.isInteger(batchPerHost) || batchPerHost < BATCH_PER_HOST.min || batchPerHost > BATCH_PER_HOST.max) {
      fail(`--batch-per-host must be a whole number from ${BATCH_PER_HOST.min} to ${BATCH_PER_HOST.max}`);
    }
    const { wsAbs, ctrlDir, controlExists } = openInputsTarget(opts.workspaceDir);
    if (!controlExists) fail('the workspace has no control folder; create it with init first');
    assertPerfDir(ctrlDir);
    const profile = loadEffectiveProfile(ctrlDir) ?? loadBuiltinTokenMartProfile();
    const { trace, sha256: traceSha256 } = readSavedTrace(ctrlDir, opts.journey);
    if (!trace.complete) fail('the trace is incomplete: a limit cut the journey short, calls were not recorded, or the spec did not pass. Record it again with perf-profile');
    const target = resolveTarget(opts, env, profile, trace);

    const accounts = resolveActorEnv(profile, env);
    const context: RuleContext = { journey: trace.journey, envNames: credentialNames(profile), credentials: accounts.secrets };
    const { rules, sha256: correlationsSha256 } = loadCorrelations(opts.correlations, { workspaceDir: wsAbs, controlDir: ctrlDir }, context);
    const { signIn, problem } = resolveSignIn(opts, profile, trace, rules, target);
    const plan = planReplay(trace, rules, signIn, problem);
    const script = renderK6Script(plan, batchPerHost);
    const meta: PerfScriptMeta = {
      version: 1,
      kind: 'perf-script-meta',
      observed_only: true,
      journey: trace.journey,
      mode: trace.mode,
      trace_sha256: traceSha256,
      correlations_sha256: correlationsSha256,
      script_sha256: sha256Hex(script),
      batch_per_host: batchPerHost,
      target_hosts: [...new Set([target.webUrl, ...(target.apiUrl === undefined ? [] : [target.apiUrl])].map((url) => new URL(url).host))].sort(),
      required_env_vars: requiredEnv(plan),
      expected_waves: expectedWaves(plan),
      excluded_calls: plan.excluded,
      warnings: plan.warnings,
      fidelity: { status: 'not_run', fidelity_verified: false },
    };
    if (opts.verify !== true) return { version: 1, observed_only: true, files: writePerfScript(ctrlDir, meta, script), meta };

    const job = {
      k6: findK6(env, [wsAbs, ctrlDir]), script, batchPerHost, scriptEnv: scriptEnv(meta.required_env_vars, target, accounts.env, env), secrets: accounts.secrets,
      profile, workspaceDir: wsAbs, controlDir: ctrlDir, ...(opts.tmpRoot === undefined ? {} : { tmpRoot: opts.tmpRoot }),
    };
    writePerfScript(ctrlDir, meta, script);
    let fidelity: Fidelity;
    try {
      fidelity = await checkFidelity(opts, target, meta, job);
    } catch (error) {
      fail(`the script was saved, but it is not checked: ${errorMessage(error)}`);
    }
    const checked = { ...meta, fidelity };
    return { version: 1, observed_only: true, files: writePerfScriptMeta(ctrlDir, checked), meta: checked };
  } catch (error) {
    if (error instanceof PerfSynthError) throw error;
    fail(errorMessage(error));
  }
}
