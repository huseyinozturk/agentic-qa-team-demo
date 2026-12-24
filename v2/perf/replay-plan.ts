// Which calls of a trace a load script sends, in which order, and where each of
// their values comes from (real, Phase 4b of
// docs/adr/startup-onboarding-roadmap.md).
//
// The same rules decide what is compiled and what the check expects to see, so
// both always speak about the same calls:
//
// 1. A call is left out, and counted, when it was never answered for the page
//    (`blocked`, `aborted`, `pending`), when it went to a host the profile does
//    not name (nobody may load a third party), when it is something a page loads
//    to render (`static_asset`, the list of analyze.ts), or when it is a stream
//    that has no end. Everything else is sent, failed calls and redirects too.
// 2. Calls of one step that overlapped, each with all others, are one wave and
//    sent at the same time. A call that waited for any of them starts the next
//    wave. Waves run one after the other.
// 3. Every place a trace marks as unknown needs a rule: a hidden part of a path,
//    a query parameter, a header the application set, a body. A variable must
//    come from an earlier wave, because nobody knows the order inside one.
//
// One missing rule stops the compiler, and all missing ones are listed.
//
// Pure: the same trace and rules always give the same plan.
import { ASSET_TYPES, gapAfter } from './analyze.ts';
import {
  AUTH_TOKEN_VAR,
  type Binding,
  type BodyRule,
  type Correlations,
  type Extraction,
  type JsonNode,
  type Reference,
  type Template,
} from './correlations.ts';
import { isCutPath, isHidden, templateOf, type ReplayTrace } from './read-trace.ts';
import { WITHHELD } from './redact-trace.ts';
import { PerfSynthError, type Exclusion, type ExpectedCall, type ExpectedWave, type TraceRequest, type Unresolved } from './types.ts';

/** The sign-in before the first call. A route profile signs in before it starts to watch, so its trace does not hold it. */
export type SignIn = {
  surface: 'web' | 'api';
  /** With the base path of the surface. */
  path: string;
  user_field: string;
  secret_field: string;
  /** Names of the environment variables in the script. */
  user_env: string;
  secret_env: string;
  /** Where the answer has the token, and the cookie the application keeps it in, if it does. */
  token: { path: Array<string | number>; cookie: string | null } | null;
};

export type PlannedCall = {
  expected: ExpectedCall;
  navigation: boolean;
  /** What stands between the slashes: a part as it was recorded, or a value of the run. */
  path: Array<string | Template>;
  query: Array<[string, Template]>;
  headers: Array<[string, Template]>;
  body: BodyRule | null;
  extract: Extraction[];
};
export type PlannedWave = { wave: number; calls: PlannedCall[] };

export type ReplayPlan = {
  waves: PlannedWave[];
  /** The cookie that gets the token of the sign-in. */
  tokenCookie: string | null;
  /** Environment names of the values, sorted. */
  env: string[];
  excluded: Partial<Record<Exclusion, number>>;
  warnings: string[];
};

const STREAMS = ['eventsource', 'websocket'];
/** Set for every call from what the trace does know, so they need no rule. */
const KNOWN_HEADERS = ['accept', 'content-type'];
const DEFAULT_TYPES: Record<BodyRule['kind'], string> = { json: 'application/json', form: 'application/x-www-form-urlencoded', text: 'text/plain' };

// ---------------------------------------------------------------- which calls, and when

export function exclusionOf(request: TraceRequest): Exclusion | null {
  if (request.status_class === 'blocked' || request.status_class === 'aborted' || request.status_class === 'pending') return request.status_class;
  if (request.surface === 'other') return 'other_host';
  if (ASSET_TYPES.has(request.resource_type)) return 'static_asset';
  return STREAMS.includes(request.resource_type) ? 'stream' : null;
}

/** Calls that were running together. The calls come in the order of their start times. */
export function groupWaves(calls: readonly TraceRequest[]): TraceRequest[][] {
  const waves: TraceRequest[][] = [];
  for (const call of calls) {
    const current = waves.at(-1);
    const joins =
      current !== undefined &&
      call.in_flight > 0 &&
      current.every((other) =>
        other.journey_step === call.journey_step &&
        gapAfter(other, call) === null &&
        // The next hop of a redirect needs its answer, whatever the clock says.
        !(call.redirected && other.status_class === '3xx'));
    if (joins) current.push(call);
    else waves.push([call]);
  }
  return waves;
}

function expectedCall(request: TraceRequest): ExpectedCall {
  return {
    seq: request.seq,
    method: request.method,
    surface: request.surface as ExpectedCall['surface'],
    path_template: request.path_template,
    // "Not modified" is the answer to a browser that has the content. k6 has no cache and gets the content.
    status_class: request.status === 304 ? '2xx' : request.status_class,
    ...(request.attribution === 'attributed' ? { item_id: request.item_id } : {}),
  };
}

export function expectedWaves(plan: ReplayPlan): ExpectedWave[] {
  return plan.waves.map(({ wave, calls }) => ({ wave, parallel: calls.length > 1, calls: calls.map((call) => call.expected) }));
}

// ---------------------------------------------------------------- references

function referencesOfJson(node: JsonNode): Reference[] {
  switch (node.kind) {
    case 'constant': return [];
    case 'text': return referencesOf(node.text);
    case 'list': return node.items.flatMap(referencesOfJson);
    default: return node.fields.flatMap(([, field]) => referencesOfJson(field));
  }
}

const referencesOf = (template: Template): Reference[] => template.filter((part) => typeof part !== 'string');

function referencesOfBody(body: BodyRule | null): Reference[] {
  if (body === null) return [];
  if (body.kind === 'json') return referencesOfJson(body.value);
  return body.kind === 'text' ? referencesOf(body.text) : body.fields.flatMap(([, field]) => referencesOf(field));
}

function references(call: PlannedCall): Reference[] {
  return [
    ...call.path.flatMap((part) => (typeof part === 'string' ? [] : referencesOf(part))),
    ...[...call.query, ...call.headers].flatMap(([, value]) => referencesOf(value)),
    ...referencesOfBody(call.body),
  ];
}

// ---------------------------------------------------------------- the values of one call

const nameOf = ({ method, path_template }: { method: string; path_template: string }): string => `${method} ${path_template}`;

class Planner {
  readonly unresolved: Unresolved[] = [];
  private readonly used = new Set<Binding>();
  private readonly bindings: readonly Binding[];

  constructor(bindings: readonly Binding[]) {
    this.bindings = bindings;
  }

  private miss(request: TraceRequest, problem: string): void {
    this.unresolved.push({ seq: request.seq, call: nameOf(request), problem });
  }

  /** The rule for one place: the one that names the call by number, else by path, else by surface. */
  private find<K extends Binding['in']>(request: TraceRequest, kind: K, fits: (binding: Extract<Binding, { in: K }>) => boolean = () => true): Extract<Binding, { in: K }> | null {
    const rank = ({ to }: Binding): number => {
      if ('seq' in to) return to.seq === request.seq ? 3 : 0;
      if ('surface' in to) return to.surface === request.surface ? 1 : 0;
      return to.method === request.method && to.path_template === request.path_template ? 2 : 0;
    };
    const found = this.bindings
      .filter((binding): binding is Extract<Binding, { in: K }> => binding.in === kind && rank(binding) > 0 && fits(binding as Extract<Binding, { in: K }>))
      .sort((a, b) => rank(b) - rank(a));
    if (found.length > 1 && rank(found[0]!) === rank(found[1]!)) {
      throw new PerfSynthError(`${found[0]!.where} and ${found[1]!.where} of perf-correlations.json fill the same place of call ${request.seq} (${nameOf(request)})`);
    }
    // Only the winner fills something. A rule that loses at every call is as idle as one that fits none.
    if (found[0]) this.used.add(found[0]);
    return found[0] ?? null;
  }

  private path(request: TraceRequest): PlannedCall['path'] {
    if (isCutPath(request.path)) {
      this.miss(request, 'its path is not known to the end, so no rule can complete it');
      return [];
    }
    let position = 0;
    return request.path.split('/').slice(1).map((segment) => {
      if (segment === '') return segment;
      position += 1;
      const at = position;
      const rule = templateOf(`/${segment}`) === '/:id' ? this.find(request, 'path', (binding) => binding.segment === at) : null;
      if (rule !== null) return rule.value;
      if (isHidden(segment)) this.miss(request, `segment ${at} of its path was hidden and has no binding`);
      return segment;
    });
  }

  private named(request: TraceRequest, kind: 'query' | 'header', names: readonly string[], optional: readonly string[]): Array<[string, Template]> {
    const what = kind === 'query' ? 'query parameter' : 'header';
    // `Content-Type` and `content-type` are one header, which must not be sent twice.
    const spelled = kind === 'header' ? names.map((name) => name.toLowerCase()) : names;
    return [...new Set([...spelled, ...optional])].flatMap((name): Array<[string, Template]> => {
      if (name === WITHHELD) {
        this.miss(request, `the name of a ${what} was withheld, so no rule can name it`);
        return [];
      }
      const rule = this.find(request, kind, (binding) => binding.name === name);
      if (rule !== null) return [[name, rule.value]];
      if (!optional.includes(name)) this.miss(request, `${what} ${JSON.stringify(name)} has no binding`);
      return [];
    });
  }

  private body(request: TraceRequest): BodyRule | null {
    const { request_body_bytes: bytes, request_content_type: type } = request;
    if (type?.startsWith('multipart/')) {
      this.miss(request, 'its body has several parts (multipart), which is not supported');
      return null;
    }
    // The capture cannot always read a body, but a content type says there may be one.
    const rule = bytes > 0 || type !== null ? this.find(request, 'body') : null;
    if (rule === null && bytes > 0) this.miss(request, `its body (${bytes} bytes${type === null ? '' : `, ${type}`}) has no binding`);
    return rule?.body ?? null;
  }

  plan(request: TraceRequest): PlannedCall {
    const body = this.body(request);
    const headers = this.named(request, 'header', request.request_header_names, KNOWN_HEADERS);
    if (body !== null && !headers.some(([name]) => name === 'content-type')) {
      if (request.request_content_type === WITHHELD) this.miss(request, 'the content type of its body was withheld; name it with a binding for the header "content-type"');
      else headers.push(['content-type', [request.request_content_type ?? DEFAULT_TYPES[body.kind]]]);
    }
    if (request.method === 'OTHER') this.miss(request, 'its method is not known');
    return {
      expected: expectedCall(request),
      navigation: request.navigation,
      path: this.path(request),
      query: this.named(request, 'query', request.query_params, []),
      headers,
      body,
      extract: [],
    };
  }

  /** A rule that fills nothing is a mistake: its author thinks a value is set. */
  assertAllUsed(): void {
    const idle = this.bindings.filter((binding) => !this.used.has(binding));
    if (idle.length > 0) {
      throw new PerfSynthError(`${idle.map((binding) => binding.where).join(', ')} of perf-correlations.json match(es) no open place of a replayed call, or a more exact rule fills it; compare the rule with the trace`);
    }
  }
}

// ---------------------------------------------------------------- the plan

function signInCall(signIn: SignIn): PlannedCall {
  const credential = (name: string): JsonNode => ({ kind: 'text', text: [{ env: name }] });
  return {
    expected: { seq: 0, method: 'POST', surface: signIn.surface, path_template: templateOf(signIn.path), status_class: '2xx' },
    navigation: false,
    path: signIn.path.split('/').slice(1),
    query: [],
    // The same request a signed-in capture sends (v2/broker/capture-auth.ts).
    headers: [['accept', ['application/json']], ['content-type', ['application/json']]],
    body: { kind: 'json', value: { kind: 'object', fields: [[signIn.user_field, credential(signIn.user_env)], [signIn.secret_field, credential(signIn.secret_env)]] } },
    extract: signIn.token === null ? [] : [{ where: 'auth', var: AUTH_TOKEN_VAR, from: 'auth', source: 'json', path: signIn.token.path }],
  };
}

/** Hang every extraction on the call it reads. */
function attachExtractions(waves: readonly PlannedWave[], extractions: readonly Extraction[]): void {
  const calls = waves.flatMap((wave) => wave.calls);
  for (const extraction of extractions) {
    const { from } = extraction;
    const [source, ...others] = calls.filter(({ expected }) => {
      if (from === 'auth') return expected.seq === 0;
      if ('seq' in from) return expected.seq === from.seq;
      return expected.seq > 0 && expected.method === from.method && expected.path_template === from.path_template;
    });
    if (source === undefined) {
      throw new PerfSynthError(`${extraction.where} of perf-correlations.json reads ${from === 'auth' ? 'the sign-in, but the script has none' : 'a call that the script does not send'}`);
    }
    // Their answers can differ, and only the author knows which one the value came from.
    if (others.length > 0) {
      const numbers = [source, ...others].map((call) => call.expected.seq);
      throw new PerfSynthError(`${extraction.where} of perf-correlations.json fits ${numbers.length} calls that the script sends (${numbers.slice(0, 10).join(', ')}${numbers.length > 10 ? ', ...' : ''}); name the one to read with from_seq`);
    }
    if (calls.some((call) => call.extract.some((other) => other.var === extraction.var))) throw new PerfSynthError(`${extraction.where}.var of perf-correlations.json is already set by the sign-in`);
    source.extract.push(extraction);
  }
}

/** Every variable must be read in an earlier wave than the one that uses it. */
function variableProblems(waves: readonly PlannedWave[]): Unresolved[] {
  const origin = new Map<string, { wave: number; seq: number }>();
  for (const { wave, calls } of waves) for (const call of calls) for (const item of call.extract) origin.set(item.var, { wave, seq: call.expected.seq });
  return waves.flatMap(({ wave, calls }) => calls.flatMap((call): Unresolved[] => {
    const names = new Set(references(call).flatMap((reference) => ('var' in reference ? [reference.var] : [])));
    return [...names].flatMap((name): Unresolved[] => {
      const from = origin.get(name);
      if (from !== undefined && from.wave < wave) return [];
      const problem = from === undefined
        ? `no extraction sets variable "${name}"`
        : from.wave === wave
          ? `variable "${name}" comes from call ${from.seq}, which is sent at the same time`
          : `variable "${name}" comes from call ${from.seq}, which is sent later`;
      return [{ seq: call.expected.seq, call: nameOf(call.expected), problem }];
    });
  }));
}

/** Put every call and value in place, or throw with the full list of what is missing. */
export function planReplay(trace: ReplayTrace, rules: Correlations, signIn: SignIn | null, signInProblem: string | null = null): ReplayPlan {
  const excluded: ReplayPlan['excluded'] = {};
  const replayed: TraceRequest[] = [];
  for (const request of trace.requests) {
    const reason = exclusionOf(request);
    if (reason === null) replayed.push(request);
    else excluded[reason] = (excluded[reason] ?? 0) + 1;
  }
  if (replayed.length === 0) throw new PerfSynthError('the trace has no call to replay: every call was refused, cancelled, a static file, a stream or for another host');

  const planner = new Planner(rules.bindings);
  if (signInProblem !== null) planner.unresolved.push({ seq: null, call: 'sign-in', problem: signInProblem });
  const waves: PlannedWave[] = [
    ...(signIn === null ? [] : [{ wave: 0, calls: [signInCall(signIn)] }]),
    ...groupWaves(replayed).map((calls, index) => ({ wave: index + 1, calls: calls.map((call) => planner.plan(call)) })),
  ];
  attachExtractions(waves, rules.extractions);
  const unresolved = [...planner.unresolved, ...variableProblems(waves)];
  if (unresolved.length > 0) {
    throw new PerfSynthError(`${unresolved.length} value(s) of the journey have no usable rule, so no script was written`, unresolved);
  }
  planner.assertAllUsed();

  const used = waves.flatMap(({ calls }) => calls.flatMap(references));
  const idle = rules.extractions.filter((item) => !used.some((reference) => 'var' in reference && reference.var === item.var));
  const revalidated = replayed.filter((request) => request.status === 304).length;
  return {
    waves,
    tokenCookie: signIn?.token?.cookie ?? null,
    env: [...new Set(used.flatMap((reference) => ('env' in reference ? [reference.env] : [])))].sort(),
    excluded,
    warnings: [
      ...(idle.length > 0 ? [`variables that nothing uses: ${idle.map((item) => item.var).join(', ')}`] : []),
      ...(revalidated > 0 ? [`${revalidated} call(s) were answered with 304 from the cache of the browser; k6 has none, so 2xx is expected`] : []),
      ...(excluded.blocked ? [`${excluded.blocked} call(s) that the capture had refused are not in the script, so it sends less than a real visit`] : []),
    ],
  };
}
