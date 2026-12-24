// The text of a k6 load script for a planned journey (real, Phase 4b of
// docs/adr/startup-onboarding-roadmap.md). `$0`: no model writes any part of it.
//
// The script holds the plan and nothing else: no host, no credential, no time of
// its creation. The same plan gives the same bytes, so a hash identifies it. All
// values that change come in as environment variables or from an earlier answer.
//
// It also reports what it did, for the check with one virtual user. When it gets
// a line prefix, it prints one line with the method, the surface, the path
// template and the status class of every call as k6 sent it. A value of the run
// is shown as `:id`. A real load run gets no prefix and prints no such line.
//
// Pure.
import type { BodyRule, JsonNode, Reference, Template } from './correlations.ts';
import type { PlannedCall, PlannedWave, ReplayPlan } from './replay-plan.ts';
import { API_ORIGIN_ENV, LINE_PREFIX_ENV, WEB_ORIGIN_ENV, type ExpectedCall } from './types.ts';

/** What a script prints after its prefix before the first call: from here on its other output may hold data of the application. */
export const REPLAY_STARTED = 'started';

// ---------------------------------------------------------------- expressions

/** A value as JavaScript source; JSON is a part of the language. */
const source = (value: unknown): string => JSON.stringify(value);
const reference = (item: Reference): string => ('var' in item ? `text(${source(item.var)})` : `env(${source(item.env)})`);

function templateSource(template: Template): string {
  if (template.length === 0) return source('');
  return template.map((part) => (typeof part === 'string' ? source(part) : reference(part))).join(' + ');
}

function jsonSource(node: JsonNode): string {
  switch (node.kind) {
    case 'constant': return source(node.value);
    case 'list': return `[${node.items.map(jsonSource).join(', ')}]`;
    case 'object': return `{ ${node.fields.map(([name, field]) => `${source(name)}: ${jsonSource(field)}`).join(', ')} }`;
    default: {
      const [only, ...rest] = node.text;
      // A number stays a number when it is the whole field.
      return only !== undefined && typeof only !== 'string' && 'var' in only && rest.length === 0 ? `value(${source(only.var)})` : templateSource(node.text);
    }
  }
}

const pairs = (entries: ReadonlyArray<readonly [string, Template]>): string => `[${entries.map(([name, value]) => `[${source(name)}, ${templateSource(value)}]`).join(', ')}]`;

function bodySource(body: BodyRule): string {
  if (body.kind === 'json') return `JSON.stringify(${jsonSource(body.value)})`;
  return body.kind === 'form' ? `encoded(${pairs(body.fields)})` : templateSource(body.text);
}

function callSource(call: PlannedCall): string {
  const { seq, method, surface, path_template, status_class, item_id } = call.expected;
  const fields = [
    `seq: ${seq}`,
    `method: ${source(method)}`,
    `surface: ${source(surface)}`,
    `template: ${source(path_template)}`,
    `status: ${source(status_class)}`,
    ...(item_id === undefined ? [] : [`item: ${source(item_id)}`]),
    ...(call.navigation ? ['page: true'] : []),
    `path: [${call.path.map((part) => (typeof part === 'string' ? source(part) : `record(${templateSource(part)})`)).join(', ')}]`,
    ...(call.query.length === 0 ? [] : [`query: ${pairs(call.query)}`]),
    ...(call.headers.length === 0 ? [] : [`headers: ${pairs(call.headers)}`]),
    ...(call.body === null ? [] : [`body: ${bodySource(call.body)}`]),
    ...(call.extract.length === 0 ? [] : [`read: ${source(call.extract.map(({ where: _where, from: _from, ...read }) => read))}`]),
  ];
  return `ask({ ${fields.join(', ')} })`;
}

function waveSource({ wave, calls }: PlannedWave, tokenCookie: string | null): string {
  if (wave === 0) {
    const store = tokenCookie === null ? '' : `\n  http.cookieJar().set(origins.web, ${source(tokenCookie)}, text("auth_token"), { path: "/" });`;
    return `  // Wave 0: the sign-in, which the trace does not hold.\n  keep([http.request(...${callSource(calls[0]!)})]);${store}`;
  }
  if (calls.length === 1) return `  // Wave ${wave}: one call.\n  keep([http.request(...${callSource(calls[0]!)})]);`;
  return `  // Wave ${wave}: ${calls.length} calls at the same time.\n  keep(http.batch([\n${calls.map((call) => `    ${callSource(call)},\n`).join('')}  ]));`;
}

// ---------------------------------------------------------------- the script

const surfacesOf = (plan: ReplayPlan): Array<ExpectedCall['surface']> => {
  const api = plan.waves.some(({ calls }) => calls.some((call) => call.expected.surface === 'api'));
  // The web origin is always needed: it is what a browser names as the origin of a call.
  return api ? ['web', 'api'] : ['web'];
};

/** Names of all variables that k6 must get with `-e`, sorted. */
export function requiredEnv(plan: ReplayPlan): string[] {
  return [...plan.env, ...surfacesOf(plan).map((surface) => (surface === 'web' ? WEB_ORIGIN_ENV : API_ORIGIN_ENV))].sort();
}

const HELPERS = String.raw`
let variables, facts, asked, wave, problem;

function origin(name) {
  const given = __ENV[name] || '';
  if (!/^https?:\/\/[^\/?#@\s]+$/.test(given)) throw new Error(name + ' must be set to a scheme, a host and a port');
  return given;
}

/** End the iteration. A message names what is missing and never holds a value. */
function stop(message) {
  problem = message;
  throw new Error(message);
}

function env(name) {
  return __ENV[name] || stop('environment variable ' + name + ' is not set');
}

function value(name) {
  return variables[name];
}

function text(name) {
  return String(variables[name]);
}

/** One part of a path that is a value of this run. */
function record(given) {
  if (given === '' || given === '.' || given === '..') stop('a value for a path is empty or leads elsewhere');
  return { record: encodeURIComponent(given) };
}

function encoded(entries) {
  return entries.map(([name, given]) => encodeURIComponent(name) + '=' + encodeURIComponent(given)).join('&');
}

/** The arguments of one request. What was asked is kept, to compare it with what was sent. */
function ask({ seq, method, surface, template, status, item, page, path, query = [], headers = [], body = null, read = [] }) {
  const parts = path.map((part) => (typeof part === 'string' ? part : part.record));
  const url = origins[surface] + '/' + parts.join('/') + (query.length > 0 ? '?' + encoded(query) : '');
  const sent = { accept: page ? 'text/html,application/xhtml+xml,*/*;q=0.8' : '*/*' };
  // As a browser does it: with every call that can change something, and with every call to another origin.
  if ((method !== 'GET' && method !== 'HEAD') || origins[surface] !== origins.web) sent.origin = origins.web;
  for (const [name, given] of headers) sent[name] = given;
  const tags = { name: method + ' ' + template, wave: String(wave), seq: String(seq), path_template: template };
  if (item) tags.item_id = item;
  asked.push({ surface, path, status, read, seq, tags });
  const responseType = read.some(({ source }) => source === 'json' || source === 'regex') ? 'text' : 'none';
  return [method, url, body, { headers: sent, redirects: 0, timeout: '30s', responseType, tags }];
}

function same(sent, given) {
  try {
    return sent === given || decodeURIComponent(sent) === decodeURIComponent(given);
  } catch (error) {
    return false;
  }
}

/** Where a call really went. A value of this run is shown as ":id", and what nobody asked for as "(other)". */
function seen({ surface, path }, url) {
  const base = origins[surface] + '/';
  if (!url.startsWith(base)) return { surface: 'other', path_template: '/(other)' };
  const parts = url.slice(base.length).split(/[?#]/)[0].split('/').map((part, index) => {
    const given = path[index];
    if (typeof given === 'string') return same(part, given) ? given : '(other)';
    return given && same(part, given.record) ? ':id' : '(other)';
  });
  return { surface, path_template: '/' + parts.join('/') };
}

const readers = {
  json: (answer, { path }) => path.reduce((node, step) => (typeof node === 'object' && node !== null && Object.prototype.hasOwnProperty.call(node, step) ? node[step] : undefined), answer.json()),
  cookie: (answer, { name }) => ((answer.cookies[name] || [])[0] || {}).value,
  regex: (answer, { pattern }) => (new RegExp(pattern).exec(answer.body) || [])[1],
  header: (answer, { name, pattern }) => {
    const found = answer.headers[Object.keys(answer.headers).find((key) => key.toLowerCase() === name.toLowerCase())];
    return pattern && found ? (new RegExp(pattern).exec(found) || [])[1] : found;
  },
};

function extract(answer, read, seq) {
  let found;
  try {
    found = readers[read.source](answer, read);
  } catch (error) {
    // Handled below. The error could quote the answer.
  }
  if (!['string', 'number', 'boolean'].includes(typeof found) || found === '') stop('variable "' + read.var + '" was not in the answer of call ' + seq);
  variables[read.var] = found;
}

/** Note the answers of one wave, compare them with the trace and read the variables. */
function keep(answers) {
  answers.forEach((answer, index) => {
    const call = asked[index];
    const status = answer.status === 0 ? 'failed' : Math.floor(answer.status / 100) + 'xx';
    if (prefix !== '') facts.push({ wave, method: answer.request.method, ...seen(call, answer.request.url), status_class: status });
    check(status, { 'status class as recorded': (given) => given === call.status }, call.tags);
  });
  answers.forEach((answer, index) => asked[index].read.forEach((read) => extract(answer, read, asked[index].seq)));
  asked = [];
  wave += 1;
}
`;

export function renderK6Script(plan: ReplayPlan, batchPerHost: number): string {
  const origins = surfacesOf(plan).map((surface) => `${surface}: origin(${source(surface === 'web' ? WEB_ORIGIN_ENV : API_ORIGIN_ENV)})`);
  return `// The calls of one recorded journey as a k6 script, made by perf-synth.
// Do not edit it: a changed script no longer matches the hash of its check.
// It holds no host and no credential; k6 gets them with -e.
import http from 'k6/http';
import { check } from 'k6';

export const options = {
  batch: ${batchPerHost},
  batchPerHost: ${batchPerHost},
  discardResponseBodies: true,
  // Without "url": the name of a call holds no value.
  systemTags: ['check', 'error_code', 'expected_response', 'method', 'name', 'scenario', 'status'],
  thresholds: { checks: ['rate==1'] },
};

const origins = { ${origins.join(', ')} };
const prefix = __ENV[${source(LINE_PREFIX_ENV)}] || '';
${HELPERS}
function journey() {
${plan.waves.map((wave) => waveSource(wave, plan.tokenCookie)).join('\n\n')}
}

export default function () {
  variables = Object.create(null);
  facts = [];
  asked = [];
  wave = ${plan.waves[0]!.wave};
  problem = null;
  if (prefix !== '') console.log(prefix + ${source(REPLAY_STARTED)});
  try {
    journey();
  } catch (error) {
    // The error of a request could quote its address.
    problem = problem || 'a call could not be sent';
  }
  check(problem, { 'journey completed': (given) => given === null });
  if (prefix !== '') console.log(prefix + JSON.stringify({ facts, problem }));
}

/** Numbers only. k6 runs this apart from the journey, so the calls are not known here. */
export function handleSummary({ metrics }) {
  const total = (name) => (metrics[name] ? metrics[name].values.count : 0);
  const summary = prefix === '' ? metrics : { iterations: total('iterations'), http_reqs: total('http_reqs') };
  return { stdout: prefix + JSON.stringify(summary) + '\\n' };
}
`;
}
